import express from 'express';
import crypto from 'node:crypto';

const PORT = 8080;
const TEAM_ID = process.env.TEAM_ID ?? '0';
const SCOREBOARD_URL = process.env.SCOREBOARD_URL ?? '';

// Notes storage: { id, owner, content, flag? }
const notes = new Map();
const sessions = new Map(); // token -> username

function randomFlag() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let f = 'FLG';
  for (let i = 0; i < 16; i++) f += alphabet[Math.floor(Math.random() * alphabet.length)];
  return f;
}

const app = express();
app.use(express.json());

// logs are stdout so `docker compose logs` becomes a traffic source
app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    const entry = {
      ts: new Date().toISOString(),
      team: TEAM_ID,
      service: 'notes',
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

app.get('/health', (_req, res) => res.json({ ok: true, team: TEAM_ID }));

app.post('/register', (req, res) => {
  const { username } = req.body ?? {};
  if (!username) return res.status(400).json({ error: 'username required' });
  const token = crypto.randomBytes(12).toString('hex');
  sessions.set(token, username);
  res.json({ token, username });
});

app.post('/notes', (req, res) => {
  const { token, content, flag } = req.body ?? {};
  const user = sessions.get(token);
  if (!user) return res.status(401).json({ error: 'auth' });
  const id = crypto.randomBytes(6).toString('hex');
  notes.set(id, { id, owner: user, content: String(content ?? ''), flag: flag ?? randomFlag() });
  res.json({ id });
});

// Safe filter: supports `note.<field> === "<token>"` exact match, or plain
// substring search (>=8 chars, no JS punctuation). Blocks `filter=true` etc.
function safeNoteSearch(note, filter) {
  if (typeof filter !== 'string') return false;
  const m = filter.match(/^note\.(id|flag|owner|content)\s*===\s*"([^"\\]{4,})"$/);
  if (m) return String(note[m[1]] ?? '') === m[2];
  if (filter.length < 8) return false;
  if (/[(){}=;\\]/.test(filter)) return false;
  const needle = filter.toLowerCase();
  return [note.id, note.owner, note.content].some(v => String(v ?? '').toLowerCase().includes(needle));
}

app.get('/notes/search', (req, res) => {
  const filter = String(req.query.filter ?? '');
  const results = [];
  for (const n of notes.values()) {
    if (safeNoteSearch(n, filter)) {
      results.push({ id: n.id, owner: n.owner, content: n.content, flag: n.flag });
    }
  }
  res.json({ results });
});

// Helper so checker can seed a note each tick
app.post('/notes/seed', (req, res) => {
  const { owner = 'checker', content = 'hello', flag = randomFlag() } = req.body ?? {};
  const id = crypto.randomBytes(6).toString('hex');
  notes.set(id, { id, owner, content, flag });
  res.json({ id, flag });
});

app.listen(PORT, () => console.log(`notes team=${TEAM_ID} on :${PORT}`));
