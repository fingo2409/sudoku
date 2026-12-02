import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquirePuzzleForNewGame,
  commitReservation,
  fetchOnlinePuzzle,
  getPuzzleCounts,
  offlineShellReady,
  openPuzzleDatabase,
  puzzleFingerprint,
  refillPuzzleStock,
  releaseExpiredReservations,
  releaseReservation,
  reservePuzzle,
  RESERVATION_TIMEOUT,
  savePuzzles,
  validPuzzle,
} from './offline.js';

class FakeRequest {
  result;
  error;
  onsuccess;
  onerror;
}

class FakeTransaction {
  pending = 0;
  oncomplete;
  onerror;
  onabort;

  constructor(database) {
    this.database = database;
  }

  objectStore(name) {
    const values = this.database.stores.get(name);
    const schema = this.database.schemas.get(name);
    return {
      indexNames: { contains: (index) => schema.indexes.has(index) },
      createIndex(index, keyPath, options) {
        schema.indexes.set(index, { keyPath, ...options });
      },
      getAll: () => this.request(() => [...values.values()]),
      get: (key) => this.request(() => values.get(key)),
      put: (value) =>
        this.request(() => {
          values.set(value.fingerprint || value.key, structuredClone(value));
          return value.fingerprint || value.key;
        }),
      add: (value) =>
        this.request(() => {
          const key = value.fingerprint || value.key;
          if (values.has(key)) throw new Error('duplicate key');
          values.set(key, structuredClone(value));
          return key;
        }),
      delete: (key) => this.request(() => values.delete(key)),
    };
  }

  request(callback) {
    const request = new FakeRequest();
    this.pending++;
    setTimeout(() => {
      try {
        request.result = callback();
        request.onsuccess?.();
      } catch (error) {
        request.error = error;
        request.onerror?.();
      }
      this.pending--;
      if (this.pending === 0)
        setTimeout(() => {
          if (this.pending === 0) this.oncomplete?.();
        }, 0);
    }, 0);
    return request;
  }
}

class FakeDatabase {
  stores = new Map();
  schemas = new Map();
  objectStoreNames = { contains: (name) => this.stores.has(name) };

  createObjectStore(name, options = {}) {
    this.stores.set(name, new Map());
    this.schemas.set(name, { ...options, indexes: new Map() });
    const schema = this.schemas.get(name);
    return {
      indexNames: { contains: (index) => schema.indexes.has(index) },
      createIndex(index, keyPath, indexOptions) {
        schema.indexes.set(index, { keyPath, ...indexOptions });
      },
    };
  }

  transaction() {
    return new FakeTransaction(this);
  }
}

function fakeFactory() {
  return {
    open() {
      const request = new FakeRequest();
      setTimeout(() => {
        request.result = new FakeDatabase();
        request.transaction = new FakeTransaction(request.result);
        request.onupgradeneeded?.();
        request.onsuccess?.();
      }, 0);
      return request;
    },
  };
}

const solution =
  '534678912672195348198342567859761423426853791713924856961537284287419635345286179';
const record = (missingIndex = 0) => ({
  puzzle: `${solution.slice(0, missingIndex)}.${solution.slice(missingIndex + 1)}`,
  solution,
  difficulty: 'easy',
  createdAt: 1,
});

test('IndexedDB schema, validation, duplicates, reservations and history', async () => {
  const database = await openPuzzleDatabase(fakeFactory());
  assert.equal(database.objectStoreNames.contains('puzzles'), true);
  assert.equal(database.objectStoreNames.contains('history'), true);
  assert.equal(database.objectStoreNames.contains('metadata'), true);
  assert.equal(database.schemas.get('puzzles').keyPath, 'fingerprint');
  assert.equal(database.schemas.get('history').keyPath, 'fingerprint');
  assert.equal(database.schemas.get('metadata').keyPath, 'key');
  assert.equal(database.schemas.get('puzzles').indexes.has('difficulty'), true);

  const first = record(0);
  assert.equal(validPuzzle(first), true);
  assert.equal(puzzleFingerprint(first.puzzle), `0${solution.slice(1)}`);
  assert.equal(validPuzzle({ ...first, solution: '1'.repeat(81) }), false);
  assert.equal(await savePuzzles([first, first], database), 1);
  assert.deepEqual(await getPuzzleCounts(database), {
    easy: 1,
    medium: 0,
    hard: 0,
    expert: 0,
  });

  const reserved = await reservePuzzle('easy', 'tab-reservation-a', database, 10);
  assert.equal(reserved.reservationId, 'tab-reservation-a');
  assert.equal(await reservePuzzle('easy', 'tab-reservation-b', database, 11), null);
  assert.equal(await commitReservation('tab-reservation-a', database, 20), true);
  assert.equal(await savePuzzles([first], database), 0, 'used puzzles should not be offered again');
  assert.deepEqual(await getPuzzleCounts(database), {
    easy: 0,
    medium: 0,
    hard: 0,
    expert: 0,
  });

  const second = record(1);
  assert.equal(await savePuzzles([second], database), 1);
  await reservePuzzle('easy', 'interrupted-start', database, 30);
  await releaseReservation('interrupted-start', database);
  assert.equal(
    (await reservePuzzle('easy', 'retry-start', database, 31)).reservationId,
    'retry-start',
  );
  await releaseReservation('retry-start', database);
  await reservePuzzle('easy', 'expired-start', database, 40);
  await releaseExpiredReservations(database, RESERVATION_TIMEOUT + 41);

  database.stores.get('puzzles').set('damaged', { fingerprint: 'damaged', puzzle: 'bad' });
  const counts = await getPuzzleCounts(database);
  assert.equal(counts.easy, 1);
  assert.equal(database.stores.get('puzzles').has('damaged'), false);

  let generated = 2;
  const result = await refillPuzzleStock({
    database,
    fetcher: async (path) => {
      if (path === '/healthz') return { ok: true };
      const url = new URL(path, 'https://sudoku.example');
      const difficulty = url.searchParams.get('difficulty');
      const count = Number(url.searchParams.get('count'));
      assert.ok(count > 0 && count <= 5);
      return {
        ok: true,
        async json() {
          return {
            puzzles: Array.from({ length: count }, () => {
              const index = generated++;
              const puzzle = [...solution];
              const first = index % 81;
              puzzle[first] = '0';
              puzzle[(first + 1 + Math.floor(index / 81)) % 81] = '0';
              return { ...record(first), puzzle: puzzle.join(''), difficulty };
            }),
          };
        },
      };
    },
    wait: async () => {},
  });
  assert.equal(result.status, 'updated');
  assert.deepEqual(await getPuzzleCounts(database), {
    easy: 20,
    medium: 20,
    hard: 20,
    expert: 20,
  });
  assert.equal(await savePuzzles([record(12)], database), 0, 'full stocks must stay capped');

  let unnecessaryBatches = 0;
  const full = await refillPuzzleStock({
    database,
    force: true,
    forceProbe: true,
    fetcher: async (path) => {
      if (path === '/healthz') return { ok: true };
      unnecessaryBatches++;
      throw new Error('a full stock must not request more puzzles');
    },
  });
  assert.equal(full.status, 'full');
  assert.equal(unnecessaryBatches, 0);

  for (let index = 0; index < 15; index++) {
    const reservedPuzzle = await reservePuzzle('easy', `consume-${index}`, database);
    assert.ok(reservedPuzzle);
    await commitReservation(`consume-${index}`, database);
  }
  assert.equal((await getPuzzleCounts(database)).easy, 5);
  const topUp = await refillPuzzleStock({
    database,
    force: true,
    forceProbe: true,
    fetcher: async (path) => {
      if (path === '/healthz') return { ok: true };
      const url = new URL(path, 'https://sudoku.example');
      const difficulty = url.searchParams.get('difficulty');
      const count = Number(url.searchParams.get('count'));
      assert.equal(difficulty, 'easy');
      return {
        ok: true,
        async json() {
          return {
            puzzles: Array.from({ length: count }, () => {
              const index = generated++;
              const puzzle = [...solution];
              const first = (index * 3) % 81;
              puzzle[first] = '0';
              puzzle[(first + 20) % 81] = '0';
              return { ...record(first), puzzle: puzzle.join(''), difficulty };
            }),
          };
        },
      };
    },
    wait: async () => {},
  });
  assert.equal(topUp.status, 'updated');
  assert.equal(topUp.counts.easy, 20);

  const nineteenth = await reservePuzzle('easy', 'consume-19th', database);
  assert.ok(nineteenth);
  await commitReservation('consume-19th', database);
  let requestedCount = 0;
  const onePuzzleRefill = await refillPuzzleStock({
    database,
    force: true,
    forceProbe: true,
    fetcher: async (path) => {
      if (path === '/healthz') return { ok: true };
      const url = new URL(path, 'https://sudoku.example');
      requestedCount += Number(url.searchParams.get('count'));
      const index = generated++;
      const puzzle = [...solution];
      const first = (index * 3) % 81;
      puzzle[first] = '0';
      puzzle[(first + 20) % 81] = '0';
      return {
        ok: true,
        json: async () => ({
          puzzles: [{ ...record(first), puzzle: puzzle.join(''), difficulty: 'easy' }],
        }),
      };
    },
  });
  assert.equal(onePuzzleRefill.status, 'updated');
  assert.equal(requestedCount, 1);
  assert.equal(onePuzzleRefill.counts.easy, 20);
});

test('offline readiness requires a controlling worker and the full cached shell', async () => {
  const required = [
    '/',
    '/manifest.webmanifest?lang=de',
    '/manifest.webmanifest?lang=en',
    '/static/css/style.css',
    '/static/vendor/htmx.min.js',
    '/static/js/app.js',
    '/static/js/game.js',
    '/static/js/i18n.js',
    '/static/js/id.js',
    '/static/js/navigation.js',
    '/static/js/storage.js',
    '/static/js/timer.js',
    '/static/js/offline.js',
    '/locales/de.json',
    '/locales/en.json',
    '/static/icons/icon.svg',
    '/static/icons/apple-touch-icon.png?v=2',
    '/static/icons/icon-192.png?v=2',
    '/static/icons/icon-512.png?v=2',
  ];
  const cacheStorage = { match: async (path) => (required.includes(path) ? {} : undefined) };
  assert.equal(await offlineShellReady(cacheStorage, true), true);
  assert.equal(await offlineShellReady(cacheStorage, false), false);
  assert.equal(
    await offlineShellReady({ match: async (path) => (path === '/' ? {} : undefined) }, true),
    false,
  );
});

test('new game requests the server first and falls back only for network failures', async () => {
  const onlineRecord = record(2);
  let offlineReservations = 0;
  const online = await acquirePuzzleForNewGame({
    difficulty: 'easy',
    fetchOnline: async () => onlineRecord,
    reserveOffline: async () => {
      offlineReservations++;
      return { record: record(3) };
    },
  });
  assert.equal(online.source, 'online');
  assert.equal(offlineReservations, 0);

  const offline = await acquirePuzzleForNewGame({
    difficulty: 'easy',
    fetchOnline: async () => {
      throw Object.assign(new Error('offline'), { kind: 'network' });
    },
    reserveOffline: async (difficulty) => {
      assert.equal(difficulty, 'easy');
      offlineReservations++;
      return { record: record(4), reservationId: 'offline-a' };
    },
  });
  assert.equal(offline.source, 'offline');
  assert.equal(offlineReservations, 1);

  await assert.rejects(
    acquirePuzzleForNewGame({
      difficulty: 'easy',
      fetchOnline: async () => {
        throw Object.assign(new Error('server error'), { kind: 'http', status: 500 });
      },
      reserveOffline: async () => {
        offlineReservations++;
      },
    }),
    { kind: 'http', status: 500 },
  );
  assert.equal(offlineReservations, 1);
});

test('online puzzle requests bypass caches and distinguish HTTP errors', async () => {
  let requestOptions;
  const online = await fetchOnlinePuzzle('easy', async (_url, options) => {
    requestOptions = options;
    return { ok: true, json: async () => record(5) };
  });
  assert.equal(online.difficulty, 'easy');
  assert.equal(requestOptions.cache, 'no-store');

  await assert.rejects(
    fetchOnlinePuzzle('easy', async () => ({ ok: false, status: 503 })),
    { kind: 'http', status: 503 },
  );
});
