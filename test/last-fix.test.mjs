import assert from 'assert';
import { lastFixIso } from '../src/last-fix.mjs';

assert.strictEqual(lastFixIso({ last_fix_ts: '2026-12-08T10:00:00.000Z' }), '2026-12-08T10:00:00.000Z');
assert.strictEqual(lastFixIso({ last_fix_ts: Date.parse('2026-12-08T10:00:00.000Z') }), '2026-12-08T10:00:00.000Z');
for (const bad of [{}, undefined, null, { last_fix_ts: '' }, { last_fix_ts: 'garbage' }, { last_fix_ts: null }]) {
  assert.strictEqual(lastFixIso(bad), '');
}
console.log('last-fix test OK');
