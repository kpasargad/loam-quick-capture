"""Validate raster image uploads and read bounded multipart forms."""
from __future__ import annotations

import mmap
import os
import re
import tempfile
from email.message import Message
from pathlib import Path

IMAGE_MAX = 15 * 1024 * 1024      # one image, as stored
IMAGES_MAX = 10                   # images in one capture
TOTAL_MAX = 48 * 1024 * 1024      # one request with all its images
PIXELS_MAX = 80_000_000           # a decompression-bomb guard
CHUNK = 64 * 1024

# The image bytes decide,
# never a name or a declared type.
TYPE = {"jpeg": "image/jpeg", "png": "image/png", "gif": "image/gif", "webp": "image/webp", "avif": "image/avif"}


class ImageError(ValueError):
    """A refusal whose message is shown to the owner as it is."""


def kind_of(head: bytes) -> str | None:
    if head[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    if head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in (b"avif", b"avis"):
            return "avif"
        if brand in (b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"mif1", b"msf1"):
            return "heic"
    return None


def check(data: bytes) -> str:
    """The image's kind, or ImageError with a sentence for the owner."""
    if not data:
        raise ImageError("An image was empty.")
    if len(data) > IMAGE_MAX:
        raise ImageError(f"An image is over {IMAGE_MAX // (1024 * 1024)} MB.")
    kind = kind_of(data[:32])
    if kind == "heic":
        raise ImageError("HEIC photos can’t be stored directly. Share the photo as a JPEG, or set the camera to JPEG (“Most compatible”).")
    if kind is None:
        raise ImageError("Capture takes JPEG, PNG, WebP, GIF or AVIF images.")
    try:
        from PIL import Image  # noqa: PLC0415 -- optional; the bytes check stands alone
    except ImportError:
        return kind
    if kind == "avif":
        return kind  # Pillow on this box has no AVIF reader; the header check stands
    import io  # noqa: PLC0415
    try:
        with Image.open(io.BytesIO(data)) as image:
            width, height = image.size
            if width < 1 or height < 1 or width * height > PIXELS_MAX:
                raise ImageError("An image is too large to keep.")
            image.verify()
    except ImageError:
        raise
    except Exception:  # noqa: BLE001 -- any decoder complaint is the same refusal
        raise ImageError("An image could not be read; it may be damaged.") from None
    return kind


class Form:
    """A multipart body on disk: its text fields and its file parts, each read
    one at a time. Close it (or use `with`) to remove the spool."""

    def __init__(self, spool: Path, boundary: bytes):
        self.spool = spool
        self.boundary = boundary
        self.fields: dict[str, str] = {}
        self.files: list[tuple[str, int, int]] = []  # (field, start, end)
        self._fd = os.open(spool, os.O_RDONLY)
        size = os.fstat(self._fd).st_size
        self._map = None
        try:
            self._map = mmap.mmap(self._fd, size, access=mmap.ACCESS_READ) if size else None
            self._parse()
        except BaseException:
            self.close()
            raise

    def _parse(self) -> None:
        body = self._map
        if body is None:
            raise ValueError("empty form")
        delim = b"--" + self.boundary
        at = body.find(delim)
        if at < 0:
            raise ValueError("no boundary")
        while True:
            at += len(delim)
            if body[at:at + 2] == b"--":
                return
            if body[at:at + 2] != b"\r\n":
                raise ValueError("bad boundary line")
            head_end = body.find(b"\r\n\r\n", at + 2)
            if head_end < 0 or head_end - at > 8192:
                raise ValueError("bad part header")
            headers = Message()
            for raw in body[at + 2:head_end].split(b"\r\n"):
                name, _, value = raw.decode("utf-8", "replace").partition(":")
                headers[name.strip()] = value.strip()
            start = head_end + 4
            nxt = body.find(b"\r\n" + delim, start)
            if nxt < 0:
                raise ValueError("unterminated part")
            name = headers.get_param("name", header="content-disposition")
            filename = headers.get_param("filename", header="content-disposition")
            if isinstance(name, str):
                if filename is not None:
                    if len(self.files) >= IMAGES_MAX:
                        raise ImageError(f"Capture keeps up to {IMAGES_MAX} images at a time.")
                    self.files.append((name, start, nxt))
                elif nxt - start <= 64 * 1024 and name not in self.fields:
                    self.fields[name] = body[start:nxt].decode("utf-8", "replace").strip()
            at = nxt + 2

    def read(self, index: int) -> bytes:
        _, start, end = self.files[index]
        if end - start > IMAGE_MAX:
            raise ImageError(f"An image is over {IMAGE_MAX // (1024 * 1024)} MB.")
        return self._map[start:end]

    def close(self) -> None:
        if self._map is not None:
            self._map.close()
            self._map = None
        if self._fd >= 0:
            os.close(self._fd)
            self._fd = -1
        self.spool.unlink(missing_ok=True)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def boundary_of(content_type: str) -> bytes | None:
    message = Message()
    message["content-type"] = content_type or ""
    if message.get_content_type() != "multipart/form-data":
        return None
    boundary = message.get_param("boundary")
    if not isinstance(boundary, str) or not re.fullmatch(r"[0-9A-Za-z'()+_,./:=? -]{1,70}", boundary):
        return None
    return boundary.encode("ascii")


def spool(stream, size: int, folder: Path) -> Path:
    """Copy exactly `size` bytes of a request body to a private file."""
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=".form-", dir=folder)
    try:
        left = size
        with os.fdopen(fd, "wb") as out:
            while left:
                chunk = stream.read(min(CHUNK, left))
                if not chunk:
                    raise ValueError("short body")
                out.write(chunk)
                left -= len(chunk)
    except BaseException:
        Path(name).unlink(missing_ok=True)
        raise
    return Path(name)


