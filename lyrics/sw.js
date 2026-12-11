// Service worker for the lyrics screen. It only keeps the page itself (page, script, manifest, icon) available
// offline so the installed app opens instantly; Spotify and LRCLIB requests always go to the network.
const CACHE = 'lyrics-shell-v4';
const SHELL = ['/lyrics/', '/lyrics/lyrical.js?v=3', '/lyrics/manifest.webmanifest', '/lyrics/icon-192.png'];
// On weak Wi-Fi, wait this long for the network before opening the copy saved last time.
const NETWORK_WAIT_MS = 4000;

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
  // Never keep the Spotify sign-in return (it carries a one-time code in the address).
  const keep = !['code', 'error', 'state'].some((k) => url.searchParams.has(k));
  // Network first, so updates pushed to the site appear straight away; the saved copy if the network fails
  // or is slower than NETWORK_WAIT_MS (the network answer still refreshes the saved copy when it arrives).
  const network = fetch(event.request).then((res) => {
    if (res.ok && keep) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(event.request, copy));
    }
    return res;
  });
  const saved = () => caches.match(event.request, { ignoreSearch: !keep || url.pathname === '/lyrics/' });
  const slow = new Promise((resolve) => setTimeout(resolve, NETWORK_WAIT_MS)).then(saved);
  event.respondWith(
    Promise.race([network.catch(saved), slow.then((hit) => hit || network)])
      .then((res) => res || network)
  );
  event.waitUntil(network.catch(() => {}));
});
