const CACHE_NAME = 'vidyut-shell-v2';
const SHELL_URLS = [
  '/',
  '/app',
  '/index.html',
  '/manifest.json',
  '/vidyut-os-mark.svg',
  '/campusverify-mark.svg',
  '/favicon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS).catch(() => {}))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

function isStaticShellAsset(pathname) {
  return (
    pathname.startsWith('/assets/')
    || pathname.startsWith('/models/')
    || pathname === '/manifest.json'
    || /\.(?:js|mjs|css|svg|png|jpg|jpeg|webp|woff2?|wasm|onnx|data|task)$/i.test(pathname)
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  if (url.pathname === '/sw.js') return;

  if (request.mode === 'navigate') {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const liveResponse = await fetch('/index.html', { cache: 'no-cache' });
          if (liveResponse && liveResponse.ok) {
            cache.put('/index.html', liveResponse.clone()).catch(() => {});
            return liveResponse;
          }
        } catch {
          // Network unreachable — fall back to cached app shell below.
        }
        const cachedShell = (await cache.match('/index.html')) || (await cache.match('/'));
        if (cachedShell) return cachedShell;
        return new Response('Offline — Vidyut OS shell not cached yet.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain' },
        });
      }),
    );
    return;
  }

  if (isStaticShellAsset(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        const networkFetch = fetch(request)
          .then((response) => {
            if (response && response.ok) {
              cache.put(request, response.clone()).catch(() => {});
            }
            return response;
          })
          .catch(() => null);
        if (cached) {
          return cached;
        }
        const live = await networkFetch;
        if (live) return live;
        return new Response('', { status: 504 });
      }),
    );
  }
});
