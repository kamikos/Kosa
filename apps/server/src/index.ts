#!/usr/bin/env node
import Fastify from 'fastify';
import { AuditLog, Store, isDryRun, openDb, parseConfig, createRedactor, type KosaConfig } from '@kosa/core';
import { AutoApprovalSink, Dispatcher } from '@kosa/agents';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { Watcher } from './watcher.js';

const argv = process.argv.slice(2);
const autonomous = argv.includes('--autonomous') || process.env.KOSA_AUTONOMOUS === '1';
const autoApprove = argv.includes('--auto-approve') || process.env.KOSA_AUTO_APPROVE === '1';

function cwdBases(): string[] {
  return [...new Set([process.cwd(), process.env.INIT_CWD].filter(Boolean) as string[])];
}

function resolveConfigPath(): string {
  if (process.env.KOSA_CONFIG) return resolve(process.env.KOSA_CONFIG);
  for (const base of cwdBases()) {
    const candidate = resolve(base, 'kosa.config.json');
    if (existsSync(candidate)) return candidate;
  }
  return resolve('kosa.config.json');
}

function resolveFromConfig(configDir: string, path: string): string {
  return isAbsolute(path) ? path : resolve(configDir, path);
}

function loadConfig(): { config: KosaConfig; configPath: string } {
  const configPath = resolveConfigPath();
  const configDir = dirname(configPath);
  const parsed = parseConfig(JSON.parse(readFileSync(configPath, 'utf8')));
  return {
    config: {
      ...parsed,
      stateDir: resolveFromConfig(configDir, parsed.stateDir),
      services: parsed.services.map((service) => ({
        ...service,
        repo: resolveFromConfig(configDir, service.repo),
      })),
      trafficSources: parsed.trafficSources.map((source) => {
        if (source.type === 'json-logs' || source.type === 'http-logs' || source.type === 'pcap-dir') {
          return { ...source, path: resolveFromConfig(configDir, source.path) };
        }
        return source;
      }),
    },
    configPath,
  };
}

const { config, configPath } = loadConfig();
const stateDir = config.stateDir;
const db = openDb(resolve(stateDir, 'state.db'));
const store = new Store(db);
const audit = new AuditLog(db, { redact: createRedactor(config) });
const watcher = new Watcher(config, store);

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });

app.get('/', async (_req, reply) => {
  reply.type('text/html').send(CONTROL_ROOM_HTML);
});

app.get('/api/health', async () => ({ ok: true, tick: store.latestRound()?.tick ?? null }));

app.get('/api/state/round', async () => {
  const r = store.latestRound();
  return r ?? { tick: null };
});

app.get('/api/incidents', async () => ({ open: store.openIncidents() }));

app.get('/api/candidates', async () => ({ candidates: store.listCandidates() }));

app.post('/api/candidates/:id/approve', async (req, reply) => {
  const { id } = req.params as { id: string };
  const candidate = store.getCandidate(id);
  if (!candidate) {
    reply.code(404);
    return { ok: false, error: 'candidate not found' };
  }
  store.approveCandidate(id);
  audit.record({
    actor: 'operator',
    tool: 'control-room',
    action: 'approve-replay',
    rationale: 'human approved replay from Kosa control room',
    inputsJson: JSON.stringify({ candidateId: id }),
    approvedBy: 'operator',
    result: 'ok',
  });
  return { ok: true, candidate: store.getCandidate(id) };
});

app.get('/api/traffic', async (req) => {
  const limit = Number((req.query as { limit?: string }).limit ?? 80);
  return { events: store.recentTraffic(limit) };
});

app.get('/api/traffic/by-session', async (req) => {
  const raw = String((req.query as { ids?: string }).ids ?? '');
  const ids = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return { events: store.trafficBySessionIds(ids) };
});

app.get('/api/patches', async () => {
  return { patches: store.listPatches() };
});

app.get('/api/deploys', async () => {
  return { deploys: store.listDeploys() };
});

app.get('/api/audit', async (req) => {
  const limit = Number((req.query as { limit?: string }).limit ?? 50);
  return { entries: audit.recent(limit) };
});

app.post('/api/watcher/tick', async () => {
  await watcher.tickOnce();
  return { ok: true };
});

const events: Array<Record<string, unknown>> = [];
const eventSubscribers = new Set<(event: Record<string, unknown>) => void>();
let lastTickAt: string | undefined;
let lastTick: number | undefined;
let lastWatcherErrorMessage: string | undefined;

function broadcast(event: Record<string, unknown>): void {
  events.push(event);
  if (events.length > 500) events.splice(0, events.length - 500);
  for (const sub of eventSubscribers) {
    try {
      sub(event);
    } catch {
      // Subscriber removed itself on connection close; ignore.
    }
  }
}

watcher.on('event', (e) => {
  const event = { at: new Date().toISOString(), ...(e as object) };
  if ((e as { type?: string }).type === 'tick') {
    lastTickAt = event.at as string;
    lastTick = (e as { tick?: number }).tick;
  }
  if ((e as { type?: string }).type === 'error') {
    lastWatcherErrorMessage = (e as { message?: string }).message;
  }
  broadcast(event);
});
app.get('/api/events', async () => ({ events: events.slice(-100) }));

app.get('/api/events/stream', async (req, reply) => {
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // Replay the last 50 events so a fresh connection has context.
  for (const ev of events.slice(-50)) {
    reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
  }
  const sub = (event: Record<string, unknown>) => {
    reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  eventSubscribers.add(sub);
  const heartbeat = setInterval(() => reply.raw.write(`: ping\n\n`), 15_000);
  const cleanup = () => {
    clearInterval(heartbeat);
    eventSubscribers.delete(sub);
  };
  req.raw.on('close', cleanup);
  req.raw.on('error', cleanup);
  // Keep the request open; do not return a value.
  return reply;
});

const dispatcher = autonomous
  ? new Dispatcher({
      config,
      configPath,
      store,
      audit,
      watcher,
      approval: new AutoApprovalSink(autoApprove ? 'auto-approve' : 'auto'),
      logger: (line) => app.log.info({ scope: 'dispatcher' }, line),
      emit: (event) => broadcast({ at: new Date().toISOString(), ...event }),
    })
  : null;

app.get('/api/dispatcher/status', async () => {
  const status = dispatcher?.getStatus() ?? null;
  return {
    autonomous,
    autoApprove,
    hasApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
    dryRun: isDryRun(config),
    currentPhase: status?.currentPhase ?? 'idle',
    currentCandidateId: status?.currentCandidateId,
    currentService: status?.currentService,
    startedAt: status?.startedAt,
    toolCalls: status?.toolCalls ?? 0,
    latestTool: status?.latestTool,
    lastErrorMessage: status?.lastErrorMessage,
    processedCount: status?.processedCount ?? 0,
    lastTickAt,
    lastTick,
    lastWatcherErrorMessage,
  };
});

app.post('/api/dispatcher/dispatch/:candidateId', async (req, reply) => {
  if (!dispatcher) {
    reply.code(409);
    return { ok: false, error: 'dispatcher not running (start server with --autonomous)' };
  }
  const { candidateId } = req.params as { candidateId: string };
  void dispatcher.processCandidate(candidateId);
  return { ok: true, dispatched: candidateId };
});

app.post('/api/dispatcher/retry/:candidateId', async (req, reply) => {
  if (!dispatcher) {
    reply.code(409);
    return { ok: false, error: 'dispatcher not running (start server with --autonomous)' };
  }
  const { candidateId } = req.params as { candidateId: string };
  const reset = ((req.query as { reset?: string }).reset ?? '1') !== '0';
  const result = await dispatcher.retryCandidate(candidateId, { resetService: reset });
  if (!result.retried) {
    reply.code(409);
    return { ok: false, error: result.reason ?? 'retry rejected' };
  }
  return { ok: true, candidateId, reset: result.reset };
});

const port = Number(process.env.PORT ?? 3737);
app.listen({ port, host: '0.0.0.0' }).then(async () => {
  app.log.info(`kosa-server on :${port}`);
  if (autonomous) {
    if (!process.env.ANTHROPIC_API_KEY) {
      app.log.warn('autonomous mode requested but ANTHROPIC_API_KEY is not set — dispatcher will fail on first agent call');
    }
    app.log.info(`autonomous dispatcher enabled (auto-approve=${autoApprove})`);
    dispatcher!.start();
  }
  await watcher.start();
});

process.on('SIGINT', async () => {
  dispatcher?.stop();
  watcher.stop();
  await app.close();
  process.exit(0);
});

const CONTROL_ROOM_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Kosa Control Room</title>
  <style>
    :root {
      --bg: #eef1ed;
      --panel: #fbfcf8;
      --ink: #17211d;
      --muted: #64716a;
      --line: #d6ded7;
      --line-strong: #b9c4bc;
      --green: #13745a;
      --green-bg: #d8ecde;
      --red: #b23b31;
      --red-bg: #fbdcd5;
      --yellow: #9a6a07;
      --yellow-bg: #fbeec0;
      --blue: #285c9a;
      --blue-bg: #d6e4f4;
      --gray-bg: #e3e8e3;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--ink); font-family: "Aptos", "Segoe UI", sans-serif; letter-spacing: 0; }
    main { width: min(1500px, calc(100vw - 28px)); margin: 0 auto; padding: 14px 0 26px; }
    header { display: flex; justify-content: space-between; align-items: end; gap: 16px; padding-bottom: 10px; border-bottom: 1px solid var(--line); }
    h1 { margin: 0; font-size: 26px; line-height: 1; }
    h1 small { font-size: 12px; color: var(--muted); margin-left: 8px; font-weight: normal; }
    .strip { display: flex; gap: 8px; flex-wrap: wrap; padding: 10px 0 4px; position: sticky; top: 0; background: var(--bg); z-index: 5; }
    .pill-status { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; border: 1px solid var(--line-strong); border-radius: 999px; padding: 0 12px; font-size: 12px; background: var(--panel); }
    .pill-status .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); display: inline-block; }
    .pill-status.ok { background: var(--green-bg); border-color: var(--green); color: var(--green); }
    .pill-status.ok .dot { background: var(--green); }
    .pill-status.warn { background: var(--yellow-bg); border-color: var(--yellow); color: var(--yellow); }
    .pill-status.warn .dot { background: var(--yellow); }
    .pill-status.err { background: var(--red-bg); border-color: var(--red); color: var(--red); }
    .pill-status.err .dot { background: var(--red); }
    .pill-status.live .dot { animation: pulse 1.4s ease-in-out infinite; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
    .grid { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(380px, 0.95fr); gap: 16px; margin-top: 12px; align-items: start; }
    .counters { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; margin: 10px 0 4px 0; }
    .counter { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
    .counter .num { font-size: 26px; font-weight: 600; line-height: 1.1; color: var(--ink); }
    .counter .lbl { font-size: 11px; text-transform: uppercase; color: var(--muted); margin-top: 2px; letter-spacing: 0.04em; }
    .counter.warn .num { color: var(--yellow); }
    .counter.bad .num { color: var(--red); }
    .counter.ok .num { color: var(--green); }
    @media (max-width: 980px) { .counters { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
    .stack { display: grid; gap: 16px; }
    section { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
    h2 { margin: 0; padding: 10px 13px; border-bottom: 1px solid var(--line); color: var(--muted); font-size: 12px; text-transform: uppercase; display: flex; justify-content: space-between; align-items: center; }
    h2 .label { display: inline-flex; align-items: center; gap: 8px; }
    h2 .label svg { width: 14px; height: 14px; opacity: 0.7; }
    h2 .count { color: var(--ink); background: var(--gray-bg); padding: 1px 8px; border-radius: 999px; font-size: 11px; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 13px; }
    th, td { padding: 9px 9px; border-bottom: 1px solid #e6ebe5; text-align: left; overflow-wrap: anywhere; vertical-align: top; }
    th { color: var(--muted); font-size: 11px; text-transform: uppercase; }
    tr:last-child td { border-bottom: 0; }
    .list { display: grid; max-height: 360px; overflow: auto; }
    .list.tall { max-height: 480px; }
    .item { padding: 10px 12px; border-bottom: 1px solid #e6ebe5; display: grid; gap: 4px; font-size: 13px; }
    .item:last-child { border-bottom: 0; }
    .item .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    small { color: var(--muted); }
    .code { font-family: "Cascadia Mono", "Consolas", monospace; font-size: 12px; }
    .pill { display: inline-flex; width: fit-content; align-items: center; border-radius: 999px; padding: 2px 9px; font-size: 11px; background: var(--gray-bg); border: 1px solid transparent; text-transform: lowercase; }
    .pill.checker, .pill.success, .pill.patched, .pill.resolved, .pill.ok, .pill.deployed, .pill.pass { background: var(--green-bg); color: var(--green); border-color: #b9d8c1; }
    .pill.exploit, .pill.open, .pill.failed, .pill.error, .pill.fail, .pill.denied { background: var(--red-bg); color: var(--red); border-color: #e8b5a8; }
    .pill.pending, .pill.running, .pill.draft, .pill.tested, .pill.queued, .pill.candidate { background: var(--yellow-bg); color: var(--yellow); border-color: #e2c787; }
    .pill.reproduced, .pill.weaponized, .pill.approved-replay { background: var(--blue-bg); color: var(--blue); border-color: #aac5e2; }
    .pill.retired, .pill.unknown { background: var(--gray-bg); color: var(--muted); border-color: var(--line-strong); }
    .pill.approved { background: var(--green-bg); color: var(--green); border-color: #b9d8c1; }
    .pill.no { background: var(--red-bg); color: var(--red); border-color: #e8b5a8; }
    .pill.yes { background: var(--green-bg); color: var(--green); border-color: #b9d8c1; }
    .mini { font-size: 11px; padding: 1px 7px; }
    button { min-height: 30px; width: fit-content; border: 1px solid var(--line-strong); background: var(--panel); color: var(--ink); border-radius: 6px; padding: 0 10px; cursor: pointer; font: inherit; }
    button:hover { border-color: #88a294; background: #eef5ec; }
    button.primary { background: var(--green-bg); border-color: var(--green); color: var(--green); font-weight: 600; }
    button.primary:hover { background: #c9e3d2; }
    button.link { border: 0; background: transparent; padding: 0 2px; color: var(--blue); cursor: pointer; text-decoration: underline; min-height: 0; font-size: 12px; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
    .empty { padding: 18px 14px; color: var(--muted); font-size: 13px; line-height: 1.5; }
    .empty code { background: var(--gray-bg); padding: 1px 5px; border-radius: 4px; font-size: 12px; }
    .meter { width: 100%; height: 5px; background: var(--gray-bg); border-radius: 999px; overflow: hidden; margin-top: 2px; }
    .meter > span { display: block; height: 100%; background: var(--blue); transition: width 0.2s; }
    .meter.tall { height: 8px; }
    .item.flash { animation: flash 1.6s ease-out; }
    @keyframes flash { 0% { background: #fff8c0; } 100% { background: transparent; } }
    .meter.high > span { background: var(--green); }
    .meter.mid > span { background: var(--yellow); }
    .meter.low > span { background: var(--red); }
    .timeline { display: grid; gap: 0; max-height: 480px; overflow: auto; padding: 4px 0; }
    .tl-row { display: grid; grid-template-columns: 78px 1fr; gap: 10px; padding: 4px 12px; font-size: 12px; align-items: baseline; border-left: 2px solid transparent; }
    .tl-row.start { border-left-color: var(--blue); }
    .tl-row.completed.pass { border-left-color: var(--green); }
    .tl-row.completed.fail { border-left-color: var(--red); }
    .tl-row.completed.denied { border-left-color: var(--yellow); }
    .tl-row.progress { border-left-color: var(--gray-bg); padding-left: 22px; color: var(--muted); }
    .tl-row.error { border-left-color: var(--red); background: #fff5f3; }
    .tl-time { color: var(--muted); font-family: "Cascadia Mono", "Consolas", monospace; font-size: 11px; }
    .tl-msg { color: var(--ink); }
    .tl-row.progress .tl-msg { font-size: 11px; }
    details.raw { margin: 8px 12px; }
    details.raw summary { cursor: pointer; color: var(--muted); font-size: 11px; }
    details.raw pre { background: var(--gray-bg); padding: 8px; border-radius: 4px; font-size: 11px; overflow: auto; max-height: 160px; }
    details.diff { margin: 6px 0 0 0; }
    details.diff summary { cursor: pointer; color: var(--muted); font-size: 11px; }
    details.diff pre { background: #fafbf7; padding: 8px; border: 1px solid var(--line); border-radius: 4px; font-family: "Cascadia Mono", "Consolas", monospace; font-size: 11px; line-height: 1.45; overflow: auto; max-height: 280px; white-space: pre; margin: 4px 0 0 0; }
    details.diff .add { background: #e0f0d8; color: #14532d; display: block; }
    details.diff .del { background: #fbdcd5; color: #7f1d1d; display: block; }
    details.diff .hunk { background: #e0e7ff; color: #312e81; display: block; }
    .triple { display: flex; gap: 4px; flex-wrap: wrap; }
    @media (max-width: 980px) {
      main { width: min(100vw - 20px, 820px); }
      header, .grid { display: grid; grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Kosa Control Room <small id="connState">connecting…</small></h1>
      <div style="display: flex; gap: 8px; flex-wrap: wrap; color: var(--muted);">
        <span class="pill-status"><span class="dot"></span>events <b id="eventCount">0</b></span>
        <span class="pill-status"><span class="dot"></span>incidents <b id="incidentCount">0</b></span>
      </div>
    </header>
    <div class="strip" id="strip">
      <span class="pill-status" id="ps-lab"><span class="dot"></span><span>lab —</span></span>
      <span class="pill-status" id="ps-watcher"><span class="dot"></span><span>watcher —</span></span>
      <span class="pill-status" id="ps-dispatcher"><span class="dot"></span><span>dispatcher —</span></span>
      <span class="pill-status" id="ps-approval"><span class="dot"></span><span>approvals —</span></span>
      <span class="pill-status" id="ps-dryrun" style="display:none"><span class="dot"></span><span>dry-run</span></span>
      <span class="pill-status" id="ps-conn"><span class="dot"></span><span>connection —</span></span>
    </div>
    <div class="counters" id="counters">
      <div class="counter"><div class="num" id="ct-tick">—</div><div class="lbl">current tick</div></div>
      <div class="counter"><div class="num" id="ct-events">0</div><div class="lbl">traffic events</div></div>
      <div class="counter" id="cw-incidents"><div class="num" id="ct-incidents">0</div><div class="lbl">open incidents</div></div>
      <div class="counter" id="cw-candidates"><div class="num" id="ct-candidates">0</div><div class="lbl">exploit candidates</div></div>
      <div class="counter" id="cw-patches"><div class="num" id="ct-patches">0</div><div class="lbl">patches shipped</div></div>
      <div class="counter" id="cw-deploys"><div class="num" id="ct-deploys">0</div><div class="lbl">deploys success</div></div>
    </div>
    <div class="grid">
      <div class="stack">
        <section>
          <h2><span class="label"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 14l4-4 4 4 5-5"/></svg>Scoreboard</span><span class="count" id="round-tick">tick —</span></h2>
          <table>
            <thead><tr><th style="width:60px">Rank</th><th>Team</th><th>Service</th><th>SLA</th><th>ATK</th><th>DEF</th><th>Lost</th></tr></thead>
            <tbody id="scoreboard"></tbody>
          </table>
        </section>
        <section>
          <h2><span class="label"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>Phase Narrative</span><span class="count" id="narr-count">0</span></h2>
          <div class="timeline" id="narrative"></div>
          <details class="raw">
            <summary>raw events</summary>
            <pre id="raw-events"></pre>
          </details>
        </section>
        <section><h2><span class="label"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg>Traffic</span><span class="count" id="traffic-count">0</span></h2><div class="list" id="traffic"></div></section>
        <section><h2><span class="label"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2l-2 4h6l-2 4 6-6h-8z" transform="translate(-2 0)"/><path d="M4 14l4 4 8-8"/></svg>Patch View</span><span class="count" id="patches-count">0</span></h2><div class="list" id="patches"></div></section>
      </div>
      <div class="stack">
        <section><h2><span class="label"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 16H3z"/><path d="M12 10v4"/><circle cx="12" cy="17" r="0.5" fill="currentColor"/></svg>Incidents</span><span class="count" id="incidents-count">0</span></h2><div class="list" id="incidents"></div></section>
        <section><h2><span class="label"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7"/><path d="M3 18h18"/></svg>Exploit Candidates</span><span class="count" id="candidates-count">0</span></h2><div class="list" id="candidates"></div></section>
        <section><h2><span class="label"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h10M7 14h6"/></svg>Deploys</span><span class="count" id="deploys-count">0</span></h2><div class="list" id="deploys"></div></section>
        <section><h2><span class="label"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h9l5 5v13H6z"/><path d="M14 3v5h5"/><path d="M9 13h7M9 17h7"/></svg>Audit / Approvals</span><span class="count" id="audit-count">0</span></h2><div class="list" id="audit"></div></section>
      </div>
    </div>
  </main>
  <script>
    const $ = (id) => document.getElementById(id);
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[char]);
    const fmt = (n) => Number(n || 0).toFixed(2);
    const state = {
      round: null,
      incidents: [],
      candidates: [],
      traffic: [],
      patches: [],
      deploys: [],
      audit: [],
      events: [],
      narrative: [],
      dispatcher: null,
      health: null,
      conn: 'connecting',
    };

    async function getJson(path) {
      const res = await fetch(path);
      if (!res.ok) throw new Error(path + ' ' + res.status);
      return await res.json();
    }
    function relTime(iso) {
      if (!iso) return '—';
      const ms = Date.now() - new Date(iso).getTime();
      if (Number.isNaN(ms)) return '—';
      if (ms < 1500) return 'just now';
      if (ms < 60_000) return Math.round(ms / 1000) + 's ago';
      if (ms < 3_600_000) return Math.round(ms / 60_000) + 'm ago';
      return Math.round(ms / 3_600_000) + 'h ago';
    }
    function timeShort(iso) {
      if (!iso) return '';
      try { return new Date(iso).toLocaleTimeString(); } catch { return iso; }
    }
    function pill(value, classOverride) {
      if (value == null || value === '') return '';
      const cls = String(classOverride || value).toLowerCase().replace(/[^a-z0-9-]/g, '-');
      return '<span class="pill ' + esc(cls) + '">' + esc(value) + '</span>';
    }
    function emptyHint(html) {
      return '<div class="empty">' + html + '</div>';
    }
    function setStrip(id, kind, label, title) {
      const el = $(id);
      if (!el) return;
      el.className = 'pill-status ' + (kind || '');
      el.title = title || '';
      const span = el.querySelector('span:not(.dot)');
      if (span) span.textContent = label;
    }

    function renderStrip() {
      // Lab
      if (state.health && state.health.ok) {
        const tick = state.health.tick;
        setStrip('ps-lab', 'ok', 'lab up · tick ' + (tick != null ? tick : '?') + ' · ' + relTime(state.lastTickAt), 'health endpoint reachable');
      } else if (state.health) {
        setStrip('ps-lab', 'err', 'lab unreachable', 'health endpoint not responding');
      } else {
        setStrip('ps-lab', '', 'lab —', '');
      }
      // Watcher
      if (state.lastTickAt) {
        const ageMs = Date.now() - new Date(state.lastTickAt).getTime();
        if (ageMs < 30_000) setStrip('ps-watcher', 'ok', 'ticking · ' + relTime(state.lastTickAt), 'watcher emitted a tick recently');
        else if (ageMs < 120_000) setStrip('ps-watcher', 'warn', 'stalled · ' + relTime(state.lastTickAt), 'no tick for ' + Math.round(ageMs/1000) + 's');
        else setStrip('ps-watcher', 'err', 'no recent ticks · ' + relTime(state.lastTickAt), 'watcher tick has not arrived');
      } else {
        setStrip('ps-watcher', '', 'watcher —', 'no ticks yet');
      }
      // Dispatcher
      const d = state.dispatcher;
      if (!d) {
        setStrip('ps-dispatcher', '', 'dispatcher —', '');
      } else if (!d.autonomous) {
        setStrip('ps-dispatcher', '', 'manual mode', 'autonomous dispatcher is disabled — start server with --autonomous to enable');
      } else if (!d.hasApiKey) {
        setStrip('ps-dispatcher', 'err', 'autonomous · no API key', 'ANTHROPIC_API_KEY is not set in the server environment');
      } else if (d.currentPhase && d.currentPhase !== 'idle') {
        const elapsed = d.startedAt ? Math.round((Date.now() - new Date(d.startedAt).getTime()) / 1000) : 0;
        const candId = d.currentCandidateId ? d.currentCandidateId.slice(-6) : '?';
        const tool = d.latestTool ? ' · ' + d.latestTool : '';
        setStrip('ps-dispatcher', 'warn live', 'autonomous · ' + d.currentPhase + ' candidate-' + candId + ' (' + elapsed + 's)' + tool, 'agent in ' + d.currentPhase + ' phase');
      } else {
        setStrip('ps-dispatcher', 'ok', 'autonomous · idle · ' + (d.processedCount || 0) + ' processed', 'autonomous dispatcher is running and idle');
      }
      // Approval
      const pendingApprovals = (state.candidates || []).filter((c) => c.status === 'candidate' || c.status === 'reproduced').length;
      if (pendingApprovals > 0) setStrip('ps-approval', 'warn', pendingApprovals + ' awaiting approval', 'click a candidate below to approve replay');
      else setStrip('ps-approval', 'ok', 'no pending approvals', '');
      // Dry-run banner
      const dr = $('ps-dryrun');
      if (state.dispatcher && state.dispatcher.dryRun) {
        dr.style.display = '';
        dr.className = 'pill-status warn';
        dr.title = 'KOSA_DRY_RUN is on — replays, deploys, and validates skip real side effects';
      } else {
        dr.style.display = 'none';
      }
      // Connection
      if (state.conn === 'live') setStrip('ps-conn', 'ok live', 'live', 'SSE stream connected');
      else if (state.conn === 'reconnecting') setStrip('ps-conn', 'warn', 'reconnecting…', 'SSE stream dropped — retrying');
      else if (state.conn === 'connecting') setStrip('ps-conn', '', 'connecting…', 'opening SSE stream');
      else setStrip('ps-conn', 'err', 'offline', 'SSE stream failed');
    }

    function renderRound(round) {
      $('round-tick').textContent = 'tick ' + (round.tick != null ? round.tick : '—');
      const rows = [];
      for (const team of round.teams || []) {
        for (const svc of Object.values(team.services || {})) {
          rows.push('<tr><td>' + esc(team.rank || (team.isNop ? 'nop' : '-')) + '</td><td><strong>' + esc(team.name) + '</strong><br><small>' + esc(team.id) + '</small></td>' +
            '<td>' + esc(svc.name) + '</td><td>' + fmt(svc.availability ?? svc.slaRatio) + '</td><td>' + fmt(svc.attackPoints) + '</td><td>' + fmt(svc.defensePoints) + '</td><td>' + esc(svc.flagsLost ?? 0) + '</td></tr>');
        }
      }
      $('scoreboard').innerHTML = rows.join('') || '<tr><td colspan="7" class="empty">No scoreboard snapshot yet — is the lab running?</td></tr>';
    }

    function renderTraffic() {
      const items = state.traffic || [];
      $('traffic-count').textContent = items.length;
      $('traffic').innerHTML = items.length ? items.map((e) =>
        '<div class="item" data-traffic-session="' + esc(e.sessionId || '') + '"><div class="row">' + pill(e.classification) + '<strong>' + esc(e.service) + '</strong>' +
        '<span class="code">' + esc(e.method || '') + ' ' + esc(e.path || '') + '</span></div>' +
        '<small>' + esc(e.userAgent || 'no UA') + (e.tick != null ? ' · tick ' + esc(e.tick) : '') + (e.responseStatus != null ? ' · HTTP ' + esc(e.responseStatus) : '') + (e.sessionId ? ' · session ' + esc(String(e.sessionId).slice(-8)) : '') + '</small></div>').join('') : emptyHint('No traffic ingested yet — run <code>kosa lab attack --service notes --target 7</code> to seed some.');
    }

    async function showSourceTraffic(sessionIds) {
      const ids = (sessionIds || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!ids.length) return;
      const idSet = new Set(ids);
      const tryFlash = () => {
        let firstHit = null;
        let hits = 0;
        document.querySelectorAll('[data-traffic-session]').forEach((node) => {
          node.classList.remove('flash');
          const id = node.getAttribute('data-traffic-session');
          if (id && idSet.has(id)) {
            node.classList.add('flash');
            if (!firstHit) firstHit = node;
            hits += 1;
          }
        });
        if (firstHit) firstHit.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return hits;
      };
      if (tryFlash() > 0) return;
      // Fall back to a server-side lookup that scans the full DB, not the
      // 80-event UI window. Merge whatever rows come back into state.traffic
      // so the user sees them highlighted.
      try {
        const url = '/api/traffic/by-session?ids=' + encodeURIComponent(ids.join(','));
        const res = await getJson(url);
        const fetched = res.events || [];
        if (!fetched.length) {
          alert('No traffic events recorded for those session IDs. Either the lab was not capturing yet, or the events are older than the database retention window.');
          return;
        }
        const seen = new Set((state.traffic || []).map((e) => e.sessionId + '|' + e.capturedAt));
        for (const e of fetched) {
          const key = e.sessionId + '|' + e.capturedAt;
          if (!seen.has(key)) {
            state.traffic.unshift(e);
            seen.add(key);
          }
        }
        renderTraffic();
        if (tryFlash() === 0) {
          alert('Loaded ' + fetched.length + ' source events but the UI failed to flash them — try scrolling the traffic panel.');
        }
      } catch (err) {
        alert('Failed to fetch source traffic: ' + (err && err.message || err));
      }
    }

    function magnitudeMeter(mag) {
      if (mag == null) return '';
      const value = Math.max(0, Math.min(1, Number(mag)));
      const cls = value >= 0.66 ? 'low' : value >= 0.33 ? 'mid' : 'high';
      // Inverted: higher magnitude = more severe = red. The .meter color classes
      // happen to mirror that mapping (low=red, high=green) — repurpose them.
      return '<div class="meter tall ' + cls + '" title="magnitude ' + value.toFixed(2) + '"><span style="width:' + (value * 100).toFixed(0) + '%"></span></div>';
    }

    function renderIncidents() {
      const items = state.incidents || [];
      $('incidents-count').textContent = items.length;
      $('incidentCount').textContent = items.length;
      $('incidents').innerHTML = items.length ? items.map((i) =>
        '<div class="item"><div class="row">' + pill(i.status) + pill(i.kind, 'open') + '<strong>' + esc(i.service || '?') + '</strong></div>' +
        '<span>' + esc(i.summary || '') + '</span>' +
        magnitudeMeter(i.magnitude) +
        '<small>ticks ' + esc(i.fromTick) + '–' + esc(i.toTick) + (i.magnitude != null ? ' · magnitude ' + Number(i.magnitude).toFixed(2) : '') + '</small>' +
        ((i.relatedCandidateIds || []).length ? '<small>candidates: ' + esc((i.relatedCandidateIds || []).join(', ')) + '</small>' : '') +
        '</div>').join('') : emptyHint('No open incidents — services healthy as of ' + relTime(state.lastTickAt) + '.');
    }

    function confidenceMeter(conf) {
      const value = Math.max(0, Math.min(1, Number(conf || 0)));
      const cls = value >= 0.7 ? 'high' : value >= 0.4 ? 'mid' : 'low';
      return '<div class="meter ' + cls + '" title="confidence ' + value.toFixed(2) + '"><span style="width:' + (value * 100).toFixed(0) + '%"></span></div>';
    }

    function renderCandidates() {
      const items = state.candidates || [];
      $('candidates-count').textContent = items.length;
      const d = state.dispatcher || {};
      const canDispatch = d.autonomous && d.hasApiKey && (d.currentPhase === 'idle' || !d.currentPhase);
      const dryRun = !!d.dryRun;
      const patches = state.patches || [];
      const deploys = state.deploys || [];
      const html = items.map((c) => {
        const repro = c.reproRequest || {};
        const sources = (c.sourceSessionIds || []).length;
        const final = c.status === 'approved' || c.status === 'retired';
        // Has the dispatcher tried this one before?
        const priorPatches = patches.filter((p) => p.candidateId === c.id);
        const hasDeployedPatch = priorPatches.some((p) => p.status === 'deployed');
        const hasFailedAttempt = priorPatches.length > 0 && !hasDeployedPatch;
        const approveTitle = (dryRun
          ? 'DRY RUN: replay will be recorded but no exploit is fired. '
          : 'Fires the exploit at the lab service to confirm Kosa can reproduce it. The lab is sandboxed (allowlist-scoped). ')
          + 'Confidence: ' + Number(c.confidence || 0).toFixed(2);
        const approveBtn = final ? '' :
          '<button class="primary" data-approve-candidate="' + esc(c.id) + '" title="' + esc(approveTitle) + '">Approve replay' + (dryRun ? ' (dry-run)' : '') + '</button>';
        // Dispatch button: only when dispatcher idle AND no prior patch attempt for this candidate.
        const dispatchBtn = (final || !canDispatch || priorPatches.length > 0) ? '' :
          '<button data-dispatch-candidate="' + esc(c.id) + '" title="Hand this candidate to the autonomous dispatcher (reproduce → patch → deploy → validate)' + (dryRun ? '. Deploy + validate will be skipped due to DRY RUN.' : '.') + '">Dispatch to agent</button>';
        // Retry button: only when there's a prior patch attempt and dispatcher idle.
        const retryClass = hasFailedAttempt ? 'primary' : '';
        const retryTitle = hasFailedAttempt
          ? 'Reset the service repo to main and re-run the autonomous loop. The previous patch attempt stays in the patch list and audit log for review.'
          : 'Re-run the autonomous loop (this candidate already has a successful patch on file).';
        const retryBtn = (canDispatch && priorPatches.length > 0 && !final) ?
          '<button class="' + retryClass + '" data-retry-candidate="' + esc(c.id) + '" title="' + esc(retryTitle) + '">Retry dispatch' + (hasFailedAttempt ? '' : ' (already patched)') + '</button>' : '';
        const dispatchHint = (!canDispatch && !final) ?
          (d.autonomous && !d.hasApiKey ? '<small>autonomous on but ANTHROPIC_API_KEY missing</small>' :
           d.autonomous && d.currentPhase && d.currentPhase !== 'idle' ? '<small>dispatcher busy — agent in ' + esc(d.currentPhase) + ' phase</small>' :
           !d.autonomous ? '<small>dispatcher disabled — restart server with <code>--autonomous</code> to enable</small>' : '') : '';
        const priorAttemptHint = hasFailedAttempt
          ? '<small style="color:var(--red)">prior attempt did not deploy cleanly · ' + priorPatches.length + ' patch attempt' + (priorPatches.length === 1 ? '' : 's') + ' on file</small>'
          : hasDeployedPatch
          ? '<small style="color:var(--green)">previously patched (deployed)</small>'
          : '';
        const sourceBtn = sources
          ? '<button class="link" data-source-traffic="' + esc((c.sourceSessionIds || []).join(',')) + '" title="Highlight and scroll to the traffic events that triggered this candidate">view source traffic</button>'
          : '';
        const actionsRow = (approveBtn || dispatchBtn || retryBtn || sourceBtn) ? '<div class="actions">' + approveBtn + dispatchBtn + retryBtn + sourceBtn + '</div>' : '';
        return '<div class="item"><div class="row">' + pill(c.status) + '<strong>' + esc(c.service) + '</strong>' +
          '<small class="code">' + esc(repro.method || '') + ' ' + esc(repro.path || '') + '</small></div>' +
          '<span>' + esc(c.summary || '') + '</span>' +
          confidenceMeter(c.confidence) +
          '<small>conf ' + Number(c.confidence || 0).toFixed(2) + (sources ? ' · ' + sources + ' source session' + (sources === 1 ? '' : 's') : '') + (c.reproducedAt ? ' · reproduced ' + relTime(c.reproducedAt) : '') + '</small>' +
          priorAttemptHint +
          dispatchHint +
          actionsRow + '</div>';
      }).join('');
      $('candidates').innerHTML = items.length ? html : emptyHint('No candidates yet — waiting for exploit-classified traffic. Try <code>kosa lab attack --service notes --target 7</code>.');
    }

    function patchTriple(p) {
      const cell = (label, value) => {
        const cls = value === 'passed' || value === 'yes' ? 'pass' : value === 'failed' || value === 'no' ? 'fail' : 'pending';
        return '<span class="pill mini ' + cls + '" title="' + esc(label + ': ' + value) + '">' + esc(label) + '</span>';
      };
      return '<div class="triple">' + cell('smoke', p.smokeTest) + cell('checker', p.checkerPreservation) + cell('exploit', p.exploitBlocked === 'yes' ? 'yes' : p.exploitBlocked === 'no' ? 'no' : 'pending') + '</div>';
    }

    function renderDiff(diff) {
      if (!diff) return '';
      const lines = String(diff).split('\n').slice(0, 200);
      const html = lines.map((raw) => {
        const line = esc(raw);
        if (raw.startsWith('+++') || raw.startsWith('---')) return '<span>' + line + '</span>';
        if (raw.startsWith('@@')) return '<span class="hunk">' + line + '</span>';
        if (raw.startsWith('+')) return '<span class="add">' + line + '</span>';
        if (raw.startsWith('-')) return '<span class="del">' + line + '</span>';
        return '<span>' + line + '</span>';
      }).join('\n');
      const truncated = String(diff).split('\n').length > 200 ? '\n<span>… (truncated)</span>' : '';
      return '<details class="diff"><summary>view diff (' + lines.length + ' lines)</summary><pre>' + html + truncated + '</pre></details>';
    }

    function renderPatches() {
      const items = state.patches || [];
      $('patches-count').textContent = items.length;
      $('patches').innerHTML = items.length ? items.map((p) =>
        '<div class="item"><div class="row">' + pill(p.status) + '<strong>' + esc(p.service) + '</strong>' + (p.branch ? '<small class="code">' + esc(p.branch) + '</small>' : '') + '</div>' +
        '<span>' + esc(p.rationale || '') + '</span>' +
        patchTriple(p) +
        '<small>' + (p.commitSha ? 'commit ' + esc(String(p.commitSha).slice(0, 8)) : 'uncommitted') + (p.candidateId ? ' · candidate ' + esc(p.candidateId.slice(-6)) : '') + '</small>' +
        renderDiff(p.diff) +
        '</div>'
      ).join('') : emptyHint('No patches yet — approve a candidate above to trigger one (or run <code>kosa lab patch-notes</code>).');
    }

    function deployElapsed(d) {
      if (d.completedAt) return Math.round((new Date(d.completedAt).getTime() - new Date(d.startedAt).getTime()) / 1000) + 's';
      return Math.round((Date.now() - new Date(d.startedAt).getTime()) / 1000) + 's (running)';
    }

    function deployFailureReason(log) {
      if (!log) return '';
      // Prefer concrete failure signals the lab-docker adapter writes; fall
      // back to the first stderr/error line so the deploy panel tells a
      // story instead of forcing the operator to expand 100KB of build log.
      const lines = String(log).split('\n');
      const patterns = [
        /checker .*failed.*MUMBLE/i,
        /checker .*MUMBLE/i,
        /smoke .*failed/i,
        /healthcheck (?:fail|did not)/i,
        /HTTP 5\d\d/,
        /docker compose .*(?:fail|error)/i,
        /^error:/i,
      ];
      for (const re of patterns) {
        const hit = lines.find((l) => re.test(l));
        if (hit) return hit.trim().slice(0, 180);
      }
      return '';
    }

    function renderDeploys() {
      const items = state.deploys || [];
      $('deploys-count').textContent = items.length;
      $('deploys').innerHTML = items.length ? items.map((d) => {
        const logBlock = d.log ? '<details class="raw"><summary>deploy log (' + d.log.length + ' chars)</summary><pre>' + esc(d.log.slice(0, 4000)) + '</pre></details>' : '';
        const ciLink = d.ciUrl ? ' · <a href="' + esc(d.ciUrl) + '" target="_blank" rel="noreferrer">CI</a>' : '';
        const reason = d.status === 'failed' ? deployFailureReason(d.log) : '';
        const reasonRow = reason ? '<small style="color:var(--red)">reason: ' + esc(reason) + '</small>' : '';
        return '<div class="item"><div class="row">' + pill(d.status) + '<strong>' + esc(d.strategy) + '</strong><small class="code">' + esc(d.patchId || '') + '</small></div>' +
          reasonRow +
          '<small>' + deployElapsed(d) + ' · started ' + timeShort(d.startedAt) + ciLink + '</small>' + logBlock + '</div>';
      }).join('') : emptyHint('No deploys yet — approve a candidate above to trigger one.');
    }

    function renderAudit() {
      const items = state.audit || [];
      $('audit-count').textContent = items.length;
      $('audit').innerHTML = items.length ? items.map((a) =>
        '<div class="item"><div class="row">' + pill(a.result) + '<strong>' + esc(a.tool) + '</strong><small>' + esc(a.action) + '</small></div>' +
        (a.rationale ? '<small>' + esc(a.rationale) + '</small>' : '') +
        '<small>' + esc(a.approvedBy || a.actor) + ' · ' + relTime(a.at) + '</small></div>'
      ).join('') : emptyHint('No audit entries yet.');
    }

    function eventToNarrative(ev) {
      if (!ev || !ev.type) return null;
      const time = timeShort(ev.at);
      const t = ev.type;
      if (t === 'tick') return null; // too noisy
      if (t === 'traffic') return { time, msg: 'watcher ingested ' + (ev.events || 0) + ' traffic event(s)', kind: 'progress' };
      if (t === 'incident') return { time, msg: 'incident detected — ' + (ev.summary || ev.id || ''), kind: 'start' };
      if (t === 'candidate') return { time, msg: 'candidate created — ' + (ev.summary || ev.id || ''), kind: 'start' };
      if (t === 'error') return { time, msg: 'watcher error: ' + (ev.message || ''), kind: 'error' };
      if (t === 'dispatcher.start') return { time, msg: 'dispatcher started on candidate ' + String(ev.candidateId || '').slice(-6) + ' (' + (ev.service || '?') + ')', kind: 'start' };
      if (t === 'dispatcher.complete') return { time, msg: 'dispatcher finished — verdict ' + (ev.verdict || '?'), kind: 'completed', verdict: ev.verdict };
      if (t === 'dispatcher.error') return { time, msg: 'dispatcher error: ' + (ev.message || ''), kind: 'error' };
      if (t === 'dispatcher.retry') return { time, msg: 'operator retry: ' + (ev.summary || ''), kind: 'start' };
      if (t === 'dispatcher.validate.reproduce') {
        const blocked = !ev.exploitStillLands;
        return {
          time,
          msg: '  deterministic re-reproduce: exploit ' + (blocked ? 'BLOCKED' : 'STILL LANDS') + ' (' + (ev.flagsCaptured || 0) + ' flag(s))',
          kind: 'completed',
          verdict: blocked ? 'pass' : 'fail',
        };
      }
      const m = /^dispatcher\.(reproduce|patch|deploy|validate)\.(start|completed|progress)$/.exec(t);
      if (m) {
        const phase = m[1];
        const stage = m[2];
        const phaseLabel = phase === 'reproduce' ? 'reproduce step' : phase + ' agent';
        if (stage === 'start') return { time, msg: phaseLabel + ' started for candidate ' + String(ev.candidateId || '').slice(-6), kind: 'start' };
        if (stage === 'progress') {
          const tool = ev.latestTool || 'tool';
          const args = ev.latestToolArgs ? ' ' + ev.latestToolArgs : '';
          return { time, msg: '  used ' + tool + args + ' · ' + (ev.toolCalls || 0) + ' tool calls', kind: 'progress' };
        }
        if (stage === 'completed') {
          const verdict = ev.verdict;
          return { time, msg: phaseLabel + ' ' + verdict + ' — ' + (ev.summary || ''), kind: 'completed', verdict };
        }
      }
      return { time, msg: t + ' ' + (ev.summary || ''), kind: 'progress' };
    }

    function renderNarrative() {
      const lines = state.narrative.slice(-200);
      $('narr-count').textContent = lines.length;
      const html = lines.map((line) => {
        const cls = 'tl-row ' + (line.kind || 'progress') + (line.verdict ? ' ' + line.verdict : '');
        return '<div class="' + cls + '"><span class="tl-time">' + esc(line.time) + '</span><span class="tl-msg">' + esc(line.msg) + '</span></div>';
      }).join('');
      const node = $('narrative');
      const nearBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 30;
      node.innerHTML = html || emptyHint('No phase events yet — start the autonomous dispatcher with <code>--autonomous --auto-approve</code> to see the patch/deploy/validate narrative live here.');
      if (nearBottom) node.scrollTop = node.scrollHeight;
      $('raw-events').textContent = state.events.slice(-20).map((e) => JSON.stringify(e)).join('\n');
    }

    function renderCounters() {
      const round = state.round || {};
      $('ct-tick').textContent = round.tick != null ? round.tick : '—';
      $('ct-events').textContent = (state.traffic || []).length;
      const incCount = (state.incidents || []).length;
      $('ct-incidents').textContent = incCount;
      $('cw-incidents').className = 'counter' + (incCount > 0 ? ' bad' : ' ok');
      const candCount = (state.candidates || []).length;
      const pendingCands = (state.candidates || []).filter((c) => c.status === 'candidate' || c.status === 'reproduced').length;
      $('ct-candidates').textContent = candCount;
      $('cw-candidates').className = 'counter' + (pendingCands > 0 ? ' warn' : '');
      const patches = state.patches || [];
      const shipped = patches.filter((p) => p.status === 'deployed' || p.status === 'tested').length;
      $('ct-patches').textContent = shipped;
      $('cw-patches').className = 'counter' + (shipped > 0 ? ' ok' : '');
      const deploys = state.deploys || [];
      const ok = deploys.filter((d) => d.status === 'success').length;
      $('ct-deploys').textContent = ok;
      $('cw-deploys').className = 'counter' + (ok > 0 ? ' ok' : '');
    }

    function renderAll() {
      renderRound(state.round || {});
      $('eventCount').textContent = (state.events || []).length;
      renderCounters();
      renderTraffic();
      renderIncidents();
      renderCandidates();
      renderPatches();
      renderDeploys();
      renderAudit();
      renderNarrative();
      renderStrip();
      bindActions();
    }

    function bindActions() {
      document.querySelectorAll('[data-approve-candidate]').forEach((button) => {
        if (button.dataset.bound) return;
        button.dataset.bound = '1';
        button.addEventListener('click', () => approveCandidate(button.getAttribute('data-approve-candidate')));
      });
      document.querySelectorAll('[data-dispatch-candidate]').forEach((button) => {
        if (button.dataset.bound) return;
        button.dataset.bound = '1';
        button.addEventListener('click', () => dispatchCandidate(button.getAttribute('data-dispatch-candidate')));
      });
      document.querySelectorAll('[data-retry-candidate]').forEach((button) => {
        if (button.dataset.bound) return;
        button.dataset.bound = '1';
        button.addEventListener('click', () => retryCandidate(button.getAttribute('data-retry-candidate')));
      });
      document.querySelectorAll('[data-source-traffic]').forEach((button) => {
        if (button.dataset.bound) return;
        button.dataset.bound = '1';
        button.addEventListener('click', () => showSourceTraffic(button.getAttribute('data-source-traffic')));
      });
    }

    async function approveCandidate(id) {
      const dryRun = state.dispatcher && state.dispatcher.dryRun;
      const msg = dryRun
        ? 'Approve replay of candidate ' + id + '?\n\nDRY RUN is on — the approval will be recorded but no exploit will be fired.'
        : 'Approve replay of candidate ' + id + '?\n\nThis will fire the exploit at the lab service to confirm Kosa can reproduce it. The lab is sandboxed via the configured allowlist.';
      const ok = window.confirm(msg);
      if (!ok) return;
      try {
        await fetch('/api/candidates/' + encodeURIComponent(id) + '/approve', { method: 'POST' });
        await refreshAll();
      } catch (err) {
        alert('approve failed: ' + (err && err.message || err));
      }
    }

    async function dispatchCandidate(id) {
      const dryRun = state.dispatcher && state.dispatcher.dryRun;
      const msg = 'Dispatch candidate ' + id + ' to the autonomous patcher?\n\nThe agent will read the service source, write a fix, commit it, ' + (dryRun ? 'and SKIP the real deploy + validate (DRY RUN).' : 'deploy via lab-docker, then run the validate agent.');
      const ok = window.confirm(msg);
      if (!ok) return;
      try {
        const res = await fetch('/api/dispatcher/dispatch/' + encodeURIComponent(id), { method: 'POST' });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          alert('dispatch failed: ' + (body.error || res.status));
          return;
        }
        await refreshAll();
      } catch (err) {
        alert('dispatch failed: ' + (err && err.message || err));
      }
    }

    async function retryCandidate(id) {
      const dryRun = state.dispatcher && state.dispatcher.dryRun;
      const msg =
        'Retry candidate ' + id + '?\n\n' +
        'This will:\n' +
        '  • git checkout the affected service repo back to main (drops the previous fix branch from the working tree).\n' +
        '  • re-run the autonomous loop: reproduce → patch → deploy → validate.\n\n' +
        'Previous patch attempts stay in the Patch View and audit log for review.' +
        (dryRun ? '\n\nDRY RUN is on; deploy + validate will be skipped.' : '');
      const ok = window.confirm(msg);
      if (!ok) return;
      try {
        const res = await fetch('/api/dispatcher/retry/' + encodeURIComponent(id), { method: 'POST' });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          alert('retry failed: ' + (body.error || res.status));
          return;
        }
        await refreshAll();
      } catch (err) {
        alert('retry failed: ' + (err && err.message || err));
      }
    }

    async function refreshAll() {
      try {
        const [round, incidents, candidates, traffic, patches, deploys, audit, events, status, health] = await Promise.all([
          getJson('/api/state/round'),
          getJson('/api/incidents'),
          getJson('/api/candidates'),
          getJson('/api/traffic?limit=80'),
          getJson('/api/patches'),
          getJson('/api/deploys'),
          getJson('/api/audit?limit=40'),
          getJson('/api/events'),
          getJson('/api/dispatcher/status'),
          getJson('/api/health').catch(() => ({ ok: false })),
        ]);
        state.round = round;
        state.incidents = incidents.open || [];
        state.candidates = candidates.candidates || [];
        state.traffic = traffic.events || [];
        state.patches = patches.patches || [];
        state.deploys = deploys.deploys || [];
        state.audit = audit.entries || [];
        state.events = events.events || [];
        state.dispatcher = status;
        state.health = health;
        state.lastTickAt = status && status.lastTickAt ? status.lastTickAt : state.lastTickAt;
        // Build narrative from event ring buffer
        state.narrative = state.events.map(eventToNarrative).filter(Boolean);
        renderAll();
      } catch (err) {
        $('connState').textContent = 'fetch error: ' + (err && err.message || err);
      }
    }

    function applyEvent(ev) {
      state.events.push(ev);
      if (state.events.length > 500) state.events.splice(0, state.events.length - 500);
      const narr = eventToNarrative(ev);
      if (narr) state.narrative.push(narr);
      if (state.narrative.length > 400) state.narrative.splice(0, state.narrative.length - 400);
      if (ev.type === 'tick') state.lastTickAt = ev.at;
      // Refresh slow-moving entities only when relevant events arrive.
      if (ev.type === 'incident' || ev.type === 'candidate' || (ev.type || '').startsWith('dispatcher.') || ev.type === 'traffic') {
        scheduleSoftRefresh();
      }
      renderAll();
    }

    let softRefreshPending = false;
    function scheduleSoftRefresh() {
      if (softRefreshPending) return;
      softRefreshPending = true;
      setTimeout(async () => {
        softRefreshPending = false;
        try {
          const [incidents, candidates, traffic, patches, deploys, audit, status] = await Promise.all([
            getJson('/api/incidents'),
            getJson('/api/candidates'),
            getJson('/api/traffic?limit=80'),
            getJson('/api/patches'),
            getJson('/api/deploys'),
            getJson('/api/audit?limit=40'),
            getJson('/api/dispatcher/status'),
          ]);
          state.incidents = incidents.open || [];
          state.candidates = candidates.candidates || [];
          state.traffic = traffic.events || [];
          state.patches = patches.patches || [];
          state.deploys = deploys.deploys || [];
          state.audit = audit.entries || [];
          state.dispatcher = status;
          renderAll();
        } catch {/* ignore */}
      }, 250);
    }

    let es = null;
    let backoff = 1000;
    function connectStream() {
      state.conn = 'connecting';
      $('connState').textContent = 'connecting…';
      renderStrip();
      es = new EventSource('/api/events/stream');
      es.onopen = () => {
        backoff = 1000;
        state.conn = 'live';
        $('connState').textContent = 'live';
        renderStrip();
      };
      es.onmessage = (msg) => {
        try {
          const ev = JSON.parse(msg.data);
          applyEvent(ev);
        } catch { /* ignore */ }
      };
      es.onerror = () => {
        state.conn = 'reconnecting';
        $('connState').textContent = 'reconnecting…';
        renderStrip();
        try { es.close(); } catch {}
        setTimeout(connectStream, Math.min(15000, backoff));
        backoff = Math.min(15000, backoff * 2);
      };
    }

    // Periodic refresh keeps health + dispatcher status + relative timestamps fresh.
    setInterval(() => {
      renderStrip();
      getJson('/api/dispatcher/status').then((s) => { state.dispatcher = s; renderStrip(); }).catch(() => {});
      getJson('/api/health').then((h) => { state.health = h; renderStrip(); }).catch(() => { state.health = { ok: false }; renderStrip(); });
    }, 4000);

    refreshAll().then(connectStream);
  </script>
</body>
</html>`;
