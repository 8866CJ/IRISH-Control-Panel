import test from 'node:test';
import assert from 'node:assert/strict';
import { matchState, creditFuel, score, rankingPoints, MATCH_LENGTH, COUNT_TYPES, headRefCount } from '../src/game.js';
import * as game from '../src/game.js';

test('timing and shift table', () => {
  assert.deepEqual(matchState(0), ['AUTO', 20, 'red']);
  assert.deepEqual(matchState(21), ['AUTO', 0, 'red']);
  assert.deepEqual(matchState(23), ['TRANSITION', 140, 'blue']);
  assert.deepEqual(matchState(33), ['SHIFT 1', 130, 'red']);
  assert.deepEqual(matchState(58), ['SHIFT 2', 105, 'blue']);
  assert.deepEqual(matchState(133), ['END GAME', 30, 'red']);
  assert.deepEqual(matchState(MATCH_LENGTH), ['END GAME', 0, 'red']);
});

test('FUEL credit: AUTO, delay, TELEOP start, grace after a swap', () => {
  assert.deepEqual(creditFuel('red', 5), ['red', 'auto_fuel']);
  assert.deepEqual(creditFuel('red', 22), ['red', 'auto_fuel']);    // 3s delay still AUTO
  assert.deepEqual(creditFuel('red', 24), ['blue', 'teleop_fuel']); // TRANSITION: swapped
  assert.deepEqual(creditFuel('red', 34), ['blue', 'teleop_fuel']); // 1s into SHIFT 1: grace
  assert.deepEqual(creditFuel('red', 36), ['red', 'teleop_fuel']);  // grace over
  assert.deepEqual(creditFuel('blue', 36), ['blue', 'teleop_fuel']);
  assert.deepEqual(creditFuel('red', MATCH_LENGTH), ['red', 'teleop_fuel']);
});

test('score and ranking points', () => {
  const m = { connection: 1 };
  for (const a of ['red', 'blue']) for (const t of COUNT_TYPES) m[`${a}_${t}`] = 0;
  Object.assign(m, { red_auto_fuel: 5, red_teleop_fuel: 75, red_leave: 2, red_park: 1, blue_minor_foul: 1, blue_major_foul: 1, red_major_foul: 1 });
  m.red_score = score(m, 'red');
  m.blue_score = score(m, 'blue');
  assert.equal(m.red_score, 20 + 150 + 6 + 2 + 2 + 6);
  assert.equal(m.blue_score, 6);
  assert.deepEqual(rankingPoints(m, 'red'), [true, true, true, 6]);
  assert.deepEqual(rankingPoints(m, 'blue'), [false, false, true, 1]);
  m.blue_score = m.red_score;
  assert.equal(rankingPoints(m, 'blue')[3], 2); // tie + connection
});

test('head ref counts are clamped per type', () => {
  assert.equal(headRefCount('park', 5), 2);
  assert.equal(headRefCount('leave', -1), 0);
  assert.equal(headRefCount('minor_foul', 3), 3);
  assert.equal(headRefCount('connection', 4), 1);
  assert.equal(headRefCount('teleop_fuel', 1), null); // FUEL stays with the scorers
  assert.equal(headRefCount('park', 'abc'), null);
});

test('rankingTotals rebuilds RP from ended qual matches only', () => {
  const base = { red_auto_fuel: 0, red_teleop_fuel: 0, red_leave: 0, blue_auto_fuel: 0, blue_teleop_fuel: 0, blue_leave: 0, connection: 0 };
  const m = (o) => ({ ...base, match_type: 'qualification', status: 'completed', red_team1_id: 1, red_team2_id: 2, blue_team1_id: 3, blue_team2_id: 4, red_team1_number: 11, red_team2_number: 22, blue_team1_number: 33, blue_team2_number: 44, ...o });
  const totals = game.rankingTotals([
    m({ red_score: 5, blue_score: 23 }),                                  // blue wins: 3 each
    m({ red_score: 7, blue_score: 7, surrogates: '11' }),                 // tie, team 11 is a surrogate
    m({ red_score: 9, blue_score: 0, status: 'in_progress' }),            // not ended: ignored
    m({ red_score: 9, blue_score: 0, match_type: 'playoff' }),            // playoffs: ignored
  ]);
  assert.deepEqual(Object.fromEntries(totals), { 1: 0, 2: 1, 3: 4, 4: 4 });
});
