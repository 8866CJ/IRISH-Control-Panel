// IRISH control panel on Cloudflare.
// Static pages come from ./public (Workers static assets). Everything live — the
// /api routes, the /ws WebSocket and the match clock — runs in ONE Durable Object
// ("Field") so every scoring tap, timer tick and broadcast is handled in order.
import { DurableObject } from 'cloudflare:workers';
import * as game from './game.js';
import { selection } from './alliance.js';
import { bracket, roundRobin, isPlayoffType, FINISHED, RR } from './playoffs.js';

export default {
  // Only /api/*, /ws and /demo/* reach this (see assets.run_worker_first in wrangler.jsonc).
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/demo' && !url.pathname.startsWith('/demo/')) {
      return env.FIELD.get(env.FIELD.idFromName('irish')).fetch(request);
    }
    // /demo/<anything> is the same site backed by a separate Field ("demo") and DEMO_DB.
    let path = url.pathname.slice(5) || '/';
    if (path === '/api/' || path.startsWith('/api/') || path === '/ws') {
      url.pathname = path;
      return env.FIELD.get(env.FIELD.idFromName('demo')).fetch(new Request(url, request));
    }
    if (path === '/') path = '/demo/'; // landing page: public/demo/index.html
    else if (path === '/display') path = '/'; // the audience display is "/" on the real site
    url.pathname = path;
    return env.ASSETS.fetch(new Request(url, request));
  },
};

const DEMO_TEAMS = [8866, 254, 1678, 118, 2056, 1323, 4414, 971];

const TEAM_KEYS = ['red_team1', 'red_team2', 'blue_team1', 'blue_team2'];
const MATCH_SELECT = `SELECT m.*,
  r1.number AS red_team1_number, r2.number AS red_team2_number,
  b1.number AS blue_team1_number, b2.number AS blue_team2_number
  FROM match m
  LEFT JOIN team r1 ON r1.id = m.red_team1_id LEFT JOIN team r2 ON r2.id = m.red_team2_id
  LEFT JOIN team b1 ON b1.id = m.blue_team1_id LEFT JOIN team b2 ON b2.id = m.blue_team2_id`;

const json = (data, status = 200) => Response.json(data, { status });
const now = () => new Date().toISOString();
const cleanRef = (v) => String(v ?? '').trim().slice(0, 40) || null; // who tapped it, shown in event logs
const toInt = (v) => (/^\d+$/.test(String(v ?? '').trim()) ? Number(String(v).trim()) : null);

export class Field extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.demo = ctx.id.equals(env.FIELD.idFromName('demo'));
    this.db = this.demo ? env.DEMO_DB : env.DB;
  }

  // ---------- helpers ----------

  q(sql, ...args) { return this.db.prepare(sql).bind(...args); }
  all(sql, ...args) { return this.q(sql, ...args).all().then((r) => r.results); }
  first(sql, ...args) { return this.q(sql, ...args).first(); }
  run(sql, ...args) { return this.q(sql, ...args).run(); }

  broadcast(event, data = {}) {
    const msg = JSON.stringify({ event, data });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch { /* socket already gone */ }
    }
  }

  send(ws, event, data = {}) {
    try { ws.send(JSON.stringify({ event, data })); } catch { /* gone */ }
  }

  async state() {
    return (await this.ctx.storage.get('clock')) || { matchId: null, running: false, fault: false, nextTick: 0, clearEndgame: false };
  }
  setState(s) { return this.ctx.storage.put('clock', s); }

  /** What the audience display should be showing, so a reloaded display can restore it. */
  async setScreen(patch) {
    const cur = (await this.ctx.storage.get('screen')) || {};
    await this.ctx.storage.put('screen', { ...cur, ...patch });
  }

  async getMatch(id) {
    if (id == null) return null;
    return this.first(`${MATCH_SELECT} WHERE m.id = ?`, id);
  }

  matchDict(m) {
    const d = { ...m };
    for (const k of TEAM_KEYS) { d[k] = m[`${k}_number`] ?? ''; delete d[`${k}_number`]; }
    delete d.start_time; delete d.end_time;
    d.match_id = m.id;
    d.red_win_rp = m.red_score > m.blue_score;
    d.blue_win_rp = m.blue_score > m.red_score;
    return d;
  }

  timerPayload(m, fault) {
    const [period, clock, redSide] = game.matchState(game.MATCH_LENGTH - m.match_time_remaining);
    const segment = game.SEGMENTS.find(([name]) => name === period);
    return {
      match_id: m.id,
      time_remaining: clock,
      period,
      is_endgame: period === 'END GAME',
      next_swap_in: segment && period !== 'END GAME' ? clock - segment[1] : null, // seconds until the HUB sides swap
      red_side_alliance: redSide, // which alliance FUEL in the RED side of the HUB counts for
      field_fault: fault,
    };
  }

  /**
   * The FTA keeps the last match loaded after it ends. Typing the next match over it must not
   * reuse that row, or Start wipes the played match's events and its RP leave the rankings.
   * Returns the existing match only when it hasn't been played yet, or when it's the same match
   * (same number, type and teams) being replayed on purpose. Otherwise null: make a new one.
   */
  async reusableMatch(data) {
    const id = toInt(data.match_id);
    const m = id ? await this.getMatch(id) : null;
    if (!m) return null;
    if (m.status === 'scheduled' || m.status === 'in_progress') return m;
    const number = toInt(data.match_number);
    const type = String(data.match_type || m.match_type || '').toLowerCase();
    const sameNumber = number == null || number === m.match_number;
    const sameType = type === String(m.match_type || '').toLowerCase();
    const sameTeams = TEAM_KEYS.every((k) => toInt(data[k]) == null || toInt(data[k]) === m[`${k}_number`]);
    return sameNumber && sameType && sameTeams ? m : null;
  }

  async nextMatchNumber() {
    const r = await this.first('SELECT MAX(match_number) AS n FROM match');
    return (r?.n || 0) + 1;
  }

  /** Find a team by number, creating "Team N" if it doesn't exist. Returns its id. */
  async teamId(number) {
    // name built in JS: D1 binds JS numbers as REAL, so 'Team ' || ? gave "Team 8866.0"
    await this.run('INSERT INTO team (number, name) VALUES (?, ?) ON CONFLICT(number) DO NOTHING', number, `Team ${number}`);
    return (await this.first('SELECT id FROM team WHERE number = ?', number)).id;
  }

  /** Rebuild every count and both scores from the match's event log. */
  async recount(matchId) {
    const m = { connection: 0 };
    for (const a of ['red', 'blue']) for (const t of game.COUNT_TYPES) m[`${a}_${t}`] = 0;
    const rows = await this.all('SELECT alliance, event_type, COUNT(*) AS c FROM match_event WHERE match_id = ? GROUP BY alliance, event_type', matchId);
    for (const r of rows) {
      if (r.event_type === 'connection') m.connection = 1;
      else if (game.COUNT_TYPES.includes(r.event_type) && (r.alliance === 'red' || r.alliance === 'blue')) m[`${r.alliance}_${r.event_type}`] = r.c;
    }
    m.red_score = game.score(m, 'red');
    m.blue_score = game.score(m, 'blue');
    const cols = Object.keys(m);
    await this.run(`UPDATE match SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...cols.map((c) => m[c]), matchId);
  }

  /** A match's score changed: refresh RP flags and rankings, then the bracket. Safe to call any number of times. */
  async calculateRps() {
    await this.rebuildRankings();
    await this.reconcilePlayoffs(); // a finished playoff match may decide a series or need the next game
  }

  /**
   * Rebuild every match's RP flags and every team's ranking points from the match table.
   * Each team's total is what its ended qual matches earned plus rp_adjust (set from the admin page).
   */
  async rebuildRankings() {
    const matches = await this.all(MATCH_SELECT);
    const stmts = [];
    for (const m of matches) {
      const ended = game.ENDED.includes(m.status) && game.isQual(m);
      for (const a of ['red', 'blue']) {
        const [auto, fuel, , rp] = ended ? game.rankingPoints(m, a) : [false, false, false, 0];
        if (m[`${a}_auto_rp`] !== +auto || m[`${a}_fuel_rp`] !== +fuel || m[`${a}_rp`] !== rp) {
          stmts.push(this.q(`UPDATE match SET ${a}_auto_rp = ?, ${a}_fuel_rp = ?, ${a}_rp = ? WHERE id = ?`, +auto, +fuel, rp, m.id));
        }
      }
    }
    const totals = game.rankingTotals(matches);
    for (const id of totals.keys()) stmts.push(this.q('INSERT INTO team_ranking (team_id, ranking_points) VALUES (?, 0) ON CONFLICT(team_id) DO NOTHING', id));
    for (const r of await this.all('SELECT team_id, rp_adjust FROM team_ranking')) totals.has(r.team_id) || totals.set(r.team_id, 0);
    // Never below 0, even if an admin adjustment would take it there.
    for (const [id, rp] of totals) stmts.push(this.q('UPDATE team_ranking SET ranking_points = MAX(0, ? + rp_adjust) WHERE team_id = ?', rp, id));
    if (stmts.length) await this.db.batch(stmts);
    await this.updateRankings();
  }

  /** RP a team has from matches alone (no admin adjustment). */
  async earnedRp(teamId) {
    return game.rankingTotals(await this.all(MATCH_SELECT)).get(teamId) || 0;
  }

  // ---------- playoffs ----------

  /** The bracket as the FTA and display see it (null if playoffs were never generated). */
  async playoffView() {
    const p = await this.ctx.storage.get('playoffs');
    if (!p) return null;
    const rows = (await this.all(`${MATCH_SELECT} ORDER BY m.id`)).filter((r) => isPlayoffType(r.match_type));
    return { ...this.playoffShape(p, rows), alliances: p.alliances, winsNeeded: p.winsNeeded };
  }

  /** Bracket or round robin, from the saved playoff settings and the playoff match rows. */
  playoffShape(p, rows) {
    return p.format === RR
      ? roundRobin(p.alliances.length, p.winsNeeded, rows, p.final !== false)
      : bracket(p.alliances.length, p.winsNeeded, rows);
  }

  /**
   * Make the playoff matches in the database match the bracket: create the next game of
   * every series that needs one, fix the teams of games not started yet, and drop
   * not-started games a series no longer needs (a score was changed after the fact).
   */
  async reconcilePlayoffs() {
    const p = await this.ctx.storage.get('playoffs');
    if (!p) return;
    const rows = (await this.all(`${MATCH_SELECT} ORDER BY m.id`)).filter((r) => isPlayoffType(r.match_type));
    const b = this.playoffShape(p, rows);
    // Round robin: every game exists from the start (one per pair of alliances).
    for (const g of (b.games || []).filter((x) => !x.exists)) {
      const ids = [];
      for (const t of [...p.alliances[g.red - 1], ...p.alliances[g.blue - 1]]) ids.push(await this.teamId(t));
      await this.run('INSERT INTO match (match_number, match_type, red_team1_id, red_team2_id, blue_team1_id, blue_team2_id) VALUES (?, ?, ?, ?, ?, ?)', g.number, RR, ...ids);
    }
    for (const s of b.rounds.flat()) {
      const open = rows.filter((r) => r.match_type === s.id && !FINISHED.includes(r.status));
      const playing = s.red != null && s.blue != null && s.winner == null && !s.bye;
      if (!playing) {
        for (const r of open.filter((x) => x.status === 'scheduled')) await this.run('DELETE FROM match WHERE id = ?', r.id);
        continue;
      }
      const ids = [];
      for (const t of [...p.alliances[s.red - 1], ...p.alliances[s.blue - 1]]) ids.push(await this.teamId(t));
      if (s.next) {
        await this.run('INSERT INTO match (match_number, match_type, red_team1_id, red_team2_id, blue_team1_id, blue_team2_id) VALUES (?, ?, ?, ?, ?, ?)', s.next.game, s.id, ...ids);
      }
      for (const r of open.filter((x) => x.status === 'scheduled')) {
        if ([r.red_team1_id, r.red_team2_id, r.blue_team1_id, r.blue_team2_id].join() !== ids.join()) {
          await this.run('UPDATE match SET red_team1_id = ?, red_team2_id = ?, blue_team1_id = ?, blue_team2_id = ? WHERE id = ?', ...ids, r.id);
        }
      }
    }
    this.broadcast('playoffs', await this.playoffView());
  }

  /** Recalculate rank positions, keeping the previous rank for the arrows. */
  async updateRankings() {
    const rows = await this.all('SELECT id, current_rank FROM team_ranking ORDER BY ranking_points DESC, id');
    if (rows.length) {
      await this.db.batch(rows.map((r, i) => this.q('UPDATE team_ranking SET previous_rank = ?, current_rank = ? WHERE id = ?', r.current_rank, i + 1, r.id)));
    }
    this.broadcast('rankings_updated');
  }

  // ---------- demo only ----------

  async demoApi(path, method, body) {
    if (path === '/api/demo/autoplay') {
      if (method === 'POST') await this.ctx.storage.put('autoplay', Boolean(body.on));
      return json({ on: Boolean(await this.ctx.storage.get('autoplay')) });
    }
    if (path === '/api/demo/reset' && method === 'POST') {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      await this.db.batch(['match_event', 'match', 'team_ranking', 'team'].map((t) => this.q(`DELETE FROM ${t}`)));
      await this.db.batch(DEMO_TEAMS.map((n) => this.q('INSERT INTO team (number, name) VALUES (?, ?)', n, `Demo Team ${n}`)));
      // A few made-up RP so the rankings page isn't empty
      await this.run('INSERT INTO team_ranking (team_id, ranking_points, rp_adjust) SELECT id, 0, ABS(RANDOM()) % 12 FROM team');
      await this.rebuildRankings();
      this.broadcast('show_ready_for_match');
      return json({ success: true, teams: DEMO_TEAMS });
    }
    return json({ error: 'Not found' }, 404);
  }

  /** Demo autoplay: a fake scorer that taps a few things every second of a running match. */
  async botTick(m) {
    const elapsed = game.MATCH_LENGTH - m.match_time_remaining;
    const [period] = game.matchState(elapsed);
    const tap = (d) => HANDLERS.score_event.call(this, { match_id: m.id, ref: 'Demo bot', ...d }, null);
    const roll = (p) => Math.random() < p;
    for (const side of ['red', 'blue']) {
      const n = period === 'AUTO' ? (roll(0.5) ? 1 : 0) : Math.floor(Math.random() * 3);
      for (let i = 0; i < n; i++) await tap({ event_type: 'fuel', hub_side: side });
    }
    for (const a of ['red', 'blue']) {
      if (period === 'AUTO' && m[`${a}_leave`] < 2 && roll(0.15)) await tap({ event_type: 'leave', alliance: a });
      if (period === 'END GAME' && m.match_time_remaining <= 8 && m[`${a}_park`] < 2 && roll(0.3)) await tap({ event_type: 'park', alliance: a });
      if (roll(0.02)) await tap({ event_type: roll(0.75) ? 'minor_foul' : 'major_foul', alliance: a });
    }
    if (period === 'END GAME' && !m.connection && roll(0.05)) await tap({ event_type: 'connection' });
  }

  /** Alliance selection as the FTA and display see it (null if never started). */
  async allianceView(extra = {}) {
    const a = await this.ctx.storage.get('alliances');
    if (!a) return null;
    // turn_elapsed is relative so displays can count down without trusting their own clocks
    return { ...selection(a.seeds, a.count, a.log), seeds: a.seeds, names: a.names, count: a.count, pending: a.pending,
      timer: a.timer || 0, turn_elapsed: Date.now() - (a.turnAt || Date.now()), ...extra };
  }

  async allianceUpdate(patch, extra) {
    const a = await this.ctx.storage.get('alliances');
    if (!a) return;
    await this.ctx.storage.put('alliances', { ...a, ...patch });
    this.broadcast('alliance_selection', await this.allianceView(extra));
  }

  rankChange(r) {
    if (r.previous_rank == null) return '—';
    if (r.current_rank < r.previous_rank) return '↑';
    if (r.current_rank > r.previous_rank) return '↓';
    return '—';
  }

  // ---------- HTTP ----------

  /**
   * Run one change at a time. Every D1 call lets another message run in the middle, so two
   * quick taps (or two head ref edits) could both read the same old count and both write.
   * Queueing messages, API calls and clock ticks keeps each read-then-write in order.
   */
  serial(fn) {
    this.checkRankingsOnce();
    const run = (this.queue || Promise.resolve()).then(() => fn());
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * The first thing after a deploy or restart: rebuild the rankings once, so totals left wrong
   * by older code (which added and took away RP as changes) get fixed without waiting for a match.
   */
  checkRankingsOnce() {
    if (this.rankingsChecked) return;
    this.rankingsChecked = true;
    this.queue = (this.queue || Promise.resolve()).then(() => this.rebuildRankings()).catch((err) => {
      this.rankingsChecked = false; // try again on the next message
      console.error('startup rankings rebuild failed', err);
    });
  }

  async fetch(request) {
    this.checkRankingsOnce();
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    try {
      return await this.serial(() => this.api(request, url));
    } catch (err) {
      console.error(err);
      return json({ error: 'Server error' }, 500);
    }
  }

  async api(request, url) {
    const method = request.method;
    const path = url.pathname;
    // No event PIN: every page and API is open to anyone with the URL.
    const body = method === 'POST' || method === 'PUT' ? await request.json().catch(() => ({})) : {};
    let m;

    if (this.demo && path.startsWith('/api/demo/')) return this.demoApi(path, method, body);

    if (path === '/api/current_match' && method === 'GET') {
      const match = (await this.first(`${MATCH_SELECT} WHERE m.status = 'in_progress' LIMIT 1`))
        || (await this.first(`${MATCH_SELECT} WHERE m.status = 'scheduled' LIMIT 1`))
        || (await this.first(`${MATCH_SELECT} ORDER BY m.id DESC LIMIT 1`));
      if (match) return json(this.matchDict(match));
      return json({ match_number: 1, match_type: 'Qualification', red_team1: '', red_team2: '', blue_team1: '', blue_team2: '', red_score: 0, blue_score: 0, status: 'scheduled' });
    }

    if (path === '/api/matches' && method === 'GET') {
      const rows = await this.all(`${MATCH_SELECT} ORDER BY m.id`);
      return json(rows.map((r) => {
        const d = this.matchDict(r);
        for (const k of TEAM_KEYS) d[k] = d[k] === '' ? null : { number: d[k] }; // FTA/admin expect {number} or null
        return d;
      }));
    }

    if ((m = path.match(/^\/api\/matches\/(\d+)$/)) && method === 'DELETE') {
      const id = Number(m[1]);
      if (!(await this.getMatch(id))) return json({ error: 'Match not found' }, 404);
      await this.db.batch([this.q('DELETE FROM match_event WHERE match_id = ?', id), this.q('DELETE FROM match WHERE id = ?', id)]);
      await this.calculateRps(); // take the deleted match's RP back out of the rankings
      return json({ success: true, message: `Match ${id} deleted` });
    }

    if ((m = path.match(/^\/api\/match_events\/(\d+)$/)) && method === 'GET') {
      return json(await this.all('SELECT id, match_id, event_type, alliance, points, timestamp, details, ref FROM match_event WHERE match_id = ? ORDER BY timestamp, id', Number(m[1])));
    }

    if (path === '/api/rankings' && method === 'GET') {
      const rows = await this.all('SELECT r.*, t.number AS team_number, t.name AS team_name FROM team_ranking r JOIN team t ON t.id = r.team_id ORDER BY r.ranking_points DESC, r.id');
      return json(rows.map((r) => ({ team_number: r.team_number, team_name: r.team_name, ranking_points: r.ranking_points, rank: r.current_rank, rank_change: this.rankChange(r) })));
    }

    if ((m = path.match(/^\/api\/team_rank\/(\d+)$/)) && method === 'GET') {
      const number = Number(m[1]);
      const team = await this.first('SELECT id FROM team WHERE number = ?', number);
      if (!team) return json({ error: 'Team not found' }, 404);
      const r = await this.first('SELECT * FROM team_ranking WHERE team_id = ?', team.id);
      if (!r) return json({ team_number: number, rank: null, ranking_points: 0, rank_change: '—' });
      return json({ team_number: number, rank: r.current_rank, ranking_points: r.ranking_points, rank_change: this.rankChange(r) });
    }

    if (path === '/api/next_match_number' && method === 'GET') {
      return json({ next_match_number: await this.nextMatchNumber() });
    }

    if (path === '/api/teams' && method === 'GET') {
      return json(await this.all('SELECT id, number, name FROM team ORDER BY number'));
    }

    if (path === '/api/teams' && method === 'POST') {
      const number = toInt(body.number);
      const name = String(body.name ?? '').trim();
      if (!number || !name) return json({ error: 'Team number and name are required' }, 400);
      if (await this.first('SELECT id FROM team WHERE number = ?', number)) return json({ error: `Team ${number} already exists` }, 400);
      const { meta } = await this.run('INSERT INTO team (number, name) VALUES (?, ?)', number, name);
      return json({ id: meta.last_row_id, number, name, message: 'Team added successfully' }, 201);
    }

    if ((m = path.match(/^\/api\/teams\/(\d+)$/)) && (method === 'PUT' || method === 'DELETE')) {
      const id = Number(m[1]);
      const team = await this.first('SELECT * FROM team WHERE id = ?', id);
      if (!team) return json({ error: 'Team not found' }, 404);
      if (method === 'PUT') {
        const name = String(body.name ?? '').trim();
        if (!name) return json({ error: 'Team name is required' }, 400);
        await this.run('UPDATE team SET name = ? WHERE id = ?', name, id);
        return json({ id, number: team.number, name, message: 'Team updated successfully' });
      }
      const { n } = await this.first('SELECT COUNT(*) AS n FROM match WHERE ? IN (red_team1_id, red_team2_id, blue_team1_id, blue_team2_id)', id);
      if (n > 0) return json({ error: `Cannot delete team. Team has ${n} associated match(es). Delete matches first.` }, 400);
      await this.db.batch([this.q('DELETE FROM team_ranking WHERE team_id = ?', id), this.q('DELETE FROM team WHERE id = ?', id)]);
      return json({ message: 'Team deleted successfully' });
    }

    // ----- admin -----

    if (path === '/api/admin/matches/all' && method === 'DELETE') {
      await this.db.batch([this.q('DELETE FROM match_event'), this.q('DELETE FROM match')]);
      await this.calculateRps();
      return json({ success: true, message: 'All matches and events deleted' });
    }

    if ((m = path.match(/^\/api\/admin\/matches\/(\d+)$/)) && method === 'PUT') {
      const id = Number(m[1]);
      if (!(await this.getMatch(id))) return json({ error: 'Match not found' }, 404);
      const sets = [];
      const args = [];
      for (const k of ['match_number', 'red_score', 'blue_score']) if (k in body && toInt(body[k]) != null) { sets.push(`${k} = ?`); args.push(toInt(body[k])); }
      for (const k of ['match_type', 'status']) if (k in body) { sets.push(`${k} = ?`); args.push(String(body[k])); }
      for (const k of TEAM_KEYS) {
        if (body[k]) {
          const team = await this.first('SELECT id FROM team WHERE number = ?', toInt(body[k]));
          sets.push(`${k}_id = ?`); args.push(team ? team.id : null);
        }
      }
      if (sets.length) await this.run(`UPDATE match SET ${sets.join(', ')} WHERE id = ?`, ...args, id);
      await this.calculateRps(); // new scores, teams or status change who earned what
      return json({ success: true, message: 'Match updated successfully', match_id: id });
    }

    if ((m = path.match(/^\/api\/admin\/rankings\/(\d+)$/)) && method === 'PUT') {
      const number = Number(m[1]);
      const team = await this.first('SELECT id FROM team WHERE number = ?', number);
      if (!team) return json({ error: 'Team not found' }, 404);
      if (!(await this.first('SELECT id FROM team_ranking WHERE team_id = ?', team.id))) return json({ error: 'Ranking not found' }, 404);
      const rp = Number(body.ranking_points);
      if (!Number.isFinite(rp)) return json({ error: 'ranking_points is required' }, 400);
      // Store the difference from what matches earned, so the edit survives later rebuilds.
      await this.run('UPDATE team_ranking SET rp_adjust = ? WHERE team_id = ?', rp - (await this.earnedRp(team.id)), team.id);
      await this.rebuildRankings();
      return json({ success: true, message: 'Ranking updated successfully', team_number: String(number), ranking_points: rp });
    }

    if (path === '/api/admin/rankings/reset' && method === 'POST') {
      // Back to 0 from here on: cancel out what matches have earned so far.
      const earned = game.rankingTotals(await this.all(MATCH_SELECT));
      await this.db.batch((await this.all('SELECT team_id FROM team_ranking')).map((r) => this.q('UPDATE team_ranking SET rp_adjust = ?, previous_rank = 0, current_rank = 0 WHERE team_id = ?', -(earned.get(r.team_id) || 0), r.team_id)));
      await this.rebuildRankings();
      return json({ success: true, message: 'All rankings reset to 0' });
    }

    if (path === '/api/admin/events' && method === 'GET') {
      const matchId = toInt(url.searchParams.get('match_id'));
      const rows = matchId
        ? await this.all('SELECT e.id, e.match_id, m.match_number, e.alliance, e.event_type, e.points, e.timestamp, e.ref FROM match_event e LEFT JOIN match m ON m.id = e.match_id WHERE e.match_id = ? ORDER BY e.timestamp DESC, e.id DESC', matchId)
        : await this.all('SELECT e.id, e.match_id, m.match_number, e.alliance, e.event_type, e.points, e.timestamp, e.ref FROM match_event e LEFT JOIN match m ON m.id = e.match_id ORDER BY e.timestamp DESC, e.id DESC');
      return json(rows);
    }

    if ((m = path.match(/^\/api\/admin\/events\/(\d+)$/)) && method === 'DELETE') {
      const ev = await this.first('SELECT * FROM match_event WHERE id = ?', Number(m[1]));
      if (!ev) return json({ error: 'Event not found' }, 404);
      await this.run('DELETE FROM match_event WHERE id = ?', ev.id);
      await this.recount(ev.match_id); // keep the score in sync with the event log
      await this.calculateRps();
      return json({ success: true, message: 'Event deleted successfully' });
    }

    return json({ error: 'Not found' }, 404);
  }

  // ---------- WebSocket ----------

  async webSocketMessage(ws, raw) {
    this.checkRankingsOnce();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const event = msg?.event;
    const data = msg?.data && typeof msg.data === 'object' ? msg.data : {};

    // The event PIN is gone. A phone still running the old page may send 'auth': say yes so it never prompts.
    if (event === 'auth') return this.send(ws, 'auth_result', { ok: true });
    if (event === 'sync') return this.sync(ws);

    const handler = HANDLERS[event];
    if (!handler) return;
    try {
      await this.serial(() => handler.call(this, data, ws));
    } catch (err) {
      console.error(event, err);
    }
  }

  webSocketClose(ws, code) {
    try { ws.close(code); } catch { /* already closed */ }
  }

  /** A page that (re)connects catches up: displays get the current screen, phones the running match. */
  async sync(ws) {
    const s = await this.state();
    let screen = await this.ctx.storage.get('screen');
    // A running match always owns the display, whatever else last touched the screen.
    if (s.running && s.matchId) screen = { ...screen, name: 'live', matchId: s.matchId };
    if (screen?.name || screen?.review) {
      const out = { screen: screen.name, review: Boolean(screen.review), review_match_id: screen.review ? screen.reviewMatchId ?? null : null, data: screen.prematch || null, timer: null };
      if (screen.name === 'alliances') out.data = await this.allianceView();
      if (screen.name === 'bracket') out.data = await this.playoffView();
      const sm = screen.name === 'live' || screen.name === 'postmatch' ? await this.getMatch(screen.matchId) : null;
      if (sm) {
        out.data = this.matchDict(sm);
        if (screen.name === 'live') {
          const running = s.running && s.matchId === sm.id;
          out.timer = running ? this.timerPayload(sm, s.fault) : { ...this.timerPayload(sm, false), is_endgame: false };
        }
      }
      this.send(ws, 'screen_state', out);
    }
    const av = await this.allianceView();
    if (av) this.send(ws, 'alliance_selection', av);
    const pv = await this.playoffView();
    if (pv) this.send(ws, 'playoffs', pv);
    const m = s.running ? await this.getMatch(s.matchId) : null;
    if (!m) return;
    this.send(ws, 'match_started', { ...this.matchDict(m), status: 'in_progress' });
    this.send(ws, 'timer_update', this.timerPayload(m, s.fault));
  }

  // ---------- match clock (1s alarms) ----------

  async alarm() {
    return this.serial(() => this.alarmTick());
  }

  async alarmTick() {
    const s = await this.state();
    if (s.clearEndgame) {
      s.clearEndgame = false;
      await this.setState(s);
      this.broadcast('clear_endgame', { match_id: s.matchId });
      return;
    }
    if (!s.running) return;
    try {
      await this.tick(s);
    } catch (err) {
      // One failed tick (a D1 hiccup) must not kill the clock: log it and try again next second.
      // An uncaught error here gives up after a few retries and the match never ends.
      console.error('clock tick failed', err);
      const cur = await this.state();
      if (cur.running && cur.matchId === s.matchId) {
        cur.nextTick = Date.now() + 1000;
        await this.setState(cur);
        await this.ctx.storage.setAlarm(cur.nextTick);
      }
    }
  }

  /** One second of the match clock. */
  async tick(s) {
    const m = await this.getMatch(s.matchId);
    if (!m) {
      // The running match was deleted: stop cleanly so phones and the display don't hang.
      await this.setState({ ...s, running: false, fault: false });
      this.broadcast('match_stopped', { match_id: s.matchId });
      return;
    }

    if (!s.fault) {
      m.match_time_remaining = Math.max(m.match_time_remaining - 1, 0);
      const payload = this.timerPayload(m, false);
      await this.run('UPDATE match SET match_time_remaining = ?, is_endgame = ? WHERE id = ?', m.match_time_remaining, +payload.is_endgame, m.id);
      this.broadcast('timer_update', payload);

      if (m.match_time_remaining === 0) {
        // End the match first, then do the slower RP and playoff work, so a failure there
        // can't leave the match "running" at 0:00.
        await this.run("UPDATE match SET status = 'completed', end_time = ? WHERE id = ?", now(), m.id);
        await this.setState({ ...s, running: false, clearEndgame: true });
        this.broadcast('match_ended', { match_id: m.id });
        await this.ctx.storage.setAlarm(Date.now() + 1000); // clear the endgame banner 1s later
        try { await this.calculateRps(m.id); } catch (err) { console.error('RP calc failed, finalize again from FTA', err); }
        return;
      }
    }
    if (this.demo && !s.fault && (await this.ctx.storage.get('autoplay'))) await this.botTick(m);
    // Schedule from the planned tick, not "now", so the clock doesn't drift.
    s.nextTick = Math.max(s.nextTick + 1000, Date.now() + 200);
    await this.setState(s);
    await this.ctx.storage.setAlarm(s.nextTick);
  }
}

// ---------- socket event handlers ----------

const HANDLERS = {
  /** One scoring tap. Live FUEL is sent by HUB side and the server works out alliance + AUTO/TELEOP from the clock. */
  async score_event(data, ws) {
    const m = await this.getMatch(toInt(data.match_id));
    if (!m) return;
    let alliance = data.alliance;
    let type = data.event_type;
    let details = null;
    if (type === 'fuel') {
      if (data.hub_side !== 'red' && data.hub_side !== 'blue') return;
      [alliance, type] = game.creditFuel(data.hub_side, game.MATCH_LENGTH - m.match_time_remaining);
      details = `${data.hub_side} side of HUB`;
    }
    let points;
    if (type === 'connection') { alliance = null; points = 0; }
    else if (game.COUNT_TYPES.includes(type) && (alliance === 'red' || alliance === 'blue')) points = game.POINTS[type] ?? game.FOUL_POINTS[type];
    else return;

    const { meta } = await this.run('INSERT INTO match_event (match_id, event_type, alliance, points, details, ref) VALUES (?, ?, ?, ?, ?, ?)', m.id, type, alliance, points, details, cleanRef(data.ref));
    await this.recount(m.id);
    // A tap after the match ended (a late PARK) changes the result, so the RP have to follow.
    if (m.status === 'completed' || m.status === 'finalized') await this.calculateRps();
    if (ws) this.send(ws, 'event_recorded', { event_id: meta.last_row_id }); // sender only, powers its Undo button
    this.broadcast('score_updated', this.matchDict(await this.getMatch(m.id)));
  },

  /**
   * Head ref panel: set LEAVE / PARK / MINOR FOUL / MAJOR FOUL for one alliance, or CONNECTION,
   * to an exact count. Adds events (tagged with the head ref) or removes the newest ones of
   * that type until the log matches, so the score still comes from the event log.
   */
  async head_ref_set(data) {
    const m = await this.getMatch(toInt(data.match_id));
    if (!m) return;
    const type = data.event_type;
    const target = game.headRefCount(type, data.count);
    if (target == null) return;
    const alliance = type === 'connection' ? null : data.alliance;
    if (type !== 'connection' && alliance !== 'red' && alliance !== 'blue') return;
    const where = `match_id = ? AND event_type = ? AND ${alliance ? 'alliance = ?' : 'alliance IS NULL'}`;
    const args = alliance ? [m.id, type, alliance] : [m.id, type];
    const rows = await this.all(`SELECT id FROM match_event WHERE ${where} ORDER BY timestamp DESC, id DESC`, ...args);
    const points = type === 'connection' ? 0 : game.POINTS[type] ?? game.FOUL_POINTS[type];
    const ref = cleanRef(data.ref) || 'Head Ref';
    const stmts = [];
    for (let i = rows.length; i < target; i++) {
      stmts.push(this.q("INSERT INTO match_event (match_id, event_type, alliance, points, details, ref) VALUES (?, ?, ?, ?, 'head ref edit', ?)", m.id, type, alliance, points, ref));
    }
    for (const r of rows.slice(0, Math.max(rows.length - target, 0))) stmts.push(this.q('DELETE FROM match_event WHERE id = ?', r.id));
    if (!stmts.length) return;
    await this.db.batch(stmts);
    await this.recount(m.id);
    // A match that already ended has its RP in the rankings: keep them in step with the edit.
    if (m.status === 'completed' || m.status === 'finalized') await this.calculateRps(m.id);
    this.broadcast('score_updated', this.matchDict(await this.getMatch(m.id)));
  },

  async delete_event(data) {
    const ev = await this.first('SELECT * FROM match_event WHERE id = ?', toInt(data.event_id));
    if (!ev || ev.match_id !== toInt(data.match_id)) return;
    await this.run('DELETE FROM match_event WHERE id = ?', ev.id);
    await this.recount(ev.match_id);
    const after = await this.getMatch(ev.match_id);
    // Same as a head ref edit: an ended match's RP are already in the rankings.
    if (after.status === 'completed' || after.status === 'finalized') await this.calculateRps(after.id);
    const payload = this.matchDict(await this.getMatch(ev.match_id));
    this.broadcast('event_deleted', payload);
    this.broadcast('score_updated', payload);
  },

  async fta_save_match(data, ws) {
    const matchType = data.match_type || 'Qualification';
    const matchNumber = toInt(data.match_number) || (await this.nextMatchNumber());
    let id = (await this.reusableMatch(data))?.id;
    if (!id) {
      ({ meta: { last_row_id: id } } = await this.run('INSERT INTO match (match_number, match_type) VALUES (?, ?)', matchNumber, matchType));
    }
    const teams = [];
    for (const k of TEAM_KEYS) { const n = toInt(data[k]); teams.push(n ? await this.teamId(n) : null); }
    await this.run('UPDATE match SET match_number = ?, match_type = ?, red_team1_id = ?, red_team2_id = ?, blue_team1_id = ?, blue_team2_id = ? WHERE id = ?', matchNumber, matchType, ...teams, id);
    this.send(ws, 'match_data_saved', { match_id: id });
  },

  async fta_ready_display(data = {}) {
    // The FTA page sends this every time it loads; don't yank a running match or alliance selection off the display.
    if ((await this.state()).running) return;
    if (data.on_load && ['alliances', 'bracket'].includes((await this.ctx.storage.get('screen'))?.name)) return;
    await this.setScreen({ name: 'ready', review: false });
    this.broadcast('show_ready_for_match');
  },

  async fta_update_display(data) {
    const prematch = {
      match_type: data.match_type || '?',
      match_number: data.match_number || '?',
      red_team1: data.red_team1 || '????',
      red_team2: data.red_team2 || '????',
      blue_team1: data.blue_team1 || '????',
      blue_team2: data.blue_team2 || '????',
    };
    await this.setScreen({ name: 'prematch', prematch, review: false });
    this.broadcast('show_prematch', prematch);
  },

  async fta_start_match(data) {
    const quickStart = Boolean(data.quick_start); // jump to the last 15s of TELEOP
    const existing = await this.reusableMatch(data);
    let id = existing?.id;
    if (!existing) {
      const number = toInt(data.match_number) || (await this.nextMatchNumber());
      ({ meta: { last_row_id: id } } = await this.run('INSERT INTO match (match_number) VALUES (?)', number));
    }
    for (const k of TEAM_KEYS) {
      const n = toInt(data[k]);
      if (n) await this.run(`UPDATE match SET ${k}_id = ? WHERE id = ?`, await this.teamId(n), id);
      else if (!existing) await this.run(`UPDATE match SET ${k}_id = NULL WHERE id = ?`, id);
    }
    const remaining = quickStart ? 15 : game.MATCH_LENGTH;
    const [period] = game.matchState(game.MATCH_LENGTH - remaining);
    // A (re)start is a fresh match: drop events left over from an accidental start
    await this.run('DELETE FROM match_event WHERE match_id = ?', id);
    await this.run("UPDATE match SET match_type = ?, status = 'in_progress', start_time = ?, end_time = NULL, match_time_remaining = ?, is_endgame = ? WHERE id = ?",
      data.match_type || 'Qualification', now(), remaining, +(period === 'END GAME'), id);
    await this.recount(id);
    // Replaying a match that already ended: its old RP come out of the rankings until it ends again.
    if (existing && game.ENDED.includes(existing.status)) await this.calculateRps();

    // Starting over a running match: stop the old one instead of leaving it stuck in_progress.
    const prev = await this.state();
    if (prev.running && prev.matchId && prev.matchId !== id) {
      await this.run("UPDATE match SET status = 'stopped', match_time_remaining = 0, is_endgame = 0 WHERE id = ?", prev.matchId);
    }
    const nextTick = Date.now() + 1000;
    await this.setState({ matchId: id, running: true, fault: false, nextTick, clearEndgame: false });
    await this.ctx.storage.setAlarm(nextTick);

    const m = await this.getMatch(id);
    const payload = this.matchDict(m);
    await this.setScreen({ name: 'live', matchId: id, review: false });
    this.broadcast('show_live', payload);
    this.broadcast('timer_update', this.timerPayload(m, false));
    this.broadcast('match_started', { ...payload, status: 'in_progress' });
  },

  async fta_field_fault() {
    const s = await this.state();
    await this.setState({ ...s, fault: true });
    this.broadcast('field_fault_started', { match_id: s.matchId });
    const m = await this.getMatch(s.matchId);
    if (m) this.broadcast('timer_update', this.timerPayload(m, true));
  },

  async fta_resume_match() {
    const s = await this.state();
    await this.setState({ ...s, fault: false });
    this.broadcast('field_fault_ended', { match_id: s.matchId });
    const m = await this.getMatch(s.matchId);
    if (m) this.broadcast('timer_update', this.timerPayload(m, false));
  },

  async fta_stop_match(data) {
    const s = await this.state();
    const id = toInt(data.match_id) || s.matchId;
    if (!id) return;
    await this.setState({ ...s, running: false, fault: false });
    await this.ctx.storage.deleteAlarm();
    await this.run("UPDATE match SET status = 'stopped', match_time_remaining = 0, is_endgame = 0 WHERE id = ?", id);
    await this.setScreen({ name: 'prematch', review: false }); // display falls back to its pre-match screen
    this.broadcast('match_stopped', { match_id: id });
  },

  /** Finalize match after review - recalculate RPs with reviewed scores. */
  async fta_finalize_match(data) {
    const id = toInt(data.match_id);
    if (!(await this.getMatch(id))) return;
    await this.run("UPDATE match SET status = 'finalized' WHERE id = ?", id);
    await this.calculateRps(id);
    const m = await this.getMatch(id);
    this.broadcast('match_finalized', { match_id: id, red_score: m.red_score, blue_score: m.blue_score });
  },

  async fta_show_review(data) {
    await this.setScreen({ review: true, reviewMatchId: toInt(data.match_id) }); // so a reloaded referee phone can rejoin the review
    this.broadcast('show_review', { match_id: data.match_id ?? null });
  },

  async fta_hide_review() {
    await this.setScreen({ review: false });
    this.broadcast('hide_review');
  },

  review_complete(data) {
    this.broadcast('review_complete', { match_id: data.match_id ?? null });
  },

  async fta_show_postmatch(data) {
    const id = toInt(data.match_id);
    const m = id ? await this.getMatch(id) : await this.first(`${MATCH_SELECT} ORDER BY m.id DESC LIMIT 1`);
    if (!m) return;
    if (m.status !== 'completed' && m.status !== 'finalized') {
      await this.run("UPDATE match SET status = 'completed', end_time = COALESCE(end_time, ?) WHERE id = ?", now(), m.id);
    }
    await this.calculateRps(m.id);
    await this.setScreen({ name: 'postmatch', matchId: m.id, review: false });
    this.broadcast('show_postmatch', this.matchDict(await this.getMatch(m.id)));
  },

  // ----- alliance selection (FTA runs it, display shows it) -----

  /** Snapshot the current rankings as the seed list and put selection on the display. */
  async as_start(data, ws) {
    const rows = await this.all('SELECT t.number, t.name FROM team t LEFT JOIN team_ranking r ON r.team_id = t.id ORDER BY r.ranking_points IS NULL, r.ranking_points DESC, r.id, t.number');
    const need = game.ROBOTS_PER_ALLIANCE * 2;
    if (rows.length < need) return this.send(ws, 'alliance_error', { message: `Need at least ${need} teams to pick alliances, found ${rows.length}. Add teams in Admin or play some matches first.` });
    const count = Math.min(Math.max(toInt(data.count) || 4, 2), 8);
    const timer = Math.min(toInt(data.timer) ?? 120, 600); // seconds a captain gets to pick, 0 = no clock
    await this.ctx.storage.put('alliances', { seeds: rows.map((r) => r.number), names: Object.fromEntries(rows.map((r) => [r.number, r.name])), count, timer, turnAt: Date.now(), log: [], pending: null });
    await this.setScreen({ name: 'alliances', review: false });
    this.broadcast('alliance_selection', await this.allianceView({ show: true }));
  },

  async as_show(data, ws) {
    if (!(await this.allianceView())) return this.send(ws, 'alliance_error', { message: 'No alliance selection running. Press Start Alliance Selection first.' });
    await this.setScreen({ name: 'alliances', review: false });
    this.broadcast('alliance_selection', await this.allianceView({ show: true }));
  },

  /** The picking captain names a team; it shows on the display until the team answers. */
  async as_invite(data) {
    const v = await this.allianceView();
    const team = toInt(data.team);
    if (!v || !v.available.includes(team)) return;
    await this.allianceUpdate({ pending: team });
  },

  async as_respond(data) {
    const a = await this.ctx.storage.get('alliances');
    if (!a?.pending) return;
    const before = await this.allianceView();
    const answer = { team: a.pending, accept: Boolean(data.accept), alliance: before.picker + 1 };
    await this.allianceUpdate({ pending: null, turnAt: Date.now(), log: [...a.log, { team: a.pending, accept: answer.accept }] }, { answer });
  },

  /** FTA override: put a team on an alliance regardless of turn or decline. */
  async as_force(data, ws) {
    const a = await this.ctx.storage.get('alliances');
    if (!a) return;
    const team = toInt(data.team);
    const alliance = toInt(data.alliance);
    const entry = { team, alliance: alliance - 1, force: true };
    const before = selection(a.seeds, a.count, a.log);
    const after = selection(a.seeds, a.count, [...a.log, entry]);
    if (!team || !alliance || JSON.stringify(before.alliances) === JSON.stringify(after.alliances)) {
      return this.send(ws, 'alliance_error', { message: `Can't put ${team || '?'} on Alliance ${alliance || '?'}: it's full, or the team is already on an alliance with a pick.` });
    }
    await this.allianceUpdate({ pending: null, turnAt: Date.now(), log: [...a.log, entry] }, { answer: { team, accept: true, alliance, forced: true } });
  },

  async as_cancel_invite() {
    await this.allianceUpdate({ pending: null });
  },

  /** End selection early: forget it and put the display back on its ready screen. */
  async as_stop() {
    await this.ctx.storage.delete('alliances');
    this.broadcast('alliance_selection', null);
    await HANDLERS.fta_ready_display.call(this);
  },

  async as_undo() {
    const a = await this.ctx.storage.get('alliances');
    if (!a) return;
    await this.allianceUpdate(a.pending ? { pending: null } : { log: a.log.slice(0, -1), turnAt: Date.now() });
  },

  // ----- qualification schedule -----

  /**
   * Save a qualification schedule built on the FTA page (public/static/js/schedule.js).
   * Replaces qualification matches not played yet; refuses once any has been played.
   */
  async fta_save_schedule(data, ws) {
    const fail = (message) => this.send(ws, 'schedule_error', { message });
    const list = Array.isArray(data.matches) ? data.matches : [];
    if (!list.length || list.length > 500) return fail('The schedule is empty or too long.');
    for (const m of list) {
      const all = [...(m.red || []), ...(m.blue || [])].map(toInt);
      if (all.length !== 4 || new Set(all).size !== 4 || !all.every(Boolean)) return fail('Every match needs 4 different team numbers.');
    }
    const imported = Boolean(data.imported);
    const quals = (await this.all('SELECT id, status, match_type, match_number FROM match')).filter((r) => String(r.match_type).toLowerCase() === 'qualification');
    const played = quals.filter((r) => r.status !== 'scheduled');
    // A generated schedule replaces all quals, so it can't start once one was played. An imported
    // one is the event's real schedule: keep matches already played and skip their numbers.
    if (!imported && played.length) return fail('Qualification matches have already been played. Delete them in Admin before making a new schedule.');
    const playedNumbers = new Set(played.map((r) => r.match_number));
    const toAdd = list.map((m, i) => ({ ...m, number: imported ? toInt(m.number) || i + 1 : i + 1 })).filter((m) => !playedNumbers.has(m.number))
      .sort((a, b) => a.number - b.number); // Load Next Match goes in this order
    if (imported) {
      // Teams in an imported schedule may not be in the team list yet: add them as "Team N".
      for (const t of new Set(toAdd.flatMap((m) => [...m.red, ...m.blue]).map(toInt))) await this.teamId(t);
    } else {
      const known = new Set((await this.all('SELECT number FROM team')).map((r) => r.number));
      if (!list.every((m) => [...m.red, ...m.blue].every((t) => known.has(toInt(t))))) return fail('Every match needs 4 different teams from the team list.');
    }
    const stmts = quals.filter((r) => r.status === 'scheduled').map((r) => this.q('DELETE FROM match WHERE id = ?', r.id));
    const ids = new Map((await this.all('SELECT id, number FROM team')).map((r) => [r.number, r.id]));
    for (const m of toAdd) {
      const t = [...m.red, ...m.blue].map((x) => ids.get(toInt(x)));
      const sur = (m.surrogates || []).map(toInt).filter((x) => ids.has(x)).join(',') || null;
      stmts.push(this.q("INSERT INTO match (match_number, match_type, red_team1_id, red_team2_id, blue_team1_id, blue_team2_id, surrogates) VALUES (?, 'qualification', ?, ?, ?, ?, ?)", m.number, ...t, sur));
    }
    await this.db.batch(stmts);
    this.send(ws, 'schedule_saved', { matches: toAdd.length, kept: list.length - toAdd.length });
  },

  // ----- playoffs -----

  /** Build the bracket from the finished alliance selection and create the first games. */
  async fta_generate_playoffs(data, ws) {
    const fail = (message) => this.send(ws, 'playoffs_error', { message });
    if (await this.ctx.storage.get('playoffs')) return fail('Playoffs already exist. Reset them first.');
    const av = await this.allianceView();
    if (!av || !av.done) return fail('Finish alliance selection first.');
    const winsNeeded = toInt(data.wins_needed) === 1 ? 1 : 2;
    // format: 'bracket' (single elimination), 'round_robin' (+ final for the top 2) or 'round_robin_only'
    const format = String(data.format || 'bracket').startsWith(RR) ? RR : 'bracket';
    if (format === RR && av.alliances.length < 2) return fail('Round robin needs at least 2 alliances.');
    await this.ctx.storage.put('playoffs', { alliances: av.alliances, winsNeeded, format, final: data.format !== 'round_robin_only' });
    await this.reconcilePlayoffs();
    this.broadcast('playoffs', await this.playoffView());
  },

  /** Delete every playoff match (and its events) and forget the bracket. */
  async fta_reset_playoffs() {
    const ids = (await this.all('SELECT id, match_type FROM match')).filter((r) => isPlayoffType(r.match_type)).map((r) => r.id);
    const stmts = ids.flatMap((id) => [this.q('DELETE FROM match_event WHERE match_id = ?', id), this.q('DELETE FROM match WHERE id = ?', id)]);
    if (stmts.length) await this.db.batch(stmts);
    await this.ctx.storage.delete('playoffs');
    this.broadcast('playoffs', null);
    if ((await this.ctx.storage.get('screen'))?.name === 'bracket') await HANDLERS.fta_ready_display.call(this);
  },

  async fta_show_bracket(data, ws) {
    const pv = await this.playoffView();
    if (!pv) return this.send(ws, 'playoffs_error', { message: 'No playoffs yet. Generate them first.' });
    await this.setScreen({ name: 'bracket', review: false });
    this.broadcast('show_bracket', pv);
  },
};
