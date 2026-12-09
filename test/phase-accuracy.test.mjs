import assert from 'assert';
import { accuracyByCategory, median } from '../src/phase-accuracy.mjs';

assert.strictEqual(median([]), null);
assert.strictEqual(median([3, 1, 2]), 2);
assert.strictEqual(median([4, 1, 2, 3]), 2.5);
const r = accuracyByCategory([
  { cat: 'walking', accs: [5, 7, 9] },
  { cat: 'walking', accs: [20, 30] },
  { cat: 'stopped', accs: [3, 3, 4] },
  { cat: 'vehicle', accs: [] },
  { cat: 'vehicle', accs: [NaN, undefined] },
]);
assert.deepStrictEqual(Object.keys(r).sort(), ['stopped', 'walking']);
assert.strictEqual(r.walking.phases, 2);
assert.strictEqual(r.walking.medianOfMedians, 16); // phase medians 7 and 25
assert.strictEqual(r.walking.pooled, 9); // 5 7 9 20 30
assert.strictEqual(r.walking.min, 7);
assert.strictEqual(r.walking.max, 25);
assert.strictEqual(r.stopped.pooled, 3);
console.log('phase-accuracy test OK');
