export const DEFAULT_LANGUAGE = 'en';
export const SUPPORTED_LANGUAGES = ['de', 'en'];
export const LANGUAGE_STORAGE_KEY = 'sudoku.language.v1';

export function supportedLanguage(value) {
  if (typeof value !== 'string') return null;
  const language = value.trim().toLowerCase().split(/[-_]/, 1)[0];
  return SUPPORTED_LANGUAGES.includes(language) ? language : null;
}

export function detectLanguage(preferences = []) {
  for (const preference of preferences) {
    const language = supportedLanguage(preference);
    if (language) return language;
  }
  return DEFAULT_LANGUAGE;
}

export function readLanguagePreference(storage) {
  try {
    return supportedLanguage((storage || globalThis.localStorage)?.getItem(LANGUAGE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function chooseInitialLanguage(storage, preferences) {
  return readLanguagePreference(storage) || detectLanguage(preferences);
}

export function saveLanguagePreference(language, storage) {
  const supported = supportedLanguage(language);
  if (!supported) return false;
  try {
    (storage || globalThis.localStorage).setItem(LANGUAGE_STORAGE_KEY, supported);
    return true;
  } catch {
    return false;
  }
}

export function createTranslator(messages, fallbackMessages = messages) {
  return (key, params = {}) => {
    const path = key.split('.');
    const lookup = (catalog) => path.reduce((current, part) => current?.[part], catalog);
    const localized = lookup(messages);
    const value = typeof localized === 'string' ? localized : lookup(fallbackMessages);
    if (typeof value !== 'string') return key;
    return value.replace(/\{([^}]+)\}/g, (match, name) =>
      Object.hasOwn(params, name) ? String(params[name]) : match,
    );
  };
}

export async function fetchLocale(language, fetcher = globalThis.fetch) {
  const supported = supportedLanguage(language) || DEFAULT_LANGUAGE;
  const response = await fetcher(`/locales/${supported}.json`, { cache: 'force-cache' });
  if (!response.ok) throw new Error('locale unavailable');
  return response.json();
}

export function applyTranslations(root, translate) {
  root.querySelectorAll('[data-i18n]').forEach((element) => {
    element.textContent = translate(element.dataset.i18n);
  });

  for (const attribute of ['aria-label', 'title', 'placeholder']) {
    root.querySelectorAll(`[data-i18n-${attribute}]`).forEach((element) => {
      element.setAttribute(attribute, translate(element.dataset[dataKey(attribute, 'i18n')]));
    });
  }
}

function dataKey(attribute, prefix) {
  const suffix = attribute
    .split('-')
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
  return prefix + suffix;
}
