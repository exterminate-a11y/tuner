// Offline support: precache the app's own files, serve them cache-first.
// Bump CACHE when any precached file changes so clients pick up the new
// version, then run: node tools/precache-hashes.mjs (test/static.test.mjs checks).
const CACHE = 'tuner-v10';
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './pitch.js',
  './config.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-192.png',
  './icons/maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // cache: 'reload' skips the browser's HTTP cache, so an update fetches
      // fresh copies of the files instead of stale HTTP-cached ones.
      .then((cache) => cache.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        // Other apps on the same origin (e.g. other GitHub Pages projects of
        // the account) have their own caches: delete only this app's old ones.
        Promise.all(keys.filter((k) => /^tuner-v\d+$/.test(k) && k !== CACHE).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') {
        const page = await cache.match('./index.html');
        if (page) return page;
      }
      return fetch(req);
    }),
  );
});
