const CACHE = 'quick-capture-capture-page'

async function cachePage() {
  const res = await fetch(CAPTURE, { cache: 'reload', redirect: 'error' })
  if (!res.ok || res.headers.get('x-quick-capture-page') !== 'capture') throw new Error('Capture is unavailable')
  await (await caches.open(CACHE)).put(CAPTURE, res)
}

self.addEventListener('install', event => {
  event.waitUntil(cachePage().then(() => self.skipWaiting()))
})
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.mode !== 'navigate' || request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || url.pathname !== CAPTURE) return
  event.respondWith(fetch(request).then(async res => {
    // Cache only the blank, account-independent form; never a login page.
    if (!url.search && res.ok && res.headers.get('x-quick-capture-page') === 'capture') {
      try { await (await caches.open(CACHE)).put(CAPTURE, res.clone()) } catch { /* form still works */ }
    }
    return res
  }, async error => (await (await caches.open(CACHE)).match(CAPTURE)) ?? Promise.reject(error)))
})

self.addEventListener('sync', event => {
  if (event.tag !== SYNC) return
  event.waitUntil(sendQueued().then(async () => {
    for (const client of await self.clients.matchAll()) client.postMessage(SYNC)
  }))
})
