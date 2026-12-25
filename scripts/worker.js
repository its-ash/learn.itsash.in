self.addEventListener('install', event => {
  event.waitUntil(caches.open(version).then(cache => cache.addAll(shell)))
})

self.addEventListener('activate', event => {
  event.waitUntil(activate())
})

async function activate() {
  for (const key of await caches.keys())
    if (key.startsWith('learn-') && key !== version) await caches.delete(key)
  await self.clients.claim()
  const cache = await caches.open(version)
  for (const client of await self.clients.matchAll({ type: 'window' })) {
    const path = new URL(client.url).pathname.replace(/\/$/, '')
    if (path) await cache.addAll([path, path + '/_payload.json']).catch(() => {})
  }
}

self.addEventListener('fetch', event => {
  const request = event.request
  const { pathname, origin } = new URL(request.url)
  if (request.method !== 'GET' || origin !== self.location.origin) return
  if (((request.mode === 'navigate' || pathname.endsWith('/')) && !pathname.startsWith('/_')) || pathname.endsWith('/_payload.json') || shell.includes(pathname))
    event.respondWith(serve(request, pathname))
})

async function serve(request, path) {
  const cache = await caches.open(version)
  const key = path.replace(/\/$/, '') || '/'
  if (path.startsWith('/_nuxt/') && !path.endsWith('/latest.json')) {
    const asset = await cache.match(key)
    if (asset) return asset
  }
  try {
    const response = await fetch(request)
    if (response.ok && response.status === 200)
      await cache.put(key, response.clone()).catch(() => {})
    return response
  } catch {
    const saved = await cache.match(key)
    if (saved) return saved
    if (request.mode !== 'navigate') return Response.error()
    return new Response('<html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline | Learn</title><main style="color-scheme:dark;background:black;color:#f7ecd3;font:1rem serif;margin:12vh auto;padding:1rem;max-width:32rem"><h1>You’re offline</h1><p>Connect to open this page for the first time.</p><a style="color:inherit" href="/">Back to library</a></main></html>', {
      status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' }
    })
  }
}
