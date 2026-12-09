/**
 * Tiny i18n loader. English is bundled and is the fallback; other locales register themselves
 * with registerLocale() (a src/i18n/<lang>.mjs imported below once a translation exists).
 * Nothing here touches the wire format, files or the pairing contract: it only picks UI text.
 */
import en from './en.mjs';

const catalogues = { en };
let current = 'en';

/** Adds (or replaces) a catalogue, e.g. registerLocale('fr', fr). */
export function registerLocale(lang, messages) {
  catalogues[lang] = messages;
}

export function availableLocales() {
  return Object.keys(catalogues);
}

/** Best supported locale for a BCP-47 list such as navigator.languages; 'en' when none matches. */
export function pickLocale(requested) {
  for (const tag of [].concat(requested || [])) {
    const lang = String(tag).toLowerCase().split('-')[0];
    if (catalogues[lang]) return lang;
  }
  return 'en';
}

export function setLocale(lang) {
  current = catalogues[lang] ? lang : 'en';
  return current;
}

export function getLocale() {
  return current;
}

/** Message for `key` with {name} placeholders filled; falls back to English, then to the key. */
export function t(key, params) {
  const msg = (catalogues[current] && catalogues[current][key]) ?? en[key] ?? key;
  return String(msg).replace(/\{(\w+)\}/g, (m, name) => (params && name in params ? String(params[name]) : m));
}

/** Fills static HTML: elements with data-i18n="key" get textContent, data-i18n-title="key" the title. */
export function applyStatic(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
}
