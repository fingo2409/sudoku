import { MAX_ELAPSED_MS, normalizeElapsedMs } from './timer.js';

export const STORAGE_KEY = 'sudoku.app.v1';
export const DIFFICULTIES = ['easy', 'medium', 'hard', 'expert'];

export function validBoard(board) {
  if (
    !Array.isArray(board) ||
    board.length !== 81 ||
    board.some((n) => !Number.isInteger(n) || n < 0 || n > 9)
  )
    return false;
  for (let i = 0; i < 81; i++) {
    const n = board[i];
    if (!n) continue;
    const r = Math.floor(i / 9),
      c = i % 9;
    for (let j = 0; j < 9; j++)
      if ((j !== c && board[r * 9 + j] === n) || (j !== r && board[j * 9 + c] === n)) return false;
    for (let rr = Math.floor(r / 3) * 3; rr < Math.floor(r / 3) * 3 + 3; rr++)
      for (let cc = Math.floor(c / 3) * 3; cc < Math.floor(c / 3) * 3 + 3; cc++)
        if ((rr !== r || cc !== c) && board[rr * 9 + cc] === n) return false;
  }
  return true;
}

export function validGame(g) {
  if (
    !g ||
    typeof g !== 'object' ||
    typeof g.id !== 'string' ||
    !DIFFICULTIES.includes(g.difficulty)
  )
    return false;
  if (
    !validBoard(g.puzzle) ||
    !validBoard(g.solution) ||
    g.solution.some((n) => n === 0) ||
    !Array.isArray(g.values) ||
    g.values.length !== 81 ||
    g.values.some((n) => !Number.isInteger(n) || n < 0 || n > 9)
  )
    return false;
  if (
    !g.puzzle.every((n, i) => !n || n === g.solution[i]) ||
    !g.values.every(
      (n, i) => !g.puzzle[i] || n === g.puzzle[i] || (g.status === 'active' && n === 0),
    )
  )
    return false;
  if (
    !Number.isInteger(g.mistakes) ||
    g.mistakes < 0 ||
    g.mistakes > 3 ||
    !['active', 'won', 'lost'].includes(g.status)
  )
    return false;
  if (
    !Number.isFinite(g.startedAt) ||
    !Number.isFinite(g.elapsedMs) ||
    g.elapsedMs < 0 ||
    !Array.isArray(g.notes) ||
    g.notes.length !== 81 ||
    g.notes.some(
      (ns) => !Array.isArray(ns) || ns.some((n) => !Number.isInteger(n) || n < 1 || n > 9),
    )
  )
    return false;
  if (g.status === 'lost' && g.mistakes !== 3) return false;
  if (g.status === 'won' && g.values.some((n, i) => n !== g.solution[i])) return false;
  if (g.status === 'active' && g.mistakes >= 3) return false;
  return true;
}

function normalizeGameTime(game) {
  if (!game) return null;
  return {
    ...game,
    startedAt: Number.isFinite(game.startedAt) ? Math.floor(game.startedAt) : game.startedAt,
    elapsedMs:
      game.elapsedMs <= MAX_ELAPSED_MS ? normalizeElapsedMs(game.elapsedMs) : game.elapsedMs,
    ...(Number.isFinite(game.updatedAt) ? { updatedAt: Math.floor(game.updatedAt) } : {}),
    ...(Number.isFinite(game.version) ? { version: Math.floor(game.version) } : {}),
  };
}

function normalizeStatsTimes(stats) {
  const result = { ...stats };
  for (const field of ['best', 'totals']) {
    result[field] = Object.fromEntries(
      Object.entries(stats?.[field] || {}).map(([difficulty, value]) => [
        difficulty,
        Number.isFinite(value) && value >= 0 && value <= MAX_ELAPSED_MS
          ? normalizeElapsedMs(value)
          : value,
      ]),
    );
  }
  return result;
}

const emptySyncState = () => ({
  importId: '',
  deviceId: '',
  imported: false,
  gameVersions: {},
  gameAccounts: {},
  leases: {},
  backups: [],
  lastSyncedAt: null,
});

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function restoreSyncState(value) {
  const state = objectOrEmpty(value);
  const accountImports = {};
  for (const [accountKey, record] of Object.entries(objectOrEmpty(state.accountImports))) {
    if (
      record &&
      typeof record === 'object' &&
      ['undecided', 'deferred', 'accepted', 'complete', 'failed'].includes(record.status) &&
      typeof record.importId === 'string'
    )
      accountImports[accountKey] = {
        status: record.status,
        importId: record.importId,
        ...(record.error ? { error: record.error } : {}),
      };
  }
  return {
    ...emptySyncState(),
    importId: typeof state.importId === 'string' ? state.importId : '',
    deviceId: typeof state.deviceId === 'string' ? state.deviceId : '',
    imported: state.imported === true,
    gameVersions: objectOrEmpty(state.gameVersions),
    gameAccounts: objectOrEmpty(state.gameAccounts),
    statsAccounts: objectOrEmpty(state.statsAccounts),
    leases: objectOrEmpty(state.leases),
    backups: Array.isArray(state.backups) ? state.backups : [],
    lastSyncedAt: Number.isFinite(state.lastSyncedAt) ? state.lastSyncedAt : null,
    ...(typeof state.account === 'string' ? { account: state.account } : {}),
    ...(state.conflict ? { conflict: state.conflict } : {}),
    ...(state.deferredImport === true ? { deferredImport: true } : {}),
    accountImports,
  };
}

function emptyStats() {
  return { played: 0, won: 0, lost: 0, best: {}, totals: {}, counts: {}, completedIds: [] };
}

export function loadStore(storage) {
  try {
    const parsed = JSON.parse((storage || globalThis.localStorage).getItem(STORAGE_KEY));
    if (!parsed || parsed.version !== 1)
      return {
        version: 1,
        game: null,
        stats: emptyStats(),
        theme: 'system',
        autoCleanNotes: true,
        completedGames: [],
        syncState: emptySyncState(),
      };
    const game = validGame(parsed.game) ? normalizeGameTime(parsed.game) : null;
    const raw = parsed.stats;
    const statNumber = (value) => Number.isInteger(value) && value >= 0;
    const statMap = (value) =>
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      DIFFICULTIES.every(
        (d) => value[d] === undefined || (Number.isFinite(value[d]) && value[d] >= 0),
      );
    const validStats =
      raw &&
      statNumber(raw.played) &&
      statNumber(raw.won) &&
      statNumber(raw.lost) &&
      raw.won + raw.lost <= raw.played &&
      statMap(raw.best) &&
      statMap(raw.totals) &&
      statMap(raw.counts) &&
      Array.isArray(raw.completedIds) &&
      raw.completedIds.every((id) => typeof id === 'string');
    const stats = validStats ? normalizeStatsTimes({ ...emptyStats(), ...raw }) : emptyStats();
    return {
      version: 1,
      game,
      stats,
      theme: ['system', 'light', 'dark'].includes(parsed.theme) ? parsed.theme : 'system',
      autoCleanNotes: typeof parsed.autoCleanNotes === 'boolean' ? parsed.autoCleanNotes : true,
      completedGames: Array.isArray(parsed.completedGames)
        ? parsed.completedGames.filter(validGame).map(normalizeGameTime).slice(-5000)
        : [],
      syncState: restoreSyncState(parsed.syncState),
    };
  } catch {
    return {
      version: 1,
      game: null,
      stats: emptyStats(),
      theme: 'system',
      autoCleanNotes: true,
      completedGames: [],
      syncState: emptySyncState(),
    };
  }
}

export function saveStore(store, storage) {
  try {
    const saved = {
      ...store,
      game: validGame(store.game) ? normalizeGameTime(store.game) : store.game,
      completedGames: (store.completedGames || []).map((game) =>
        validGame(game) ? normalizeGameTime(game) : game,
      ),
      stats: normalizeStatsTimes(store.stats || emptyStats()),
    };
    (storage || globalThis.localStorage).setItem(STORAGE_KEY, JSON.stringify(saved));
    return true;
  } catch {
    return false;
  }
}

export function finishStore(store, game, status, elapsedMs) {
  if (!['won', 'lost'].includes(status)) return store;
  const duration = normalizeElapsedMs(elapsedMs);
  const finished = { ...game, status, elapsedMs: duration };
  const stats = {
    ...store.stats,
    best: { ...store.stats.best },
    totals: { ...store.stats.totals },
    counts: { ...store.stats.counts },
    completedIds: [...(store.stats.completedIds || [])],
  };
  if (!stats.completedIds.includes(game.id)) {
    stats.played++;
    if (status === 'won') {
      stats.won++;
      stats.best[game.difficulty] = Math.min(stats.best[game.difficulty] ?? Infinity, duration);
      stats.totals[game.difficulty] = (stats.totals[game.difficulty] || 0) + duration;
      stats.counts[game.difficulty] = (stats.counts[game.difficulty] || 0) + 1;
    }
    if (status === 'lost') stats.lost++;
    stats.completedIds = [...stats.completedIds.slice(-4999), game.id];
  } else return store;
  const completedGames = [
    ...(store.completedGames || []).filter((item) => item.id !== game.id),
    finished,
  ];
  return { ...store, game: finished, stats, completedGames };
}

export function formatTime(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const seconds = String(total % 60).padStart(2, '0');
  const minutes = String(Math.floor(total / 60) % 60).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  return hours
    ? `${String(hours).padStart(2, '0')}:${minutes}:${seconds}`
    : `${minutes}:${seconds}`;
}
