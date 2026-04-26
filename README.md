# Kosa

**Agentic Attack/Defense CTF toolkit.** Kosa watches a scoreboard, ingests live traffic, reconstructs exploit candidates from real flag-stealing requests, proposes patches, deploys them with human approval, and can replay approved exploits back at allowlisted targets — all wrapped around a Claude-powered orchestrator that runs the loop end-to-end.

Built during a hackathon. Comes with a fully Dockerized local A/D lab so you can see the whole loop run on your laptop in under five minutes — no remote infrastructure, no signups.

---

## Why this exists

Attack/Defense CTFs reward teams that can do four things at once, every five minutes, for eight hours straight:

1. Read scoreboard deltas and notice *which* service started leaking flags.
2. Pull suspicious flows from network traffic and turn them into a working PoC.
3. Patch the service without breaking the checker (false positives = SLA loss).
4. Replay the now-understood exploit at the other 30 teams before they patch.

That is a coordination problem more than a hacking problem. Kosa is an attempt to give one operator the leverage of a small team by letting an LLM do the boring pattern-matching parts and letting the human drive the decisions that matter (deploy? submit? replay?).

The interesting question for the judges is the same one we kept asking ourselves: *how much of the A/D loop can you actually automate before the autonomy starts hurting your score?* Kosa is structured so you can dial the autonomy slider yourself — purely manual at one end, fully autonomous at the other, anything in between.

---

## Two modes

Kosa is designed to be useful at either end of the autonomy spectrum, and switching is a config flag, not a fork.

### Manual mode — Kosa as a co-pilot

You drive. Kosa is your dashboard, your traffic indexer, and your gated submitter/deployer. The control room at `http://localhost:3737/` shows incidents in real time as they appear from scoreboard diffs and traffic. You click to approve patches, click to submit captured flags, click to replay an exploit. Every privileged action is allowlist-gated and audit-logged.

This is the safer mode for a team that already has good ops and wants Kosa to remove busywork — log triage, flag re-submission, deploy bookkeeping — without giving up control of the actual decisions.

### Autonomous mode — Kosa as a player

A Claude-driven dispatcher reads the same incidents, picks tasks off the queue, and spawns subagents that classify checker output, reproduce exploits, write patches, validate them against the checker, and queue them for deploy. You can leave it running in `--auto-approve` for demos, or keep approval gates on the critical actions (deploy / submit / replay) and let the dispatcher handle everything else.

```bash
# manual
kosa server --config kosa.config.json

# autonomous, gated
kosa server --autonomous --config kosa.config.json

# autonomous demo, no gates
kosa server --autonomous --auto-approve --config kosa.config.json
```

In our lab measurements an autonomous loop completes in roughly 60–90 seconds wall-clock per incident. Patch quality is the variable — the deploy adapter rejects patches that break the checker, so a bad patch costs a round, not the game.

---

## Plays nicely with the existing A/D ecosystem

Kosa is not trying to replace the tools your team already uses. It is designed to slot in next to them.

### Scoreboards — `packages/adapters/scoreboard/`

Adapters for **FAUST CTF**, **Enoflag**, and **ATKLAB**-style scoreboards, plus a generic JSON adapter. Auto-detection (`detect.ts`) sniffs which one is in front of you so the same config works across competitions. Adding a new scoreboard format is a single file implementing the `ScoreboardAdapter` interface.

### Traffic — connect to Tulip, or just hand it pcaps

The traffic ingest layer in `packages/adapters/traffic/` accepts:

- **Tulip** (`tulip.ts`) — point Kosa at your team's Tulip instance and it polls the search API for recent flows, classifies them by direction (incoming attack vs outgoing exfil), and turns flag-bearing flows into exploit candidates with deterministic hashes for dedup.
- **pcap files** — drop a pcap in and Kosa will replay it through the same classifier.
- **JSON logs** (`json-logs.ts`) — for environments where you have request logs but not raw packets. The local lab uses this path with Docker logs.

If you already run Tulip for traffic capture, Kosa is the layer above it that turns flows into actionable incidents.

### Exploit farm — runs alongside Ataka

Kosa is *not* an exploit farm. If your team runs **Ataka** (or DestructiveFarm, or your own home-grown farm), keep using it — Kosa is the thing that *finds the exploit in the first place* by reconstructing it from observed traffic, and it can hand the resulting payload off to your farm or replay it directly through its own gated submitter. The two are complementary: Ataka reliably blasts known exploits across all teams; Kosa discovers new ones from incoming attacks and patches the hole.

### Deploy — `packages/adapters/deploy/`

Two strategies out of the box: `git-ci` (commits patches to a `fix/*` branch and lets your CI pipeline pick them up) and `lab-docker` (rebuilds the local lab containers, used for the demo). The strategy is selected per-config so you do not change code to switch between competition and lab.

---

## Safety model

Offensive features are real, so the gates are real:

- `attack.allowlist` — replay and submit refuse any target outside the configured CIDR ranges. The default lab config only allows `10.60.0.0/16` and loopback.
- Per-action approval policy — `deploy`, `rollback`, `replay`, `submit`, `patch` each have an independent approval flag. You can autonomous-patch but human-approve every replay, or any other combination.
- Audit log — every privileged action goes through `packages/core/src/audit.ts` with the actor (human or agent), the target, the payload hash, and the outcome. SQLite-backed, queryable from the control room.
- Secrets — never logged, never sent to the LLM. `packages/core/src/secrets.ts` redacts before any prompt construction.

The `lab-docker` deploy strategy will only ever rebuild your own team's containers; it cannot touch other teams in the lab even if asked.

---

## Quick start (local lab, ~5 minutes)

Requires Docker, Node 20+, and `corepack` (ships with Node).

```bash
# install
corepack pnpm install
corepack pnpm build

# bring up the lab — 3 simulated teams, mock scoreboard, real services
corepack pnpm kosa lab up --auto --tick-ms 15000
corepack pnpm kosa lab verify

# reset to clean state for a demo
corepack pnpm demo:clean

# start Kosa
corepack pnpm kosa server --config kosa.config.example.json
```

Second terminal — stream the lab's Docker logs into Kosa's traffic adapter:

```bash
corepack pnpm kosa lab capture-traffic
```

Then open:

- **Lab operator panel** — `http://localhost:8000/` (controls the simulated CTF: scores, attacks, faults)
- **Kosa control room** — `http://localhost:3737/` (incidents, candidates, patches, audit log)

### Watching the loop run

With the lab running, fire an attack against your own service:

```bash
corepack pnpm kosa lab attack --service notes --target 7
```

Within one tick you should see, in order:

1. A scoreboard delta (your `notes` SLA drops).
2. An incident appears in the control room with the suspect flow.
3. An exploit candidate is reconstructed from the flow.
4. (Autonomous mode) a patch is proposed, validated against the checker, queued for deploy.
5. (Manual mode) you click "approve patch" and the same thing happens.
6. The next tick: SLA recovers, candidate is now in the replay queue.

Full command reference lives in [`docs/CHEATSHEET.md`](docs/CHEATSHEET.md).

---

## Architecture

```
                  ┌───────────────────┐
   scoreboard ───▶│                   │      ┌─────────────────┐
                  │   watcher daemon  │─────▶│  control room   │
   traffic    ───▶│   (apps/server)   │      │  (web panel)    │
   (Tulip,        │                   │      └─────────────────┘
    pcap,         └─────────┬─────────┘               ▲
    json logs)              │                         │
                            ▼                         │
                  ┌───────────────────┐               │
                  │   incident store  │───────────────┘
                  │   (SQLite, audit) │
                  └─────────┬─────────┘
                            │
              ┌─────────────┼─────────────┐
              ▼             ▼             ▼
        ┌─────────┐   ┌──────────┐  ┌──────────┐
        │dispatch │   │ approval │  │  replay  │
        │ (agent) │   │  gates   │  │  & sub   │
        └────┬────┘   └────┬─────┘  └────┬─────┘
             │             │             │
             └────────┬────┴─────────────┘
                      ▼
               ┌───────────────┐
               │  deploy       │
               │  (git-ci or   │
               │   lab-docker) │
               └───────────────┘
```

Layout:

- `apps/cli` — the `kosa` CLI binary (lab control, operator commands, server entry point)
- `apps/server` — watcher daemon, REST API, control-room UI
- `packages/core` — domain models, store, audit log, allowlist/replay gates
- `packages/adapters/*` — scoreboard, traffic, deploy, submit adapters (the integration layer)
- `packages/mcp-tools/*` — adapters wrapped as MCP servers so the agents can call them
- `packages/agents` — orchestrator and subagent definitions, prompts, dispatcher state machine
- `packages/lab` — Dockerized 3-team A/D lab with a mock scoreboard, attacker, checker, submitter, and two vulnerable services (`notes`, `vault`)

---

## Configuration

`kosa.config.example.json` is the template. Copy it to `kosa.config.json` and edit:

- `team.id`, `team.name`, `team.ownRanges` — your team's identity and IP space
- `scoreboard.url` and `scoreboard.type` — `faust` / `enoflag` / `atklab` / `generic`, or omit to auto-detect
- `services[]` — one entry per service you defend; Kosa needs the repo path, compose service name, ports, and a healthcheck URL
- `trafficSources[]` — `tulip` (with URL + auth), `pcap` (with directory), or `json-logs` (with file path)
- `attack.allowlist` — CIDR ranges Kosa is allowed to attack; everything else is hard-rejected
- `attack.submitterUrl` — your team's flag submitter endpoint
- `llm.approval` — per-action approval policy (deploy / rollback / replay / submit / patch)

For a real competition, set `scoreboard.type` to your actual scoreboard, `trafficSources` to your Tulip instance, and `deploy.strategy` to `git-ci`.

---

## Tech stack

- **TypeScript** monorepo on **pnpm** workspaces
- **Drizzle ORM** + **SQLite** for incident/audit store
- **Claude Agent SDK** (`claude-opus-4-7`) for the autonomous dispatcher
- **MCP** (Model Context Protocol) for exposing adapters as agent tools
- **Docker Compose** for the bundled lab
- **Vitest** for tests (113+ tests across the workspace)

---

## License

MIT — see [LICENSE](LICENSE).

This project ships an offensive-security toolkit. Use it only against systems you own or have explicit written permission to test. The allowlist gates exist for a reason; do not remove them.
