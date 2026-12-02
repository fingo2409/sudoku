import test from 'node:test';
import assert from 'node:assert/strict';
import { loadStore, saveStore, STORAGE_KEY } from './storage.js';

const solution = [
  ...'534678912672195348198342567859761423426853791713924856961537284287419635345286179',
].map(Number);

function gameWithElapsed(elapsedMs) {
  const puzzle = [...solution];
  puzzle[0] = 0;
  return {
    id: 'local-game-0001',
    difficulty: 'easy',
    puzzle,
    solution: [...solution],
    values: [...puzzle],
    notes: Array.from({ length: 81 }, () => []),
    mistakes: 0,
    status: 'active',
    startedAt: 100,
    elapsedMs,
  };
}

function memoryStorage(initial = null) {
  const values = new Map(initial ? [[STORAGE_KEY, initial]] : []);
  return {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
  };
}

test('account import decisions and sync ownership survive local storage reloads', () => {
  const storage = memoryStorage();
  const original = {
    version: 1,
    game: gameWithElapsed(144096.80000000447),
    completedGames: [],
    stats: {
      played: 2,
      won: 2,
      lost: 0,
      best: { easy: 144096.8 },
      totals: { easy: 300000.9 },
      counts: { easy: 2 },
      completedIds: [],
    },
    syncState: {
      account: 'account-one',
      accountImports: {
        'account-one': { status: 'deferred', importId: 'account-one-import-0001' },
        'account-two': { status: 'complete', importId: 'account-two-import-0001' },
      },
      gameAccounts: { 'local-game-0001': { 'account-one': true } },
      statsAccounts: {
        'account-one':
          '{"played":2,"won":2,"lost":0,"best":{},"totals":{},"counts":{},"completedIds":[]}',
      },
      gameVersions: { 'local-game-0001': { version: 4, digest: 'stable-digest' } },
      lastSyncedAt: 123456,
    },
  };

  assert.equal(saveStore(original, storage), true);
  const restored = loadStore(storage);
  assert.deepEqual(restored.syncState.accountImports, original.syncState.accountImports);
  assert.deepEqual(restored.syncState.gameAccounts, original.syncState.gameAccounts);
  assert.deepEqual(restored.syncState.statsAccounts, original.syncState.statsAccounts);
  assert.deepEqual(restored.syncState.gameVersions, original.syncState.gameVersions);
  assert.equal(restored.syncState.lastSyncedAt, 123456);
  assert.equal(restored.stats.played, 2);
  assert.equal(restored.game.elapsedMs, 144096);
  assert.equal(restored.stats.best.easy, 144096);
  assert.equal(restored.stats.totals.easy, 300000);
});

test('legacy sync metadata does not discard the saved account import decision', () => {
  const storage = memoryStorage(
    JSON.stringify({
      version: 1,
      game: null,
      stats: { played: 1, won: 1, lost: 0, best: {}, totals: {}, counts: {}, completedIds: [] },
      completedGames: [],
      syncState: {
        account: 'account-one',
        imported: true,
        deferredImport: true,
        backups: [{ malformed: true }],
        lastSyncedAt: 'old-format',
      },
    }),
  );

  const restored = loadStore(storage);
  assert.equal(restored.stats.played, 1);
  assert.equal(restored.syncState.account, 'account-one');
  assert.equal(restored.syncState.imported, true);
  assert.equal(restored.syncState.deferredImport, true);
  assert.equal(restored.syncState.lastSyncedAt, null);
});
