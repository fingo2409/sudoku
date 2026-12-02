import { normalizeElapsedMs } from './timer.js';

export class AccountRequestError extends Error {
  constructor(status, message, body = {}, endpoint = '') {
    super(message);
    this.name = 'AccountRequestError';
    this.status = status;
    this.body = body;
    this.endpoint = endpoint;
  }
}

export function createAccountAPI(fetcher = globalThis.fetch) {
  let csrfToken = '';

  async function send(path, options) {
    try {
      return await fetcher(path, options);
    } catch {
      throw new AccountRequestError(0, 'network error', {}, path);
    }
  }

  async function readResponse(response, endpoint) {
    let body = {};
    try {
      body = await response.json();
    } catch {
      // Keep the request failure generic if the server did not return JSON.
    }
    if (!response.ok)
      throw new AccountRequestError(
        response.status,
        body.error || 'request failed',
        body,
        endpoint,
      );
    return body;
  }

  async function csrf() {
    const body = await readResponse(
      await send('/api/auth/csrf', { credentials: 'same-origin', cache: 'no-store' }),
      '/api/auth/csrf',
    );
    csrfToken = body.csrfToken;
    return csrfToken;
  }

  async function request(path, { method = 'GET', body, csrf: requiresCSRF = false } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (requiresCSRF) headers['X-CSRF-Token'] = csrfToken || (await csrf());
    const response = await send(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return readResponse(response, path);
  }

  return {
    csrf,
    me: () => request('/api/auth/me'),
    register: (body) => request('/api/auth/register', { method: 'POST', body, csrf: true }),
    login: (body) => request('/api/auth/login', { method: 'POST', body, csrf: true }),
    logout: () => request('/api/auth/logout', { method: 'POST', body: {}, csrf: true }),
    deleteAccount: () => request('/api/auth/account', { method: 'DELETE', body: {}, csrf: true }),
    snapshot: () => request('/api/sync'),
    importLocal: (body) => request('/api/sync/import', { method: 'POST', body, csrf: true }),
    acquireLease: (body) => request('/api/sync/lease', { method: 'POST', body, csrf: true }),
    putGame: (gameID, body) =>
      request(`/api/sync/games/${encodeURIComponent(gameID)}`, {
        method: 'PUT',
        body,
        csrf: true,
      }),
  };
}

export function gamesFromLocalStore(store) {
  const games = new Map();
  for (const game of store?.completedGames || []) if (game?.id) games.set(game.id, game);
  if (store?.game?.id) games.set(store.game.id, store.game);
  return [...games.values()];
}

export function syncGamePayload(game) {
  const elapsedMs = normalizeElapsedMs(game.elapsedMs);
  if (!Number.isSafeInteger(game.startedAt) || game.startedAt <= 0)
    throw new RangeError('game start time must be a positive integer');
  return {
    id: game.id,
    difficulty: game.difficulty,
    puzzle: game.puzzle,
    solution: game.solution,
    values: game.values,
    notes: game.notes,
    mistakes: game.mistakes,
    status: game.status,
    startedAt: game.startedAt,
    elapsedMs,
    ...(Number.isFinite(game.updatedAt) ? { updatedAt: Math.floor(game.updatedAt) } : {}),
  };
}

export function syncStatsPayload(stats) {
  const normalized = { ...stats };
  for (const field of ['best', 'totals']) {
    normalized[field] = Object.fromEntries(
      Object.entries(stats?.[field] || {}).map(([difficulty, value]) => [
        difficulty,
        normalizeElapsedMs(value),
      ]),
    );
  }
  return normalized;
}

export function gameDigest(game) {
  if (!game) return '';
  const { version, updatedAt, ...localGame } = game;
  return JSON.stringify(localGame);
}
