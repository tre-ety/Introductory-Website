// Service worker for the lyrics screen. It only keeps the page itself available offline so the
// installed app opens instantly; Spotify and LRCLIB requests always go to the network.
const CACHE = 'lyrics-shell-v1';
const SHELL = ['/lyrics/', '/lyrics/manifest.webmanifest', '/lyrics/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !url.pathname.startsWith('/lyrics/')) return;
  // Network first, so updates pushed to the site appear straight away; fall back to the cached copy.
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok && url.search === '') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
