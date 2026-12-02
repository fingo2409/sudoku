import test from 'node:test';
import assert from 'node:assert/strict';
import {
  completedUnits,
  enterNumber,
  eraseCell,
  cellHighlights,
  numberButtonStates,
} from './game.js';
import { finishStore, formatTime, loadStore, saveStore, validGame } from './storage.js';

const solution = [
  ...'534678912672195348198342567859761423426853791713924856961537284287419635345286179',
].map(Number);
function game() {
  const puzzle = [...solution];
  for (let digit = 1; digit <= 9; digit++) {
    puzzle[puzzle.indexOf(digit)] = 0;
  }
  return {
    id: 'game-1',
    puzzle,
    solution,
    values: [...puzzle],
    notes: Array.from({ length: 81 }, () => []),
    difficulty: 'easy',
    mistakes: 0,
    status: 'active',
    startedAt: 100,
    elapsedMs: 0,
  };
}

function gameWithMissingCells(cells) {
  const g = game();
  g.puzzle = [...solution];
  g.values = [...solution];
  for (const index of cells) {
    g.puzzle[index] = 0;
    g.values[index] = 0;
  }
  return g;
}

test('rapid inputs to newly selected cells retain each value and mistake count', () => {
  let current = game();
  const cells = current.puzzle.flatMap((value, index) => (value ? [] : [index]));
  current = enterNumber(current, cells[0], 9).game;
  current = enterNumber(current, cells[1], current.solution[cells[1]]).game;
  current = enterNumber(current, cells[2], current.solution[cells[2]]).game;

  assert.equal(current.values[cells[0]], 9);
  assert.equal(current.values[cells[1]], current.solution[cells[1]]);
  assert.equal(current.values[cells[2]], current.solution[cells[2]]);
  assert.equal(current.mistakes, 1);
});

test('rapid note mode changes and normal entries apply to the currently selected cell', () => {
  let current = game();
  const cells = current.puzzle.flatMap((value, index) => (value ? [] : [index]));
  current = enterNumber(current, cells[0], 4, true).game;
  current = enterNumber(current, cells[1], current.solution[cells[1]]).game;
  current = enterNumber(current, cells[2], 7, true).game;
  current = enterNumber(current, cells[2], 7, true).game;

  assert.deepEqual(current.notes[cells[0]], [4]);
  assert.equal(current.values[cells[1]], current.solution[cells[1]]);
  assert.deepEqual(current.notes[cells[2]], []);
  assert.equal(current.mistakes, 0);
});

test('several rapid entries survive a local save and application reload', () => {
  let current = game();
  const cells = current.puzzle.flatMap((value, index) => (value ? [] : [index]));
  for (const index of cells.slice(0, 4))
    current = enterNumber(current, index, current.solution[index]).game;
  const storage = {
    value: '',
    getItem() {
      return this.value;
    },
    setItem(_key, value) {
      this.value = value;
    },
  };
  const saved = {
    version: 1,
    game: current,
    stats: { played: 0, won: 0, lost: 0, best: {}, totals: {}, counts: {}, completedIds: [] },
    theme: 'system',
    autoCleanNotes: true,
  };

  assert.equal(saveStore(saved, storage), true);
  assert.deepEqual(loadStore(storage).game.values, current.values);
});

function enterRemaining(g, index, alsoLeaveEmpty = []) {
  const excluded = new Set([index, ...alsoLeaveEmpty]);
  for (let cell = 0; cell < 81; cell++)
    if (!excluded.has(cell) && !g.values[cell]) g = enterNumber(g, cell, g.solution[cell]).game;
  return g;
}

test('a correct final entry completes and reports its row', () => {
  const g = gameWithMissingCells([...Array.from({ length: 9 }, (_, col) => col), 9]);
  const ready = enterRemaining(g, 0, [9]);
  const result = enterNumber(ready, 0, g.solution[0]);
  assert.deepEqual(
    result.newlyCompletedUnits.map((unit) => unit.id),
    ['row-0'],
  );
  assert.deepEqual(
    result.newlyCompletedUnits[0].cells,
    Array.from({ length: 9 }, (_, col) => col),
  );
});

test('a correct final entry completes and reports its column', () => {
  const g = gameWithMissingCells([...Array.from({ length: 9 }, (_, row) => row * 9), 1]);
  const ready = enterRemaining(g, 0, [1]);
  const result = enterNumber(ready, 0, g.solution[0]);
  assert.deepEqual(
    result.newlyCompletedUnits.map((unit) => unit.id),
    ['column-0'],
  );
  assert.deepEqual(
    result.newlyCompletedUnits[0].cells,
    Array.from({ length: 9 }, (_, row) => row * 9),
  );
});

test('a correct final entry completes and reports its 3x3 block', () => {
  const cells = [0, 1, 2, 9, 10, 11, 18, 19, 20, 3, 27];
  const g = gameWithMissingCells(cells);
  const ready = enterRemaining(g, 0, [3, 27]);
  const result = enterNumber(ready, 0, g.solution[0]);
  assert.deepEqual(
    result.newlyCompletedUnits.map((unit) => unit.id),
    ['box-0-0'],
  );
  assert.deepEqual(result.newlyCompletedUnits[0].cells, [0, 1, 2, 9, 10, 11, 18, 19, 20]);
});

test('a full unit containing a wrong number is not complete', () => {
  const g = gameWithMissingCells([0, 1, 10]);
  for (let col = 2; col < 9; col++) g.values[col] = g.solution[col];
  g.values[0] = (g.solution[0] % 9) + 1;
  const result = enterNumber(g, 1, g.solution[1]);
  assert.deepEqual(result.newlyCompletedUnits, []);
  assert.equal(
    completedUnits(result.game).some((unit) => unit.id === 'row-0'),
    false,
  );
});

test('correcting a wrong value reports a unit only when the correction solves it', () => {
  const g = gameWithMissingCells([0, 9]);
  g.values[0] = (g.solution[0] % 9) + 1;
  const result = enterNumber(g, 0, g.solution[0]);
  assert.deepEqual(
    result.newlyCompletedUnits.map((unit) => unit.id),
    ['row-0'],
  );
});

test('one entry can report a newly completed row, column, and block together', () => {
  const cells = new Set([
    ...Array.from({ length: 9 }, (_, col) => col),
    ...Array.from({ length: 9 }, (_, row) => row * 9),
    1,
    2,
    10,
    11,
    19,
    20,
  ]);
  const g = gameWithMissingCells([...cells]);
  const ready = enterRemaining(g, 0);
  const result = enterNumber(ready, 0, g.solution[0]);
  assert.deepEqual(
    result.newlyCompletedUnits.map((unit) => unit.id),
    ['row-0', 'column-0', 'box-0-0'],
  );
});

test('a completed unit is not reported again by a repeated entry', () => {
  const g = gameWithMissingCells([...Array.from({ length: 9 }, (_, col) => col), 9]);
  const ready = enterRemaining(g, 0);
  const completed = enterNumber(ready, 0, g.solution[0]);
  const repeated = enterNumber(completed.game, 0, g.solution[0]);
  assert.ok(completed.newlyCompletedUnits.some((unit) => unit.id === 'row-0'));
  assert.equal(repeated.game, completed.game);
  assert.equal(repeated.newlyCompletedUnits, undefined);
});

test('restoring an already completed unit does not create a new completion event', () => {
  const g = game();
  for (let col = 0; col < 9; col++) g.values[col] = g.solution[col];
  g.puzzle[9] = 0;
  g.values[9] = 0;
  const mock = {
    value: JSON.stringify({
      version: 1,
      game: g,
      stats: { played: 0, won: 0, lost: 0 },
      theme: 'system',
    }),
    getItem() {
      return this.value;
    },
  };

  const restored = loadStore(mock).game;
  assert.ok(completedUnits(restored).some((unit) => unit.id === 'row-0'));
  const repeated = enterNumber(restored, 0, restored.solution[0]);
  assert.equal(repeated.game, restored);
  assert.equal(repeated.newlyCompletedUnits, undefined);
});
test('correct and incorrect entries count once and clear on correction', () => {
  let g = game();
  let result = enterNumber(g, 0, 9);
  assert.equal(result.counted, true);
  assert.equal(result.game.mistakes, 1);
  result = enterNumber(result.game, 0, 9);
  assert.equal(result.game.mistakes, 1);
  result = enterNumber(result.game, 0, 8);
  assert.equal(result.game.mistakes, 2);
  result = enterNumber(result.game, 0, 5);
  assert.equal(result.game.mistakes, 2);
  assert.equal(result.game.status, 'active');
});
test('third new wrong entry loses immediately; erase does not refund', () => {
  let g = game();
  for (const i of [0, 1, 2]) {
    if (g.puzzle[i]) continue;
    const n = (g.solution[i] % 9) + 1;
    g = enterNumber(g, i, n).game;
  }
  assert.equal(g.mistakes, 3);
  assert.equal(g.status, 'lost');
  assert.equal(eraseCell(g, 0), g);
  const active = game(),
    wrong = enterNumber(active, 0, 9).game;
  assert.equal(eraseCell(wrong, 0).values[0], 0);
  assert.equal(eraseCell(wrong, 0).mistakes, 1);
});

test('mistakes survive erasing and reloading the locally saved game', () => {
  const start = game();
  const wrong = enterNumber(start, 0, 9).game;
  const erased = eraseCell(wrong, 0);
  assert.equal(erased.mistakes, 1);

  const mock = {
    value: '',
    getItem() {
      return this.value;
    },
    setItem(_, value) {
      this.value = value;
    },
  };
  const store = {
    version: 1,
    game: erased,
    stats: { played: 0, won: 0, lost: 0, best: {}, totals: {}, counts: {}, completedIds: [] },
    theme: 'system',
    autoCleanNotes: true,
  };
  assert.equal(saveStore(store, mock), true);

  const reloaded = loadStore(mock);
  assert.equal(reloaded.game.mistakes, 1);
  let current = enterNumber(reloaded.game, 1, 4).game;
  assert.equal(current.mistakes, 2);
  current = enterNumber(current, 2, 5).game;
  assert.equal(current.mistakes, 3);
  assert.equal(current.status, 'lost');
  assert.equal(eraseCell(current, 2), current);
});
test('notes toggle candidates and never count as mistakes', () => {
  let g = game();
  let result = enterNumber(g, 0, 4, true);
  assert.deepEqual(result.game.notes[0], [4]);
  assert.equal(result.counted, false);
  result = enterNumber(result.game, 0, 4, true);
  assert.deepEqual(result.game.notes[0], []);
  assert.equal(result.game.mistakes, 0);
  result = enterNumber(result.game, 0, 5);
  assert.deepEqual(result.game.notes[0], []);
});

test('a correct entry cleans matching notes in its row, column, and block only', () => {
  const g = game();
  for (const index of [1, 9, 10, 40]) g.notes[index] = [5, 2];
  const result = enterNumber(g, 0, g.solution[0]);

  for (const index of [1, 9, 10]) assert.deepEqual(result.game.notes[index], [2]);
  assert.deepEqual(result.game.notes[40], [5, 2]);
});

test('a wrong entry does not clean matching notes from related cells', () => {
  const g = game();
  g.notes[1] = [5, 2];
  g.notes[9] = [5];
  g.notes[10] = [5];
  const result = enterNumber(g, 0, 9);

  assert.equal(result.counted, true);
  assert.deepEqual(result.game.notes[1], [5, 2]);
  assert.deepEqual(result.game.notes[9], [5]);
  assert.deepEqual(result.game.notes[10], [5]);
});

test('disabled automatic cleanup preserves peer notes and defaults on for older games', () => {
  const g = game();
  g.notes[1] = [5, 2];
  assert.deepEqual(enterNumber(g, 0, g.solution[0], false, false).game.notes[1], [5, 2]);

  const mock = {
    value: JSON.stringify({
      version: 1,
      game: g,
      stats: { played: 0, won: 0, lost: 0 },
      theme: 'system',
    }),
    getItem() {
      return this.value;
    },
  };
  assert.equal(loadStore(mock).autoCleanNotes, true);
});

test('automatic cleanup setting and game persist in local storage for offline play', () => {
  const g = game();
  g.notes[1] = [5, 2];
  const after = enterNumber(g, 0, g.solution[0]).game;
  const mock = {
    value: '',
    getItem() {
      return this.value;
    },
    setItem(key, value) {
      assert.equal(key, 'sudoku.app.v1');
      this.value = value;
    },
  };
  const saved = {
    version: 1,
    game: after,
    history: { undo: [{ broken: true }], redo: 'old data' },
    autoCleanNotes: false,
    theme: 'system',
    stats: { played: 0, won: 0, lost: 0 },
  };

  assert.equal(saveStore(saved, mock), true);
  const restored = loadStore(mock);
  assert.equal(restored.autoCleanNotes, false);
  assert.equal(Object.hasOwn(restored, 'history'), false);
  assert.equal(restored.game.values[0], g.solution[0]);
  assert.deepEqual(restored.game.notes[1], [2]);
});
test('store restores wrong entries and rejects corrupt data', () => {
  const g = game();
  g.values[0] = 9;
  g.mistakes = 1;
  assert.equal(validGame(g), true);
  const mock = {
    value: JSON.stringify({
      version: 1,
      game: g,
      stats: { played: 0, won: 0, lost: 0 },
      theme: 'system',
    }),
    getItem() {
      return this.value;
    },
    setItem(_, v) {
      this.value = v;
    },
  };
  const loaded = loadStore(mock);
  assert.equal(loaded.game.values[0], 9);
  assert.equal(saveStore(loaded, mock), true);
  mock.value = '{bad';
  assert.equal(loadStore(mock).game, null);
});
test('completed sessions update stats once and format elapsed time', () => {
  const g = game();
  const store = {
    version: 1,
    game: g,
    theme: 'system',
    stats: { played: 0, won: 0, lost: 0, best: {}, totals: {}, counts: {}, completedIds: [] },
  };
  const terminal = { ...g, status: 'won' };
  const done = finishStore(store, terminal, 'won', 65000);
  const repeated = finishStore(done, done.game, 'won', 65000);
  assert.equal(done.stats.won, 1);
  assert.equal(repeated.stats.won, 1);
  assert.equal(done.stats.best.easy, 65000);
  assert.equal(formatTime(3600000), '01:00:00');
});

test('selection highlights its row, column, box and matching number', () => {
  const g = game();
  g.values[0] = 5;
  g.values[10] = 5;
  g.values[40] = 8;
  assert.deepEqual(cellHighlights(g, 10, 0), { related: true, sameNumber: true, selected: false });
  assert.deepEqual(cellHighlights(g, 40, 0), {
    related: false,
    sameNumber: false,
    selected: false,
  });
  assert.deepEqual(cellHighlights(g, 0, 0), { related: true, sameNumber: true, selected: true });
});

test('number completion counts only correct values and responds to removing a value', () => {
  const g = game();
  const cells = g.solution.flatMap((value, index) => (value === 1 ? [index] : []));

  for (const index of cells) {
    g.puzzle[index] = 0;
    g.values[index] = 0;
  }
  for (const index of cells.slice(0, 8)) g.values[index] = 1;

  assert.equal(
    numberButtonStates(g)[0].disabled,
    false,
    'eight values should leave the button active',
  );

  g.values[cells[8]] = 2;
  assert.equal(numberButtonStates(g)[0].disabled, false, 'a wrong red value must not count');

  g.values[cells[8]] = 1;
  assert.equal(
    numberButtonStates(g)[0].disabled,
    true,
    'nine correct values should disable the button',
  );

  g.values[cells[0]] = 0;
  assert.equal(numberButtonStates(g)[0].disabled, false, 'removing a value should reactivate it');
});

test('givens and correct player entries both count toward completion', () => {
  const g = game();
  const cells = g.solution.flatMap((value, index) => (value === 1 ? [index] : []));
  const enteredCell = cells[0];
  g.puzzle[enteredCell] = 0;
  g.values[enteredCell] = 1;

  assert.equal(numberButtonStates(g)[0].disabled, true);
});

test('completed number progress is restored from localStorage', () => {
  const g = game();
  const cells = g.solution.flatMap((value, index) => (value === 1 ? [index] : []));
  for (const index of cells) {
    g.puzzle[index] = 0;
    g.values[index] = 1;
  }

  const mock = {
    value: JSON.stringify({
      version: 1,
      game: g,
      stats: { played: 0, won: 0, lost: 0 },
      theme: 'system',
    }),
    getItem() {
      return this.value;
    },
  };

  const restored = loadStore(mock).game;
  assert.ok(restored);
  assert.equal(numberButtonStates(restored)[0].disabled, true);

  const ignored = enterNumber(restored, 0, 1);
  assert.equal(ignored.game, restored, 'entry of an already completed number should be ignored');
  assert.equal(ignored.counted, false);
});
