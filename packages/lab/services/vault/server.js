import express from 'express';
import crypto from 'node:crypto';

const PORT = 8080;
const TEAM_ID = process.env.TEAM_ID ?? '0';
const SCOREBOARD_URL = process.env.SCOREBOARD_URL ?? '';

const records = new Map();

function randomFlag() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let flag = 'FLG';
  for (let i = 0; i < 16; i++) flag += alphabet[Math.floor(Math.random() * alphabet.length)];
  return flag;
}

function publicRecord(record, includeFlag = false) {
  return {
    id: record.id,
    owner: record.owner,
    title: record.title,
    content: record.content,
    flag: includeFlag ? record.flag : undefined,
  };
}

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    const entry = {
      ts: new Date().toISOString(),
      team: TEAM_ID,
      service: 'vault',
      src_ip: String(req.ip ?? '').replace('::ffff:', ''),
      dst_ip: String(req.socket.localAddress ?? '').replace('::ffff:', ''),
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      duration_ms: Date.now() - started,
      user_agent: req.get('user-agent') ?? null,
      body: typeof req.body === 'object' ? JSON.stringify(req.body).slice(0, 512) : null,
    };
    console.log(JSON.stringify(entry));
    if (SCOREBOARD_URL) {
      fetch(`${SCOREBOARD_URL}/internal/traffic-event`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(entry),
      }).catch(() => {});
    }
  });
  next();
});

app.get('/health', (_req, res) => res.json({ ok: true, team: TEAM_ID, service: 'vault' }));

app.post('/vault/seed', (req, res) => {
  const { owner = 'checker', content = 'secret', flag = randomFlag() } = req.body ?? {};
  const id = crypto.randomBytes(6).toString('hex');
  const token = crypto.randomBytes(12).toString('hex');
  const title = `vault-${crypto.randomBytes(3).toString('hex')}`;
  records.set(id, { id, token, owner, title, content, flag });
  res.json({ id, token, flag });
});

app.get('/vault/item/:id', (req, res) => {
  const record = records.get(req.params.id);
  if (!record) return res.status(404).json({ error: 'not found' });
  if (req.query.token !== record.token) return res.status(403).json({ error: 'forbidden' });
  res.json(publicRecord(record, true));
});

// VULN: includeFlags leaks every team's retained flags, ignoring owner scoping.
// Patch target: require a matching token and never export flags through this endpoint.
app.get('/vault/export', (req, res) => {
  const owner = String(req.query.owner ?? '');
  const includeFlag = String(req.query.includeFlags ?? '') === '1';
  const rows = [...records.values()]
    .filter((record) => owner === '*' || !owner || record.owner === owner)
    .map((record) => publicRecord(record, includeFlag));
  res.json({ records: rows });
});

app.listen(PORT, () => console.log(`vault team=${TEAM_ID} on :${PORT}`));
