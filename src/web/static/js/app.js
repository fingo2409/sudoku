import {
  STORAGE_KEY,
  loadStore,
  saveStore,
  finishStore,
  formatTime,
  DIFFICULTIES,
} from './storage.js';
import { enterNumber, eraseCell, cellHighlights, numberButtonStates } from './game.js';
import { generateId } from './id.js';
import { bindPageLifecycle, createGameTimer } from './timer.js';
import { bindLocalNavigation, viewForPath } from './navigation.js';
import { createAccountAPI, gameProgressDigest } from './accounts.js';
import { createAccountSync } from './account-sync.js';
import {
  acquirePuzzleForNewGame,
  commitReservation,
  fetchOnlinePuzzle,
  getMetadata,
  getPuzzleCounts,
  markPuzzleUsed,
  noteBackendReachability,
  offlineShellReady,
  openPuzzleDatabase,
  pendingStartKey,
  puzzleFingerprint,
  refillPuzzleStock,
  releaseExpiredReservations,
  releaseReservation,
  reservePuzzle,
  RESERVATION_TIMEOUT,
  validPuzzle,
} from './offline.js';
import {
  applyTranslations,
  createTranslator,
  chooseInitialLanguage,
  DEFAULT_LANGUAGE,
  fetchLocale,
  saveLanguagePreference,
  SUPPORTED_LANGUAGES,
} from './i18n.js';

let storedValue = readStoredValue();
let store = loadStore();
let selected = -1;
let notesMode = false;
let currentView = viewForPath(window.location.pathname) || 'game';
let tickHandle;
const timer = createGameTimer({ elapsedMs: store.game?.elapsedMs || 0 });
let language = chooseInitialLanguage(undefined, [
  ...(navigator.languages || []),
  navigator.language,
]);
let translate = (key) => key;
let hasTranslator = false;
let languageRequest = 0;
const localeCache = new Map();
const localeRequests = new Map();
let offlineDB;
const tabId = createTabId();
let connectionOnline = navigator.onLine !== false;
let retryAction = () => window.location.reload();
let alternativeAction = null;
let creatingGame = false;
let stockRefreshPromise;
let accountUser = null;
let accountStatus = 'checking';
let accountStatusDetail = null;
let syncConflictResolver;
let importChoiceResolver;

const $ = (selector, root = document) => root.querySelector(selector);
const blankNotes = () => Array.from({ length: 81 }, () => []);
const accountAPI = createAccountAPI();
const accountSync = createAccountSync({
  api: accountAPI,
  getStore: refreshStore,
  setStore(next) {
    if (!saveStore(next)) return false;
    storedValue = readStoredValue();
    adoptStore(next);
    return true;
  },
  onStatus(status, user, detail) {
    accountStatus = status;
    accountStatusDetail = detail || null;
    if (user) accountUser = user;
    else if (status === 'guest' || status === 'expired' || status === 'offline') accountUser = null;
    renderAccount();
  },
  onImportChoice: showImportDialog,
  onConflict(local, remote) {
    const message = $('#sync-conflict-message');
    if (message) message.textContent = translate('account.conflictDescription');
    const dialog = $('#sync-conflict-dialog');
    if (!dialog) return Promise.resolve('later');
    dialog.showModal();
    return new Promise((resolve) => {
      syncConflictResolver = resolve;
    });
  },
  onLeaseConflict() {
    return Promise.resolve(window.confirm(translate('account.leaseConfirm')));
  },
});

function loadLocale(requestedLanguage) {
  if (localeCache.has(requestedLanguage))
    return Promise.resolve(localeCache.get(requestedLanguage));
  if (!localeRequests.has(requestedLanguage)) {
    const request = fetchLocale(requestedLanguage)
      .then((messages) => {
        localeCache.set(requestedLanguage, messages);
        return messages;
      })
      .finally(() => localeRequests.delete(requestedLanguage));
    localeRequests.set(requestedLanguage, request);
  }
  return localeRequests.get(requestedLanguage);
}

function createTabId() {
  try {
    const existing = sessionStorage.getItem('sudoku.tab.v1');
    if (existing) return existing;
    const id = generateId();
    sessionStorage.setItem('sudoku.tab.v1', id);
    return id;
  } catch {
    return generateId();
  }
}

async function changeLanguage(requestedLanguage, manual = false) {
  const request = ++languageRequest;
  let messages;
  let fallbackMessages;
  try {
    [messages, fallbackMessages] = await Promise.all([
      loadLocale(requestedLanguage),
      loadLocale(DEFAULT_LANGUAGE).catch(() => undefined),
    ]);
  } catch {
    if (hasTranslator) showError('errors.localeLoad');
    return;
  }
  if (request !== languageRequest) return;

  language = requestedLanguage;
  translate = createTranslator(messages, fallbackMessages);
  hasTranslator = true;
  if (manual) saveLanguagePreference(language);
  document.documentElement.lang = language;
  const manifest = $('link[rel="manifest"]');
  if (manifest) manifest.href = `/manifest.webmanifest?lang=${language}`;
  document.title = translate('app.title');
  const description = $('meta[name="description"]');
  if (description) description.content = translate('app.description');
  applyTranslations(document, translate);
  for (const link of document.querySelectorAll('[data-legal-link]')) {
    const url = new URL(link.href);
    url.searchParams.set('lang', language);
    link.href = url.href;
  }
  updateLanguageSwitch();

  if (currentView === 'game') {
    renderBoard();
    renderMeta();
    if (store.game?.status !== 'active') updateResultDialog();
  }
  if (currentView === 'stats') renderStats();
  if (currentView === 'settings') {
    void renderOfflineSettings();
    renderAccount();
  }
  updateOfflineIndicator();
}

function updateLanguageSwitch() {
  document.querySelectorAll('[data-language]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.language === language));
  });
}

function renderAccount() {
  if (currentView !== 'settings') return;
  const anonymous = $('#account-anonymous');
  const authenticated = $('#account-authenticated');
  const status = $('#account-status');
  if (anonymous) anonymous.hidden = !!accountUser;
  if (authenticated) authenticated.hidden = !accountUser;
  const username = $('#account-username');
  if (username) username.textContent = accountUser?.username || '';
  const statusKey = {
    checking: 'account.statusChecking',
    ready: 'account.statusReady',
    syncing: 'account.statusSyncing',
    'another-tab': 'account.statusAnotherTab',
    synced: 'account.statusSynced',
    offline: 'account.statusOffline',
    error: 'account.statusError',
    expired: 'account.statusExpired',
    'lease-held': 'account.statusLeaseHeld',
    conflict: 'account.statusConflict',
    guest: 'account.statusGuest',
  }[accountStatus];
  const errorKey = {
    network: 'account.statusNetworkError',
    auth: 'account.statusExpired',
    conflict: 'account.statusConflict',
    'rate-limit': 'account.statusRateLimit',
    data: 'account.statusDataError',
    'import-data': 'account.statusImportError',
    server: 'account.statusServerError',
    'local-storage': 'account.statusLocalStorageError',
    'invalid-local-data': 'account.statusInvalidLocalData',
  }[accountStatusDetail?.kind];
  if (status)
    status.textContent = translate(errorKey || statusKey || 'account.statusGuest', {
      status: accountStatusDetail?.status || '',
    });
  const importButton = $('#account-import-now');
  if (importButton) importButton.hidden = !accountUser || !accountSync.importAvailable;
  const lastSync = $('#account-last-sync');
  if (lastSync) {
    const timestamp = store.syncState?.lastSyncedAt;
    lastSync.hidden = !timestamp;
    if (timestamp)
      lastSync.textContent = translate('account.lastSynced', {
        time: new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(
          timestamp,
        ),
      });
  }
}

function showImportDialog() {
  const dialog = $('#account-import-dialog');
  if (!dialog) return Promise.resolve(false);
  if (importChoiceResolver) return Promise.resolve(false);
  dialog.showModal();
  return new Promise((resolve) => {
    importChoiceResolver = resolve;
  });
}

function finishImportChoice(accepted) {
  const dialog = $('#account-import-dialog');
  if (dialog?.open) dialog.close();
  const resolve = importChoiceResolver;
  importChoiceResolver = null;
  resolve?.(accepted);
}

function showAccountForm(mode) {
  const form = $('#account-form');
  if (!form) return;
  form.hidden = false;
  form.dataset.mode = mode;
  const confirmLabel = $('#account-password-confirm-label');
  const confirmInput = $('#account-password-confirm');
  const submitLabel = $('#account-submit-label');
  const password = $('#account-password');
  if (confirmLabel) confirmLabel.hidden = mode !== 'register';
  if (confirmInput) {
    confirmInput.hidden = mode !== 'register';
    confirmInput.required = mode === 'register';
  }
  if (password) password.autocomplete = mode === 'register' ? 'new-password' : 'current-password';
  if (submitLabel) {
    const key = mode === 'register' ? 'account.create' : 'account.login';
    submitLabel.dataset.i18n = key;
    submitLabel.textContent = translate(key);
  }
  $('#account-username-input')?.focus();
}

function showAccountError(error) {
  const message = $('#account-message');
  if (!message) return;
  let key = 'account.errorGeneric';
  if (error?.status === 409) key = 'account.errorUsernameTaken';
  else if (error?.status === 400) key = 'account.errorRegistration';
  else if (error?.status === 401) key = 'account.errorLogin';
  else if (error?.status === 403) key = 'account.errorCSRF';
  else if (!navigator.onLine) key = 'account.errorOffline';
  message.textContent = translate(key);
}

function readStoredValue() {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function adoptStore(next) {
  const previous = store.game;
  const game = next.game;
  const switched = previous?.id !== game?.id || previous?.status !== game?.status;
  const changed = switched || gameProgressDigest(previous) !== gameProgressDigest(game);
  store = next;
  if (switched || (game?.status === 'active' && game.elapsedMs > timer.elapsed())) {
    timer.reset(game?.elapsedMs || 0);
    if (document.visibilityState !== 'hidden' && game?.status === 'active') timer.resume();
  }
  if (previous?.id !== game?.id) selected = -1;
  if (changed && currentView === 'game') {
    if (!previous && game) startClock();
    renderBoard();
    renderMeta();
  }
}

function refreshStore() {
  const value = readStoredValue();
  if (value !== storedValue) {
    storedValue = value;
    adoptStore(loadStore({ getItem: () => value }));
  }
  return store;
}

function persist() {
  const next =
    store.game?.status === 'active'
      ? {
          ...store,
          game: { ...store.game, elapsedMs: Math.max(store.game.elapsedMs, timer.elapsed()) },
        }
      : store;
  if (!saveStore(next)) return false;
  storedValue = readStoredValue();
  store = next;
  return true;
}

window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY) refreshStore();
});

function applyTheme(theme = store.theme) {
  store.theme = theme;
  document.documentElement.dataset.theme = theme;
  const themeColor = $('meta[name="theme-color"]');
  if (themeColor)
    themeColor.content = getComputedStyle(document.documentElement)
      .getPropertyValue('--page')
      .trim();
  persist();
}

function parsePuzzle(record) {
  if (!validPuzzle({ ...record, createdAt: record?.createdAt || Date.now() })) return null;
  const parse = (board) => [...board].map((cell) => (cell === '.' ? 0 : Number(cell)));
  return { puzzle: parse(record.puzzle), solution: parse(record.solution) };
}

function removePendingStart(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // A leftover marker is harmless and can be reconciled on a later launch.
  }
}

function writePendingStart(key, marker) {
  const previous = JSON.parse(localStorage.getItem(key) || '{}');
  localStorage.setItem(
    key,
    JSON.stringify({ createdAt: previous.createdAt || Date.now(), tabId, ...previous, ...marker }),
  );
}

async function installGame(record, difficulty, reservationId = null, gameId = generateId()) {
  const boards = parsePuzzle(record);
  if (!boards || record.difficulty !== difficulty) throw new Error('invalid puzzle');
  const pendingKey = reservationId ? pendingStartKey(gameId) : null;
  if (pendingKey) {
    try {
      writePendingStart(pendingKey, {
        gameId,
        reservationId,
        fingerprint: puzzleFingerprint(record.puzzle),
      });
    } catch {
      if (reservationId) await releaseReservation(reservationId, offlineDB);
      throw new Error('local save unavailable');
    }
  }
  const game = {
    id: gameId,
    ...boards,
    values: [...boards.puzzle],
    notes: blankNotes(),
    difficulty,
    mistakes: 0,
    status: 'active',
    startedAt: Date.now(),
    elapsedMs: 0,
  };
  refreshStore();
  const nextStore = { ...store, game };
  if (!saveStore(nextStore)) {
    if (reservationId) {
      await releaseReservation(reservationId, offlineDB);
    }
    if (pendingKey) removePendingStart(pendingKey);
    throw new Error('local save unavailable');
  }
  storedValue = readStoredValue();
  store = nextStore;
  if (accountSync.user) accountSync.authorizeLocalGame(gameId);
  timer.reset();
  if (document.visibilityState !== 'hidden') timer.resume();
  selected = -1;
  notesMode = false;
  persist();
  showGame();
  accountSync.schedule();
  if (reservationId) {
    try {
      if (await commitReservation(reservationId, offlineDB)) removePendingStart(pendingKey);
    } catch {
      // The pending marker lets startup finish this commit after an interruption.
    }
  }
}

async function createGame(difficulty) {
  if (creatingGame) return;
  creatingGame = true;
  try {
    let databaseError = false;
    const selectedPuzzle = await acquirePuzzleForNewGame({
      difficulty,
      fetchOnline: fetchOnlinePuzzle,
      reserveOffline: async (requestedDifficulty) => {
        try {
          if (!offlineDB) offlineDB = await openPuzzleDatabase();
        } catch {
          databaseError = true;
          return null;
        }
        const reservationId = generateId();
        const gameId = generateId();
        const pendingKey = pendingStartKey(gameId);
        try {
          await reconcilePendingStarts();
          writePendingStart(pendingKey, { gameId, reservationId });
          const puzzle = await reservePuzzle(requestedDifficulty, reservationId, offlineDB);
          if (puzzle) {
            return { record: puzzle, reservationId, gameId };
          }
          removePendingStart(pendingKey);
        } catch {
          await releaseReservation(reservationId, offlineDB).catch(() => {});
          removePendingStart(pendingKey);
          databaseError = true;
        }
        return null;
      },
    }).catch((error) => {
      if (error.kind === 'network') {
        connectionOnline = false;
        noteBackendReachability(false);
        updateOfflineIndicator();
        return { source: 'network-failed', error };
      }
      connectionOnline = error.kind === 'http' || error.kind === 'invalid';
      if (connectionOnline) noteBackendReachability(true);
      updateOfflineIndicator();
      return { source: 'server-error', error };
    });

    if (selectedPuzzle.source === 'empty' || selectedPuzzle.source === 'network-failed') {
      await showPuzzleUnavailable(difficulty, databaseError);
      return;
    }
    if (selectedPuzzle.source === 'server-error') {
      const error = selectedPuzzle.error;
      showError(
        error.kind === 'invalid'
          ? 'errors.puzzleInvalid'
          : error.status >= 500
            ? 'errors.puzzleServer'
            : 'errors.puzzleRejected',
      );
      return;
    }

    connectionOnline = selectedPuzzle.source === 'online';
    if (connectionOnline) noteBackendReachability(true);
    updateOfflineIndicator();
    try {
      await installGame(
        selectedPuzzle.record,
        difficulty,
        selectedPuzzle.source === 'offline' ? selectedPuzzle.reservationId : null,
        selectedPuzzle.source === 'offline' ? selectedPuzzle.gameId : generateId(),
      );
    } catch {
      showError('offline.storageUnavailable');
    }
  } finally {
    creatingGame = false;
  }
}

async function showPuzzleUnavailable(difficulty, databaseError) {
  const counts = offlineDB ? await getPuzzleCounts(offlineDB).catch(() => null) : null;
  const hasAlternative = counts && DIFFICULTIES.some((item) => item !== difficulty && counts[item]);
  showError(databaseError ? 'offline.storageUnavailable' : 'offline.exhausted', {
    retry: () => createGame(difficulty),
    alternative: hasAlternative
      ? () => {
          const next = DIFFICULTIES.find((item) => item !== difficulty && counts[item]);
          if (next) {
            const select = $('#difficulty');
            if (select) select.value = next;
            void createGame(next);
          }
        }
      : null,
  });
}

function choose(index) {
  selected = index;
  renderBoard();
}
function input(value) {
  refreshStore();
  if (!store.game || selected < 0 || store.game.status !== 'active') return;
  const duration = elapsed();
  const outcome = enterNumber(store.game, selected, value, notesMode, store.autoCleanNotes);
  store.game = outcome.game;
  const newlyCompletedUnits = outcome.newlyCompletedUnits || [];
  if (outcome.result) conclude(outcome.result, duration);
  else persist();
  accountSync.schedule();
  renderBoard();
  if (newlyCompletedUnits.length) animateCompletedUnits(newlyCompletedUnits);
  renderMeta();
}

function animateCompletedUnits(units) {
  const cells =
    units.length === 1
      ? units[0].cells
      : [...new Set(units.flatMap((unit) => unit.cells))].sort((a, b) => a - b);
  const board = $('#board');
  if (!board || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  cells.forEach((index) => {
    const cell = board.querySelector(`[data-index="${index}"]`);
    if (!cell) return;
    cell.classList.add('success-wave');
    window.setTimeout(() => cell.classList.remove('success-wave'), 700);
  });
}
function erase() {
  refreshStore();
  if (!store.game || selected < 0) return;
  store.game = eraseCell(store.game, selected);
  persist();
  renderBoard();
  accountSync.schedule();
}

function elapsed() {
  return timer.elapsed();
}
function renderMeta() {
  const g = store.game;
  if (!g) return;
  const timer = $('#timer');
  if (timer) timer.textContent = formatTime(elapsed());
  const mistakes = $('#mistakes');
  if (mistakes) {
    mistakes.textContent = translate('game.mistakesCount', { count: g.mistakes });
    mistakes.setAttribute('aria-label', translate('game.mistakesAria', { count: g.mistakes }));
  }
  const difficulty = $('#difficulty');
  if (difficulty) difficulty.value = g.difficulty;
  const noteButton = $('#notes-toggle');
  if (noteButton) {
    noteButton.setAttribute('aria-pressed', String(notesMode));
    noteButton.classList.toggle('selected', notesMode);
  }
}

function renderBoard() {
  const board = $('#board');
  if (!board || !store.game) return;
  const keepFocus = board.contains(document.activeElement);
  const g = store.game;
  board.innerHTML = '';
  for (let i = 0; i < 81; i++) {
    const row = Math.floor(i / 9),
      col = i % 9,
      value = g.values[i];
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'cell';
    cell.setAttribute('role', 'gridcell');
    cell.setAttribute(
      'aria-label',
      value
        ? translate('game.cellValue', { row: row + 1, column: col + 1, value })
        : translate('game.cellEmpty', { row: row + 1, column: col + 1 }),
    );
    cell.dataset.index = String(i);
    if (col === 2 || col === 5) cell.classList.add('box-right');
    if (row === 2 || row === 5) cell.classList.add('box-bottom');
    if (g.puzzle[i]) cell.classList.add('given');
    else cell.classList.add('entered');
    const highlight = cellHighlights(g, i, selected);
    if (highlight.related) cell.classList.add('related');
    if (highlight.sameNumber) cell.classList.add('same-number');
    if (highlight.selected) cell.classList.add('active');
    if (!g.puzzle[i] && value && value !== g.solution[i]) cell.classList.add('wrong');
    if (value) cell.textContent = String(value);
    else if (g.notes[i].length) {
      const notes = document.createElement('span');
      notes.className = 'candidate-grid';
      for (let n = 1; n <= 9; n++) {
        const item = document.createElement('span');
        item.textContent = g.notes[i].includes(n) ? String(n) : '';
        notes.append(item);
      }
      cell.append(notes);
    }
    cell.disabled = g.status !== 'active';
    cell.addEventListener('click', () => choose(i));
    board.append(cell);
  }
  const pad = $('.number-pad');
  if (pad && !pad.childElementCount)
    for (let n = 1; n <= 9; n++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = String(n);
      b.className = 'number-button';
      b.dataset.number = String(n);
      b.setAttribute('aria-label', translate('game.number', { number: n }));
      b.addEventListener('click', () => input(n));
      pad.append(b);
    }
  updateNumberPad();
  $('#notes-toggle')?.classList.toggle('selected', notesMode);
  if (keepFocus && selected >= 0)
    board.querySelector(`[data-index="${selected}"]`)?.focus({ preventScroll: true });
}

function updateNumberPad() {
  const pad = $('.number-pad');
  if (!pad || !store.game) return;

  const states = numberButtonStates(store.game);
  pad.querySelectorAll('.number-button').forEach((button) => {
    const number = Number(button.dataset.number);
    const state = states[number - 1];
    button.disabled = state.disabled;
    button.classList.toggle('complete', state.complete);
    button.setAttribute(
      'aria-label',
      translate(state.complete ? 'game.numberComplete' : 'game.number', { number }),
    );
  });
}

function updateHighlights() {
  const board = $('#board');
  if (!board || !store.game) return;
  board.querySelectorAll('.cell').forEach((cell) => {
    const highlight = cellHighlights(store.game, Number(cell.dataset.index), selected);
    cell.classList.toggle('related', highlight.related);
    cell.classList.toggle('same-number', highlight.sameNumber);
    cell.classList.toggle('active', highlight.selected);
  });
}

function conclude(status, duration) {
  timer.pause();
  const game = store.game;
  store = finishStore(store, game, status, duration);
  persist();
  updateResultDialog(duration);
  $('#result-dialog')?.showModal();
}

function updateResultDialog(duration = store.game?.elapsedMs || 0) {
  const game = store.game;
  if (!game || game.status === 'active') return;
  const won = game.status === 'won';
  $('#result-icon').textContent = won ? '✓' : '×';
  $('#result-kicker').textContent = translate(
    won ? 'game.resultWonKicker' : 'game.resultLostKicker',
  );
  $('#result-title').textContent = translate(won ? 'game.resultWonTitle' : 'game.resultLostTitle');
  $('#result-message').textContent = won
    ? translate('game.resultWonMessage', {
        time: formatTime(duration),
        mistakes: game.mistakes,
      })
    : translate('game.resultLostMessage');
}

function showGame() {
  currentView = 'game';
  if (!store.game) return;
  renderBoard();
  renderMeta();
  if (store.game.status !== 'active') showFinished();
  updateNav();
  startClock();
}
function showFinished() {
  updateResultDialog();
  $('#result-dialog')?.showModal();
}
function showError(key = 'errors.generic', actions = {}) {
  const message = $('#app-error-message');
  const dialog = $('#app-error-dialog');
  if (!message || !dialog) return;

  const errorKey = typeof key === 'string' ? key : 'errors.generic';
  let text = translate(errorKey);
  if (text === errorKey) text = translate('errors.generic');
  if (text === 'errors.generic') text = message.textContent;
  message.textContent = text;
  retryAction = actions.retry || (() => window.location.reload());
  alternativeAction = actions.alternative || null;
  const alternative = $('#app-error-alternative');
  if (alternative) alternative.hidden = !alternativeAction;
  if (!dialog.open) dialog.showModal();
}
function startClock() {
  clearInterval(tickHandle);
  renderMeta();
  tickHandle = setInterval(() => {
    refreshStore();
    if (timer.running) persist();
    renderMeta();
  }, 1000);
}

function updateOfflineIndicator() {
  const indicator = $('#offline-status');
  if (indicator) indicator.classList.toggle('visible', !connectionOnline);
}

async function reconcilePendingStarts() {
  const pending = [];
  const preserveReservations = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key?.startsWith('sudoku.pending.')) pending.push(key);
  }
  for (const key of pending) {
    try {
      const marker = JSON.parse(localStorage.getItem(key));
      if (marker.gameId === store.game?.id) {
        if (marker.reservationId) {
          const committed = await commitReservation(marker.reservationId, offlineDB);
          if (!committed) await markPuzzleUsed(marker.fingerprint, offlineDB);
        } else await markPuzzleUsed(marker.fingerprint, offlineDB);
        removePendingStart(key);
      } else if (marker.tabId === tabId || Date.now() - marker.createdAt > RESERVATION_TIMEOUT) {
        if (marker.reservationId) await releaseReservation(marker.reservationId, offlineDB);
        removePendingStart(key);
      } else if (marker.reservationId) {
        preserveReservations.push(marker.reservationId);
      }
    } catch {
      // Keep the marker so the next launch can retry reconciliation.
    }
  }
  for (let index = 0; index < localStorage.length; index++) {
    try {
      const key = localStorage.key(index);
      if (!key?.startsWith('sudoku.pending.')) continue;
      const marker = JSON.parse(localStorage.getItem(key) || '{}');
      if (marker.reservationId) preserveReservations.push(marker.reservationId);
    } catch {
      // Ignore unrelated or damaged localStorage entries.
    }
  }
  await releaseExpiredReservations(offlineDB, Date.now(), preserveReservations);
}

async function initializeOffline() {
  try {
    offlineDB = await openPuzzleDatabase();
    await reconcilePendingStarts();
  } catch {
    // Online play remains available when local puzzle storage cannot be opened.
  }
  updateOfflineIndicator();
  void refreshOfflineStock();
  if (navigator.serviceWorker) {
    void navigator.serviceWorker.ready
      .then(() => {
        if (currentView === 'settings') void renderOfflineSettings();
      })
      .catch(() => {});
  }
  if (currentView === 'settings') void renderOfflineSettings();
}

async function refreshOfflineStock({ manual = false, forceProbe = false } = {}) {
  if (stockRefreshPromise) {
    const current = await stockRefreshPromise;
    if (!manual) return current;
  }
  stockRefreshPromise = Promise.resolve().then(async () => {
    if (!offlineDB) {
      try {
        offlineDB = await openPuzzleDatabase();
      } catch {
        renderOfflineSettings();
        if (manual) showError('offline.storageUnavailable');
        return { status: 'storage-error' };
      }
    }
    if (currentView === 'settings') void renderOfflineSettings();
    const result = await refillPuzzleStock({
      database: offlineDB,
      force: manual,
      forceProbe: forceProbe || manual,
      onProgress: () => {
        const status = $('#offline-ready');
        if (status) status.textContent = translate('offline.filling');
      },
    });
    if (result.status === 'unavailable') connectionOnline = false;
    else if (result.status !== 'storage-error') connectionOnline = true;
    updateOfflineIndicator();
    if (currentView === 'settings') void renderOfflineSettings(result);
    if (manual && result.status === 'unavailable') showError('offline.refreshRequiresConnection');
    else if (manual && result.status === 'server-error') showError('offline.refreshFailed');
    return result;
  });
  try {
    return await stockRefreshPromise;
  } finally {
    stockRefreshPromise = undefined;
    if (currentView === 'settings') void renderOfflineSettings();
  }
}

async function renderOfflineSettings(refillResult) {
  const readyElement = $('#offline-ready');
  if (!readyElement) return;
  const countsList = $('#offline-counts');
  const refreshButton = $('#offline-refresh');
  if (refreshButton) refreshButton.disabled = Boolean(stockRefreshPromise);
  const connection = $('#offline-connection');
  if (connection)
    connection.textContent = translate(
      connectionOnline ? 'offline.online' : 'offline.noConnection',
    );
  if (!offlineDB) {
    readyElement.textContent = translate('offline.storageUnavailable');
    countsList?.replaceChildren();
    return;
  }
  try {
    const [counts, shellReady, lastUpdated, previousStatus] = await Promise.all([
      getPuzzleCounts(offlineDB),
      offlineShellReady(),
      getMetadata('lastRefillAt', offlineDB),
      getMetadata('lastRefillStatus', offlineDB),
    ]);
    const total = DIFFICULTIES.reduce((sum, difficulty) => sum + counts[difficulty], 0);
    const hasActiveLocalGame = store.game?.status === 'active';
    const canPlayOffline = shellReady && (total > 0 || hasActiveLocalGame);
    readyElement.textContent = translate(canPlayOffline ? 'offline.ready' : 'offline.notReady');
    countsList?.replaceChildren();
    for (const difficulty of DIFFICULTIES) {
      const item = document.createElement('li');
      item.textContent = translate('offline.difficultyCount', {
        difficulty: translate(`game.${difficulty}`),
        count: counts[difficulty],
      });
      countsList?.append(item);
    }
    const totalItem = document.createElement('li');
    totalItem.textContent = translate('offline.total', { count: total });
    countsList?.append(totalItem);
    const lastUpdatedElement = $('#offline-last-updated');
    if (lastUpdatedElement)
      lastUpdatedElement.textContent = lastUpdated
        ? translate('offline.lastUpdated', {
            time: new Intl.DateTimeFormat(language, {
              dateStyle: 'medium',
              timeStyle: 'short',
            }).format(new Date(lastUpdated)),
          })
        : translate('offline.neverUpdated');
    const refreshStatus = $('#offline-refresh-status');
    const status = refillResult?.status || previousStatus;
    if (refreshStatus) {
      const statusKey =
        status === 'updated'
          ? 'offline.refreshed'
          : status === 'full' || status === 'unchanged'
            ? 'offline.stockFull'
            : status === 'partial'
              ? 'offline.refreshPartial'
              : status
                ? 'offline.refreshFailed'
                : '';
      refreshStatus.textContent = statusKey ? translate(statusKey) : '';
    }
  } catch {
    readyElement.textContent = translate('offline.storageUnavailable');
    countsList?.replaceChildren();
  }
}

bindPageLifecycle(
  timer,
  document,
  window,
  () => {
    refreshStore();
    persist();
    renderMeta();
    accountSync.schedule();
  },
  () => store.game?.status === 'active',
);

function renderStats() {
  const s = store.stats;
  $('#stat-played').textContent = s.played;
  $('#stat-won').textContent = s.won;
  $('#stat-lost').textContent = s.lost;
  $('#stat-rate').textContent = new Intl.NumberFormat(language, {
    style: 'percent',
    maximumFractionDigits: 0,
  }).format(s.played ? s.won / s.played : 0);
  const tbody = $('#stat-times');
  tbody.replaceChildren();
  for (const d of DIFFICULTIES) {
    const tr = document.createElement('tr');
    const best = s.best[d];
    const average = s.counts[d] ? s.totals[d] / s.counts[d] : null;
    for (const text of [
      translate(`game.${d}`),
      best == null ? '—' : formatTime(best),
      average == null ? '—' : formatTime(average),
    ]) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }
}
function updateNav() {
  document
    .querySelectorAll('.nav-link')
    .forEach((link) => link.classList.toggle('active', link.dataset.view === currentView));
}

function activateView(view, { initial = false } = {}) {
  refreshStore();
  const page = $('#page');
  if (!page) return;
  persist();
  if (!initial) {
    const template = $(`#view-template-${view}`);
    if (!template) return;
    page.replaceChildren(template.content.cloneNode(true));
  }
  currentView = view;
  if (hasTranslator) applyTranslations(page, translate);
  clearInterval(tickHandle);
  updateNav();
  if (currentView === 'game') showGame();
  if (currentView === 'stats') {
    store.stats = loadStore().stats;
    renderStats();
  }
  if (currentView === 'settings') {
    store.theme = loadStore().theme;
    const select = $('#theme-select');
    select.value = store.theme;
    const autoClean = $('#auto-clean-notes');
    if (autoClean) autoClean.checked = store.autoCleanNotes;
    renderAccount();
    void renderOfflineSettings();
  }
}

document.addEventListener('click', (event) => {
  refreshStore();
  if (event.target.closest('#app-error-retry')) {
    $('#app-error-dialog')?.close();
    void retryAction();
    retryAction = () => window.location.reload();
    alternativeAction = null;
    return;
  }
  if (event.target.closest('#app-error-alternative')) {
    $('#app-error-dialog')?.close();
    void alternativeAction?.();
    alternativeAction = null;
    return;
  }
  if (event.target.closest('#app-error-close')) {
    $('#app-error-dialog')?.close();
    return;
  }

  const languageButton = event.target.closest('[data-language]');
  if (languageButton) {
    if (languageButton.dataset.language === language) saveLanguagePreference(language);
    else void changeLanguage(languageButton.dataset.language, true);
    return;
  }

  if (event.target.closest('#new-game')) {
    if (store.game?.status === 'active') $('#new-game-dialog')?.showModal();
    else createGame($('#difficulty')?.value || store.game?.difficulty || 'easy').catch(showError);
  }
  if (event.target.closest('#confirm-new-game')) {
    const d = $('#difficulty')?.value || 'easy';
    setTimeout(() => createGame(d).catch(showError), 0);
  }
  if (event.target.closest('#notes-toggle')) {
    notesMode = !notesMode;
    renderMeta();
  }
  if (event.target.closest('#erase')) erase();
  if (event.target.closest('#dialog-new-game')) {
    $('#result-dialog')?.close();
    createGame(store.game?.difficulty || 'easy').catch(showError);
  }
  if (event.target.closest('#dialog-close')) $('#result-dialog')?.close();
  if (event.target.closest('#reset-stats')) {
    if (window.confirm(translate('stats.resetConfirm'))) {
      store.stats = {
        played: 0,
        won: 0,
        lost: 0,
        best: {},
        totals: {},
        counts: {},
        completedIds: [],
      };
      persist();
      renderStats();
    }
  }
  if (event.target.closest('#theme-cycle')) {
    const choices = ['system', 'light', 'dark'];
    applyTheme(choices[(choices.indexOf(store.theme) + 1) % choices.length]);
  }
  if (event.target.closest('#offline-refresh')) {
    void refreshOfflineStock({ manual: true });
  }
  if (event.target.closest('#account-show-register')) showAccountForm('register');
  if (event.target.closest('#account-show-login')) showAccountForm('login');
  if (event.target.closest('#account-cancel')) {
    $('#account-form').hidden = true;
    $('#account-message').textContent = '';
    $('#account-form').reset();
  }
  if (event.target.closest('#account-sync-now')) void accountSync.syncNow({ manual: true });
  if (event.target.closest('#account-import-now')) void accountSync.importLocalNow();
  if (event.target.closest('#account-import-accept')) finishImportChoice(true);
  if (event.target.closest('#account-import-defer')) finishImportChoice(false);
  if (event.target.closest('#account-logout')) {
    void accountAPI
      .logout()
      .then(() => {
        accountSync.logoutLocal();
        renderAccount();
      })
      .catch(showAccountError);
  }
  if (event.target.closest('#account-delete')) {
    if (window.confirm(translate('account.deleteConfirm')))
      void accountAPI
        .deleteAccount()
        .then(() => {
          accountSync.logoutLocal();
          store.syncState = {
            importId: '',
            deviceId: '',
            imported: false,
            gameVersions: {},
            gameAccounts: store.syncState.gameAccounts || {},
            statsAccounts: store.syncState.statsAccounts || {},
            accountImports: store.syncState.accountImports || {},
            leases: {},
            backups: [],
            lastSyncedAt: null,
          };
          persist();
          renderAccount();
        })
        .catch((error) => {
          showAccountError(error);
          if (error?.status >= 500)
            $('#account-message').textContent = translate('account.errorDelete');
        });
  }
  if (event.target.closest('#sync-use-local')) {
    $('#sync-conflict-dialog')?.close();
    syncConflictResolver?.('local');
    syncConflictResolver = null;
  }
  if (event.target.closest('#sync-use-remote')) {
    $('#sync-conflict-dialog')?.close();
    syncConflictResolver?.('remote');
    syncConflictResolver = null;
  }
  if (event.target.closest('#sync-conflict-cancel')) {
    $('#sync-conflict-dialog')?.close();
    syncConflictResolver?.('later');
    syncConflictResolver = null;
  }
});

document.addEventListener('cancel', (event) => {
  if (event.target.id === 'sync-conflict-dialog') {
    event.preventDefault();
    event.target.close();
    syncConflictResolver?.('later');
    syncConflictResolver = null;
  }
  if (event.target.id === 'account-import-dialog') {
    event.preventDefault();
    finishImportChoice(false);
  }
});

document.addEventListener('submit', (event) => {
  if (event.target.id !== 'account-form') return;
  event.preventDefault();
  const form = event.target;
  const mode = form.dataset.mode;
  const username = $('#account-username-input').value.trim();
  const password = $('#account-password').value;
  const confirmation = $('#account-password-confirm').value;
  if (mode === 'register' && password !== confirmation) {
    showAccountError({ status: 400 });
    return;
  }
  const request =
    mode === 'register'
      ? accountAPI.register({ username, password, passwordConfirmation: confirmation })
      : accountAPI.login({ username, password });
  void request
    .then(async (user) => {
      form.reset();
      form.hidden = true;
      $('#account-message').textContent = '';
      await accountSync.accountStarted(user);
      renderAccount();
    })
    .catch(showAccountError);
});

document.addEventListener('change', (event) => {
  refreshStore();
  if (event.target.id === 'auto-clean-notes') {
    store.autoCleanNotes = event.target.checked;
    persist();
    return;
  }
  if (event.target.id === 'theme-select') {
    applyTheme(event.target.value);
    return;
  }
  if (event.target.id !== 'difficulty' || !store.game || store.game.status !== 'active') return;
  const requested = event.target.value;
  if (
    window.confirm(
      translate('game.difficultyChangeConfirm', {
        difficulty: translate(`game.${requested}`),
      }),
    )
  )
    createGame(requested).catch(showError);
  else event.target.value = store.game.difficulty;
});

document.addEventListener('focusin', (event) => {
  const cell = event.target.closest?.('.cell');
  if (!cell || !$('#board')?.contains(cell)) return;
  selected = Number(cell.dataset.index);
  updateHighlights();
});

document.addEventListener('keydown', (event) => {
  if (
    event.target.matches('input, textarea, select, [contenteditable="true"]') ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    currentView !== 'game' ||
    $('dialog[open]')
  )
    return;
  if (event.key >= '1' && event.key <= '9') {
    event.preventDefault();
    input(Number(event.key));
  } else if (event.key === 'Backspace' || event.key === 'Delete') {
    event.preventDefault();
    erase();
  } else if (event.key.toLowerCase() === 'n') {
    notesMode = !notesMode;
    renderMeta();
  } else if (event.key === 'Escape') {
    selected = -1;
    renderBoard();
  } else if (event.key.startsWith('Arrow') && selected >= 0) {
    event.preventDefault();
    const delta = { ArrowUp: -9, ArrowDown: 9, ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const next = selected + delta;
    if (
      next >= 0 &&
      next < 81 &&
      !(Math.abs(delta) === 1 && Math.floor(next / 9) !== Math.floor(selected / 9))
    )
      choose(next);
  }
});

function initializeApplication() {
  try {
    for (const supportedLanguage of SUPPORTED_LANGUAGES)
      void loadLocale(supportedLanguage).catch(() => {});
    void changeLanguage(language);
    applyTheme();
    void accountSync.authenticate();
    if ('serviceWorker' in navigator)
      window.addEventListener('load', () => {
        void navigator.serviceWorker
          .register('/static/sw.js', { scope: '/', updateViaCache: 'none' })
          .then((registration) => registration.update())
          .catch(() => {});
      });
    bindLocalNavigation({ document, window, onNavigate: activateView });
    void initializeOffline().then(() => {
      if (!store.game && currentView === 'game') void createGame('easy');
    });
  } catch {
    showError('errors.initialization');
  }
}

window.addEventListener('online', () => {
  void refreshOfflineStock({ forceProbe: true });
  if (accountSync.user) accountSync.schedule(0, true);
  else void accountSync.authenticate();
});
window.addEventListener('offline', () => {
  connectionOnline = false;
  updateOfflineIndicator();
  if (currentView === 'settings') void renderOfflineSettings();
});
let hadServiceWorkerController = Boolean(navigator.serviceWorker?.controller);
let reloadingForWorkerUpdate = false;
if (navigator.serviceWorker)
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadServiceWorkerController) {
      hadServiceWorkerController = true;
      return;
    }
    if (reloadingForWorkerUpdate) return;
    reloadingForWorkerUpdate = true;
    refreshStore();
    if (persist()) window.location.reload();
    else reloadingForWorkerUpdate = false;
  });
window.addEventListener('pageshow', () => {
  if (document.visibilityState !== 'hidden') {
    void refreshOfflineStock();
    if (accountSync.user) accountSync.schedule(0, true);
    else void accountSync.authenticate();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    void refreshOfflineStock();
    if (accountSync.user) accountSync.schedule(0, true);
  }
});

window.setInterval(() => {
  if (
    document.visibilityState === 'visible' &&
    accountSync.user &&
    store.game?.status === 'active' &&
    accountSync.canRetry
  )
    accountSync.schedule(0, true, true);
}, 60_000);

window.setInterval(
  () => {
    if (document.visibilityState === 'visible' && accountSync.user) void accountSync.checkSession();
  },
  24 * 60 * 60 * 1000,
);

initializeApplication();
