import express from 'express';

const PORT = 8001;
const SCOREBOARD_URL = process.env.SCOREBOARD_URL ?? 'http://scoreboard:8000';

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/submit', async (req, res) => {
  const { flags, attacker = 7, victim, service = 'notes', flagstore = 'primary' } = req.body ?? {};
  if (!Array.isArray(flags)) return res.status(400).json({ error: 'flags[] required' });

  try {
    const sb = await fetch(`${SCOREBOARD_URL}/internal/submit-flags`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flags, attacker, victim, service, flagstore }),
      signal: AbortSignal.timeout(5000),
    });
    if (!sb.ok) return res.status(502).json({ error: `scoreboard HTTP ${sb.status}` });
    const result = await sb.json();
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.listen(PORT, () => console.log(`mock-submitter on :${PORT}`));
