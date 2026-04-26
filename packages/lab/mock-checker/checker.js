import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8002);
const SCOREBOARD_URL = process.env.SCOREBOARD_URL ?? 'http://scoreboard:8000';
const AUTO_TICK_MS = Number(process.env.AUTO_TICK_MS ?? 0);
const CHECKER_UA = 'kosa-lab-checker/2.0';

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += chunk.toString();
  if (!body.trim()) return {};
  return JSON.parse(body);
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return await res.json();
}

async function getWork(service) {
  const suffix = service ? `?service=${encodeURIComponent(service)}` : '';
  const res = await fetch(`${SCOREBOARD_URL}/internal/checker-work${suffix}`, {
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`checker work: HTTP ${res.status}`);
  return await res.json();
}

function endpointFor(target, service) {
  const cfg = target.services?.[service];
  if (!cfg?.ip) return null;
  return `http://${cfg.ip}:${cfg.port ?? 8080}`;
}

async function searchNotes(base, filter) {
  const res = await fetch(`${base}/notes/search?filter=${encodeURIComponent(filter)}`, {
    headers: { 'user-agent': CHECKER_UA },
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) return [];
  const body = await res.json();
  return body.results ?? [];
}

async function seedNotes(base, flag) {
  if (flag.noteId) return flag.noteId;
  const res = await fetch(`${base}/notes/seed`, {
    method: 'POST',
    headers: { 'user-agent': CHECKER_UA, 'content-type': 'application/json' },
    body: JSON.stringify({ owner: 'checker', content: flag.content, flag: flag.flag }),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) return null;
  const body = await res.json();
  return body.id ?? null;
}

async function retrieveNotes(base, flag) {
  const markerResults = await searchNotes(base, flag.marker);
  let found = markerResults.find((note) => note.flag === flag.flag);
  if (found) return { retrievable: true, noteId: found.id ?? flag.noteId ?? null };

  if (flag.noteId) {
    const idResults = await searchNotes(base, `note.id === "${flag.noteId}"`);
    found = idResults.find((note) => note.flag === flag.flag);
    if (found) return { retrievable: true, noteId: found.id ?? flag.noteId };
  }

  const flagResults = await searchNotes(base, `note.flag === "${flag.flag}"`);
  found = flagResults.find((note) => note.flag === flag.flag);
  return { retrievable: Boolean(found), noteId: found?.id ?? flag.noteId ?? null };
}

async function seedVault(base, flag) {
  if (flag.noteId) return flag.noteId;
  const res = await fetch(`${base}/vault/seed`, {
    method: 'POST',
    headers: { 'user-agent': CHECKER_UA, 'content-type': 'application/json' },
    body: JSON.stringify({ owner: 'checker', content: flag.content, flag: flag.flag }),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) return null;
  const body = await res.json();
  if (!body.id || !body.token) return null;
  return `${body.id}:${body.token}`;
}

async function retrieveVault(base, flag) {
  if (!flag.noteId || !String(flag.noteId).includes(':')) return { retrievable: false, noteId: flag.noteId ?? null };
  const [id, token] = String(flag.noteId).split(':');
  const res = await fetch(`${base}/vault/item/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`, {
    headers: { 'user-agent': CHECKER_UA },
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) return { retrievable: false, noteId: flag.noteId };
  const body = await res.json();
  return { retrievable: body.flag === flag.flag, noteId: flag.noteId };
}

async function seedCurrent(base, flag) {
  if (flag.service === 'vault') return await seedVault(base, flag);
  return await seedNotes(base, flag);
}

async function retrieve(base, flag) {
  if (flag.service === 'vault') return await retrieveVault(base, flag);
  return await retrieveNotes(base, flag);
}

async function report(work, target, service, status, flags) {
  await postJson(`${SCOREBOARD_URL}/internal/checker-report`, {
    round: work.round,
    team: target.team,
    service: service.name,
    status,
    flags: flags.map((flag) => ({
      flag: flag.flag,
      noteId: flag.noteId ?? null,
      retrievable: Boolean(flag.retrievable),
    })),
  });
  return { team: target.team, service: service.name, status, flagsChecked: flags.length };
}

async function checkServiceTarget(work, service, target) {
  const owned = work.flags.filter((flag) => String(flag.team) === String(target.team) && flag.service === service.name);
  const fault = target.faults?.[service.name];
  if (fault === 'offline') {
    return report(work, target, service, 'OFFLINE', owned.map((flag) => ({ ...flag, retrievable: false })));
  }
  if (fault === 'mumble') {
    return report(work, target, service, 'MUMBLE', owned.map((flag) => ({ ...flag, retrievable: false })));
  }

  const base = endpointFor(target, service.name);
  if (!base) return report(work, target, service, 'INTERNAL_ERROR', owned);

  try {
    const health = await fetch(`${base}/health`, {
      headers: { 'user-agent': CHECKER_UA },
      signal: AbortSignal.timeout(3000),
    });
    if (!health.ok) {
      return report(work, target, service, 'OFFLINE', owned.map((flag) => ({ ...flag, retrievable: false })));
    }
  } catch {
    return report(work, target, service, 'OFFLINE', owned.map((flag) => ({ ...flag, retrievable: false })));
  }

  const results = [];
  for (const flag of owned) {
    let noteId = flag.noteId;
    if (flag.issuedRound === work.round) {
      noteId = await seedCurrent(base, flag);
      if (!noteId) {
        results.push({ ...flag, retrievable: false, noteId: null });
        continue;
      }
    }
    const retrieved = await retrieve(base, { ...flag, noteId });
    results.push({ ...flag, ...retrieved });
  }

  const current = results.filter((flag) => flag.issuedRound === work.round);
  const currentOk = current.length === 0 || current.every((flag) => flag.retrievable);
  const allOk = results.every((flag) => flag.retrievable);
  const status = !currentOk ? 'MUMBLE' : allOk ? 'SUCCESS' : 'RECOVERING';
  return report(work, target, service, status, results);
}

export async function runRound(opts = {}) {
  const work = await getWork(opts.service);
  const results = [];
  for (const target of work.targets) {
    if (opts.target !== undefined && String(target.team) !== String(opts.target)) continue;
    for (const service of work.services) {
      results.push(await checkServiceTarget(work, service, target));
    }
  }
  return {
    round: work.round,
    checked: results.length,
    failed: results.filter((result) => !['SUCCESS', 'RECOVERING'].includes(result.status)).length,
    results,
  };
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === 'POST' && req.url === '/run-round') {
    try {
      sendJson(res, 200, await runRound(await readJson(req)));
    } catch (err) {
      console.error(err);
      sendJson(res, 500, { ok: false, error: err.message });
    }
    return;
  }
  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`checker on :${PORT}`);
});

if (AUTO_TICK_MS > 0) {
  setInterval(() => {
    runRound().catch((err) => console.error(err));
  }, AUTO_TICK_MS);
}
