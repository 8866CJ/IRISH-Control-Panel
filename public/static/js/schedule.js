// Qualification schedule: every team plays exactly `perTeam` counted matches, 2 robots per alliance.
// When teams x perTeam doesn't fill the last match, a few teams play one extra match as a
// SURROGATE (FRC style): they play it, but its result doesn't count for them.
// Built greedily match by match, many times over; the schedule with the fewest repeat
// partners/opponents and back-to-back matches wins.
// Runs in the FTA's browser (it can take a second or two of CPU for big events, too much
// for a Worker request); the server only checks the result. Tested by test/schedule.test.js.

const SIZE = 4; // 2 robots per alliance (game.js ROBOTS_PER_ALLIANCE)

function shuffle(list, rand) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const key = (a, b) => (a < b ? `${a},${b}` : `${b},${a}`);

function attempt(teams, perTeam, rand) {
  const total = Math.ceil((teams.length * perTeam) / SIZE);
  const extra = total * SIZE - teams.length * perTeam;
  const surrogates = new Set(shuffle(teams, rand).slice(0, extra));
  const surrogateAt = Math.min(3, perTeam + 1); // FRC puts the surrogate match third
  const left = new Map(teams.map((t) => [t, perTeam + (surrogates.has(t) ? 1 : 0)]));
  const lastPlayed = new Map(teams.map((t) => [t, -99]));
  const appearances = new Map(teams.map((t) => [t, 0]));
  const reds = new Map(teams.map((t) => [t, 0]));
  const partners = new Map();
  const opponents = new Map();
  const seen = (map, a, b) => map.get(key(a, b)) || 0;
  const bump = (map, a, b) => map.set(key(a, b), seen(map, a, b) + 1);
  const matches = [];
  let cost = 0;

  for (let m = 0; m < total; m++) {
    const matchesLeft = total - m;
    // A team that must play every remaining match is forced in; that keeps the schedule finishable.
    const ranked = teams.filter((t) => left.get(t) > 0)
      .map((t) => [t, (left.get(t) >= matchesLeft ? 1e6 : 0) + left.get(t) * 3 + Math.min(m - lastPlayed.get(t), 20) + rand() * 2])
      .sort((a, b) => b[1] - a[1]);
    const forced = ranked.filter(([, score]) => score >= 1e6).map(([t]) => t);
    const pool = ranked.slice(0, SIZE + 2).map(([t]) => t); // a little choice beyond the top 4

    // Pick 4 from the pool (forced teams included) and the 2v2 split with the fewest repeats
    const splitCost = ([p, q]) => (seen(partners, ...p) + seen(partners, ...q)) * 3
      + p.reduce((s, x) => s + q.reduce((s2, y) => s2 + seen(opponents, x, y), 0), 0);
    let best = null;
    for (let i = 0; i < pool.length; i++) for (let j = i + 1; j < pool.length; j++) for (let k = j + 1; k < pool.length; k++) for (let l = k + 1; l < pool.length; l++) {
      const [a, b, c, d] = [pool[i], pool[j], pool[k], pool[l]];
      if (forced.some((t) => ![a, b, c, d].includes(t))) continue;
      // teams past the top 4 cost a bit, so rest and balance still win when repeats are equal
      const reach = [i, j, k, l].filter((x) => x >= SIZE).length * 1.5;
      for (const split of [[[a, b], [c, d]], [[a, c], [b, d]], [[a, d], [b, c]]]) {
        const c2 = splitCost(split) + reach + rand() * 0.5;
        if (!best || c2 < best[0]) best = [c2, split];
      }
    }
    let [p, q] = best[1];
    const picked = [...p, ...q];
    cost += splitCost([p, q]);
    // the pair that has been red less often goes red
    if (reds.get(p[0]) + reds.get(p[1]) > reds.get(q[0]) + reds.get(q[1])) [p, q] = [q, p];

    bump(partners, ...p);
    bump(partners, ...q);
    for (const x of p) for (const y of q) bump(opponents, x, y);
    const sur = [];
    for (const t of picked) {
      if (m - lastPlayed.get(t) === 1) cost += 2; // back to back
      lastPlayed.set(t, m);
      left.set(t, left.get(t) - 1);
      appearances.set(t, appearances.get(t) + 1);
      if (surrogates.has(t) && appearances.get(t) === surrogateAt) sur.push(t);
    }
    for (const t of p) reds.set(t, reds.get(t) + 1);
    matches.push({ red: p, blue: q, surrogates: sur });
  }
  return { matches, cost };
}

/** teams: team numbers. Returns [{red: [a, b], blue: [c, d], surrogates: [team...]}] in play order. */
export function makeSchedule(teams, perTeam, { tries = 300, rand = Math.random } = {}) {
  if (teams.length < SIZE) throw new Error(`Need at least ${SIZE} teams`);
  if (!(perTeam >= 1)) throw new Error('Matches per team must be at least 1');
  let best = null;
  for (let i = 0; i < tries; i++) {
    const s = attempt(teams, perTeam, rand);
    if (!best || s.cost < best.cost) best = s;
  }
  return best.matches;
}
