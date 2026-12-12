import test from 'node:test';
import assert from 'node:assert/strict';
import { bracket, seedOrder, isPlayoffType, seriesName, rrPairs, roundRobin } from '../src/playoffs.js';

// a finished match in a series: which side won
const won = (match_type, match_number, side) => ({ match_type, match_number, status: 'completed', red_score: side === 'red' ? 10 : side === 'tie' ? 5 : 0, blue_score: side === 'blue' ? 10 : side === 'tie' ? 5 : 0 });

test('FRC bracket order', () => {
  assert.deepEqual(seedOrder(8), [1, 8, 4, 5, 2, 7, 3, 6]);
  assert.deepEqual(seedOrder(4), [1, 4, 2, 3]);
});

test('8 alliances: quarterfinals 1v8 4v5 2v7 3v6, better seed red, first games ready', () => {
  const b = bracket(8, 2);
  assert.equal(b.rounds.length, 3);
  assert.deepEqual(b.rounds[0].map((s) => [s.id, s.red, s.blue]), [['quarterfinal_1', 1, 8], ['quarterfinal_2', 4, 5], ['quarterfinal_3', 2, 7], ['quarterfinal_4', 3, 6]]);
  assert.ok(b.rounds[0].every((s) => s.next?.game === 1));
  assert.equal(b.rounds[1][0].next, null); // semis wait for winners
});

test('best of 3: a series ends at 2 wins, a tie means another game', () => {
  let b = bracket(4, 2, [won('semifinal_1', 1, 'red')]);
  assert.deepEqual(b.rounds[0][0].next, { game: 2 });
  b = bracket(4, 2, [won('semifinal_1', 1, 'red'), won('semifinal_1', 2, 'tie')]);
  assert.deepEqual(b.rounds[0][0].next, { game: 3 });
  b = bracket(4, 2, [won('semifinal_1', 1, 'red'), won('semifinal_1', 2, 'tie'), won('semifinal_1', 3, 'blue'), won('semifinal_1', 4, 'red')]);
  assert.equal(b.rounds[0][0].winner, 1);
  assert.equal(b.rounds[1][0].red, 1); // into the final
  assert.equal(b.rounds[1][0].next, null); // other semi not done
});

test('an unfinished game blocks the next one; scores changed later move the bracket', () => {
  let b = bracket(2, 2, [{ match_type: 'final', match_number: 1, status: 'scheduled', red_score: 0, blue_score: 0 }]);
  assert.equal(b.rounds[0][0].next, null);
  b = bracket(4, 1, [won('semifinal_1', 1, 'red'), won('semifinal_2', 1, 'red')]);
  assert.deepEqual([b.rounds[1][0].red, b.rounds[1][0].blue], [1, 2]);
  b = bracket(4, 1, [won('semifinal_1', 1, 'blue'), won('semifinal_2', 1, 'red')]); // head ref flipped SF1
  assert.deepEqual([b.rounds[1][0].red, b.rounds[1][0].blue], [2, 4]);
});

test('byes: 6 alliances give seeds 1 and 2 a bye; 3 alliances give seed 1 a bye', () => {
  let b = bracket(6, 2);
  assert.deepEqual(b.rounds[0].map((s) => [s.red, s.blue ?? null, s.bye]), [[1, null, true], [4, 5, false], [2, null, true], [3, 6, false]]);
  assert.equal(b.rounds[1][0].red, 1);
  assert.equal(b.rounds[1][0].next, null); // waits for 4v5
  b = bracket(3, 1, [won('semifinal_2', 1, 'blue')]);
  assert.deepEqual([b.rounds[1][0].red, b.rounds[1][0].blue], [1, 3]);
  assert.deepEqual(b.rounds[1][0].next, { game: 1 });
});

test('champion, names and type check', () => {
  const b = bracket(2, 1, [won('final', 1, 'blue')]);
  assert.equal(b.champion, 2);
  assert.equal(seriesName('quarterfinal_3'), 'Quarterfinal 3');
  assert.equal(seriesName('final'), 'Final');
  assert.ok(isPlayoffType('semifinal_2') && isPlayoffType('final') && !isPlayoffType('qualification') && !isPlayoffType('playoff'));
});

test('round robin: every alliance plays every other once, better seed red', () => {
  for (const n of [2, 3, 4, 5, 8]) {
    const pairs = rrPairs(n);
    assert.equal(pairs.length, (n * (n - 1)) / 2);
    assert.equal(new Set(pairs.map((p) => p.join())).size, pairs.length);
    assert.ok(pairs.every(([r, b]) => r < b));
  }
  assert.ok(isPlayoffType('round_robin'));
});

test('round robin standings: wins, then ties, then seed; top 2 play the final', () => {
  // 4 alliances, games in rrPairs order: 1v4, 2v3, 1v3, 2v4, 1v2, 3v4
  const g = (n, side) => won('round_robin', n, side);
  let rr = roundRobin(4, 1, [g(1, 'blue'), g(2, 'red'), g(3, 'tie')]);
  assert.equal(rr.rrDone, false);
  assert.equal(rr.rounds[0][0].next, null); // final waits for the round robin
  rr = roundRobin(4, 1, [g(1, 'blue'), g(2, 'red'), g(3, 'tie'), g(4, 'red'), g(5, 'blue'), g(6, 'blue')]);
  // 1: L T L = 0-2-1, 2: W W W = 3-0-0, 3: L T L = 0-2-1, 4: W L W = 2-1-0
  assert.deepEqual(rr.standings.map((r) => [r.alliance, r.wins, r.losses, r.ties]), [[2, 3, 0, 0], [4, 2, 1, 0], [1, 0, 2, 1], [3, 0, 2, 1]]);
  assert.deepEqual([rr.rounds[0][0].red, rr.rounds[0][0].blue], [2, 4]);
  assert.deepEqual(rr.rounds[0][0].next, { game: 1 });
  rr = roundRobin(4, 1, [g(1, 'blue'), g(2, 'red'), g(3, 'tie'), g(4, 'red'), g(5, 'blue'), g(6, 'blue'), won('final', 1, 'blue')]);
  assert.equal(rr.champion, 4);
  const noFinal = roundRobin(4, 1, [g(1, 'blue'), g(2, 'red'), g(3, 'tie'), g(4, 'red'), g(5, 'blue'), g(6, 'blue')], false);
  assert.equal(noFinal.champion, 2);
  assert.deepEqual(noFinal.rounds, []);
});
