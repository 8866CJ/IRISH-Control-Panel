// Alliance selection, FRC style (manual 11.7 style rules, sized for 2-robot alliances).
// Pure function: the whole selection is rebuilt from the seed list and a log of
// accept/decline answers, so Undo is just "drop the last log entry".
//
// - Captains are the top seeds. Round 1 picks go 1..N, later rounds go back N..1 (serpentine).
// - A captain may invite any team not already on an alliance, including a lower-seeded
//   captain that hasn't picked yet. If that captain accepts, the alliances below move up and
//   the best remaining seed becomes the new last captain.
// - A team that declines can't be picked again, but can still be promoted to captain.
// - The FTA can force a team onto any alliance with room ({team, alliance, force}), ignoring
//   whose turn it is and any decline. An alliance filled that way is skipped when its turn comes.
import { ROBOTS_PER_ALLIANCE } from './game.js';

/** seeds: team numbers best rank first. log: [{team, accept}] or [{team, alliance (0-based), force: true}] in order. */
export function selection(seeds, count, log = []) {
  const n = Math.max(0, Math.min(count, Math.floor(seeds.length / ROBOTS_PER_ALLIANCE)));
  const alliances = seeds.slice(0, n).map((t) => [t]);
  const declined = [];
  const order = [];
  for (let r = 1; r < ROBOTS_PER_ALLIANCE; r++) {
    const round = [...Array(n).keys()];
    order.push(...(r % 2 ? round : round.reverse()));
  }
  let turn = 0;

  const canInvite = (team, picker) => {
    if (!seeds.includes(team) || declined.includes(team)) return false;
    const j = alliances.findIndex((a) => a.includes(team));
    if (j === -1) return true;
    // only a lone captain of a lower alliance, which can only happen in round 1
    return j > picker && alliances[j].length === 1 && turn < n;
  };

  /** Put `team` on alliance `target`; a lone captain leaves its own alliance and the ones below move up. */
  const place = (team, target) => {
    const into = alliances[target];
    const j = alliances.findIndex((a) => a.includes(team));
    if (j !== -1) {
      alliances.splice(j, 1);
      const taken = new Set(alliances.flat().concat(team));
      const next = seeds.find((t) => !taken.has(t));
      if (next != null) alliances.push([next]);
    }
    into.push(team);
  };

  const canForce = (team, target) => {
    const into = alliances[target];
    if (!seeds.includes(team) || !into || into.length >= ROBOTS_PER_ALLIANCE) return false;
    const j = alliances.findIndex((a) => a.includes(team));
    return j === -1 || (j !== target && alliances[j].length === 1);
  };

  for (const { team, accept, alliance, force } of log) {
    if (force) {
      if (!canForce(team, alliance)) continue; // stale entry, ignore
      if (declined.includes(team)) declined.splice(declined.indexOf(team), 1);
      place(team, alliance);
    } else {
      const picker = order[turn];
      if (picker == null || !canInvite(team, picker)) continue; // stale entry, ignore
      if (!accept) { declined.push(team); continue; }
      place(team, picker);
      turn++;
    }
    // skip alliances that already have their pick for this round (filled by the FTA)
    while (turn < order.length && alliances[order[turn]].length > Math.floor(turn / n) + 1) turn++;
  }

  const picker = order[turn] ?? null;
  return {
    alliances,
    declined,
    picker,                      // index of the alliance picking now, null when done
    round: picker == null ? null : Math.floor(turn / n) + 1,
    done: picker == null,
    available: picker == null ? [] : seeds.filter((t) => canInvite(t, picker)),
  };
}
