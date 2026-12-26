const version = 'learn-1798255415282'
const shell = ["/","/_payload.json","/site.webmanifest","/favicon.svg","/book-180.png","/book-192.png","/book-512.png","/_nuxt/66HIymaM.js","/_nuxt/ArchitectureBrowser.y5Cq7c0l.css","/_nuxt/B6i6ZDdl.js","/_nuxt/BD2CEL9j.js","/_nuxt/BDNMzG2s.js","/_nuxt/BFJU6zKo.js","/_nuxt/BGrKhZgP.js","/_nuxt/BOypkjtH.js","/_nuxt/BTyAm3Tw.js","/_nuxt/BW3xJdEx.js","/_nuxt/B_raMRQZ.js","/_nuxt/BielopR5.js","/_nuxt/BjAsGICv.js","/_nuxt/BnXZFAIJ.js","/_nuxt/BoanD9cv.js","/_nuxt/C0s6fUvs.js","/_nuxt/C5HnCIX0.js","/_nuxt/C5h-LHLm.js","/_nuxt/CBE7cGkg.js","/_nuxt/CQ94H8Z7.js","/_nuxt/C_JRWUFf.js","/_nuxt/CapacityLab.y686CWO3.css","/_nuxt/CodeWrapper.DAx-lPTf.css","/_nuxt/Csq33hme.js","/_nuxt/D1WFkEaV.js","/_nuxt/D1ypze7_.js","/_nuxt/D4eS0sKT.js","/_nuxt/D88bscbb.js","/_nuxt/DDIPLBhj.js","/_nuxt/DDIYNr2_.js","/_nuxt/DK-2gi3d.js","/_nuxt/DVN5x8lq.js","/_nuxt/DXDbrcn4.js","/_nuxt/DYhuQyz1.js","/_nuxt/Dl07uGq1.js","/_nuxt/DuDmQ-oZ.js","/_nuxt/Fira_Code-normal-400-cyrillic-ext.DhYMMuQd.woff2","/_nuxt/Fira_Code-normal-400-cyrillic.Y3u8pIsh.woff2","/_nuxt/Fira_Code-normal-400-greek-ext.wWus70Ix.woff2","/_nuxt/Fira_Code-normal-400-greek.B2SviObF.woff2","/_nuxt/Fira_Code-normal-400-latin-ext.Dvfvaomy.woff2","/_nuxt/Fira_Code-normal-400-latin.CHoedHDv.woff2","/_nuxt/Fira_Code-normal-400-symbols2.CE6EOz_n.woff2","/_nuxt/GCCO_oVc.js","/_nuxt/ProsePre.D5orA6B_.css","/_nuxt/RequestFlow.Scx2Tm8W.css","/_nuxt/Source_Serif_4-normal-400-cyrillic-ext.DHTKMUil.woff2","/_nuxt/Source_Serif_4-normal-400-cyrillic.B1g8a0vD.woff2","/_nuxt/Source_Serif_4-normal-400-greek.BpXpdlRW.woff2","/_nuxt/Source_Serif_4-normal-400-latin-ext.BVZ5su8S.woff2","/_nuxt/Source_Serif_4-normal-400-latin.DMe4EKeb.woff2","/_nuxt/Source_Serif_4-normal-400-vietnamese.BsaNuasd.woff2","/_nuxt/YR_vskRo.js","/_nuxt/ZXEjkgdN.js","/_nuxt/_...9XMuEkaE.css","/_nuxt/c-1NvyYP.js","/_nuxt/entry.fhctd5O1.css","/_nuxt/gJICOVjA.js","/_nuxt/hePW80VL.js","/_nuxt/mD61-Fnd.js","/_nuxt/qH9CTAgn.js","/_nuxt/sqlite3-opfs-async-proxy.D_xnb1D8.js","/_nuxt/sqlite3-worker1-DzycTnIy.js","/_nuxt/sqlite3.BVKGSWc-.wasm","/_nuxt/u0at_Xri.js","/_nuxt/uTb9YjjN.js","/_nuxt/vux2BuF8.js","/_nuxt/builds/latest.json","/_nuxt/builds/meta/c557a28b-f2e1-4d8c-a21c-50a42a94527e.json"]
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
