const CACHE = 'sudoku-shell-__BUILD_ID__';
const APP_ROUTES = new Set([
  '/',
  '/stats',
  '/settings',
  '/views/game',
  '/views/stats',
  '/views/settings',
]);
const SHELL = [
  '/',
  '/manifest.webmanifest?lang=de',
  '/manifest.webmanifest?lang=en',
  '/locales/de.json',
  '/locales/en.json',
  '/static/css/style.css',
  '/static/js/app.js',
  '/static/js/game.js',
  '/static/js/i18n.js',
  '/static/js/id.js',
  '/static/js/navigation.js',
  '/static/js/storage.js',
  '/static/js/accounts.js',
  '/static/js/account-sync.js',
  '/static/js/timer.js',
  '/static/js/offline.js',
  '/static/vendor/htmx.min.js',
  '/static/icons/icon.svg',
  '/static/icons/apple-touch-icon.png?v=2',
  '/static/icons/icon-192.png?v=2',
  '/static/icons/icon-512.png?v=2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                (key.startsWith('sudoku-shell-') || key.startsWith('sudoku-static-')) &&
                key !== CACHE,
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET') return;

  // Puzzle responses are deliberately network-only. IndexedDB is their offline source.
  if (url.pathname.startsWith('/api/')) return;

  if (url.pathname.startsWith('/static/')) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        try {
          const response = await fetch(request, { cache: 'no-cache' });
          if (response.ok) await cache.put(request, response.clone());
          return response;
        } catch {
          const cached = await cache.match(request);
          if (cached) return cached;
          throw new Error('Offline static resource unavailable');
        }
      }),
    );
    return;
  }

  if (request.mode === 'navigate') {
    if (!APP_ROUTES.has(url.pathname)) return;
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        try {
          const response = await fetch(request, { cache: 'no-cache' });
          if (response.ok) await cache.put(request, response.clone());
          return response;
        } catch {
          return (
            (await cache.match(request)) ||
            (await cache.match('/')) ||
            new Response('', { status: 503, statusText: 'Offline app shell unavailable' })
          );
        }
      }),
    );
    return;
  }

  if (url.pathname.startsWith('/locales/') || url.pathname === '/manifest.webmanifest') {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const isLocale = url.pathname.startsWith('/locales/');
        const language = (url.searchParams.get('lang') || '')
          .trim()
          .toLowerCase()
          .split(/[-_]/, 1)[0];
        const cacheKey = isLocale
          ? url.pathname
          : `/manifest.webmanifest?lang=${language === 'de' ? 'de' : 'en'}`;
        try {
          const response = await fetch(request, { cache: 'no-cache' });
          if (response.ok) {
            const responseKey = isLocale
              ? cacheKey
              : `/manifest.webmanifest?lang=${response.headers.get('Content-Language') === 'de' ? 'de' : 'en'}`;
            await cache.put(responseKey, response.clone());
          }
          return response;
        } catch {
          const cached = await cache.match(cacheKey);
          if (cached) return cached;
          return new Response('', { status: 503, statusText: 'Offline resource unavailable' });
        }
      }),
    );
  }
});
