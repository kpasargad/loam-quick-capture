// Shared by the page and its service worker. Keep the record until /add
// confirms it, even if an upload or the reply is interrupted.
const CAPTURE = '/x/quick-capture/capture/'
const SYNC = 'quick-capture-capture'
let database

function openQueue() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(SYNC, 1)
    request.onupgradeneeded = () => request.result.createObjectStore('outbox', { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }).catch(error => { database = null; throw error })
  return database
}

async function queue(mode, action) {
  const db = await openQueue()
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox', mode)
    const request = action(tx.objectStore('outbox'))
    tx.oncomplete = () => resolve(request.result)
    tx.onabort = () => reject(tx.error)
  })
}

const pending = () => queue('readonly', store => store.getAll())

// A thought with images goes as one form with the same ID on every attempt,
// so a retry after a lost reply makes one card and one set of files. The
// images stay in this store, as Blobs, until Loam confirms.
async function sendQueued() {
  let added = 0
  for (const entry of (await pending()).sort((a, b) => a.created - b.created)) {
    if (entry.refused) continue
    const pictures = entry.images ?? []
    const body = pictures.length ? imageForm(entry.id, entry.text, pictures) : JSON.stringify({ id: entry.id, text: entry.text })
    const res = await fetch('/x/quick-capture/add', {
      method: 'POST', ...(pictures.length ? {} : { headers: { 'Content-Type': 'application/json' } }),
      body, credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(imageUploadTimeout(pictures)),
    })
    const out = await res.json().catch(() => ({}))
    // A refusal of the content itself (an image the server will never take)
    // is kept, marked, for the page to give back; it is not retried forever.
    if ([400, 413, 415].includes(res.status) && typeof out.error === 'string') {
      await queue('readwrite', store => {
        const current = store.get(entry.id)
        current.onsuccess = () => {
          if (current.result) store.put({ ...current.result, refused: out.error })
        }
        return current
      })
      continue
    }
    if (!res.ok || out.added !== true) throw new Error('Inbox did not confirm the save')
    await queue('readwrite', store => store.delete(entry.id))
    added++
  }
  return added
}
