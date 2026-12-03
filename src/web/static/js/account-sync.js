import { generateId } from './id.js';
import {
  AccountRequestError,
  gameDigest,
  gameProgressDigest,
  gamesFromLocalStore,
  syncGamePayload,
  syncStatsPayload,
} from './accounts.js';

const RETRY_MIN = 5000;
const RETRY_MAX = 5 * 60 * 1000;
const RETRY_LIMIT = 5;
const IMPORT_BATCH_SIZE = 100;

function localStats(store) {
  return (
    store?.stats || {
      played: 0,
      won: 0,
      lost: 0,
      best: {},
      totals: {},
      counts: {},
      completedIds: [],
    }
  );
}

function statsDigest(stats) {
  return JSON.stringify(stats || {});
}

function mergeStats(local, remote) {
  const best = { ...local.best };
  const totals = { ...local.totals };
  const counts = { ...local.counts };
  for (const [difficulty, value] of Object.entries(remote.best || {}))
    if (value > 0 && (!best[difficulty] || value < best[difficulty])) best[difficulty] = value;
  for (const [difficulty, value] of Object.entries(remote.totals || {}))
    totals[difficulty] = Math.max(totals[difficulty] || 0, value);
  for (const [difficulty, value] of Object.entries(remote.counts || {}))
    counts[difficulty] = Math.max(counts[difficulty] || 0, value);
  return {
    ...local,
    played: Math.max(local.played || 0, remote.played || 0),
    won: Math.max(local.won || 0, remote.won || 0),
    lost: Math.max(local.lost || 0, remote.lost || 0),
    best,
    totals,
    counts,
    completedIds: [
      ...new Set([...(local.completedIds || []), ...(remote.completedIds || [])]),
    ].slice(-5000),
  };
}

function statsCovered(local, remote = {}) {
  if (
    (local.played || 0) > (remote.played || 0) ||
    (local.won || 0) > (remote.won || 0) ||
    (local.lost || 0) > (remote.lost || 0)
  )
    return false;
  for (const [difficulty, value] of Object.entries(local.best || {}))
    if (value > 0 && (!(remote.best || {})[difficulty] || remote.best[difficulty] > value))
      return false;
  for (const [difficulty, value] of Object.entries(local.totals || {}))
    if (value > ((remote.totals || {})[difficulty] || 0)) return false;
  for (const [difficulty, value] of Object.entries(local.counts || {}))
    if (value > ((remote.counts || {})[difficulty] || 0)) return false;
  const completed = new Set(remote.completedIds || []);
  return (local.completedIds || []).every((id) => completed.has(id));
}

function isGameAuthorized(store, gameID, accountKey) {
  return store.syncState.gameAccounts?.[gameID]?.[accountKey] === true;
}

function gameHasOwner(store, gameID) {
  return Object.values(store.syncState.gameAccounts?.[gameID] || {}).some(Boolean);
}

function statsOwnedByAnotherAccount(store, accountKey) {
  const digest = statsDigest(localStats(store));
  return Object.entries(store.syncState.statsAccounts || {}).some(
    ([owner, ownedDigest]) => owner !== accountKey && ownedDigest === digest,
  );
}

function importableGames(store, accountKey) {
  return gamesFromLocalStore(store).filter(
    (game) => isGameAuthorized(store, game.id, accountKey) || !gameHasOwner(store, game.id),
  );
}

function authorizeLocalGames(store, games, accountKey) {
  for (const game of games) {
    store.syncState.gameAccounts[game.id] = {
      ...(store.syncState.gameAccounts[game.id] || {}),
      [accountKey]: true,
    };
  }
}

function hasUnimportedLocalData(store, remote, accountKey) {
  const remoteIDs = new Set((remote.games || []).map((game) => game.id));
  if (importableGames(store, accountKey).some((game) => !remoteIDs.has(game.id))) return true;
  if (statsOwnedByAnotherAccount(store, accountKey)) return false;
  return !statsCovered(localStats(store), remote.stats);
}

function errorKind(error) {
  if (error?.code === 'local_storage') return 'local-storage';
  if (error instanceof RangeError) return 'invalid-local-data';
  if (!Number.isInteger(error?.status) || error.status === 0) return 'network';
  if (error.status === 401) return 'auth';
  if (error.status === 409) return 'conflict';
  if (error.status === 429) return 'rate-limit';
  if (error.status === 400 || error.status === 413)
    return error.endpoint?.includes('/import') ? 'import-data' : 'data';
  if (error.status >= 500) return 'server';
  return 'other';
}

function confirmedGame(game) {
  return { version: game.version, digest: gameDigest(syncGamePayload(game)) };
}

function confirmedPayload(entry) {
  try {
    return entry?.digest ? JSON.parse(entry.digest) : null;
  } catch {
    return null;
  }
}

function sameProgress(left, right) {
  return gameProgressDigest(left) === gameProgressDigest(right);
}

function keepActiveTime(game, other) {
  if (game?.status !== 'active' || other?.status !== 'active' || game.id !== other.id) return game;
  return game.elapsedMs >= other.elapsedMs ? game : { ...game, elapsedMs: other.elapsedMs };
}

function ensureSyncIdentity(store) {
  const accountImports = Object.fromEntries(
    Object.entries(store.syncState?.accountImports || {}).map(([key, record]) => [
      key,
      { ...record },
    ]),
  );
  const gameAccounts = { ...(store.syncState?.gameAccounts || {}) };
  const statsAccounts = { ...(store.syncState?.statsAccounts || {}) };
  const existingAccount = store.syncState?.account;
  if (existingAccount && !accountImports[existingAccount]) {
    const status =
      store.syncState.imported === true
        ? 'complete'
        : store.syncState.deferredImport === true
          ? 'deferred'
          : null;
    if (status)
      accountImports[existingAccount] = {
        status,
        importId: store.syncState.importId || generateId(),
      };
    if (store.syncState.imported === true) {
      statsAccounts[existingAccount] = statsDigest(localStats(store));
      for (const game of [...(store.completedGames || []), ...(store.game ? [store.game] : [])]) {
        if (!game?.id) continue;
        gameAccounts[game.id] = { ...(gameAccounts[game.id] || {}), [existingAccount]: true };
      }
    }
  }
  const syncState = {
    importId: store.syncState?.importId || generateId(),
    deviceId: store.syncState?.deviceId || generateId(),
    imported: store.syncState?.imported === true,
    gameVersions: { ...(store.syncState?.gameVersions || {}) },
    gameAccounts,
    statsAccounts,
    leases: { ...(store.syncState?.leases || {}) },
    backups: [...(store.syncState?.backups || [])],
    lastSyncedAt: store.syncState?.lastSyncedAt || null,
    ...(store.syncState?.account ? { account: store.syncState.account } : {}),
    ...(store.syncState?.conflict ? { conflict: store.syncState.conflict } : {}),
    ...(store.syncState?.deferredImport ? { deferredImport: true } : {}),
    accountImports,
  };
  return { ...store, syncState };
}

export function createAccountSync({
  api,
  getStore,
  setStore,
  onStatus = () => {},
  onImportChoice = async () => true,
  onConflict = async () => 'later',
  onLeaseConflict = async () => false,
  now = () => Date.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  lockManager = globalThis.navigator?.locks,
}) {
  let user = null;
  let timer = null;
  let retryDelay = RETRY_MIN;
  let retryCount = 0;
  let running = false;
  let runAgain = false;
  let queuedOptions;
  let syncBaseline = null;
  let leaseBlocked = false;
  let authenticating;
  let deferredChoice;

  function save(next) {
    // Keep game data edited after this sync started when committing its response.
    if (syncBaseline) {
      const current = getStore();
      const currentGameChanged =
        (current.game?.id || '') !== syncBaseline.gameID ||
        gameProgressDigest(current.game) !== syncBaseline.gameDigest;
      const currentStatsChanged = statsDigest(localStats(current)) !== syncBaseline.statsDigest;
      const changedCompleted = (current.completedGames || []).filter(
        (game) => syncBaseline.completedDigests.get(game.id) !== gameDigest(game),
      );
      if (currentGameChanged || currentStatsChanged || changedCompleted.length) {
        next = { ...next };
        if (currentGameChanged) {
          const version = next.syncState.gameVersions[current.game?.id]?.version;
          next.game = version ? { ...current.game, version } : current.game;
          if (current.game?.id && current.syncState.gameAccounts?.[current.game.id]) {
            next.syncState.gameAccounts[current.game.id] = {
              ...next.syncState.gameAccounts[current.game.id],
              ...current.syncState.gameAccounts[current.game.id],
            };
          }
          runAgain = true;
        }
        if (currentStatsChanged) next.stats = current.stats;
        if (changedCompleted.length) {
          const completed = new Map((next.completedGames || []).map((game) => [game.id, game]));
          for (const game of changedCompleted) completed.set(game.id, game);
          next.completedGames = [...completed.values()].slice(-5000);
          runAgain = true;
        }
      }
    }
    const game = keepActiveTime(next.game, getStore().game);
    if (game !== next.game) next = { ...next, game };
    const committed = {
      ...next,
      syncState: {
        ...next.syncState,
        gameVersions: { ...next.syncState.gameVersions },
        gameAccounts: { ...next.syncState.gameAccounts },
        leases: { ...next.syncState.leases },
        statsAccounts: { ...next.syncState.statsAccounts },
        accountImports: Object.fromEntries(
          Object.entries(next.syncState.accountImports).map(([key, record]) => [
            key,
            { ...record },
          ]),
        ),
      },
    };
    if (setStore(committed) === false) {
      const error = new Error('local synchronization state could not be saved');
      error.code = 'local_storage';
      throw error;
    }
    return true;
  }

  function hasLocalChanges() {
    const store = getStore();
    const meta = store.syncState?.gameVersions || {};
    const accountKey = user?.accountKey || user?.username;
    return gamesFromLocalStore(store).some((game) => {
      if (!isGameAuthorized(store, game.id, accountKey)) return false;
      const confirmed = confirmedPayload(meta[game.id]);
      return !sameProgress(game, confirmed) || game.elapsedMs > confirmed?.elapsedMs;
    });
  }

  function schedule(delay = 500, force = false, isRetry = false) {
    if (!user || timer !== null) return;
    if (!force && !isRetry && getStore().syncState?.imported && !hasLocalChanges()) return;
    if (!isRetry) retryCount = 0;
    timer = setTimeoutFn(() => {
      timer = null;
      const options = queuedOptions;
      queuedOptions = undefined;
      void syncNow(options).catch(() => {});
    }, delay);
  }

  function authenticate() {
    authenticating ??= authenticateSession().finally(() => {
      authenticating = null;
    });
    return authenticating;
  }

  async function authenticateSession() {
    try {
      const current = await api.me();
      user = current.authenticated ? current : null;
      onStatus(user ? 'ready' : 'guest', user);
      if (user) await syncNow();
      return user;
    } catch {
      onStatus('offline', user);
      return user;
    }
  }

  async function checkSession() {
    try {
      const current = await api.me();
      if (!current.authenticated) {
        user = null;
        onStatus('expired', null);
        return null;
      }
      user = current;
      onStatus('ready', user);
      return user;
    } catch {
      onStatus('offline', user);
      return user;
    }
  }

  async function accountStarted(accountUser) {
    user = accountUser;
    retryDelay = RETRY_MIN;
    onStatus('syncing', user);
    return syncNow({ initial: true });
  }

  async function importCurrentLocal(store, accountKey, record, remote) {
    const localGames = importableGames(store, accountKey);
    let games;
    let stats;
    const includeStats = !statsOwnedByAnotherAccount(store, accountKey);
    try {
      games = localGames.map(syncGamePayload);
      stats = syncStatsPayload(includeStats ? localStats(store) : localStats({}));
    } catch (error) {
      error.endpoint = '/api/sync/import';
      throw error;
    }
    const existing = new Set(remote.games.map((game) => game.id));
    games = games.map((game) => {
      if (existing.has(game.id)) return game;
      const version = store.syncState.gameVersions[game.id];
      if (version?.pending?.version === 1) return JSON.parse(version.pending.digest);
      if (!version)
        store.syncState.gameVersions[game.id] = {
          pending: { version: 1, digest: gameDigest(game) },
        };
      return game;
    });
    save(store);
    const batchCount = Math.max(1, Math.ceil(games.length / IMPORT_BATCH_SIZE));
    for (let index = 0; index < batchCount; index++) {
      await api.importLocal({
        importId: index === 0 ? record.importId : `${record.importId}-${index}`,
        stats: index === 0 ? stats : localStats({}),
        games: games.slice(index * IMPORT_BATCH_SIZE, (index + 1) * IMPORT_BATCH_SIZE),
      });
    }
    authorizeLocalGames(store, localGames, accountKey);
    if (includeStats) store.syncState.statsAccounts[accountKey] = statsDigest(stats);
    record.status = 'complete';
    store.syncState.accountImports[accountKey] = record;
    store.syncState.imported = true;
    store.syncState.deferredImport = false;
    return save(store);
  }

  function addBackup(store, game) {
    if (!game?.id) return;
    const digest = gameDigest(game);
    if (!store.syncState.backups.some((item) => item.id === game.id && gameDigest(item) === digest))
      store.syncState.backups = [...store.syncState.backups, game];
  }

  async function takeLease(game, store, force = false) {
    try {
      const lease = await api.acquireLease({
        gameId: game.id,
        deviceId: store.syncState.deviceId,
        takeover: force,
      });
      store.syncState.leases[game.id] = lease.leaseToken;
      return lease.leaseToken;
    } catch (error) {
      if (error.status !== 409) throw error;
      const takeover = !force && (await onLeaseConflict(game, error.body?.leaseExpiresAt));
      if (!takeover) {
        leaseBlocked = true;
        onStatus('lease-held', user, error.body);
        return '';
      }
      return takeLease(game, store, true);
    }
  }

  async function upload(game, store, expectedVersion) {
    const versions = store.syncState.gameVersions;
    const pending = versions[game.id]?.pending;
    const intended = syncGamePayload(game);
    // Replay the same payload if the previous request may still commit. A newer
    // local edit is sent after the previous revision is settled.
    const payload =
      pending?.version === expectedVersion + 1 ? JSON.parse(pending.digest) : intended;
    const replaying = gameDigest(payload) !== gameDigest(intended);
    let leaseToken = '';
    if (payload.status === 'active') {
      leaseToken = await takeLease(payload, store);
      if (!leaseToken) return null;
    }
    versions[game.id] = {
      ...versions[game.id],
      pending: { version: expectedVersion + 1, digest: gameDigest(payload) },
    };
    save(store);
    let result;
    try {
      result = await api.putGame(game.id, {
        expectedVersion,
        deviceId: store.syncState.deviceId,
        leaseToken,
        game: payload,
      });
    } catch (error) {
      if (!pending && Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
        delete versions[game.id].pending;
        save(store);
      }
      throw error;
    }
    if (result?.id !== game.id || result.version !== expectedVersion + 1)
      throw new AccountRequestError(0, 'unexpected game revision', {}, '/api/sync/games');
    versions[game.id] = confirmedGame(result);
    save(store);
    if (!replaying) return result;
    runAgain = true;
    return { ...game, version: result.version };
  }

  async function chooseConflict(local, remote, kind) {
    const saved = deferredChoice?.conflict;
    if (
      saved?.local.id === local.id &&
      saved.remote.id === remote.id &&
      saved.remote.version === remote.version
    ) {
      const choice = deferredChoice.choice;
      deferredChoice = null;
      return choice;
    }
    return onConflict(local, remote, { kind });
  }

  function deferConflict(store, local, remote) {
    store.syncState.conflict = { local, remote, deferred: true };
    onStatus('conflict', user);
  }

  function captureCurrentGame(game) {
    syncBaseline.gameID = game?.id || '';
    syncBaseline.gameDigest = gameProgressDigest(game);
  }

  function latestLocalGame(store, local) {
    const current = getStore();
    if (current.game?.id === local.id && store.game?.id === local.id) {
      store.game = current.game;
      captureCurrentGame(current.game);
      return current.game;
    }
    return gamesFromLocalStore(current).find(({ id }) => id === local.id) || local;
  }

  function acceptRemote(store, local) {
    const current = getStore();
    const latest = gamesFromLocalStore(current).find(({ id }) => id === local.id) || local;
    addBackup(store, latest);
    if (latest.id === current.game?.id && latest.id === syncBaseline.gameID) {
      syncBaseline.gameDigest = gameProgressDigest(current.game);
    }
    syncBaseline.completedDigests.set(latest.id, gameDigest(latest));
  }

  async function pullGame(remote, store) {
    const current = store.game;
    if (remote.status !== 'active') {
      store.syncState.gameVersions[remote.id] = confirmedGame(remote);
      const completed = new Map((store.completedGames || []).map((game) => [game.id, game]));
      completed.set(remote.id, remote);
      store.completedGames = [...completed.values()].slice(-5000);
      store.syncState.gameAccounts[remote.id] = {
        ...(store.syncState.gameAccounts[remote.id] || {}),
        [user.accountKey || user.username]: true,
      };
      if (current?.id === remote.id) store.game = remote;
      return;
    }
    if (!current || current.id === remote.id || current.status !== 'active') {
      if (current && current.id !== remote.id) addBackup(store, current);
      store.game = remote;
      store.syncState.gameAccounts[remote.id] = {
        ...(store.syncState.gameAccounts[remote.id] || {}),
        [user.accountKey || user.username]: true,
      };
      store.syncState.gameVersions[remote.id] = confirmedGame(remote);
      if (!store.syncState.imported) await takeLease(remote, store);
      return;
    }
    const choice = await chooseConflict(current, remote, 'different-games');
    if (choice === 'remote') {
      if (!(await takeLease(remote, store))) {
        deferConflict(store, current, remote);
        return;
      }
      acceptRemote(store, current);
      store.game = remote;
    } else if (choice === 'local') {
      addBackup(store, remote);
      store.syncState.gameAccounts[current.id] = {
        ...(store.syncState.gameAccounts[current.id] || {}),
        [user.accountKey || user.username]: true,
      };
    } else {
      deferConflict(store, current, remote);
      return;
    }
    store.syncState.gameVersions[remote.id] = confirmedGame(remote);
    return choice === 'local' ? current.id : undefined;
  }

  async function reconcileGame(local, remote, store, retry = true) {
    const versions = store.syncState.gameVersions;
    let previous = versions[local.id];
    const pending = previous?.pending;
    if (
      remote &&
      pending?.version === remote.version &&
      pending.digest === gameDigest(syncGamePayload(remote))
    ) {
      previous = versions[local.id] = confirmedGame(remote);
    }

    const confirmed = confirmedPayload(previous);
    const expected = remote?.version || 0;
    let game = remote ? keepActiveTime(local, remote) : local;
    // Settle an outstanding write even when the latest local edit restored the
    // old board. A delayed commit must never undo that edit.
    if (remote && previous?.pending?.version !== expected + 1) {
      if (sameProgress(local, remote)) {
        versions[local.id] = confirmedGame(remote);
        if (game.elapsedMs <= remote.elapsedMs || game.status !== 'active') {
          if (remote.status === 'active' && !(await takeLease(remote, store))) return null;
          return remote;
        }
      } else if (sameProgress(local, confirmed)) {
        if (remote.status === 'active' && !(await takeLease(remote, store))) return null;
        versions[local.id] = confirmedGame(remote);
        return keepActiveTime(remote, local);
      } else if (expected !== previous?.version && !sameProgress(remote, confirmed)) {
        const choice = await chooseConflict(local, remote, 'same-game');
        if (choice === 'remote') {
          if (remote.status === 'active' && !(await takeLease(remote, store))) {
            deferConflict(store, local, remote);
            return null;
          }
          acceptRemote(store, local);
          versions[local.id] = confirmedGame(remote);
          return remote;
        }
        if (choice !== 'local') {
          deferConflict(store, local, remote);
          return null;
        }
        addBackup(store, remote);
        game = latestLocalGame(store, local);
      }
    }
    try {
      return await upload(game, store, expected);
    } catch (error) {
      if (retry && error.status === 409 && error.body?.code === 'lease_required')
        return reconcileGame(local, remote, store, false);
      if (error.status !== 409 || !error.body?.current) throw error;
      if (retry) {
        const latest = latestLocalGame(store, local);
        return reconcileGame(latest, error.body.current, store, false);
      }
      deferConflict(store, local, error.body.current);
      return null;
    }
  }

  async function syncNow(options = {}) {
    if (!user) return false;
    if (running) {
      // The current request may have used a snapshot from before a local edit.
      runAgain = true;
      if (options.manual) queuedOptions = { ...queuedOptions, ...options };
      return false;
    }
    const { manual = false } = options;
    if (manual) {
      if (timer !== null) clearTimeoutFn(timer);
      timer = null;
      retryCount = 0;
      retryDelay = RETRY_MIN;
    }
    running = true;
    try {
      if (lockManager?.request) {
        const accountKey = user.accountKey || user.username;
        const result = await lockManager.request(
          `sudoku-account-sync:${accountKey}`,
          { mode: 'exclusive', ifAvailable: true },
          (lock) => (lock ? performSync(options) : null),
        );
        if (result === null) {
          onStatus('another-tab', user);
          if (manual) queuedOptions = { ...options, ...queuedOptions };
          schedule(1000, true, true);
          return false;
        }
        return result;
      }
      return await performSync(options);
    } catch (error) {
      onStatus('error', user, { kind: 'other', status: 0, endpoint: '' });
      return false;
    } finally {
      running = false;
      syncBaseline = null;
      deferredChoice = null;
      const shouldRunAgain = runAgain;
      runAgain = false;
      if (shouldRunAgain && user) schedule(0, true);
    }
  }

  async function performSync({ importLocal = false, manual = false, conflictChoice } = {}) {
    if (!user) return false;
    const initialStore = getStore();
    syncBaseline = {
      gameID: initialStore.game?.id || '',
      gameDigest: gameProgressDigest(initialStore.game),
      statsDigest: statsDigest(localStats(initialStore)),
      completedDigests: new Map(
        (initialStore.completedGames || []).map((game) => [game.id, gameDigest(game)]),
      ),
    };
    onStatus('syncing', user);
    try {
      let store = ensureSyncIdentity(initialStore);
      const accountKey = user.accountKey || user.username;
      if (store.syncState.account && store.syncState.account !== accountKey) {
        store.syncState.gameVersions = {};
        store.syncState.leases = {};
        store.syncState.backups = [];
        store.syncState.conflict = null;
        store.syncState.deferredImport = false;
      }
      store.syncState.account = accountKey;
      let importRecord = store.syncState.accountImports[accountKey];
      if (!importRecord) {
        importRecord = { status: 'undecided', importId: generateId() };
        store.syncState.accountImports[accountKey] = importRecord;
      }
      store.syncState.importId = importRecord.importId;
      store.syncState.imported = importRecord.status === 'complete';
      store.syncState.deferredImport = importRecord.status === 'deferred';
      if (importLocal) {
        if (importRecord.status === 'complete' || importRecord.status === 'failed')
          importRecord = { status: 'accepted', importId: generateId() };
        importRecord.status = 'accepted';
        store.syncState.accountImports[accountKey] = importRecord;
        store.syncState.importId = importRecord.importId;
        store.syncState.imported = false;
        store.syncState.deferredImport = false;
      }
      if (store.syncState.conflict) {
        if (!manual && store.syncState.conflict.deferred) {
          onStatus('conflict', user);
          return false;
        }
        const { conflict, gameVersions } = store.syncState;
        if (conflictChoice) deferredChoice = { conflict, choice: conflictChoice };
        // Older builds could defer an import conflict between identical boards.
        if (
          !conflict.deferred &&
          sameProgress(conflict.local, conflict.remote) &&
          !(gameVersions[conflict.remote.id]?.version >= conflict.remote.version)
        ) {
          gameVersions[conflict.remote.id] = confirmedGame(conflict.remote);
        }
        store.syncState.conflict = null;
      }
      save(store);
      if (importRecord.status === 'failed') {
        onStatus('error', user, {
          kind: importRecord.error?.kind || 'import-data',
          status: importRecord.error?.status || 0,
          endpoint: '/api/sync/import',
        });
        return false;
      }
      leaseBlocked = false;
      const remoteBeforeImport = await api.snapshot();
      if (importRecord.status === 'undecided') {
        const serverHasData =
          remoteBeforeImport.games.length > 0 ||
          remoteBeforeImport.legacyStats.length > 0 ||
          (remoteBeforeImport.stats?.played || 0) > 0;
        const localDataExists = hasUnimportedLocalData(store, remoteBeforeImport, accountKey);
        if (!localDataExists) {
          importRecord.status = 'complete';
        } else if (
          !serverHasData &&
          !Object.values(store.syncState.gameAccounts).some((owners) =>
            Object.entries(owners || {}).some(([owner, owned]) => owner !== accountKey && owned),
          ) &&
          !statsOwnedByAnotherAccount(store, accountKey)
        ) {
          importRecord.status = 'accepted';
        } else if (await onImportChoice(store, remoteBeforeImport)) {
          importRecord.status = 'accepted';
        } else {
          importRecord.status = 'deferred';
        }
        store.syncState.accountImports[accountKey] = importRecord;
        store.syncState.imported = importRecord.status === 'complete';
        store.syncState.deferredImport = importRecord.status === 'deferred';
        save(store);
      }
      let remote = remoteBeforeImport;
      if (importRecord.status === 'accepted') {
        await importCurrentLocal(store, accountKey, importRecord, remoteBeforeImport);
        store = ensureSyncIdentity(getStore());
        captureCurrentGame(store.game);
        importRecord = store.syncState.accountImports[accountKey];
        remote = await api.snapshot();
      }
      let localGames = gamesFromLocalStore(store);
      let chosenLocalGame;

      for (const game of remote.games) {
        store.syncState.gameAccounts[game.id] = {
          ...(store.syncState.gameAccounts[game.id] || {}),
          [accountKey]: true,
        };
        const local = localGames.find((item) => item.id === game.id);
        if (
          !local &&
          store.syncState.backups.some(
            (backup) => backup.id === game.id && sameProgress(backup, game),
          )
        )
          continue;
        if (!local) chosenLocalGame = (await pullGame(game, store)) || chosenLocalGame;
        if (store.syncState.conflict) {
          save(store);
          return false;
        }
      }
      const remoteGames = new Map(remote.games.map((game) => [game.id, game]));
      localGames = gamesFromLocalStore(store);
      if (store.syncState.imported || chosenLocalGame) {
        for (const game of localGames.filter(
          (item) =>
            item.id === chosenLocalGame ||
            (store.syncState.imported && isGameAuthorized(store, item.id, accountKey)),
        )) {
          const currentRemote = remoteGames.get(game.id);
          const reconciled = await reconcileGame(game, currentRemote, store);
          if (store.syncState.conflict) {
            save(store);
            return false;
          }
          if (!reconciled) continue;
          if (game.id === store.game?.id || !['active'].includes(reconciled.status)) {
            if (game.id === store.game?.id) store.game = reconciled;
            if (reconciled.status !== 'active') {
              const done = new Map((store.completedGames || []).map((item) => [item.id, item]));
              done.set(reconciled.id, reconciled);
              store.completedGames = [...done.values()].slice(-5000);
            }
          }
        }
      }
      if (leaseBlocked) {
        save(store);
        return false;
      }
      store.stats = mergeStats(localStats(store), remote.stats || {});
      if (importRecord.status === 'complete' && statsCovered(store.stats, remote.stats || {})) {
        store.syncState.statsAccounts[accountKey] = statsDigest(store.stats);
      }
      store.syncState.lastSyncedAt = now();
      store.syncState.conflict = null;
      save(store);
      retryDelay = RETRY_MIN;
      retryCount = 0;
      onStatus('synced', user, { lastSyncedAt: store.syncState.lastSyncedAt });
      return true;
    } catch (error) {
      const failureKind = errorKind(error);
      if (error.status === 401) {
        user = null;
        onStatus('expired', null);
        return false;
      }
      if (
        error.endpoint?.includes('/import') &&
        ['import-data', 'invalid-local-data'].includes(failureKind)
      ) {
        const failedStore = ensureSyncIdentity(getStore());
        const accountKey = user?.accountKey || user?.username;
        const record = failedStore.syncState.accountImports[accountKey];
        if (record) {
          record.status = 'failed';
          record.error = { status: error.status || 0, kind: failureKind };
          try {
            save(failedStore);
          } catch {
            // Keep local game data available for a later manual retry.
          }
        }
      }
      onStatus('error', user, {
        kind: failureKind,
        status: error.status || 0,
        endpoint: error.endpoint || '',
      });
      if (['network', 'server', 'rate-limit'].includes(failureKind) && retryCount < RETRY_LIMIT) {
        retryCount++;
        schedule(retryDelay, true, true);
        retryDelay = Math.min(retryDelay * 2, RETRY_MAX);
      }
      return false;
    }
  }

  function resolvePendingConflict(choice) {
    if (!getStore().syncState?.conflict || !['local', 'remote'].includes(choice)) return false;
    return syncNow({ manual: true, conflictChoice: choice });
  }

  function importLocalNow() {
    return syncNow({ manual: true, importLocal: true });
  }

  function authorizeLocalGame(gameID) {
    if (!user || !gameID) return;
    const store = ensureSyncIdentity(getStore());
    const accountKey = user.accountKey || user.username;
    store.syncState.gameAccounts[gameID] = {
      ...(store.syncState.gameAccounts[gameID] || {}),
      [accountKey]: true,
    };
    save(store);
  }

  function logoutLocal() {
    user = null;
    if (timer !== null) clearTimeoutFn(timer);
    timer = null;
    queuedOptions = undefined;
    retryCount = 0;
    onStatus('guest', null);
  }

  return {
    authenticate,
    checkSession,
    accountStarted,
    syncNow,
    importLocalNow,
    authorizeLocalGame,
    schedule,
    resolvePendingConflict,
    logoutLocal,
    get user() {
      return user;
    },
    get canRetry() {
      return retryCount < RETRY_LIMIT;
    },
    get importAvailable() {
      const accountKey = user?.accountKey || user?.username;
      if (!accountKey) return false;
      const store = getStore();
      const record = store.syncState?.accountImports?.[accountKey];
      return (
        record?.status === 'deferred' ||
        record?.status === 'accepted' ||
        record?.status === 'failed' ||
        importableGames(store, accountKey).some(
          (game) => !isGameAuthorized(store, game.id, accountKey),
        )
      );
    },
  };
}
