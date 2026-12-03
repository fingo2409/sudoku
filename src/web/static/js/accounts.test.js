import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountRequestError,
  createAccountAPI,
  gameDigest,
  gamesFromLocalStore,
  syncGamePayload,
  syncStatsPayload,
} from './accounts.js';
import { createAccountSync } from './account-sync.js';

const solution = [
  ...'534678912672195348198342567859761423426853791713924856961537284287419635345286179',
].map(Number);

function makeGame(id = 'local-game-0001') {
  const puzzle = [...solution];
  puzzle[0] = 0;
  const values = [...puzzle];
  return {
    id,
    difficulty: 'easy',
    puzzle,
    solution: [...solution],
    values,
    notes: Array.from({ length: 81 }, () => []),
    mistakes: 0,
    status: 'active',
    startedAt: 100,
    elapsedMs: 4000,
  };
}

function makeStore(game = makeGame()) {
  return {
    version: 1,
    game,
    completedGames: [],
    stats: {
      played: 0,
      won: 0,
      lost: 0,
      best: {},
      totals: {},
      counts: {},
      completedIds: [],
    },
    syncState: {
      importId: '',
      deviceId: '',
      imported: false,
      gameVersions: {},
      leases: {},
      backups: [],
      lastSyncedAt: null,
    },
  };
}

function response(status, body, cookies = []) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    headers: { getSetCookie: () => cookies },
  };
}

test('account API obtains a CSRF token and sends same-origin credentials on login', async () => {
  const calls = [];
  const api = createAccountAPI(async (url, options) => {
    calls.push({ url, options });
    if (url === '/api/auth/csrf') return response(200, { csrfToken: 'c'.repeat(43) });
    return response(200, { authenticated: true, username: 'solver' });
  });
  const result = await api.login({ username: 'solver', password: 'secret' });

  assert.equal(result.username, 'solver');
  assert.deepEqual(
    calls.map((call) => call.url),
    ['/api/auth/csrf', '/api/auth/login'],
  );
  assert.equal(calls[1].options.credentials, 'same-origin');
  assert.equal(calls[1].options.headers['X-CSRF-Token'], 'c'.repeat(43));
  assert.deepEqual(JSON.parse(calls[1].options.body), { username: 'solver', password: 'secret' });
});

test('account API keeps server failures structured without exposing request secrets', async () => {
  const api = createAccountAPI(async () => response(401, { error: 'invalid credentials' }));
  await assert.rejects(api.me(), (error) => {
    assert.ok(error instanceof AccountRequestError);
    assert.equal(error.status, 401);
    assert.equal(error.message, 'invalid credentials');
    return true;
  });
});

test('session checks preserve a valid login and report a revoked cookie', async () => {
  let authenticated = true;
  const statuses = [];
  const sync = createAccountSync({
    api: {
      async me() {
        return authenticated
          ? { authenticated: true, username: 'solver' }
          : { authenticated: false };
      },
    },
    getStore: () => makeStore(),
    setStore: () => {},
    onStatus: (status) => statuses.push(status),
  });

  assert.equal((await sync.checkSession()).username, 'solver');
  assert.equal(sync.user.username, 'solver');
  authenticated = false;
  assert.equal(await sync.checkSession(), null);
  assert.equal(sync.user, null);
  assert.deepEqual(statuses, ['ready', 'expired']);
});

test('local game identities and digest ignore only server metadata', () => {
  const current = makeGame();
  const completed = { ...makeGame('local-game-0002'), status: 'won' };
  const games = gamesFromLocalStore({ game: current, completedGames: [completed, current] });
  assert.deepEqual(
    games.map((game) => game.id),
    ['local-game-0002', 'local-game-0001'],
  );
  assert.equal(gameDigest({ ...current, version: 7, updatedAt: 500 }), gameDigest(current));
  assert.notEqual(gameDigest({ ...current, elapsedMs: 5000 }), gameDigest(current));
});

test('sync payload removes legacy local-only game fields', () => {
  const game = {
    ...makeGame(),
    elapsedMs: 144096.80000000447,
    history: { undo: ['legacy'] },
    animationState: 'old',
  };
  const payload = syncGamePayload(game);
  assert.equal(Object.hasOwn(payload, 'history'), false);
  assert.equal(Object.hasOwn(payload, 'animationState'), false);
  assert.equal(payload.id, game.id);
  assert.equal(payload.elapsedMs, 144096);
  assert.deepEqual(payload.notes, game.notes);
  assert.throws(() => syncGamePayload({ ...game, elapsedMs: -1 }), RangeError);
});

test('statistics time values are normalized before serialization', () => {
  assert.deepEqual(syncStatsPayload({ best: { easy: 144096.8 }, totals: { easy: 300000.9 } }), {
    best: { easy: 144096 },
    totals: { easy: 300000 },
  });
  assert.throws(() => syncStatsPayload({ best: { easy: Number.POSITIVE_INFINITY } }), RangeError);
});

function serverMock() {
  const games = new Map();
  const imports = new Set();
  const leases = new Map();
  let legacyStats = [];
  return {
    games,
    imports,
    leases,
    async me() {
      return { authenticated: true, username: 'sync-user', accountKey: 'account-one' };
    },
    async snapshot() {
      return {
        games: [...games.values()].map((game) => ({ ...game })),
        legacyStats,
        stats: {
          played: 0,
          won: 0,
          lost: 0,
          best: {},
          totals: {},
          counts: {},
          completedIds: [],
        },
      };
    },
    async importLocal(body) {
      if (imports.has(body.importId)) return { imported: false };
      imports.add(body.importId);
      legacyStats = [...legacyStats, body.stats];
      for (const game of body.games)
        if (!games.has(game.id)) games.set(game.id, { ...game, version: 1, updatedAt: 200 });
      return { imported: true };
    },
    setLegacyStats(value) {
      legacyStats = value;
    },
    async acquireLease({ gameId, deviceId, takeover }) {
      const lease = leases.get(gameId);
      if (lease && lease.deviceId !== deviceId && !takeover)
        throw new AccountRequestError(409, 'lease held', { leaseExpiresAt: 999 });
      const token = `lease-${deviceId}-${gameId}`;
      leases.set(gameId, { deviceId, token });
      return { leaseToken: token, expiresAt: 999 };
    },
    async putGame(id, body) {
      const current = games.get(id);
      if ((current?.version || 0) !== body.expectedVersion)
        throw new AccountRequestError(409, 'version conflict', { current });
      if (body.game.status === 'active') {
        const lease = leases.get(id);
        if (!lease || lease.deviceId !== body.deviceId || lease.token !== body.leaseToken)
          throw new AccountRequestError(409, 'lease required');
      }
      const saved = { ...body.game, version: body.expectedVersion + 1, updatedAt: 300 };
      games.set(id, saved);
      return saved;
    },
  };
}

test('first sync imports local games idempotently and uploads later offline changes', async () => {
  let store = makeStore();
  const server = serverMock();
  const statuses = [];
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onStatus: (status) => statuses.push(status),
    now: () => 1000,
  });

  assert.equal(await sync.accountStarted({ username: 'sync-user' }), true);
  assert.equal(server.imports.size, 1);
  assert.equal(server.games.size, 1);
  assert.equal(store.syncState.imported, true);
  assert.equal(store.syncState.gameVersions[store.game.id].version, 1);
  assert.equal(server.games.get(store.game.id).elapsedMs, 4000);

  store = { ...store, game: { ...store.game, values: [...store.game.values], mistakes: 1 } };
  store.game.values[0] = 9;
  assert.equal(await sync.syncNow(), true);
  assert.equal(server.games.get(store.game.id).mistakes, 1);
  assert.equal(server.games.get(store.game.id).version, 2);
  assert.equal(server.games.get(store.game.id).elapsedMs, store.game.elapsedMs);
  assert.ok(store.syncState.lastSyncedAt);
  assert.equal(statuses.at(-1), 'synced');
});

test('a local edit made while the server snapshot is delayed is not overwritten', async () => {
  const game = makeGame();
  let store = makeStore(game);
  store.syncState = {
    ...store.syncState,
    imported: true,
    account: 'account-one',
    accountImports: { 'account-one': { status: 'complete', importId: 'import-0001' } },
    gameAccounts: { [game.id]: { 'account-one': true } },
    gameVersions: { [game.id]: { version: 1, digest: gameDigest(game) } },
  };
  const server = serverMock();
  server.games.set(game.id, { ...game, version: 1 });
  let releaseSnapshot;
  let delayed = true;
  server.snapshot = async () => {
    const snapshot = () => ({
      games: [...server.games.values()].map((item) => ({ ...item })),
      legacyStats: [],
      stats: serverMockStats(),
    });
    if (!delayed) return snapshot();
    delayed = false;
    return new Promise((resolve) => {
      releaseSnapshot = () => {
        resolve(snapshot());
      };
    });
  };
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
  });

  const syncing = sync.accountStarted({ username: 'sync-user', accountKey: 'account-one' });
  while (!releaseSnapshot) await new Promise((resolve) => setImmediate(resolve));
  const edited = { ...store.game, values: [...store.game.values], mistakes: 1 };
  edited.values[0] = 9;
  store = { ...store, game: edited };
  await releaseSnapshot();
  assert.equal(await syncing, true);

  assert.equal(store.game.values[0], 9);
  assert.equal(store.game.mistakes, 1);
});

test('edits during a delayed write trigger a serialized follow-up with the newest state', async () => {
  const game = makeGame();
  game.puzzle[1] = 0;
  game.values[1] = 0;
  const empty = game.puzzle.flatMap((value, index) => (value ? [] : [index]));
  const original = { ...game, values: [...game.values] };
  let store = makeStore({ ...game, values: [...game.values] });
  store.syncState = {
    ...store.syncState,
    imported: true,
    account: 'account-one',
    accountImports: { 'account-one': { status: 'complete', importId: 'import-0002' } },
    gameAccounts: { [game.id]: { 'account-one': true } },
    gameVersions: { [game.id]: { version: 1, digest: gameDigest(original) } },
  };
  store.game.values[empty[0]] = 9;
  store.game.mistakes = 1;
  const server = serverMock();
  server.games.set(game.id, { ...original, version: 1 });
  const put = server.putGame.bind(server);
  let releasePut;
  let putCalls = 0;
  server.putGame = (...args) => {
    putCalls++;
    if (putCalls === 1)
      return new Promise((resolve, reject) => {
        releasePut = () => put(...args).then(resolve, reject);
      });
    return put(...args);
  };
  const scheduled = [];
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    setTimeoutFn: (callback) => (scheduled.push(callback), scheduled.length),
    clearTimeoutFn: () => {},
  });

  const syncing = sync.accountStarted({ username: 'sync-user', accountKey: 'account-one' });
  while (!releasePut) await new Promise((resolve) => setImmediate(resolve));
  store = { ...store, game: { ...store.game, values: [...store.game.values] } };
  store.game.values[empty[1]] = store.game.solution[empty[1]];
  sync.syncNow();
  assert.equal(putCalls, 1);
  releasePut();
  assert.equal(await syncing, true);
  assert.equal(scheduled.length, 1);
  scheduled.shift()();
  for (let attempt = 0; attempt < 30 && server.games.get(game.id).version < 3; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 1));

  assert.equal(putCalls, 2);
  assert.equal(server.games.get(game.id).values[empty[0]], 9);
  assert.equal(server.games.get(game.id).values[empty[1]], game.solution[empty[1]]);
  assert.equal(store.game.values[empty[0]], 9);
  assert.equal(store.game.values[empty[1]], game.solution[empty[1]]);
});

function serverMockStats() {
  return { played: 0, won: 0, lost: 0, best: {}, totals: {}, counts: {}, completedIds: [] };
}

test('large local imports use stable, idempotent batches of at most 100 games', async () => {
  const completedGames = Array.from({ length: 101 }, (_, index) => ({
    ...makeGame(`completed-game-${String(index).padStart(4, '0')}`),
    values: [...solution],
    status: 'won',
  }));
  let store = makeStore(null);
  store.completedGames = completedGames;
  const server = serverMock();
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
  });

  assert.equal(
    await sync.accountStarted({ username: 'sync-user', accountKey: 'account-one' }),
    true,
  );
  assert.equal(server.games.size, 101);
  assert.equal(server.imports.size, 2);
  assert.ok(server.imports.has(store.syncState.accountImports['account-one'].importId));
  assert.ok(server.imports.has(`${store.syncState.accountImports['account-one'].importId}-1`));
  assert.equal(store.syncState.accountImports['account-one'].status, 'complete');
});

test('declining local import is remembered across reload and can be accepted manually', async () => {
  let store = makeStore();
  const server = serverMock();
  server.setLegacyStats([{ played: 3, won: 3, lost: 0 }]);
  let prompts = 0;
  const makeSync = () =>
    createAccountSync({
      api: server,
      getStore: () => store,
      setStore: (next) => (store = next),
      onImportChoice: async () => {
        prompts++;
        return false;
      },
    });

  let sync = makeSync();
  assert.equal(
    await sync.accountStarted({ username: 'sync-user', accountKey: 'account-one' }),
    true,
  );
  assert.equal(store.syncState.accountImports['account-one'].status, 'deferred');
  assert.equal(prompts, 1);

  sync = makeSync();
  await sync.authenticate();
  assert.equal(prompts, 1);
  assert.equal(server.imports.size, 0);

  assert.equal(await sync.importLocalNow(), true);
  assert.equal(prompts, 1);
  assert.equal(server.imports.size, 1);
  assert.equal(store.syncState.accountImports['account-one'].status, 'complete');
  assert.equal(store.syncState.imported, true);
});

test('permanent import errors stop automatic retries and remain manually retryable after login', async () => {
  let store = makeStore();
  const server = serverMock();
  server.setLegacyStats([{ played: 2, won: 2, lost: 0 }]);
  const originalImport = server.importLocal.bind(server);
  let attempts = 0;
  let reject = true;
  server.importLocal = async (body) => {
    attempts++;
    if (reject) throw new AccountRequestError(400, 'invalid import data', {}, '/api/sync/import');
    return originalImport(body);
  };
  const scheduled = [];
  let prompts = 0;
  const makeSync = () =>
    createAccountSync({
      api: server,
      getStore: () => store,
      setStore: (next) => (store = next),
      onImportChoice: async () => {
        prompts++;
        return true;
      },
      setTimeoutFn: (callback, delay) => {
        scheduled.push({ callback, delay });
        return scheduled.length;
      },
      clearTimeoutFn: () => {},
    });

  const first = makeSync();
  assert.equal(
    await first.accountStarted({ username: 'sync-user', accountKey: 'account-one' }),
    false,
  );
  assert.equal(store.syncState.accountImports['account-one'].status, 'failed');
  assert.equal(attempts, 1);
  assert.equal(scheduled.length, 0);

  const afterReload = makeSync();
  await afterReload.authenticate();
  assert.equal(attempts, 1);
  assert.equal(prompts, 1);
  reject = false;
  assert.equal(await afterReload.importLocalNow(), true);
  assert.equal(attempts, 2);
  assert.equal(store.syncState.accountImports['account-one'].status, 'complete');
});

test('temporary import errors retry with the same id without showing the decision again', async () => {
  let store = makeStore();
  const server = serverMock();
  server.setLegacyStats([{ played: 3, won: 3, lost: 0 }]);
  const originalImport = server.importLocal.bind(server);
  let attempts = 0;
  server.importLocal = async (body) => {
    attempts++;
    if (attempts === 1)
      throw new AccountRequestError(503, 'temporary server error', {}, '/api/sync/import');
    return originalImport(body);
  };
  let prompts = 0;
  const scheduled = [];
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onImportChoice: async () => {
      prompts++;
      return true;
    },
    setTimeoutFn: (callback, delay) => {
      scheduled.push({ callback, delay });
      return scheduled.length;
    },
    clearTimeoutFn: () => {},
  });

  assert.equal(
    await sync.accountStarted({ username: 'sync-user', accountKey: 'account-one' }),
    false,
  );
  const importId = store.syncState.accountImports['account-one'].importId;
  assert.equal(scheduled[0].delay, 5000);
  scheduled.shift().callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(prompts, 1);
  assert.equal(store.syncState.accountImports['account-one'].importId, importId);
  assert.equal(store.syncState.accountImports['account-one'].status, 'complete');
});

test('Web Locks prevent concurrent same-account sync across tabs', async () => {
  let held = false;
  const lockManager = {
    async request(_name, _options, callback) {
      if (held) return callback(null);
      held = true;
      try {
        return await callback({});
      } finally {
        held = false;
      }
    },
  };
  let store = makeStore(null);
  const server = serverMock();
  const snapshot = server.snapshot.bind(server);
  let unblock;
  let requests = 0;
  server.snapshot = async () => {
    requests++;
    if (requests === 1) await new Promise((resolve) => (unblock = resolve));
    return snapshot();
  };
  const makeSync = () =>
    createAccountSync({
      api: server,
      getStore: () => store,
      setStore: (next) => (store = next),
      lockManager,
    });

  const tabOne = makeSync();
  const tabTwo = makeSync();
  const firstSync = tabOne.accountStarted({ username: 'sync-user', accountKey: 'account-one' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    await tabTwo.accountStarted({ username: 'sync-user', accountKey: 'account-one' }),
    false,
  );
  assert.equal(requests, 1);
  unblock();
  assert.equal(await firstSync, true);
});

test('import decisions remain account-specific when switching accounts', async () => {
  let store = makeStore();
  store.syncState.account = 'account-one';
  store.syncState.imported = true;
  store.syncState.accountImports = {
    'account-one': { status: 'complete', importId: 'imported-account-one-0001' },
  };
  store.syncState.gameAccounts = { [store.game.id]: { 'account-one': true } };
  const server = serverMock();
  server.setLegacyStats([{ played: 4, won: 4, lost: 0 }]);
  let prompts = 0;
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onImportChoice: async () => {
      prompts++;
      return false;
    },
  });

  await sync.accountStarted({ username: 'one', accountKey: 'account-one' });
  server.games.clear();
  await sync.accountStarted({ username: 'two', accountKey: 'account-two' });
  await sync.accountStarted({ username: 'one', accountKey: 'account-one' });

  // The only local game already belongs to account one, so it must not be
  // offered again to account two as a new import.
  assert.equal(prompts, 0);
  assert.equal(store.syncState.accountImports['account-one'].status, 'complete');
  assert.equal(store.syncState.accountImports['account-two'].status, 'complete');
  assert.equal(server.imports.size, 0);
});

test('sync errors retain endpoint and classify server failures for the UI', async () => {
  let store = makeStore();
  store.syncState.accountImports = {
    'account-one': { status: 'complete', importId: 'stable-import-id-0001' },
  };
  store.syncState.account = 'account-one';
  store.syncState.imported = true;
  const statuses = [];
  const server = serverMock();
  server.snapshot = async () => {
    throw new AccountRequestError(500, 'sync unavailable', {}, '/api/sync');
  };
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onStatus: (...args) => statuses.push(args),
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
  });

  await sync.accountStarted({ username: 'one', accountKey: 'account-one' });
  const failure = statuses.find(([status]) => status === 'error');
  assert.equal(failure[2].kind, 'server');
  assert.equal(failure[2].status, 500);
  assert.equal(failure[2].endpoint, '/api/sync');
});

test('network failures are reported separately from HTTP errors', async () => {
  let store = makeStore();
  store.syncState.account = 'account-one';
  store.syncState.accountImports = {
    'account-one': { status: 'complete', importId: 'stable-import-id-0001' },
  };
  const statuses = [];
  const sync = createAccountSync({
    api: {
      async snapshot() {
        throw new AccountRequestError(0, 'network error', {}, '/api/sync');
      },
    },
    getStore: () => store,
    setStore: (next) => (store = next),
    onStatus: (...args) => statuses.push(args),
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
  });

  await sync.accountStarted({ username: 'one', accountKey: 'account-one' });
  const failure = statuses.find(([status]) => status === 'error');
  assert.equal(failure[2].kind, 'network');
  assert.equal(failure[2].status, 0);
  assert.equal(failure[2].endpoint, '/api/sync');
});

test('concurrent offline edits stay pending until a version is explicitly selected', async () => {
  const original = makeGame();
  const local = { ...original, notes: original.notes.map((notes) => [...notes]) };
  local.notes[1] = [2, 4];
  const remote = { ...original, notes: original.notes.map((notes) => [...notes]), version: 2 };
  remote.notes[2] = [3, 5];
  let store = makeStore(local);
  store.syncState = {
    ...store.syncState,
    imported: true,
    deviceId: 'device-local-0001',
    gameVersions: { [local.id]: { version: 1, digest: gameDigest(original) } },
  };
  const server = serverMock();
  server.games.set(remote.id, remote);
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onConflict: async () => 'later',
  });
  await sync.accountStarted({ username: 'sync-user' });

  assert.deepEqual(store.syncState.conflict.local.notes[1], [2, 4]);
  assert.deepEqual(store.syncState.conflict.remote.notes[2], [3, 5]);
  assert.deepEqual(store.game.notes[1], [2, 4]);
  assert.equal(server.games.get(remote.id).version, 2);
});

test('opening an active game requests its lease and a declined takeover stays unsynced', async () => {
  const game = makeGame();
  let store = makeStore(game);
  store.syncState = {
    ...store.syncState,
    imported: true,
    deviceId: 'device-current-0001',
    gameVersions: { [game.id]: { version: 1, digest: gameDigest(game) } },
  };
  const server = serverMock();
  server.games.set(game.id, { ...game, version: 1 });
  server.leases.set(game.id, { deviceId: 'device-other-0001', token: 'other-lease' });
  const statuses = [];
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onLeaseConflict: async () => false,
    onStatus: (status) => statuses.push(status),
  });

  assert.equal(await sync.accountStarted({ username: 'sync-user' }), false);
  assert.equal(statuses.at(-1), 'lease-held');
  assert.equal(store.syncState.lastSyncedAt, null);
  assert.equal(server.games.get(game.id).version, 1);
});

test('explicit remote conflict choice preserves the local copy as a backup', async () => {
  const original = makeGame();
  const local = { ...original, notes: original.notes.map((notes) => [...notes]) };
  local.notes[1] = [7];
  const remote = { ...original, notes: original.notes.map((notes) => [...notes]), version: 2 };
  remote.notes[3] = [8];
  let store = makeStore(local);
  store.syncState = {
    ...store.syncState,
    imported: true,
    deviceId: 'device-local-0002',
    gameVersions: { [local.id]: { version: 1, digest: gameDigest(original) } },
    conflict: { local, remote },
  };
  const server = serverMock();
  server.games.set(remote.id, remote);
  const sync = createAccountSync({
    api: server,
    setTimeoutFn: () => 1,
    getStore: () => store,
    setStore: (next) => (store = next),
  });

  store.syncState.conflict.deferred = true;
  await sync.accountStarted({ username: 'sync-user' });
  assert.equal(await sync.resolvePendingConflict('remote'), true);
  assert.deepEqual(store.game.notes[3], [8]);
  assert.deepEqual(store.syncState.backups[0].notes[1], [7]);
  assert.equal(store.syncState.conflict, null);
});

test('offline sync failure retains local changes and retry backoff is bounded', async () => {
  const base = makeGame();
  let store = makeStore({
    ...base,
    values: [...base.values],
    notes: base.notes.map((notes) => [...notes]),
  });
  store.syncState = {
    ...store.syncState,
    imported: true,
    deviceId: 'device-retry-0001',
    gameVersions: { [base.id]: { version: 1, digest: gameDigest(base) } },
  };
  store.game.values[0] = 9;
  store.game.mistakes = 1;
  const server = serverMock();
  server.games.set(base.id, { ...base, version: 1 });
  let fail = false;
  let requests = 0;
  const snapshot = server.snapshot.bind(server);
  server.snapshot = async () => {
    requests++;
    if (fail) throw new TypeError('offline');
    return snapshot();
  };
  const scheduled = [];
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    setTimeoutFn: (callback, delay) => {
      scheduled.push({ callback, delay });
      return scheduled.length;
    },
    clearTimeoutFn: () => {},
  });
  await sync.accountStarted({ username: 'sync-user' });
  fail = true;
  assert.equal(await sync.syncNow(), false);
  assert.equal(store.game.mistakes, 1);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 5000);
  while (scheduled.length) {
    const next = scheduled.shift();
    next.callback();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(requests, 7);
  assert.equal(scheduled.length, 0);
  assert.equal(store.game.mistakes, 1);
  fail = false;
  assert.equal(await sync.syncNow({ manual: true }), true);
  assert.equal(server.games.get(base.id).mistakes, 1);
});

test('a committed write with a lost response does not conflict with the next local edit', async () => {
  const original = makeGame();
  let store = makeStore(original);
  const server = serverMock();
  let conflicts = 0;
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onConflict: async () => {
      conflicts++;
      return 'later';
    },
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
  });
  assert.equal(await sync.accountStarted({ username: 'sync-user' }), true);
  const put = server.putGame;
  server.putGame = async (...args) => {
    await put(...args);
    throw new AccountRequestError(0, 'lost response');
  };
  store.game = { ...store.game, mistakes: 1 };
  assert.equal(await sync.syncNow(), false);
  server.putGame = put;
  store.game = { ...store.game, mistakes: 2 };
  assert.equal(await sync.syncNow({ manual: true }), true);
  assert.equal(conflicts, 0);
  assert.equal(server.games.get(original.id).mistakes, 2);
});

test('timer-only divergence across revisions does not conflict or roll back time', async () => {
  const original = makeGame();
  let store = makeStore(original);
  const server = serverMock();
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
  });
  assert.equal(await sync.accountStarted({ username: 'sync-user' }), true);
  const remote = server.games.get(original.id);
  server.games.set(original.id, { ...remote, version: remote.version + 1, elapsedMs: 5000 });
  store.game = { ...store.game, elapsedMs: 6000 };
  assert.equal(await sync.syncNow(), true);
  assert.equal(store.game.elapsedMs, 6000);
  assert.equal(server.games.get(original.id).elapsedMs, 6000);
});

test('first import accepts a differently serialized board while the timer keeps running', async () => {
  const { difficulty, ...original } = makeGame();
  let store = makeStore({ ...original, difficulty });
  const server = serverMock();
  const importLocal = server.importLocal;
  server.importLocal = async (body) => {
    store.game = { ...store.game, elapsedMs: 5000 };
    return importLocal(body);
  };
  let conflicts = 0;
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onConflict: async () => (conflicts++, 'later'),
  });

  assert.equal(await sync.accountStarted({ username: 'sync-user' }), true);
  assert.equal(conflicts, 0);
  assert.equal(store.game.elapsedMs, 5000);
  assert.equal(store.syncState.gameVersions[original.id].version, 2);
});

test('one tab confirms 100 consecutive edits without a conflict or revision gap', async () => {
  const original = makeGame();
  let store = makeStore(original);
  const server = serverMock();
  let conflicts = 0;
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onConflict: async () => (conflicts++, 'later'),
  });
  assert.equal(await sync.accountStarted({ username: 'sync-user' }), true);
  for (let i = 1; i <= 100; i++) {
    const notes = store.game.notes.map((item) => [...item]);
    notes[0] = i % 2 ? [2, 4] : [];
    store = { ...store, game: { ...store.game, notes, elapsedMs: 4000 + i } };
    assert.equal(await sync.syncNow(), true);
    assert.equal(server.games.get(original.id).version, i + 1);
    assert.deepEqual(server.games.get(original.id).notes, notes);
    assert.equal(store.syncState.gameVersions[original.id].version, i + 1);
  }
  assert.equal(conflicts, 0);
});

for (const choice of ['local', 'remote']) {
  test(`two devices hand off progress and resolve a deferred conflict with the ${choice} version`, async () => {
    const original = makeGame();
    const server = serverMock();
    let desktop = makeStore(original);
    let phone = makeStore(null);
    const user = { username: 'sync-user', accountKey: 'account-one' };
    let conflicts = 0;
    const syncDesktop = createAccountSync({
      api: server,
      getStore: () => desktop,
      setStore: (next) => (desktop = next),
      onLeaseConflict: async () => true,
      onConflict: async () => (conflicts++, 'later'),
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => {},
    });
    const syncPhone = createAccountSync({
      api: server,
      getStore: () => phone,
      setStore: (next) => (phone = next),
      onLeaseConflict: async () => true,
    });
    assert.equal(await syncDesktop.accountStarted(user), true);
    assert.equal(await syncPhone.accountStarted(user), true);

    function notes(game, value) {
      return { ...game, notes: game.notes.map((item, index) => (index === 0 ? [value] : item)) };
    }

    phone = { ...phone, game: notes(phone.game, 2) };
    assert.equal(await syncPhone.syncNow(), true);
    assert.equal(await syncDesktop.syncNow(), true);
    assert.deepEqual(desktop.game.notes[0], [2]);

    desktop = { ...desktop, game: notes(desktop.game, 4) };
    phone = { ...phone, game: notes(phone.game, 5) };
    assert.equal(await syncPhone.syncNow(), true);
    assert.equal(await syncDesktop.syncNow(), false);
    assert.equal(conflicts, 1);
    assert.equal(desktop.syncState.conflict.deferred, true);
    assert.equal(await syncDesktop.syncNow(), false);
    assert.equal(conflicts, 1);

    // Advance the local branch after postponing and restore the persisted metadata on reload.
    desktop = JSON.parse(JSON.stringify({ ...desktop, game: notes(desktop.game, 7) }));
    assert.equal(await syncDesktop.resolvePendingConflict(choice), true);
    assert.equal(desktop.syncState.conflict, null);
    assert.deepEqual(desktop.game.notes[0], [choice === 'local' ? 7 : 5]);
    assert.deepEqual(desktop.syncState.backups.at(-1).notes[0], [choice === 'local' ? 5 : 7]);
    assert.equal(
      desktop.syncState.gameVersions[original.id].version,
      server.games.get(original.id).version,
    );
    assert.equal(await syncDesktop.syncNow(), true);
    assert.equal(conflicts, 1);
    assert.equal(await syncPhone.syncNow(), true);
    assert.deepEqual(phone.game.notes, desktop.game.notes);
  });
}

test('a legacy false import conflict is repaired without losing a later local edit', async () => {
  const local = makeGame();
  const remote = { ...local, version: 1, elapsedMs: 2000 };
  let store = makeStore({ ...local, mistakes: 1 });
  store.syncState.imported = true;
  store.syncState.conflict = { local, remote };
  const server = serverMock();
  server.games.set(local.id, remote);
  let prompts = 0;
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    onConflict: async () => (prompts++, 'later'),
  });

  assert.equal(await sync.accountStarted({ username: 'sync-user' }), true);
  assert.equal(prompts, 0);
  assert.equal(store.syncState.conflict, null);
  assert.equal(server.games.get(local.id).mistakes, 1);
  assert.equal(store.syncState.gameVersions[local.id].version, 2);
});

test('retrying after a reload preserves a local edit that reverted the unconfirmed board', async () => {
  const original = makeGame();
  let store = makeStore(original);
  const server = serverMock();
  const scheduled = [];
  const makeSync = () =>
    createAccountSync({
      api: server,
      getStore: () => store,
      setStore: (next) => (store = next),
      onConflict: async () => assert.fail('an uncommitted request caused a conflict'),
      setTimeoutFn: (callback) => (scheduled.push(callback), scheduled.length),
      clearTimeoutFn: () => scheduled.pop(),
    });

  const first = makeSync();
  assert.equal(await first.accountStarted({ username: 'sync-user' }), true);
  const put = server.putGame;
  server.putGame = async () => {
    throw new AccountRequestError(0, 'disconnected');
  };
  store.game = {
    ...store.game,
    notes: store.game.notes.map((item, index) => (index ? item : [2])),
  };
  assert.equal(await first.syncNow(), false);
  assert.equal(server.games.get(original.id).version, 1);
  first.logoutLocal();

  const sent = [];
  server.putGame = async (id, body) => {
    sent.push([body.expectedVersion, body.game.notes[0]]);
    return put(id, body);
  };
  store.game = { ...store.game, notes: original.notes };
  store = JSON.parse(JSON.stringify(store));
  const resumed = makeSync();
  assert.equal(await resumed.accountStarted({ username: 'sync-user' }), true);
  assert.deepEqual(store.game.notes[0], []);
  assert.deepEqual(sent, [[1, [2]]]);
  assert.equal(scheduled.length, 1);
  assert.equal(await resumed.syncNow({ manual: true }), true);
  assert.deepEqual(sent, [
    [1, [2]],
    [2, []],
  ]);
  assert.equal(store.syncState.gameVersions[original.id].version, 3);
});

test('an unreadable successful response is an ambiguous network failure', async () => {
  const api = createAccountAPI(async () => ({
    ok: true,
    async json() {
      throw new SyntaxError('unexpected end of response');
    },
  }));
  await assert.rejects(api.snapshot(), {
    status: 0,
    endpoint: '/api/sync',
  });
});

test('a stale CSRF token is refreshed once after a request rejected before mutation', async () => {
  let tokens = 0;
  let writes = 0;
  const api = createAccountAPI(async (url, { headers }) => {
    if (url === '/api/auth/csrf') return response(200, { csrfToken: String(++tokens).repeat(43) });
    writes++;
    if (headers['X-CSRF-Token'] === '1'.repeat(43)) return response(403, { code: 'csrf_failed' });
    assert.equal(headers['X-CSRF-Token'], '2'.repeat(43));
    return response(200, { leaseToken: 'test-lease' });
  });
  assert.equal((await api.acquireLease({})).leaseToken, 'test-lease');
  assert.equal(tokens, 2);
  assert.equal(writes, 2);
});

test('a delayed write after the import cannot undo an edit that restores the initial board', async () => {
  const original = makeGame();
  let store = makeStore(original);
  const server = serverMock();
  const importLocal = server.importLocal;
  server.importLocal = async (body) => {
    const result = await importLocal(body);
    store.game = {
      ...store.game,
      notes: store.game.notes.map((item, index) => (index ? item : [2])),
    };
    return result;
  };
  const put = server.putGame;
  let release;
  let markStarted;
  const started = new Promise((resolve) => (markStarted = resolve));
  server.putGame = async (...args) => {
    await new Promise((resolve) => {
      release = resolve;
      markStarted();
    });
    return put(...args);
  };
  const sync = createAccountSync({
    api: server,
    getStore: () => store,
    setStore: (next) => (store = next),
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
  });
  const first = sync.accountStarted({ username: 'sync-user' });
  await started;
  store.game = { ...store.game, notes: original.notes };
  release();
  assert.equal(await first, true);
  assert.deepEqual(store.game.notes[0], []);
  assert.deepEqual(server.games.get(original.id).notes[0], [2]);
  server.putGame = put;
  assert.equal(await sync.syncNow({ manual: true }), true);
  assert.deepEqual(server.games.get(original.id).notes[0], []);
  assert.equal(store.syncState.gameVersions[original.id].version, 3);
});
