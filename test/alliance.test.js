import test from 'node:test';
import assert from 'node:assert/strict';
import { selection } from '../src/alliance.js';

const seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

test('captains are the top seeds, alliance 1 picks first', () => {
  const s = selection(seeds, 4);
  assert.deepEqual(s.alliances, [[1], [2], [3], [4]]);
  assert.equal(s.picker, 0);
  assert.deepEqual(s.available, [2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('picking a lower captain moves everyone up and promotes the next seed', () => {
  const s = selection(seeds, 4, [{ team: 3, accept: true }]);
  assert.deepEqual(s.alliances, [[1, 3], [2], [4], [5]]);
  assert.equal(s.picker, 1);
  assert.ok(!s.available.includes(1) && !s.available.includes(2)); // no picking up the order
});

test('declined teams cannot be picked but can still become captain', () => {
  const s = selection(seeds, 4, [{ team: 5, accept: false }, { team: 2, accept: true }]);
  assert.deepEqual(s.declined, [5]);
  assert.deepEqual(s.alliances, [[1, 2], [3], [4], [5]]); // 5 promoted to captain
  assert.ok(!s.available.includes(5));
});

test('selection finishes after one pick each and too few teams shrinks the bracket', () => {
  const log = [6, 7, 8, 9].map((team) => ({ team, accept: true }));
  const s = selection(seeds, 4, log);
  assert.ok(s.done);
  assert.deepEqual(s.alliances, [[1, 6], [2, 7], [3, 8], [4, 9]]);
  assert.equal(selection([1, 2, 3], 4).alliances.length, 1);
});
