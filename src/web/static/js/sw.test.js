import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

test('the service worker controls app routes from the origin root', () => {
  const app = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
  assert.match(app, /\.register\('\/static\/sw\.js',\s*\{\s*scope:\s*'\/'/);
});

function serviceWorker({
  fetcher = async () => ({
    ok: true,
    clone() {
      return this;
    },
  }),
} = {}) {
  const listeners = new Map();
  const cached = new Map();
  const cacheKey = (request) => {
    if (typeof request === 'string') return request;
    const url = new URL(request.url);
    return `${url.pathname}${url.search}`;
  };
  const cache = {
    requests: [],
    async addAll(requests) {
      this.requests.push(...requests);
      for (const request of requests) cached.set(cacheKey(request), { cached: String(request) });
    },
    async match(request) {
      return cached.get(cacheKey(request));
    },
    async put(request, response) {
      cached.set(cacheKey(request), response);
    },
  };
  const deleted = [];
  const caches = {
    async open() {
      return cache;
    },
    async match(request) {
      return cache.match(request);
    },
    async keys() {
      return ['sudoku-static-v4', 'sudoku-shell-old'];
    },
    async delete(key) {
      deleted.push(key);
    },
  };
  const self = {
    location: { origin: 'https://sudoku.example' },
    clients: { async claim() {} },
    async skipWaiting() {
      self.skippedWaiting = true;
    },
    addEventListener(type, callback) {
      listeners.set(type, callback);
    },
  };
  runInNewContext(source, { self, caches, fetch: fetcher, URL, Promise });
  return {
    listeners,
    cache,
    cached,
    deleted,
    get skippedWaiting() {
      return self.skippedWaiting;
    },
  };
}

test('service worker precaches the offline shell and activates a completed update', async () => {
  const worker = serviceWorker();
  let installWait;
  worker.listeners.get('install')({ waitUntil: (promise) => (installWait = promise) });
  await installWait;
  for (const path of [
    '/',
    '/static/js/offline.js',
    '/static/js/accounts.js',
    '/static/js/account-sync.js',
    '/locales/de.json',
    '/locales/en.json',
    '/manifest.webmanifest?lang=de',
    '/manifest.webmanifest?lang=en',
    '/static/css/style.css',
  ])
    assert.ok(worker.cache.requests.includes(path), `missing cached asset ${path}`);
  assert.equal(worker.cached.has('/views/stats'), false);
  assert.match(source, /sudoku-shell-__BUILD_ID__/);
  assert.equal(worker.skippedWaiting, true);

  let activateWait;
  worker.listeners.get('activate')({ waitUntil: (promise) => (activateWait = promise) });
  await activateWait;
  assert.deepEqual(worker.deleted, ['sudoku-static-v4', 'sudoku-shell-old']);
});

test('online static requests refresh cached modules and offline requests use the cache', async () => {
  const freshResponse = {
    ok: true,
    body: 'current app code',
    clone() {
      return this;
    },
  };
  const onlineWorker = serviceWorker({ fetcher: async () => freshResponse });
  onlineWorker.cached.set('/static/js/app.js', { body: 'outdated app code' });
  let response;
  onlineWorker.listeners.get('fetch')({
    request: {
      url: 'https://sudoku.example/static/js/app.js',
      method: 'GET',
      mode: 'cors',
    },
    respondWith(promise) {
      response = promise;
    },
  });
  assert.equal(await response, freshResponse);
  assert.equal(onlineWorker.cached.get('/static/js/app.js').body, 'current app code');

  const offlineWorker = serviceWorker({
    fetcher: async () => {
      throw new Error('offline');
    },
  });
  const cached = { body: 'offline app code' };
  offlineWorker.cached.set('/static/js/app.js', cached);
  offlineWorker.listeners.get('fetch')({
    request: {
      url: 'https://sudoku.example/static/js/app.js',
      method: 'GET',
      mode: 'cors',
    },
    respondWith(promise) {
      response = promise;
    },
  });
  assert.equal(await response, cached);
});

test('offline reloads of valid app routes use the single cached shell', async () => {
  const worker = serviceWorker({
    fetcher: async () => {
      throw new Error('offline');
    },
  });
  worker.cached.set('/', { cached: '/' });
  for (const path of ['/stats', '/settings', '/views/game', '/views/stats', '/views/settings']) {
    let response;
    worker.listeners.get('fetch')({
      request: {
        url: `https://sudoku.example${path}`,
        method: 'GET',
        mode: 'navigate',
      },
      respondWith(promise) {
        response = promise;
      },
    });
    assert.deepEqual(await response, { cached: '/' }, `offline route ${path}`);
  }

  let interceptedUnknownPath = false;
  worker.listeners.get('fetch')({
    request: {
      url: 'https://sudoku.example/not-an-app-route',
      method: 'GET',
      mode: 'navigate',
    },
    respondWith() {
      interceptedUnknownPath = true;
    },
  });
  assert.equal(interceptedUnknownPath, false);
});

test('Sudoku API responses are never intercepted or cached', () => {
  const worker = serviceWorker();
  let intercepted = false;
  worker.listeners.get('fetch')({
    request: {
      url: 'https://sudoku.example/api/sudoku/batch?difficulty=easy&count=5',
      method: 'GET',
      mode: 'cors',
    },
    respondWith() {
      intercepted = true;
    },
  });
  assert.equal(intercepted, false);
  assert.equal(worker.cached.has('/api/sudoku/batch?difficulty=easy&count=5'), false);
});

test('cached locale files fall back offline after a fresh network check', async () => {
  let requests = 0;
  const worker = serviceWorker({
    fetcher: async () => {
      requests++;
      throw new Error('offline');
    },
  });
  worker.cached.set('/locales/en.json', { cached: 'English locale' });
  let response;
  worker.listeners.get('fetch')({
    request: {
      url: 'https://sudoku.example/locales/en.json',
      method: 'GET',
      mode: 'cors',
    },
    respondWith(promise) {
      response = promise;
    },
  });
  assert.deepEqual(await response, { cached: 'English locale' });
  assert.equal(requests, 1);
});

test('offline manifests default to English and retain explicit German variants', async () => {
  let offline = false;
  const german = {
    ok: true,
    headers: new Headers({ 'Content-Language': 'de' }),
    clone() {
      return this;
    },
  };
  const worker = serviceWorker({
    fetcher: async () => {
      if (offline) throw new Error('offline');
      return german;
    },
  });
  const english = { cached: 'English manifest' };
  worker.cached.set('/manifest.webmanifest?lang=en', english);

  function manifest(query) {
    let response;
    worker.listeners.get('fetch')({
      request: {
        url: `https://sudoku.example/manifest.webmanifest${query}`,
        method: 'GET',
        mode: 'cors',
      },
      respondWith(promise) {
        response = promise;
      },
    });
    return response;
  }

  assert.equal(await manifest(''), german);
  offline = true;
  assert.equal(await manifest(''), english);
  assert.equal(await manifest('?lang=fr-FR'), english);
  assert.equal(await manifest('?lang=en-GB'), english);
  assert.equal(await manifest('?lang=de-CH'), german);
});

test('legal page navigation bypasses the worker even with a stale cached page', () => {
  const worker = serviceWorker();
  for (const path of ['/imprint', '/privacy?lang=de']) {
    worker.cached.set(path, { body: 'old legal text' });
    worker.listeners.get('fetch')({
      request: {
        url: `https://sudoku.example${path}`,
        method: 'GET',
        mode: 'navigate',
      },
      respondWith() {
        assert.fail(`the service worker intercepted ${path}`);
      },
    });
  }
});
