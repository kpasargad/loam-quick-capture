"""Quick Capture's signed-in Loam app. No outbound network calls."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import sqlite3
import sys
from contextlib import closing
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

sys.dont_write_bytecode = True
import images

HERE = Path(__file__).resolve().parent
BASE = '/x/quick-capture'
CAPTURE = BASE + '/capture/'
CAPTURE_ID = re.compile('[a-f0-9-]{36}')
PHOTO_PATH = re.compile(r'/photo/([a-f0-9-]{36})/(10|[1-9])')
MAX_TEXT = 4000


def assets():
    folder = HERE / 'capture'
    shared = b'\n'.join((folder / name).read_bytes() for name in ('queue.js', 'images.js'))
    script = shared + b'\n' + (folder / 'page.js').read_bytes()
    style = (folder / 'style.css').read_bytes()
    html = (folder / 'index.html').read_bytes().replace(b'/* style */', style).replace(b'/* script */', script)
    worker = shared + b'\n' + (folder / 'worker.js').read_bytes() + b'\n// ' + hashlib.sha256(html).hexdigest().encode()
    script_hash, style_hash = (base64.b64encode(hashlib.sha256(data).digest()).decode() for data in (script, style))
    csp = (f"default-src 'none'; script-src 'self' 'sha256-{script_hash}'; "
           f"style-src 'self' 'sha256-{style_hash}'; font-src 'self'; img-src 'self' blob:; "
           "connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
    return html, worker, csp


PAGE, WORKER, CSP = assets()
ICON = (HERE.parent / 'assets/capture-192.png').read_bytes()


def database():
    folder = Path(os.environ['LOAM_PLUGIN_PRIVATE'])
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(folder / 'inbox.sqlite3', timeout=15)
    try:
        db.executescript('''
            CREATE TABLE IF NOT EXISTS captures (
                seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, text TEXT NOT NULL, created TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS photos (
                id TEXT NOT NULL, number INTEGER NOT NULL, kind TEXT NOT NULL, data BLOB NOT NULL,
                PRIMARY KEY (id, number)
            );
        ''')
    except BaseException:
        db.close()
        raise
    return db


def store(key, text, form=None):
    count = len(form.files) if form else 0
    if len(text) > MAX_TEXT or not (text.strip() or count):
        raise ValueError('Enter a thought of up to 4000 characters, or add an image.')
    with closing(database()) as db, db:
        added = db.execute('INSERT INTO captures (id, text, created) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING',
                           (key, text, datetime.now(timezone.utc).isoformat())).rowcount
        if not added:
            return
        for index in range(count):
            data = form.read(index)
            db.execute('INSERT INTO photos VALUES (?, ?, ?, ?)', (key, index + 1, images.check(data), data))


def inbox(before):
    with closing(database()) as db:
        rows = db.execute('''SELECT seq, id, text, created,
                             (SELECT COUNT(*) FROM photos WHERE photos.id = captures.id)
                             FROM captures WHERE seq < ? ORDER BY seq DESC LIMIT 51''', (before,)).fetchall()
    return {'entries': [{'id': key, 'text': text, 'created': created, 'images': count}
                        for _, key, text, created, count in rows[:50]],
            'before': rows[49][0] if len(rows) > 50 else None}


def share_text(fields):
    text = fields.get('text') or fields.get('title', '')
    url = fields.get('url', '')
    return f'{text}\n{url}'.strip() if url and url not in text else text


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, *_):
        pass

    def send_bytes(self, status, content_type, data, **headers):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Length', str(len(data)))
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != 'HEAD':
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def answer(self, status, body):
        self.send_bytes(status, 'application/json; charset=utf-8', json.dumps(body).encode())

    def do_GET(self):
        url = urlsplit(self.path)
        path = url.path
        if path == '/up':
            return self.answer(200, {'ok': True})
        if path in ('/', '/capture'):
            return self.send_bytes(308, 'text/plain', b'', location=CAPTURE)
        if path == '/capture/':
            return self.send_bytes(200, 'text/html; charset=utf-8', PAGE,
                                   **{'Content-Security-Policy': CSP, 'X-Quick-Capture-Page': 'capture'})
        if path == '/capture/capture-192.png':
            return self.send_bytes(200, 'image/png', ICON)
        if path == '/capture/worker.js':
            return self.send_bytes(200, 'text/javascript; charset=utf-8', WORKER,
                                   **{'Content-Security-Policy': "default-src 'none'; connect-src 'self'"})
        try:
            if path == '/inbox':
                before = int(parse_qs(url.query).get('before', [2**63 - 1])[0])
                if not 0 < before < 2**63:
                    raise ValueError
                return self.answer(200, inbox(before))
            if match := PHOTO_PATH.fullmatch(path):
                with closing(database()) as db:
                    row = db.execute('SELECT kind, data FROM photos WHERE id = ? AND number = ?', match.groups()).fetchone()
                if row:
                    return self.send_bytes(200, images.TYPE[row[0]], row[1])
        except ValueError:
            return self.answer(400, {'error': 'Invalid inbox page.'})
        except (OSError, sqlite3.Error):
            return self.answer(503, {'error': 'The inbox is unavailable.'})
        return self.answer(404, {'error': 'Capture has no such page.'})

    do_HEAD = do_GET

    def do_POST(self):
        path = urlsplit(self.path).path
        if path not in ('/add', '/share'):
            return self.answer(404, {'error': 'Capture has no such route.'})
        content_type = self.headers.get('Content-Type', '')
        boundary = images.boundary_of(content_type)
        is_json = content_type.split(';', 1)[0].strip().lower() == 'application/json'
        if not boundary and (not is_json or path == '/share'):
            return self.answer(415, {'error': 'Send a capture in the supported form.'})
        try:
            size = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            size = 0
        if size <= 0:
            return self.answer(400, {'error': 'Invalid capture size.'})
        if size > (images.TOTAL_MAX if boundary else 64 * 1024):
            return self.answer(413, {'error': 'The capture is too large.'})
        try:
            if boundary:
                spooled = images.spool(self.rfile, size, Path(os.environ['LOAM_PLUGIN_PRIVATE']) / 'spool')
                with images.Form(spooled, boundary) as form:
                    if path == '/share':
                        store(str(uuid4()), share_text(form.fields), form)
                    else:
                        self.store_queued(form.fields, form)
            else:
                self.store_queued(json.loads(self.rfile.read(size).decode('utf-8')))
        except images.ImageError as error:
            return self.answer(415, {'error': str(error)})
        except (TypeError, ValueError, RecursionError):
            return self.answer(400, {'error': 'Check the capture text and images.'})
        except (OSError, sqlite3.Error):
            return self.answer(503, {'error': 'The inbox could not save your capture.'})
        result = {'added': True}
        if path == '/share':
            result['redirect'] = f'{CAPTURE}?added=1'
        return self.answer(200, result)

    @staticmethod
    def store_queued(body, form=None):
        if not isinstance(body, dict):
            raise ValueError
        key, text = body.get('id'), body.get('text')
        if not isinstance(key, str) or not CAPTURE_ID.fullmatch(key) or not isinstance(text, str):
            raise ValueError
        text.encode('utf-8')
        store(key, text, form)


def main():
    port = int(os.environ.get('PORT') or os.environ['LOAM_PLUGIN_PORT'])
    with ThreadingHTTPServer(('127.0.0.1', port), Handler) as server:
        server.serve_forever()


if __name__ == '__main__':
    main()
