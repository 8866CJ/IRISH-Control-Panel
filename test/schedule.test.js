import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSchedule } from '../public/static/js/schedule.js';

const range = (n) => Array.from({ length: n }, (_, i) => 100 + i);

function check(teams, perTeam) {
  const s = makeSchedule(teams, perTeam, { tries: 40 });
  assert.equal(s.length, Math.ceil((teams.length * perTeam) / 4), 'match count');
  const counted = new Map(teams.map((t) => [t, 0]));
  let surrogateSlots = 0;
  for (const m of s) {
    const all = [...m.red, ...m.blue];
    assert.equal(new Set(all).size, 4, 'four different teams per match');
    for (const t of all) if (!m.surrogates.includes(t)) counted.set(t, counted.get(t) + 1);
    surrogateSlots += m.surrogates.length;
  }
  for (const [t, n] of counted) assert.equal(n, perTeam, `team ${t} plays ${perTeam} counted matches`);
  assert.equal(surrogateSlots, s.length * 4 - teams.length * perTeam, 'surrogates fill the gap exactly');
  return s;
}

test('every team plays exactly N counted matches, surrogates fill the rest', () => {
  for (const [t, n] of [[4, 1], [5, 4], [6, 4], [7, 3], [8, 4], [13, 5], [24, 10], [30, 12]]) check(range(t), n);
});

test('with plenty of teams nobody plays back to back and partners rarely repeat', () => {
  const s = check(range(16), 6);
  for (let i = 1; i < s.length; i++) {
    const prev = new Set([...s[i - 1].red, ...s[i - 1].blue]);
    assert.ok(![...s[i].red, ...s[i].blue].some((t) => prev.has(t)), `match ${i + 1} has a team from match ${i}`);
  }
  const pairs = new Map();
  for (const m of s) for (const p of [m.red, m.blue]) { const k = [...p].sort().join(); pairs.set(k, (pairs.get(k) || 0) + 1); }
  assert.ok([...pairs.values()].reduce((n, v) => n + v - 1, 0) <= 2, 'at most a couple of repeat partners');
});

test('too few teams is refused', () => {
  assert.throws(() => makeSchedule([1, 2, 3], 2));
});
