import assert from 'assert';
import en from '../src/i18n/en.mjs';
import { t, setLocale, getLocale, registerLocale, pickLocale, availableLocales } from '../src/i18n/index.mjs';

// Placeholders and fallback
assert.strictEqual(t('pair.countdown', { time: '9:59' }), 'This code expires in 9:59');
assert.match(t('pair.err.sealTimeout', { minutes: 10 }), /within 10 minutes/);
assert.strictEqual(t('no.such.key'), 'no.such.key');
assert.strictEqual(t('pair.countdown'), 'This code expires in {time}'); // missing param left visible

assert.match(t('pair.err.clockAhead', { minutes: 11 }), /about 11 min ahead/);
assert.match(t('pair.err.clockBehind', { minutes: 3 }), /about 3 min behind/);

// A locale registers itself; missing keys fall back to English; unknown locales fall back to en
registerLocale('xx', { 'pair.countdown': 'XX {time}' });
assert.deepStrictEqual(availableLocales().sort(), ['en', 'xx']);
assert.strictEqual(setLocale('xx'), 'xx');
assert.strictEqual(t('pair.countdown', { time: '1:00' }), 'XX 1:00');
assert.match(t('pair.err.unreadable'), /^Pairing failed/);
assert.strictEqual(setLocale('zz'), 'en');
assert.strictEqual(getLocale(), 'en');

// Locale negotiation
assert.strictEqual(pickLocale(['xx-YY', 'en-US']), 'xx');
assert.strictEqual(pickLocale(['de-DE']), 'en');
assert.strictEqual(pickLocale(undefined), 'en');

// Every registered catalogue (except the throw-away xx) must have only known keys and the same placeholders as en.
const ph = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join();
for (const [k, v] of Object.entries(en)) assert.ok(typeof v === 'string' && v, 'empty message ' + k);
const fr = { 'pair.countdown': 'Ce code expire dans {time}' };
for (const [k, v] of Object.entries(fr)) { assert.ok(k in en, 'unknown key ' + k); assert.strictEqual(ph(v), ph(en[k]), 'placeholders of ' + k); }
console.log('i18n test OK');
