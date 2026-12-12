// Single elimination playoffs, FRC style (the bracket FRC used before 2023).
// Pure function: the bracket is rebuilt from the alliance count and the playoff matches
// in the database, so editing a score later just moves the bracket with it.
//
// - Bracket order 1v8, 4v5, 2v7, 3v6; fewer alliances give the top seeds byes.
// - The better seed is red. A series ends when one alliance has `winsNeeded` wins
//   (2 = best of 3). A tie counts for nobody, so the series just gets another match.
// - Each series' matches have match_type = its id ("quarterfinal_2", "semifinal_1", "final")
//   and match_number = game number, so the display reads "Quarterfinal 2 Match 1".

const ROUND = { 1: 'final', 2: 'semifinal', 4: 'quarterfinal', 8: 'eighthfinal' };
export const FINISHED = ['completed', 'finalized'];

/** 1, 8, 4, 5, 2, 7, 3, 6 for 8: each seed meets its mirror, top seeds kept apart. */
export function seedOrder(size) {
  let order = [1];
  while (order.length < size) {
    const sum = order.length * 2 + 1;
    order = order.flatMap((s) => [s, sum - s]);
  }
  return order;
}

export const isPlayoffType = (t) => /^(final|(semifinal|quarterfinal|eighthfinal)_\d+)$/.test(String(t || ''));
export const seriesName = (id) => id.replace(/_(\d+)$/, ' $1').replace(/^\w/, (c) => c.toUpperCase());

/** Alliance numbers per slot: a number, null for a bye, undefined while still to be decided. */
function series(id, a, b, winsNeeded, matches) {
  const s = { id, name: seriesName(id), red: undefined, blue: undefined, redWins: 0, blueWins: 0, winner: undefined, bye: false, games: [], next: null };
  if (a === undefined || b === undefined) {
    // one side still to be decided; show the known one
    s.red = a ?? undefined;
    s.blue = b ?? undefined;
    return s;
  }
  if (a === null || b === null) {
    s.red = a ?? b;
    s.winner = a ?? b;
    s.bye = true;
    return s;
  }
  s.red = Math.min(a, b);
  s.blue = Math.max(a, b);
  s.games = matches.filter((m) => m.match_type === id).sort((x, y) => x.match_number - y.match_number);
  for (const m of s.games) {
    if (!FINISHED.includes(m.status)) continue;
    if (m.red_score > m.blue_score) s.redWins++;
    else if (m.blue_score > m.red_score) s.blueWins++;
  }
  if (s.redWins >= winsNeeded) s.winner = s.red;
  else if (s.blueWins >= winsNeeded) s.winner = s.blue;
  else if (!s.games.some((m) => !FINISHED.includes(m.status))) {
    s.next = { game: Math.max(0, ...s.games.map((m) => m.match_number)) + 1 };
  }
  return s;
}

/** count: alliances (2-8). matches: playoff match rows. Returns rounds of series and the champion. */
export function bracket(count, winsNeeded, matches = []) {
  let size = 2;
  while (size < count) size *= 2;
  let entrants = seedOrder(size).map((s) => (s <= count ? s : null));
  const rounds = [];
  while (entrants.length > 1) {
    const n = entrants.length / 2;
    const round = [];
    for (let i = 0; i < n; i++) {
      const id = n === 1 ? 'final' : `${ROUND[n]}_${i + 1}`;
      round.push(series(id, entrants[2 * i], entrants[2 * i + 1], winsNeeded, matches));
    }
    rounds.push(round);
    entrants = round.map((s) => s.winner);
  }
  const champion = rounds[rounds.length - 1][0].winner;
  return { rounds, champion: champion ?? null };
}
