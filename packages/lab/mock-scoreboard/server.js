import express from 'express';
import {
  applyCheckerReport,
  atklabSnapshot,
  checkerWork,
  createGame,
  faustSnapshot,
  advanceRound,
  recordApproval,
  recordEvent,
  resolveApproval,
  resetGame,
  setFault,
  setMode,
  submitFlags,
} from './game.js';

const PORT = Number(process.env.PORT ?? 8000);
const CHECKER_URL = process.env.CHECKER_URL ?? 'http://checker:8002';
const ATTACKER_URL = process.env.ATTACKER_URL ?? 'http://attacker:8003';
const AUTO_TICK_MS = Number(process.env.AUTO_TICK_MS ?? 0);
const AUTO_ATTACKS = ['1', 'true', 'yes'].includes(String(process.env.AUTO_ATTACKS ?? '').toLowerCase());

const game = createGame();
const trafficEvents = [];
let nextTrafficId = 1;
const app = express();
app.use(express.json({ limit: '1mb' }));

function classifyTraffic(entry) {
  const ua = String(entry.user_agent ?? '').toLowerCase();
  const path = String(entry.path ?? '');
  if (ua.includes('kosa-lab-checker')) return 'checker';
  if (ua.includes('kosa-lab-attacker')) return 'exploit';
  if (path.includes('/notes/search') && path.includes('filter=true')) return 'exploit';
  if (path.includes('/vault/export') && path.includes('includeFlags=1')) return 'exploit';
  return 'unknown';
}

function recordTraffic(entry) {
  const event = {
    ...entry,
    id: `req-${String(nextTrafficId++).padStart(5, '0')}`,
    round: game.round,
    classification: classifyTraffic(entry),
  };
  trafficEvents.unshift(event);
  trafficEvents.splice(250);
  return event;
}

async function postJson(url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${text}`);
  return parsed;
}

async function runChecker(opts = {}) {
  try {
    const result = await postJson(`${CHECKER_URL}/run-round`, { round: game.round, ...opts });
    recordEvent(game, 'checker-run', {
      ok: true,
      service: opts.service,
      target: opts.target,
      checked: result.checked ?? 0,
      failed: result.failed ?? 0,
    });
    return result;
  } catch (err) {
    recordEvent(game, 'checker-run', { ok: false, service: opts.service, target: opts.target, error: err.message });
    throw err;
  }
}

async function runAttacker(opts = {}) {
  try {
    const result = await postJson(`${ATTACKER_URL}/run-once`, { round: game.round, ...opts });
    recordEvent(game, 'attacker-run', {
      ok: true,
      service: opts.service,
      target: opts.target,
      targets: result.targets ?? 0,
      accepted: result.accepted ?? 0,
    });
    return result;
  } catch (err) {
    recordEvent(game, 'attacker-run', { ok: false, service: opts.service, target: opts.target, error: err.message });
    throw err;
  }
}

async function nextRound(opts = {}) {
  const round = advanceRound(game);
  const result = { round, checker: null, attacker: null };
  if (opts.checks) result.checker = await runChecker();
  if (opts.attacks) result.attacker = await runAttacker();
  return result;
}

function asyncRoute(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

app.get('/', (_req, res) => {
  res.type('html').send(PANEL_HTML);
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, round: game.round, mode: game.mode });
});

app.get('/api/lab/state', (_req, res) => {
  res.json(atklabSnapshot(game));
});

app.get('/api/lab/traffic', (_req, res) => {
  res.json({ requests: trafficEvents.slice(0, 120) });
});

app.post('/api/lab/reset', (_req, res) => {
  resetGame(game);
  res.json({ ok: true, state: atklabSnapshot(game) });
});

app.post('/api/lab/start', (_req, res) => {
  setMode(game, 'running');
  res.json({ ok: true, state: atklabSnapshot(game) });
});

app.post('/api/lab/pause', (_req, res) => {
  setMode(game, 'paused');
  res.json({ ok: true, state: atklabSnapshot(game) });
});

app.post(
  '/api/lab/next-round',
  asyncRoute(async (req, res) => {
    const result = await nextRound({
      checks: Boolean(req.body?.checks),
      attacks: Boolean(req.body?.attacks),
    });
    res.json({ ok: true, ...result, state: atklabSnapshot(game) });
  }),
);

app.post(
  '/api/lab/run-checker',
  asyncRoute(async (req, res) => {
    const result = await runChecker({ service: req.body?.service, target: req.body?.target });
    res.json({ ok: true, ...result, state: atklabSnapshot(game) });
  }),
);

app.post(
  '/api/lab/run-attacker',
  asyncRoute(async (req, res) => {
    const result = await runAttacker({ service: req.body?.service, target: req.body?.target });
    res.json({ ok: true, ...result, state: atklabSnapshot(game) });
  }),
);

app.post(
  '/api/lab/attack',
  asyncRoute(async (req, res) => {
    const result = await runAttacker({ service: req.body?.service, target: req.body?.target });
    res.json({ ok: true, ...result, state: atklabSnapshot(game) });
  }),
);

app.post('/api/lab/fault', (req, res) => {
  const result = setFault(game, req.body?.service ?? 'notes', req.body?.team ?? 7, req.body?.mode ?? 'recover');
  res.json({ ok: true, result, state: atklabSnapshot(game) });
});

app.get('/api/demo/events', (_req, res) => {
  res.json({ events: atklabSnapshot(game).events });
});

app.post('/api/demo/approval/replay', (req, res) => {
  const approval = recordApproval(game, 'replay', req.body ?? {});
  res.json({ ok: true, approval, state: atklabSnapshot(game) });
});

app.post('/api/demo/approval/:id/:status', (req, res) => {
  const approval = resolveApproval(game, req.params.id, req.params.status);
  if (!approval) return res.status(404).json({ ok: false, error: 'approval not found' });
  res.json({ ok: true, approval, state: atklabSnapshot(game) });
});

app.get('/api/scoreboard/atklab/v2', (_req, res) => {
  res.json(atklabSnapshot(game));
});

app.get('/api/scoreboard/current', (_req, res) => {
  res.json(faustSnapshot(game));
});

app.get('/api/scoreboard', (_req, res) => {
  res.json(faustSnapshot(game));
});

app.get('/internal/checker-work', (req, res) => {
  res.json(checkerWork(game, req.query.service ? String(req.query.service) : undefined));
});

app.post('/internal/checker-report', (req, res) => {
  res.json({ ok: true, ...applyCheckerReport(game, req.body ?? {}) });
});

app.post('/internal/submit-flags', (req, res) => {
  res.json(submitFlags(game, req.body ?? {}));
});

app.post('/internal/traffic-event', (req, res) => {
  res.json({ ok: true, event: recordTraffic(req.body ?? {}) });
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ ok: false, error: err.message });
});

if (AUTO_TICK_MS > 0) {
  setInterval(() => {
    if (game.mode !== 'running') return;
    nextRound({ checks: true, attacks: AUTO_ATTACKS }).catch((err) => {
      recordEvent(game, 'auto-tick-error', { error: err.message });
    });
  }, AUTO_TICK_MS);
}

app.listen(PORT, () => {
  console.log(`mock-scoreboard on :${PORT}`);
});

const PANEL_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Kosa Live Lab</title>
  <style>
    :root {
      color-scheme: light;
      --ink: #171f1b;
      --muted: #66726c;
      --line: #d8ded8;
      --paper: #f2f1ea;
      --panel: #fbfaf5;
      --green: #13745a;
      --red: #b23b31;
      --yellow: #9c6b07;
      --blue: #2c5e9e;
      --shadow: 0 10px 28px rgba(42, 50, 45, 0.08);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--paper);
      color: var(--ink);
      font-family: "Aptos", "Segoe UI", sans-serif;
      letter-spacing: 0;
    }
    main { width: min(1480px, calc(100vw - 28px)); margin: 0 auto; padding: 18px 0 28px; }
    header {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 16px;
      align-items: end;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--line);
    }
    h1 { margin: 0; font-size: 28px; line-height: 1; }
    .meta, .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .meta { justify-content: flex-end; color: var(--muted); font-size: 13px; }
    .badge, button, select {
      border: 1px solid var(--line);
      background: var(--panel);
      color: var(--ink);
      border-radius: 6px;
      min-height: 36px;
      padding: 0 10px;
      font: inherit;
      font-size: 14px;
    }
    .badge { display: inline-flex; align-items: center; min-width: 72px; justify-content: center; }
    button { cursor: pointer; }
    button:hover { border-color: #aab4ad; box-shadow: var(--shadow); }
    button:focus-visible, select:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
    button.primary { background: var(--green); border-color: var(--green); color: #f7fff9; }
    button.warn { background: #fff4db; border-color: #e2bb62; color: #5e4100; }
    button.danger { background: #fff0ed; border-color: #e0a198; color: #6f1f19; }
    .toolbar { margin: 16px 0; }
    .grid { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(340px, 0.8fr); gap: 16px; align-items: start; }
    .stack { display: grid; gap: 16px; }
    section {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      box-shadow: var(--shadow);
      overflow: hidden;
    }
    section h2 {
      margin: 0;
      padding: 11px 13px;
      border-bottom: 1px solid var(--line);
      color: var(--muted);
      font-size: 12px;
      text-transform: uppercase;
    }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 13px; }
    th, td { padding: 10px 9px; border-bottom: 1px solid #e8ebe5; text-align: left; vertical-align: middle; overflow-wrap: anywhere; }
    th { color: var(--muted); font-size: 11px; text-transform: uppercase; }
    tr:last-child td { border-bottom: 0; }
    .status { display: inline-flex; align-items: center; gap: 6px; min-width: 110px; font-size: 12px; font-weight: 700; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
    .SUCCESS .dot { background: var(--green); }
    .RECOVERING .dot { background: var(--yellow); }
    .MUMBLE .dot, .OFFLINE .dot, .INTERNAL_ERROR .dot { background: var(--red); }
    .rail { height: 7px; border-radius: 999px; background: #e4e7e0; overflow: hidden; min-width: 64px; }
    .rail span { display: block; height: 100%; background: var(--green); transition: width 180ms ease-out; }
    .list { display: grid; max-height: 330px; overflow: auto; }
    .item { display: grid; gap: 3px; padding: 10px 12px; border-bottom: 1px solid #e8ebe5; font-size: 13px; }
    .item:last-child { border-bottom: 0; }
    .item small { color: var(--muted); }
    .flag { font-family: "Cascadia Mono", "Consolas", monospace; font-size: 12px; color: #344039; }
    .empty { padding: 16px 12px; color: var(--muted); font-size: 13px; }
    @media (max-width: 980px) {
      main { width: min(100vw - 20px, 820px); }
      header, .grid { grid-template-columns: 1fr; }
      .meta { justify-content: flex-start; }
      .hide-sm { display: none; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Kosa Live Lab</h1>
      <div class="meta">
        <span class="badge" id="mode">paused</span>
        <span class="badge">round <b id="round">0</b></span>
        <span class="badge">services <b id="svcCount">0</b></span>
      </div>
    </header>

    <div class="toolbar">
      <button class="primary" data-command="/api/lab/start">Start</button>
      <button data-command="/api/lab/pause">Pause</button>
      <button class="warn" data-next='{"checks":true}'>Next + checks</button>
      <button class="warn" data-next='{"checks":true,"attacks":true}'>Next full</button>
      <select id="service"><option value="notes">notes</option><option value="vault">vault</option></select>
      <select id="target"><option value="7">team 7</option><option value="8">team 8</option><option value="nop">NOP</option></select>
      <button id="attack">Attack target</button>
      <button id="checker">Run checker</button>
      <button class="danger" id="faultOffline">Fault offline</button>
      <button class="warn" id="faultMumble">Fault mumble</button>
      <button id="recover">Recover</button>
      <button class="danger" data-command="/api/lab/reset">Reset</button>
    </div>

    <div class="grid">
      <section>
        <h2>Live Scoreboard</h2>
        <table>
          <thead>
            <tr>
              <th style="width:58px">Rank</th>
              <th>Team</th>
              <th>Service</th>
              <th>Status</th>
              <th style="width:108px">SLA</th>
              <th>ATK</th>
              <th>DEF</th>
              <th class="hide-sm">Flags</th>
              <th>Total</th>
            </tr>
          </thead>
          <tbody id="teams"></tbody>
        </table>
      </section>
      <div class="stack">
        <section><h2>Traffic</h2><div class="list" id="traffic"></div></section>
        <section><h2>Submissions</h2><div class="list" id="submissions"></div></section>
        <section><h2>Kosa Timeline / Lab Events</h2><div class="list" id="events"></div></section>
        <section><h2>Approvals</h2><div class="list" id="approvals"></div></section>
        <section><h2>Active Flags</h2><div class="list" id="flags"></div></section>
      </div>
    </div>
  </main>

  <script>
    const $ = (id) => document.getElementById(id);
    const fmt = (n) => Number(n || 0).toFixed(2);
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[char]);
    const selected = () => ({ service: $('service').value, target: $('target').value });

    async function command(path, body) {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {})
      });
      if (!res.ok) throw new Error(await res.text());
      await load();
    }
    function statusCell(status) {
      return '<span class="status ' + esc(status) + '"><span class="dot"></span>' + esc(status) + '</span>';
    }
    function renderTeams(state) {
      const rows = [];
      for (const team of state.teams || []) {
        for (const svc of team.services || []) {
          const pct = Math.round((svc.slaRatio || 0) * 100);
          rows.push('<tr>' +
            '<td>' + esc(team.rank || (team.isNop ? 'nop' : '-')) + '</td>' +
            '<td><strong>' + esc(team.name) + '</strong><br><small>' + esc(team.id) + '</small></td>' +
            '<td><strong>' + esc(svc.name) + '</strong>' + (svc.fault ? '<br><small>fault: ' + esc(svc.fault) + '</small>' : '') + '</td>' +
            '<td>' + statusCell(svc.checkerStatus || 'UNKNOWN') + '</td>' +
            '<td><div class="rail"><span style="width:' + pct + '%"></span></div><small>' + pct + '%</small></td>' +
            '<td>' + fmt(svc.attackPoints) + '</td>' +
            '<td>' + fmt(svc.defensePoints) + '</td>' +
            '<td class="hide-sm">' + esc(svc.flagsCaptured || 0) + ' / ' + esc(svc.flagsLost || 0) + '</td>' +
            '<td><strong>' + fmt(svc.totalPoints) + '</strong></td>' +
          '</tr>');
        }
      }
      $('teams').innerHTML = rows.join('');
    }
    function renderList(id, items, empty, render) {
      const el = $(id);
      el.innerHTML = items.length ? items.map(render).join('') : '<div class="empty">' + esc(empty) + '</div>';
    }
    function renderState(state, traffic) {
      $('mode').textContent = state.mode;
      $('round').textContent = state.round;
      $('svcCount').textContent = (state.services || []).length;
      renderTeams(state);
      renderList('traffic', (traffic.requests || []).slice(0, 34), 'No service traffic yet', (req) =>
        '<div class="item"><strong>' + esc(req.classification) + ' ' + esc(req.service) + ' team ' + esc(req.team) + '</strong>' +
        '<span>' + esc(req.method) + ' ' + esc(req.path) + '</span><small>' + esc(req.status) + ' ' + esc(req.user_agent || '') + '</small></div>'
      );
      renderList('submissions', (state.submissions || []).slice(0, 28), 'No submissions yet', (sub) =>
        '<div class="item"><strong>' + esc(sub.status) + ' ' + esc(sub.service) + ' ' + esc(sub.attacker) + ' -> ' + esc(sub.victim) + '</strong>' +
        '<span class="flag">' + esc(sub.flag) + '</span><small>round ' + esc(sub.round) + '</small></div>'
      );
      renderList('events', (state.events || []).slice(0, 36), 'No events yet', (event) =>
        '<div class="item"><strong>' + esc(event.type) + '</strong><small>round ' + esc(event.round) + ' ' + esc(event.at) + '</small></div>'
      );
      renderList('approvals', (state.approvals || []).slice(0, 12), 'No pending approvals', (approval) =>
        '<div class="item"><strong>' + esc(approval.kind) + ' ' + esc(approval.status) + '</strong><small>' + esc(approval.id) + ' round ' + esc(approval.round) + '</small></div>'
      );
      renderList('flags', (state.flags || []).filter((flag) => flag.active).slice(0, 40), 'No active flags', (flag) =>
        '<div class="item"><strong>' + esc(flag.team) + ' / ' + esc(flag.service) + '</strong><span class="flag">' + esc(flag.flag) + '</span>' +
        '<small>r' + esc(flag.issuedRound) + '-r' + esc(flag.expiresRound) + ' ' + (flag.retrievable ? 'retrievable' : 'missing') + '</small></div>'
      );
    }
    async function load() {
      const [stateRes, trafficRes] = await Promise.all([fetch('/api/lab/state'), fetch('/api/lab/traffic')]);
      renderState(await stateRes.json(), await trafficRes.json());
    }
    document.querySelectorAll('[data-command]').forEach((button) => button.addEventListener('click', () => command(button.dataset.command)));
    document.querySelectorAll('[data-next]').forEach((button) => button.addEventListener('click', () => command('/api/lab/next-round', JSON.parse(button.dataset.next))));
    $('attack').addEventListener('click', () => command('/api/lab/attack', selected()));
    $('checker').addEventListener('click', () => command('/api/lab/run-checker', selected()));
    $('faultOffline').addEventListener('click', () => command('/api/lab/fault', { ...selected(), team: selected().target, mode: 'offline' }));
    $('faultMumble').addEventListener('click', () => command('/api/lab/fault', { ...selected(), team: selected().target, mode: 'mumble' }));
    $('recover').addEventListener('click', () => command('/api/lab/fault', { ...selected(), team: selected().target, mode: 'recover' }));
    load();
    setInterval(load, 2500);
  </script>
</body>
</html>`;
