// Alliance selection, FRC style (manual 11.7 style rules, sized for 2-robot alliances).
// Pure function: the whole selection is rebuilt from the seed list and a log of
// accept/decline answers, so Undo is just "drop the last log entry".
//
// - Captains are the top seeds. Round 1 picks go 1..N, later rounds go back N..1 (serpentine).
// - A captain may invite any team not already on an alliance, including a lower-seeded
//   captain that hasn't picked yet. If that captain accepts, the alliances below move up and
//   the best remaining seed becomes the new last captain.
// - A team that declines can't be picked again, but can still be promoted to captain.
import { ROBOTS_PER_ALLIANCE } from './game.js';

/** seeds: team numbers best rank first. log: [{team, accept}] in order. */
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

  for (const { team, accept } of log) {
    const picker = order[turn];
    if (picker == null || !canInvite(team, picker)) continue; // stale entry, ignore
    if (!accept) { declined.push(team); continue; }
    const j = alliances.findIndex((a) => a.includes(team));
    if (j !== -1) {
      alliances.splice(j, 1);
      const taken = new Set(alliances.flat().concat(team));
      const next = seeds.find((t) => !taken.has(t));
      if (next != null) alliances.push([next]);
    }
    alliances[picker].push(team);
    turn++;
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
