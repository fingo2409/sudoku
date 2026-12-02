export function completedUnits(game) {
  if (!game) return [];

  const units = [];
  for (let row = 0; row < 9; row++) {
    const cells = Array.from({ length: 9 }, (_, col) => row * 9 + col);
    if (cells.every((index) => game.values[index] === game.solution[index]))
      units.push({ id: `row-${row}`, cells });
  }
  for (let col = 0; col < 9; col++) {
    const cells = Array.from({ length: 9 }, (_, row) => row * 9 + col);
    if (cells.every((index) => game.values[index] === game.solution[index]))
      units.push({ id: `column-${col}`, cells });
  }
  for (let boxRow = 0; boxRow < 3; boxRow++) {
    for (let boxCol = 0; boxCol < 3; boxCol++) {
      const cells = [];
      for (let row = boxRow * 3; row < boxRow * 3 + 3; row++)
        for (let col = boxCol * 3; col < boxCol * 3 + 3; col++) cells.push(row * 9 + col);
      if (cells.every((index) => game.values[index] === game.solution[index]))
        units.push({ id: `box-${boxRow}-${boxCol}`, cells });
    }
  }
  return units;
}

export function enterNumber(game, index, value, notesMode = false, autoCleanNotes = true) {
  if (!game || game.status !== 'active' || index < 0 || index > 80 || game.puzzle[index])
    return { game, counted: false, result: null };
  if (numberButtonStates(game)[value - 1]?.complete) return { game, counted: false, result: null };
  const notes = game.notes.map((ns) => [...ns]);
  if (notesMode) {
    if (game.values[index]) return { game, counted: false, result: null };
    const set = new Set(notes[index]);
    if (set.has(value)) set.delete(value);
    else set.add(value);
    notes[index] = [...set].sort();
    return { game: { ...game, notes }, counted: false, result: null };
  }
  if (game.values[index] === value) return { game, counted: false, result: null };
  const values = [...game.values];
  const completedBefore = new Set(completedUnits(game).map((unit) => unit.id));
  values[index] = value;
  notes[index] = [];
  let mistakes = game.mistakes,
    counted = false;
  if (value !== game.solution[index]) {
    mistakes++;
    counted = true;
  }
  const status =
    mistakes >= 3 ? 'lost' : values.every((n, i) => n === game.solution[i]) ? 'won' : 'active';
  if (autoCleanNotes && value === game.solution[index]) {
    const row = Math.floor(index / 9),
      col = index % 9;
    for (let cell = 0; cell < 81; cell++) {
      const cellRow = Math.floor(cell / 9),
        cellCol = cell % 9;
      if (
        cellRow === row ||
        cellCol === col ||
        (Math.floor(cellRow / 3) === Math.floor(row / 3) &&
          Math.floor(cellCol / 3) === Math.floor(col / 3))
      )
        notes[cell] = notes[cell].filter((note) => note !== value);
    }
  }
  const nextGame = { ...game, values, notes, mistakes, status };
  const completedAfter = completedUnits(nextGame);
  return {
    game: nextGame,
    counted,
    result: status === 'active' ? null : status,
    newlyCompletedUnits: completedAfter.filter((unit) => !completedBefore.has(unit.id)),
  };
}

export function eraseCell(game, index) {
  if (!game || game.status !== 'active' || index < 0 || index > 80 || game.puzzle[index])
    return game;
  const values = [...game.values],
    notes = game.notes.map((ns) => [...ns]);
  values[index] = 0;
  notes[index] = [];
  return { ...game, values, notes };
}

export function isGiven(game, index) {
  return !!game?.puzzle[index];
}

export function numberButtonStates(game) {
  const counts = Array(10).fill(0);
  if (game) {
    for (let index = 0; index < 81; index++) {
      const value = game.puzzle[index] || game.values[index];
      if (value >= 1 && value <= 9 && value === game.solution[index]) counts[value]++;
    }
  }

  return Array.from({ length: 9 }, (_, index) => {
    const number = index + 1;
    const complete = counts[number] === 9;
    return { number, complete, disabled: complete || !game || game.status !== 'active' };
  });
}

export function cellHighlights(game, index, selected) {
  if (!game || index < 0 || index > 80)
    return { related: false, sameNumber: false, selected: false };
  const row = Math.floor(index / 9),
    col = index % 9;
  const selectedRow = Math.floor(selected / 9),
    selectedCol = selected % 9;
  const related =
    selected >= 0 &&
    (row === selectedRow ||
      col === selectedCol ||
      (Math.floor(row / 3) === Math.floor(selectedRow / 3) &&
        Math.floor(col / 3) === Math.floor(selectedCol / 3)));
  const selectedValue = selected >= 0 ? game.values[selected] : 0;
  return {
    related,
    sameNumber: !!selectedValue && game.values[index] === selectedValue,
    selected: index === selected,
  };
}
