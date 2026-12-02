import { DIFFICULTIES } from './storage.js';

export const DATABASE_NAME = 'sudoku.offline';
export const DATABASE_VERSION = 1;
export const PUZZLE_TARGET = 20;
export const PUZZLE_REFILL_THRESHOLD = 10;
export const PUZZLE_HISTORY_LIMIT = 500;
const PUZZLE_STORE = 'puzzles';
const HISTORY_STORE = 'history';
const METADATA_STORE = 'metadata';
export const RESERVATION_TIMEOUT = 60 * 60 * 1000;
const BACKEND_PROBE_INTERVAL = 10_000;
const BACKEND_REQUEST_TIMEOUT = 12_000;
let databasePromise;
let refillPromise;
let lastBackendProbeAt = 0;
let lastBackendReachable = null;

export class PuzzleRequestError extends Error {
  constructor(kind, message, status = 0, cause) {
    super(message, { cause });
    this.name = 'PuzzleRequestError';
    this.kind = kind;
    this.status = status;
  }
}

export function noteBackendReachability(reachable, now = Date.now()) {
  lastBackendProbeAt = now;
  lastBackendReachable = reachable;
}

function fetchWithTimeout(fetcher, url, options = {}) {
  const controller = typeof AbortController === 'undefined' ? null : new AbortController();
  const request = fetcher(url, {
    ...options,
    ...(controller ? { signal: controller.signal } : {}),
  });
  let timeoutHandle;
  const timeout = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      controller?.abort();
      reject(new Error('Backend request timed out'));
    }, BACKEND_REQUEST_TIMEOUT);
  });
  return Promise.race([request, timeout]).finally(() => clearTimeout(timeoutHandle));
}

export async function fetchOnlinePuzzle(difficulty, fetcher = globalThis.fetch, timeoutMs = 8000) {
  if (!DIFFICULTIES.includes(difficulty))
    throw new PuzzleRequestError('invalid', 'Unsupported puzzle difficulty');

  const controller = typeof AbortController === 'undefined' ? null : new AbortController();
  let timeoutHandle;
  const timeout = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      controller?.abort();
      noteBackendReachability(false);
      reject(new PuzzleRequestError('network', 'Puzzle request timed out'));
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([
      (async () => {
        const result = await fetcher(`/api/sudoku?difficulty=${encodeURIComponent(difficulty)}`, {
          cache: 'no-store',
          ...(controller ? { signal: controller.signal } : {}),
        });
        noteBackendReachability(true);
        if (!result.ok)
          throw new PuzzleRequestError('http', 'Puzzle server returned an error', result.status);
        let puzzle;
        try {
          puzzle = await result.json();
        } catch (error) {
          throw new PuzzleRequestError('invalid', 'Puzzle server returned invalid JSON', 0, error);
        }
        if (
          puzzle?.difficulty !== difficulty ||
          !validPuzzle({ ...puzzle, createdAt: puzzle.createdAt || Date.now() })
        )
          throw new PuzzleRequestError('invalid', 'Puzzle server returned an invalid puzzle');
        return puzzle;
      })(),
      timeout,
    ]);
    return response;
  } catch (error) {
    if (error instanceof PuzzleRequestError) throw error;
    noteBackendReachability(false);
    throw new PuzzleRequestError('network', 'Puzzle server could not be reached', 0, error);
  } finally {
    clearTimeout(timeoutHandle);
  }
}

export async function acquirePuzzleForNewGame({ difficulty, fetchOnline, reserveOffline }) {
  try {
    return { source: 'online', record: await fetchOnline(difficulty) };
  } catch (error) {
    if (error?.kind !== 'network') throw error;
    const reservation = await reserveOffline(difficulty);
    return reservation ? { source: 'offline', ...reservation } : { source: 'empty', error };
  }
}

export function puzzleFingerprint(puzzle) {
  return typeof puzzle === 'string' ? puzzle.replace(/[.]/g, '0') : '';
}

export function validPuzzle(record) {
  if (
    !record ||
    !DIFFICULTIES.includes(record.difficulty) ||
    typeof record.puzzle !== 'string' ||
    typeof record.solution !== 'string' ||
    !Number.isFinite(record.createdAt)
  )
    return false;
  const puzzle = puzzleFingerprint(record.puzzle);
  const solution = record.solution;
  if (
    (record.fingerprint !== undefined && record.fingerprint !== puzzle) ||
    (record.id !== undefined && record.id !== puzzle) ||
    (record.state !== undefined && !['available', 'reserved'].includes(record.state)) ||
    (record.state === 'reserved' &&
      (typeof record.reservationId !== 'string' || !Number.isFinite(record.reservedAt)))
  )
    return false;
  if (!/^[0-9]{81}$/.test(puzzle) || !/^[1-9]{81}$/.test(solution)) return false;
  for (let index = 0; index < 81; index++)
    if (puzzle[index] !== '0' && puzzle[index] !== solution[index]) return false;
  return validCompleteBoard(solution);
}

function validCompleteBoard(board) {
  const validUnit = (digits) => new Set(digits).size === 9;
  for (let index = 0; index < 9; index++) {
    if (!validUnit(Array.from({ length: 9 }, (_, col) => board[index * 9 + col]))) return false;
    if (!validUnit(Array.from({ length: 9 }, (_, row) => board[row * 9 + index]))) return false;
  }
  for (let boxRow = 0; boxRow < 3; boxRow++)
    for (let boxCol = 0; boxCol < 3; boxCol++) {
      const digits = [];
      for (let row = 0; row < 3; row++)
        for (let col = 0; col < 3; col++)
          digits.push(board[(boxRow * 3 + row) * 9 + boxCol * 3 + col]);
      if (!validUnit(digits)) return false;
    }
  return true;
}

export function openPuzzleDatabase(factory = globalThis.indexedDB) {
  if (!factory) return Promise.reject(new Error('IndexedDB unavailable'));
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = factory.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      let puzzles;
      if (!database.objectStoreNames.contains(PUZZLE_STORE))
        puzzles = database.createObjectStore(PUZZLE_STORE, { keyPath: 'fingerprint' });
      else puzzles = request.transaction.objectStore(PUZZLE_STORE);
      if (!puzzles.indexNames.contains('difficulty'))
        puzzles.createIndex('difficulty', 'difficulty', { unique: false });
      if (!puzzles.indexNames.contains('createdAt'))
        puzzles.createIndex('createdAt', 'createdAt', { unique: false });
      if (!database.objectStoreNames.contains(HISTORY_STORE))
        database.createObjectStore(HISTORY_STORE, { keyPath: 'fingerprint' });
      if (!database.objectStoreNames.contains(METADATA_STORE))
        database.createObjectStore(METADATA_STORE, { keyPath: 'key' });
      request.transaction.objectStore(METADATA_STORE).put({ key: 'schemaVersion', value: 1 });
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
    request.onblocked = () => reject(new Error('IndexedDB upgrade blocked'));
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error || new Error('IndexedDB transaction aborted'));
    transaction.onerror = () =>
      reject(transaction.error || new Error('IndexedDB transaction failed'));
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

export async function savePuzzles(items, database) {
  const db = database || (await openPuzzleDatabase());
  const transaction = db.transaction([PUZZLE_STORE, HISTORY_STORE], 'readwrite');
  const puzzles = transaction.objectStore(PUZZLE_STORE);
  const history = transaction.objectStore(HISTORY_STORE);
  const [existingPuzzles, used] = await Promise.all([
    requestResult(puzzles.getAll()),
    requestResult(history.getAll()),
  ]);
  const known = new Set([...existingPuzzles, ...used].map((item) => item.fingerprint));
  const availableCounts = Object.fromEntries(DIFFICULTIES.map((difficulty) => [difficulty, 0]));
  for (const existing of existingPuzzles)
    if (validPuzzle(existing) && existing.state === 'available')
      availableCounts[existing.difficulty]++;
  let saved = 0;
  for (const item of items) {
    const fingerprint = puzzleFingerprint(item?.puzzle);
    if (
      !fingerprint ||
      known.has(fingerprint) ||
      availableCounts[item?.difficulty] >= PUZZLE_TARGET ||
      !validPuzzle({ ...item, createdAt: item.createdAt || Date.now() })
    )
      continue;
    puzzles.add({
      ...item,
      id: fingerprint,
      fingerprint,
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      state: 'available',
    });
    known.add(fingerprint);
    availableCounts[item.difficulty]++;
    saved++;
  }
  await transactionDone(transaction);
  return saved;
}

export async function getPuzzleCounts(database) {
  const db = database || (await openPuzzleDatabase());
  const transaction = db.transaction(PUZZLE_STORE, 'readwrite');
  const store = transaction.objectStore(PUZZLE_STORE);
  const records = await requestResult(store.getAll());
  const counts = Object.fromEntries(DIFFICULTIES.map((difficulty) => [difficulty, 0]));
  for (const item of records) {
    if (!validPuzzle(item)) store.delete(item.fingerprint);
    else if (item.state === 'available') counts[item.difficulty]++;
  }
  await transactionDone(transaction);
  return counts;
}

export async function reservePuzzle(difficulty, reservationId, database, now = Date.now()) {
  if (!DIFFICULTIES.includes(difficulty)) throw new Error('Unknown difficulty');
  const db = database || (await openPuzzleDatabase());
  const transaction = db.transaction([PUZZLE_STORE, HISTORY_STORE], 'readwrite');
  const puzzleStore = transaction.objectStore(PUZZLE_STORE);
  const historyStore = transaction.objectStore(HISTORY_STORE);
  const [records, used] = await Promise.all([
    requestResult(puzzleStore.getAll()),
    requestResult(historyStore.getAll()),
  ]);
  const fingerprintsInHistory = new Set(used.map((item) => item.fingerprint));
  const candidates = [];
  for (const item of records) {
    if (!validPuzzle(item) || fingerprintsInHistory.has(item.fingerprint)) {
      puzzleStore.delete(item.fingerprint);
      continue;
    }
    if (item.difficulty === difficulty && item.state === 'available') candidates.push(item);
  }
  candidates.sort((first, second) => first.createdAt - second.createdAt);
  const selected = candidates[0];
  if (selected) {
    selected.state = 'reserved';
    selected.reservationId = reservationId;
    selected.reservedAt = now;
    puzzleStore.put(selected);
  }
  await transactionDone(transaction);
  return selected || null;
}

export async function releaseReservation(reservationId, database) {
  const db = database || (await openPuzzleDatabase());
  const transaction = db.transaction(PUZZLE_STORE, 'readwrite');
  const store = transaction.objectStore(PUZZLE_STORE);
  const records = await requestResult(store.getAll());
  for (const item of records)
    if (item.state === 'reserved' && item.reservationId === reservationId) {
      item.state = 'available';
      delete item.reservationId;
      delete item.reservedAt;
      store.put(item);
    }
  await transactionDone(transaction);
}

export async function commitReservation(reservationId, database, now = Date.now()) {
  const db = database || (await openPuzzleDatabase());
  const transaction = db.transaction([PUZZLE_STORE, HISTORY_STORE], 'readwrite');
  const puzzles = transaction.objectStore(PUZZLE_STORE);
  const history = transaction.objectStore(HISTORY_STORE);
  const [records, used] = await Promise.all([
    requestResult(puzzles.getAll()),
    requestResult(history.getAll()),
  ]);
  const selected = records.find(
    (item) => item.state === 'reserved' && item.reservationId === reservationId,
  );
  if (selected) {
    puzzles.delete(selected.fingerprint);
    history.put({ fingerprint: selected.fingerprint, usedAt: now });
  }
  const nextHistory = selected
    ? [
        ...used.filter((item) => item.fingerprint !== selected.fingerprint),
        { fingerprint: selected.fingerprint, usedAt: now },
      ]
    : used;
  nextHistory.sort((first, second) => second.usedAt - first.usedAt);
  for (const item of nextHistory.slice(PUZZLE_HISTORY_LIMIT)) history.delete(item.fingerprint);
  await transactionDone(transaction);
  return !!selected;
}

export async function markPuzzleUsed(puzzle, database, now = Date.now()) {
  const fingerprint = puzzleFingerprint(puzzle);
  if (!fingerprint) return;
  const db = database || (await openPuzzleDatabase());
  const transaction = db.transaction([PUZZLE_STORE, HISTORY_STORE], 'readwrite');
  const puzzles = transaction.objectStore(PUZZLE_STORE);
  const history = transaction.objectStore(HISTORY_STORE);
  puzzles.delete(fingerprint);
  const used = await requestResult(history.getAll());
  history.put({ fingerprint, usedAt: now });
  used
    .filter((item) => item.fingerprint !== fingerprint)
    .sort((first, second) => second.usedAt - first.usedAt)
    .slice(Math.max(0, PUZZLE_HISTORY_LIMIT - 1))
    .forEach((item) => history.delete(item.fingerprint));
  await transactionDone(transaction);
}

export async function releaseExpiredReservations(database, now = Date.now(), preserveIds = []) {
  const db = database || (await openPuzzleDatabase());
  const preserve = new Set(preserveIds);
  const transaction = db.transaction(PUZZLE_STORE, 'readwrite');
  const store = transaction.objectStore(PUZZLE_STORE);
  const records = await requestResult(store.getAll());
  for (const item of records)
    if (
      item.state === 'reserved' &&
      !preserve.has(item.reservationId) &&
      now - item.reservedAt > RESERVATION_TIMEOUT
    ) {
      item.state = 'available';
      delete item.reservationId;
      delete item.reservedAt;
      store.put(item);
    }
  await transactionDone(transaction);
}

export async function getMetadata(key, database) {
  const db = database || (await openPuzzleDatabase());
  const transaction = db.transaction(METADATA_STORE, 'readonly');
  const result = await requestResult(transaction.objectStore(METADATA_STORE).get(key));
  await transactionDone(transaction);
  return result?.value;
}

export async function setMetadata(key, value, database) {
  const db = database || (await openPuzzleDatabase());
  const transaction = db.transaction(METADATA_STORE, 'readwrite');
  transaction.objectStore(METADATA_STORE).put({ key, value });
  await transactionDone(transaction);
}

export async function offlineShellReady(
  cacheStorage = globalThis.caches,
  serviceWorkerControlsPage = Boolean(globalThis.navigator?.serviceWorker?.controller),
) {
  if (!cacheStorage || !serviceWorkerControlsPage) return false;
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
  try {
    for (const path of required) if (!(await cacheStorage.match(path))) return false;
    return true;
  } catch {
    return false;
  }
}

export async function refillPuzzleStock({
  database,
  fetcher = globalThis.fetch,
  force = false,
  forceProbe = false,
  onProgress = () => {},
  wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
} = {}) {
  if (refillPromise) {
    const currentPromise = refillPromise;
    const current = await currentPromise;
    if (!force) return current;
    if (refillPromise && refillPromise !== currentPromise) return refillPromise;
  }
  let currentPromise;
  currentPromise = refillPuzzleStockOnce({
    database,
    fetcher,
    force,
    forceProbe,
    onProgress,
    wait,
  }).finally(() => {
    if (refillPromise === currentPromise) refillPromise = undefined;
  });
  refillPromise = currentPromise;
  return refillPromise;
}

async function refillPuzzleStockOnce({ database, fetcher, force, forceProbe, onProgress, wait }) {
  try {
    const now = Date.now();
    if (
      !forceProbe &&
      lastBackendReachable !== null &&
      now - lastBackendProbeAt < BACKEND_PROBE_INTERVAL
    ) {
      if (!lastBackendReachable) {
        await setMetadata('lastRefillStatus', 'unavailable', database);
        return { status: 'unavailable', counts: null };
      }
    } else {
      let health;
      try {
        health = await fetchWithTimeout(fetcher, '/healthz', { cache: 'no-store' });
      } catch {
        noteBackendReachability(false);
        await setMetadata('lastRefillStatus', 'unavailable', database);
        return { status: 'unavailable', counts: null };
      }
      if (!health.ok) {
        noteBackendReachability(true);
        await setMetadata('lastRefillStatus', 'failed', database);
        return { status: 'server-error', counts: null, statusCode: health.status };
      }
      noteBackendReachability(true);
    }
    const initialCounts = await getPuzzleCounts(database);
    const jobs = DIFFICULTIES.flatMap((difficulty) => {
      const existing = initialCounts[difficulty];
      if (existing >= PUZZLE_TARGET || (!force && existing > PUZZLE_REFILL_THRESHOLD)) return [];
      return Array.from(
        { length: Math.ceil(Math.max(0, PUZZLE_TARGET - existing) / 5) },
        (_, index) => ({
          difficulty,
          count: Math.min(5, PUZZLE_TARGET - existing - index * 5),
        }),
      );
    });
    let nextJob = 0;
    let failedJobs = 0;
    const workers = Array.from({ length: 2 }, async () => {
      while (nextJob < jobs.length) {
        const job = jobs[nextJob++];
        let missing = job.count;
        for (let attempt = 0; attempt < 3 && missing > 0; attempt++) {
          try {
            const response = await fetchWithTimeout(
              fetcher,
              `/api/sudoku/batch?difficulty=${job.difficulty}&count=${missing}`,
              { cache: 'no-store' },
            );
            if (!response.ok) {
              noteBackendReachability(true);
              throw new Error('puzzle request failed');
            }
            noteBackendReachability(true);
            const payload = await response.json();
            if (!Array.isArray(payload.puzzles) || payload.puzzles.length !== missing)
              throw new Error('invalid puzzle batch');
            const saved = await savePuzzles(
              payload.puzzles.map((puzzle) => ({ ...puzzle, createdAt: Date.now() })),
              database,
            );
            missing -= saved;
            if (missing > 0) {
              const currentCounts = await getPuzzleCounts(database);
              missing = Math.min(missing, PUZZLE_TARGET - currentCounts[job.difficulty]);
            }
          } catch {
            if (lastBackendReachable !== true) noteBackendReachability(false);
            if (attempt < 2) await wait(300 * 2 ** attempt);
          }
        }
        if (missing > 0) failedJobs++;
        onProgress({ difficulty: job.difficulty, remaining: jobs.length - nextJob });
      }
    });
    await Promise.all(workers);
    const counts = await getPuzzleCounts(database);
    const changed = DIFFICULTIES.some(
      (difficulty) => counts[difficulty] > initialCounts[difficulty],
    );
    const status = failedJobs ? 'partial' : changed ? 'updated' : 'unchanged';
    await setMetadata('lastRefillAt', Date.now(), database);
    const finalStatus = force && !changed && jobs.length === 0 ? 'full' : status;
    await setMetadata('lastRefillStatus', finalStatus, database);
    return { status: finalStatus, counts };
  } catch (error) {
    return { status: 'storage-error', counts: null, error };
  }
}

export function pendingStartKey(id) {
  return `sudoku.pending.${id}`;
}
