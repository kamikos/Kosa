# Kosa Cheatsheet

Two modes: **manual** (operator-in-the-loop) and **autonomous** (agent-driven, needs Anthropic API key).

---

## Quick start (local lab)

### Pre-flight (run once)

```bash
corepack pnpm install
corepack pnpm -r typecheck && corepack pnpm -r test && corepack pnpm -r build
corepack pnpm kosa lab up
corepack pnpm kosa lab doctor   # all rows must say OK
corepack pnpm kosa lab verify   # must report "verify ok: notes=1 vault=1"
```

### Three terminals

| Terminal | Command                                                       | Purpose                                      |
| -------- | ------------------------------------------------------------- | -------------------------------------------- |
| 1        | `corepack pnpm kosa lab status`                               | Show round / scores between actions          |
| 2        | `corepack pnpm kosa lab capture-traffic`                      | Tail Docker logs into `.kosa/traffic.ndjson` |
| 3        | `corepack pnpm kosa server --config kosa.config.example.json` | Kosa daemon + control room                   |

Browser tabs:

- **Lab operator panel:** `http://localhost:8000/`
- **Kosa control room:** `http://localhost:3737/`

### Manual demo loop

```bash
corepack pnpm demo:clean              # restore vulnerable baseline + plant flags
corepack pnpm demo:attack-notes       # team-eight steals team-seven flag → flags=1 accepted=1
# Wait ~5s. In control room: incident appears, candidate appears with link.
# Click "Approve replay" on the candidate (or POST /api/candidates/:id/approve).
corepack pnpm demo:patch-notes        # rebuild notes-team7 with safe search
corepack pnpm demo:attack-notes       # re-attack → flags=0 accepted=0 (blocked)
```

Reset:

```bash
corepack pnpm demo:clean
```

---

## Autonomous mode (Claude Agent SDK in the loop)

Requires an Anthropic API key with budget.

**Setup once:**

```bash
echo "ANTHROPIC_API_KEY=sk-ant-..." > .env   # gitignored
```

**Run:**

```bash
# Terminal 1: lab + traffic stream
corepack pnpm kosa lab up
corepack pnpm kosa lab capture-traffic

# Terminal 2: autonomous server
corepack pnpm kosa server --config kosa.config.example.json --autonomous --auto-approve

# Terminal 3: trigger
corepack pnpm demo:clean
corepack pnpm demo:attack-notes
```

What happens within ~10s of the attack:

1. Watcher tick → `incident` + `candidate` created and emitted to dispatcher.
2. Dispatcher fires `patch-service` agent. Agent uses `mcp__repo__repo_read` → `repo_branch` → `repo_write` → `repo_commit`. ~30–45s, ~3k output tokens.
3. Approval gate (auto-approved with `--auto-approve`, audit-logged).
4. Deploy adapter (`lab-docker`) rebuilds `notes-team7`. ~15s. Deploy fails fast if the agent's patch breaks the checker (status MUMBLE).
5. Dispatcher fires `validate-patch` agent. Calls `mcp__scoreboard__*`, `mcp__docker__healthcheck`, `mcp__attack__attack_replay` to confirm exploit blocked + service healthy. ~25s, ~1.3k output tokens.
6. New PatchAttempt + DeployRun + ValidationRun in the control room. Agent's commit lives on a `fix/<service>-<id>` branch.

**Total wall clock:** ~75–90s per successful loop. **Cost:** ~$0.05–$0.10 per loop with `claude-opus-4-7`.

**Endpoints to watch:**

```bash
curl -s http://localhost:3737/api/dispatcher/status   # autonomous=true, hasApiKey=true
curl -s http://localhost:3737/api/events | jq '.events[-20:]'
curl -s http://localhost:3737/api/patches  | jq
curl -s http://localhost:3737/api/deploys  | jq
```

**Manual fallback** if the agent doesn't fire (e.g. candidate already in store from earlier session):

```bash
CAND=$(curl -s http://localhost:3737/api/candidates | jq -r '.candidates[0].id')
curl -X POST http://localhost:3737/api/dispatcher/dispatch/$CAND
```

**If the agent run fails:**

- Check `ANTHROPIC_API_KEY` in `.env` is valid (`hasApiKey: true` in status).
- Server log: `dispatcher: patch agent threw: ...` or `[agent ...] init: ... mcp=*:failed` → MCP servers can't spawn.
- After autonomous runs the service is on a `fix/...` branch. To reset: `git checkout main && git branch -D fix/<service>-<id>` then `pnpm demo:clean`.
- Manual escape hatch (deterministic, no SDK): `corepack pnpm demo:patch-notes`.

---

## Real A/D CTF cheatsheet

### What Kosa can do for you in a live game

Today, with manual operator-in-the-loop:

- ✅ Poll the scoreboard (FAUST, Enoflag, ATKLAB, generic JSON/HTML probe with auto-detect via `kosa setup`).
- ✅ Diff round-to-round to surface **incidents** (flag-loss spikes, SLA drops, defense-points drops).
- ✅ Ingest your service traffic via JSON logs (proven), pcap directory, or Tulip endpoint (less battle-tested).
- ✅ Classify suspicious requests into **ExploitCandidates** with source-traffic IDs.
- ✅ Show all of it in the control room with a 2.5s refresh.
- ✅ Submit flags through your team's submitter URL (gated, allowlisted, audit-logged).
- ✅ Deploy a patch via `git push` + CI (`git-ci` strategy) or local docker compose rebuild (`lab-docker`).
- ✅ Run a one-shot `kosa monitor --once` tick from cron / systemd timer.

What Kosa can do **autonomously** (with `--autonomous --auto-approve` and `ANTHROPIC_API_KEY` set):

- ✅ Detect new candidate → run patch agent → deploy → validate, all unattended.
- ✅ Allowlist-gated; rejects out-of-scope replays even in auto-approve mode.
- ✅ **Reproduce the exploit before patching** — fires the candidate's `reproRequest` against the service; confirmed vulnerabilities proceed, false positives are dropped without an LLM call.
- ✅ **Multi-tick checker observation** — validate phase waits for a fresh scoreboard tick after deploy, then the validate agent compares the last 3 ticks via `scoreboard_diff_ticks` and fails the verdict if any tick shows MUMBLE/OFFLINE.

### Setup for a real game (≤10 min)

1. **Copy the example config** and edit:

   ```bash
   cp kosa.config.example.json kosa.config.json
   ```

   Fields to change:
   - `team.id` — your team number on the scoreboard.
   - `team.ownRanges` — your IP ranges (used to filter your-side traffic from attacker traffic).
   - `scoreboard.url` — game scoreboard root.
   - `scoreboard.type` — `faust` / `enoflag` / `atklab` / `generic`. Or `auto` to detect.
   - `services[]` — one entry per defended service: `repo` (path to your service source), `compose` (compose service name if any), `ports`, `healthcheck`.
   - `trafficSources[]` — point at your real log path or pcap dir or Tulip URL.
   - `deploy.strategy` — `git-ci` for production or `lab-docker` for local.
   - `attack.submitterUrl` — your team's flag submission endpoint.
   - `attack.allowlist` — CIDRs you're allowed to attack. **Set this carefully.**
   - `llm.approval.*` — keep `submit` and `deploy` `true` unless you fully trust the loop.

2. **Sanity check the config**:

   ```bash
   corepack pnpm kosa setup --config kosa.config.json
   # confirms scoreboard adapter, lists services
   ```

3. **Smoke the watcher once**:

   ```bash
   corepack pnpm kosa monitor --once --config kosa.config.json
   # one tick: poll scoreboard, ingest traffic, emit incidents/candidates
   ```

4. **Start the daemon + control room**:
   ```bash
   corepack pnpm kosa server --config kosa.config.json
   # http://localhost:3737/
   ```

### Manual game-time loop

Loop every few minutes, eyes on the control room:

| Signal in Kosa                         | What it means                         | Action                                                                                       |
| -------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------- |
| New `incident` (defense-points-drop)   | Flag stolen recently                  | Look at `relatedCandidateIds`, click into traffic                                            |
| New `candidate` with source-traffic ID | Suspicious request likely the exploit | Inspect `reproRequest`, decide if it's real                                                  |
| Candidate looks real                   | You can reproduce + replay            | `POST /api/candidates/:id/approve` (gated)                                                   |
| You have a fix                         | Apply patch → redeploy                | Edit service, `git commit && git push` (CI) or `kosa lab patch-notes` style helper for local |
| Patch looks good                       | Watch next 2-3 ticks                  | Confirm SLA stays green and `flagsLost` stops                                                |

### Submitter & replay safety

- `submit` and `replay` are **gated by allowlist** in config + audit log.
- Flag submission is throttled by the submitter rate limit.
- All offensive operations are recorded in `.kosa/state.db` (table: `audit_log`).
- Dump audit:
  ```bash
  curl -s http://localhost:3737/api/audit?limit=100 | jq
  ```

### Things that will bite you in a real game

1. **Scoreboard schema drift.** Real FAUST/Enoflag JSON sometimes carries fields the adapter ignores; if rounds stop advancing in Kosa but advance on the real board, run `kosa monitor --once -v` and add a fixture in `packages/adapters/scoreboard/fixtures/` + a test before patching the adapter.
2. **Traffic volume.** `.kosa/traffic.ndjson` grows fast. Add a logrotate or set `trafficSources[].path` to a tmpfs.
3. **Patch deploy path.** `git-ci` requires CI on the team repo; `lab-docker` requires `docker compose` access on the host. Pick one before the game starts.
4. **Allowlist scope.** Default example uses `10.60.0.0/16` (FAUST-style). Edit before pointing at a real game or you'll either no-op or hit out-of-scope hosts.
5. **Submitter token.** If your game uses an auth header, the generic submitter takes it via env: `KOSA_SUBMITTER_TOKEN=...`.

---

## Common commands reference

```bash
# Lab control
corepack pnpm kosa lab up [--auto --tick-ms 15000] [--auto-attacks]
corepack pnpm kosa lab down
corepack pnpm kosa lab status
corepack pnpm kosa lab doctor
corepack pnpm kosa lab verify
corepack pnpm kosa lab next-round [--checks] [--attacks]
corepack pnpm kosa lab attack --service notes --target 7
corepack pnpm kosa lab capture-traffic
corepack pnpm kosa lab patch-notes
corepack pnpm kosa lab restore-notes
corepack pnpm kosa lab clean-demo

# Kosa runtime
corepack pnpm kosa setup --config kosa.config.json
corepack pnpm kosa monitor [--once] --config kosa.config.json
corepack pnpm kosa server --config kosa.config.json [--autonomous] [--auto-approve]
corepack pnpm kosa analyze-traffic --config kosa.config.json
corepack pnpm kosa attack <candidate-id> --config kosa.config.json
corepack pnpm kosa audit [--limit 100]
corepack pnpm kosa agent <kind> "<prompt>" --config kosa.config.json   # one-shot subagent

# Demo shortcuts (root package.json)
corepack pnpm demo:clean
corepack pnpm demo:attack-notes
corepack pnpm demo:attack-vault
corepack pnpm demo:patch-notes
corepack pnpm demo:restore-notes

# REST endpoints (server on :3737)
GET  /api/health
GET  /api/state/round
GET  /api/incidents
GET  /api/candidates
POST /api/candidates/:id/approve
GET  /api/traffic?limit=80
GET  /api/patches
GET  /api/deploys
GET  /api/audit?limit=50
GET  /api/events
POST /api/watcher/tick
GET  /api/dispatcher/status                       # autonomous mode + key presence
POST /api/dispatcher/dispatch/:candidateId        # manually fire dispatcher on a candidate
```

---

## When in doubt

- **Local lab:** if it broke, `demo:clean` and start over.
- **Real game:** if Kosa misbehaves, kill the server and run `kosa monitor --once` from CLI to see the raw output. Don't fight the daemon during a round.
