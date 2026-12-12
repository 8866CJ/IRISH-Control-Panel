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

test('FTA can force a team onto an alliance; that alliance is skipped when its turn comes', () => {
  // decline, then the FTA puts the decliner on alliance 3 anyway
  const s = selection(seeds, 4, [{ team: 7, accept: false }, { team: 7, alliance: 2, force: true }]);
  assert.deepEqual(s.alliances[2], [3, 7]);
  assert.deepEqual(s.declined, []);
  assert.equal(s.picker, 0); // still alliance 1's turn
  const t = selection(seeds, 4, [{ team: 7, alliance: 2, force: true }, { team: 5, accept: true }, { team: 6, accept: true }]);
  assert.deepEqual(t.alliances, [[1, 5], [2, 6], [3, 7], [4]]);
  assert.equal(t.picker, 3); // alliance 3 was skipped
});

test('forcing a lone captain moves the alliances up; full alliances and own alliance are refused', () => {
  const s = selection(seeds, 4, [{ team: 4, alliance: 0, force: true }]);
  assert.deepEqual(s.alliances, [[1, 4], [2], [3], [5]]);
  assert.equal(s.picker, 1);
  const full = selection(seeds, 4, [{ team: 4, alliance: 0, force: true }, { team: 6, alliance: 0, force: true }, { team: 2, alliance: 1, force: true }]);
  assert.deepEqual(full.alliances, [[1, 4], [2], [3], [5]]);
});
