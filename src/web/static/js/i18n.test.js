import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  applyTranslations,
  chooseInitialLanguage,
  createTranslator,
  detectLanguage,
  fetchLocale,
  LANGUAGE_STORAGE_KEY,
  readLanguagePreference,
  saveLanguagePreference,
} from './i18n.js';

const locales = Object.fromEntries(
  ['de', 'en'].map((language) => [
    language,
    JSON.parse(readFileSync(new URL(`../../locales/${language}.json`, import.meta.url), 'utf8')),
  ]),
);

function flatten(value, prefix = '', output = {}) {
  for (const [key, nested] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof nested === 'string') output[path] = nested;
    else flatten(nested, path, output);
  }
  return output;
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
  };
}

test('browser language detection supports German and English with English fallback', () => {
  assert.equal(detectLanguage(['fr-CA', 'en-US']), 'en');
  for (const variant of ['de-DE', 'de-AT', 'de-CH']) {
    assert.equal(detectLanguage(['fr-FR', variant, 'en-GB']), 'de');
  }
  assert.equal(detectLanguage(['en-GB', 'de-DE']), 'en');
  assert.equal(detectLanguage(['fr-FR']), 'en');
  assert.equal(detectLanguage([undefined]), 'en');
  assert.equal(detectLanguage(), 'en');
});

test('manual language preference is stored and takes precedence over browser settings', () => {
  const storage = memoryStorage();
  assert.equal(chooseInitialLanguage(storage, ['en-US']), 'en');
  assert.equal(saveLanguagePreference('de', storage), true);
  assert.equal(readLanguagePreference(storage), 'de');
  assert.equal(chooseInitialLanguage(storage, ['en-US']), 'de');
  assert.equal(chooseInitialLanguage(storage, ['fr-FR']), 'de');
  assert.equal(storage.getItem(LANGUAGE_STORAGE_KEY), 'de');
  assert.equal(saveLanguagePreference('en', storage), true);
  assert.equal(chooseInitialLanguage(storage, ['de-CH']), 'en');
  assert.equal(saveLanguagePreference('fr', storage), false);
});

test('German and English locale files have matching keys', () => {
  assert.deepEqual(
    Object.keys(flatten(locales.de)).sort(),
    Object.keys(flatten(locales.en)).sort(),
  );
});

test('removed undo and redo controls have no translations or keyboard hints', () => {
  for (const language of ['de', 'en']) {
    assert.equal(locales[language].game.undo, undefined);
    assert.equal(locales[language].game.redo, undefined);
    assert.doesNotMatch(locales[language].game.keyboardHint, /undo|redo|rückgängig|wiederholen/i);
  }
});

test('all translation references in templates and client code exist in both locales', () => {
  const templateDirectory = new URL('../../../internal/web/templates/', import.meta.url);
  const templateSources = readdirSync(templateDirectory).map((name) =>
    readFileSync(new URL(name, templateDirectory), 'utf8'),
  );
  const appSource = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
  const referenced = new Set();
  const keyPattern =
    /['"]((?:app|nav|language|theme|game|stats|settings|errors|footer)(?:\.[A-Za-z]+)+)['"]/g;

  for (const source of [...templateSources, appSource]) {
    for (const match of source.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) {
      referenced.add(match[1]);
    }
    for (const match of source.matchAll(/\.Texts\.([a-zA-Z0-9_.]+)/g)) {
      referenced.add(match[1]);
    }
  }
  for (const match of appSource.matchAll(keyPattern)) referenced.add(match[1]);

  for (const language of ['de', 'en']) {
    const available = flatten(locales[language]);
    for (const key of referenced) assert.ok(available[key], `${language}.json is missing ${key}`);
  }
});

test('translator replaces named parameters and safely returns unknown keys', () => {
  const translate = createTranslator(locales.en);
  assert.equal(translate('game.mistakesCount', { count: 2 }), '2 / 3');
  assert.equal(
    translate('game.resultWonMessage', { time: '04:20', mistakes: 1 }),
    'Time: 04:20 · mistakes: 1',
  );
  assert.equal(translate('not.a.key'), 'not.a.key');
});

test('switching language preserves active game storage and loads only locale data', async () => {
  const gameState = JSON.stringify({
    game: { startedAt: 123, mistakes: 1, notes: [[3]], status: 'active' },
    stats: { played: 4, won: 2 },
  });
  const storage = memoryStorage({ 'sudoku.app.v1': gameState });
  const requested = [];
  const translations = await fetchLocale('en', async (url) => {
    requested.push(url);
    return { ok: true, json: async () => locales.en };
  });

  assert.equal(saveLanguagePreference('en', storage), true);
  assert.equal(storage.getItem('sudoku.app.v1'), gameState);
  assert.equal(storage.getItem(LANGUAGE_STORAGE_KEY), 'en');
  assert.deepEqual(requested, ['/locales/en.json']);
  assert.equal(createTranslator(translations)('nav.game'), 'Game');
});

test('HTMX-swapped fragments can be translated with the active locale', () => {
  const textElement = {
    dataset: { i18n: 'stats.title' },
    textContent: '',
  };
  const labelElement = {
    dataset: { i18nAriaLabel: 'game.boardLabel' },
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
  };
  const fragment = {
    querySelectorAll(selector) {
      if (selector === '[data-i18n]') return [textElement];
      if (selector === '[data-i18n-aria-label]') return [labelElement];
      return [];
    },
  };

  applyTranslations(fragment, createTranslator(locales.en));

  assert.equal(textElement.textContent, 'Statistics');
  assert.equal(labelElement.attributes['aria-label'], 'Sudoku board, 9 by 9');
});

test('missing translations use English without replacing available German text', () => {
  const translate = createTranslator({ game: { boardLabel: 'Sudoku-Spielfeld' } }, locales.en);
  assert.equal(translate('game.boardLabel'), 'Sudoku-Spielfeld');
  assert.equal(translate('game.mistakesCount', { count: 2 }), '2 / 3');
  assert.equal(translate('not.a.key'), 'not.a.key');
});

test('locale loading defaults to English for unsupported or missing languages', async () => {
  for (const language of ['fr-FR', undefined]) {
    const messages = await fetchLocale(language, async (url) => {
      assert.equal(url, '/locales/en.json');
      return { ok: true, json: async () => locales.en };
    });
    assert.equal(messages, locales.en);
  }
});
