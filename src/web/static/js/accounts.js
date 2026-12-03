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
      // A successful HTTP header can arrive even if the body is lost in transit.
      if (response.ok) throw new AccountRequestError(0, 'incomplete response', {}, endpoint);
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

  function sharedCSRFToken() {
    const cookies = globalThis.document?.cookie || '';
    return cookies.match(/(?:^|;\s*)sudoku_csrf=([A-Za-z0-9_-]{32,})(?:;|$)/)?.[1];
  }

  async function request(path, { method = 'GET', body, csrf: requiresCSRF = false } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (requiresCSRF) headers['X-CSRF-Token'] = sharedCSRFToken() || csrfToken || (await csrf());
    const options = {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    try {
      return await readResponse(await send(path, options), path);
    } catch (error) {
      // The server rejects CSRF failures before mutating data. Another tab may
      // have rotated the shared cookie between reading it and sending the request.
      if (!requiresCSRF || error.status !== 403 || error.body?.code !== 'csrf_failed') throw error;
      const shared = sharedCSRFToken();
      headers['X-CSRF-Token'] =
        shared && shared !== headers['X-CSRF-Token'] ? shared : await csrf();
      return readResponse(await send(path, options), path);
    }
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

function gameProgress(game) {
  return {
    id: game.id,
    difficulty: game.difficulty,
    puzzle: game.puzzle,
    solution: game.solution,
    values: game.values,
    notes: game.notes.map((notes) => [...notes].sort((a, b) => a - b)),
    mistakes: game.mistakes,
    status: game.status,
    startedAt: game.startedAt,
  };
}

export function syncGamePayload(game) {
  const elapsedMs = normalizeElapsedMs(game.elapsedMs);
  if (!Number.isSafeInteger(game.startedAt) || game.startedAt <= 0)
    throw new RangeError('game start time must be a positive integer');
  return {
    ...gameProgress(game),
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

// Use the wire schema and field order when comparing independently serialized games.
export function gameProgressDigest(game) {
  return game ? JSON.stringify(gameProgress(game)) : '';
}
