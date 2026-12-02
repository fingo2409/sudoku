import { generateId } from './id.js';
import { gameDigest, gamesFromLocalStore, syncGamePayload, syncStatsPayload } from './accounts.js';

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

function withGameVersion(game, version) {
  return { ...game, version };
}

function ensureSyncIdentity(store) {
  const accountImports = { ...(store.syncState?.accountImports || {}) };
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
  let syncBaseline = null;
  let leaseBlocked = false;
  let takeoverGameID = '';

  function save(next) {
    // Keep game data edited after this sync started when committing its response.
    if (syncBaseline) {
      const current = getStore();
      const currentGameChanged =
        (current.game?.id || '') !== syncBaseline.gameID ||
        (current.game ? gameDigest(current.game) : '') !== syncBaseline.gameDigest;
      const currentStatsChanged = statsDigest(localStats(current)) !== syncBaseline.statsDigest;
      const changedCompleted = (current.completedGames || []).filter(
        (game) => syncBaseline.completedDigests.get(game.id) !== gameDigest(game),
      );
      if (currentGameChanged || currentStatsChanged || changedCompleted.length) {
        next = { ...next };
        if (currentGameChanged) next.game = current.game;
        if (currentStatsChanged) next.stats = current.stats;
        if (changedCompleted.length) {
          const completed = new Map((next.completedGames || []).map((game) => [game.id, game]));
          for (const game of changedCompleted) completed.set(game.id, game);
          next.completedGames = [...completed.values()].slice(-5000);
        }
      }
    }
    if (setStore(next) === false) {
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
    return gamesFromLocalStore(store).some(
      (game) =>
        isGameAuthorized(store, game.id, accountKey) && gameDigest(game) !== meta[game.id]?.digest,
    );
  }

  function schedule(delay = 500, force = false, isRetry = false) {
    if (!user || timer !== null) return;
    if (!force && !isRetry && getStore().syncState?.imported && !hasLocalChanges()) return;
    if (!isRetry) retryCount = 0;
    timer = setTimeoutFn(() => {
      timer = null;
      void syncNow().catch(() => {});
    }, delay);
  }

  async function authenticate() {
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

  async function importCurrentLocal(store, accountKey, record) {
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
        takeover: force || takeoverGameID === game.id,
      });
      store.syncState.leases[game.id] = lease.leaseToken;
      takeoverGameID = '';
      save(store);
      return lease.leaseToken;
    } catch (error) {
      if (error.status !== 409) throw error;
      const takeover = await onLeaseConflict(game, error.body.leaseExpiresAt);
      if (!takeover) {
        leaseBlocked = true;
        onStatus('lease-held', user, error.body);
        return '';
      }
      return takeLease(game, store, true);
    }
  }

  async function upload(game, store, expectedVersion, forceTakeover = false) {
    let leaseToken = '';
    if (game.status === 'active') {
      leaseToken = await takeLease(game, store, forceTakeover);
      if (!leaseToken) return null;
    }
    const result = await api.putGame(game.id, {
      expectedVersion,
      deviceId: store.syncState.deviceId,
      leaseToken,
      game: syncGamePayload(game),
    });
    store.syncState.gameVersions[game.id] = {
      version: result.version,
      digest: gameDigest(result),
    };
    return result;
  }

  async function pullGame(remote, store) {
    const current = store.game;
    if (remote.status !== 'active') {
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
      await takeLease(remote, store);
      return;
    }
    const choice = await onConflict(current, remote, { kind: 'different-games' });
    if (choice === 'remote') {
      const leaseToken = await takeLease(remote, store);
      if (!leaseToken) return;
      addBackup(store, current);
      store.game = remote;
    } else if (choice === 'local') {
      const lease = await api.acquireLease({
        gameId: remote.id,
        deviceId: store.syncState.deviceId,
        takeover: true,
      });
      store.syncState.leases[remote.id] = lease.leaseToken;
      addBackup(store, remote);
      const uploaded = await upload(current, store, 0, true);
      if (uploaded) store.game = withGameVersion(current, uploaded.version);
      else {
        store.syncState.conflict = { local: current, remote };
        onStatus('conflict', user);
        return;
      }
    } else {
      store.syncState.conflict = { local: current, remote };
      onStatus('conflict', user);
      return;
    }
    store.syncState.gameVersions[remote.id] = {
      version: remote.version,
      digest: gameDigest(remote),
    };
  }

  async function reconcileGame(local, remote, store) {
    if (remote?.status === 'active') {
      const leaseToken = await takeLease(remote, store);
      if (!leaseToken) return null;
    }
    const previous = store.syncState.gameVersions[local.id];
    const localDigest = gameDigest(local);
    const remoteDigest = remote ? gameDigest(remote) : '';
    if (remote && localDigest === remoteDigest) {
      store.syncState.gameVersions[local.id] = { version: remote.version, digest: localDigest };
      return remote;
    }
    if (!remote) {
      const saved = await upload(local, store, 0);
      if (saved) return saved;
      return null;
    }
    const localChanged = previous ? localDigest !== previous.digest : true;
    const remoteChanged = previous ? remote.version !== previous.version : true;
    if (!localChanged && remoteChanged) {
      store.syncState.gameVersions[local.id] = { version: remote.version, digest: remoteDigest };
      return remote;
    }
    if (localChanged && remoteChanged) {
      const choice = await onConflict(local, remote, { kind: 'same-game' });
      if (choice === 'remote') {
        store.syncState.gameVersions[local.id] = { version: remote.version, digest: remoteDigest };
        return remote;
      }
      if (choice !== 'local') {
        store.syncState.conflict = { local, remote };
        onStatus('conflict', user);
        return null;
      }
    }
    try {
      return await upload(local, store, remote.version, localChanged && remoteChanged);
    } catch (error) {
      if (error.status === 409 && error.body.current) {
        const choice = await onConflict(local, error.body.current, { kind: 'race' });
        if (choice === 'remote') {
          store.syncState.gameVersions[local.id] = {
            version: error.body.current.version,
            digest: gameDigest(error.body.current),
          };
          return error.body.current;
        }
        if (choice === 'local') {
          try {
            return await upload(local, store, error.body.current.version, true);
          } catch (retryError) {
            if (retryError.status === 409 && retryError.body.current) {
              store.syncState.conflict = { local, remote: retryError.body.current };
              onStatus('conflict', user);
              return null;
            }
            throw retryError;
          }
        }
        store.syncState.conflict = { local, remote: error.body.current };
        onStatus('conflict', user);
        return null;
      }
      throw error;
    }
  }

  async function syncNow(options = {}) {
    if (!user) return false;
    if (running) {
      // The current request may have used a snapshot from before a local edit.
      runAgain = true;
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
      const shouldRunAgain = runAgain;
      runAgain = false;
      if (shouldRunAgain && user) schedule(0, true);
    }
  }

  async function performSync({ importLocal = false } = {}) {
    if (!user) return false;
    const initialStore = getStore();
    syncBaseline = {
      gameID: initialStore.game?.id || '',
      gameDigest: initialStore.game ? gameDigest(initialStore.game) : '',
      statsDigest: statsDigest(localStats(initialStore)),
      completedDigests: new Map(
        (initialStore.completedGames || []).map((game) => [game.id, gameDigest(game)]),
      ),
    };
    onStatus('syncing', user);
    try {
      let store = ensureSyncIdentity(getStore());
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
      save(store);
      if (store.syncState.conflict) {
        onStatus('conflict', user);
        return false;
      }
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
      if (importRecord.status === 'accepted') {
        await importCurrentLocal(store, accountKey, importRecord);
        store = ensureSyncIdentity(getStore());
        importRecord = store.syncState.accountImports[accountKey];
      }
      let remote = store.syncState.imported ? await api.snapshot() : remoteBeforeImport;
      let remoteGames = new Map(remote.games.map((game) => [game.id, game]));
      let localGames = gamesFromLocalStore(store);

      for (const game of remote.games) {
        store.syncState.gameAccounts[game.id] = {
          ...(store.syncState.gameAccounts[game.id] || {}),
          [accountKey]: true,
        };
        const local = localGames.find((item) => item.id === game.id);
        if (!local && store.syncState.backups.some((backup) => backup.id === game.id)) continue;
        if (!local) await pullGame(game, store);
        if (store.syncState.conflict) {
          save(store);
          return false;
        }
      }
      remote = await api.snapshot();
      remoteGames = new Map(remote.games.map((game) => [game.id, game]));
      localGames = gamesFromLocalStore(store);
      if (store.syncState.imported) {
        for (const game of localGames.filter((item) =>
          isGameAuthorized(store, item.id, accountKey),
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

  async function resolvePendingConflict(choice) {
    const store = ensureSyncIdentity(getStore());
    const conflict = store.syncState.conflict;
    if (!conflict) return false;
    if (choice === 'remote') {
      addBackup(store, conflict.local);
      if (conflict.local.id === store.game?.id) store.game = conflict.remote;
      else {
        const games = new Map((store.completedGames || []).map((game) => [game.id, game]));
        games.set(conflict.remote.id, conflict.remote);
        store.completedGames = [...games.values()].slice(-5000);
      }
      store.syncState.gameVersions[conflict.remote.id] = {
        version: conflict.remote.version,
        digest: gameDigest(conflict.remote),
      };
    } else if (choice === 'local') {
      const result = await upload(conflict.local, store, conflict.remote.version, true);
      if (!result) return false;
      store.syncState.gameVersions[result.id] = {
        version: result.version,
        digest: gameDigest(result),
      };
    } else return false;
    store.syncState.conflict = null;
    save(store);
    schedule(0);
    return true;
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
