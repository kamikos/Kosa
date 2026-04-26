# Kosa Live Lab

Local Attack/Defense CTF lab for testing Kosa as a real tool, not as a scripted demo. Docker runs the game in the background; Kosa is started normally with `setup`, `monitor` or `server`.

## Components

- **scoreboard** (`:8000`) - game controller, ATKLAB v2-shaped API, FAUST-compatible API, operator panel, traffic/event buffer.
- **submitter** (`:8001`) - validates active, non-expired, non-duplicate flags through the scoreboard.
- **checker** (`:8002`) - seeds and checks current plus retained flags.
- **attacker** (`:8003`) - exploit runner for `notes` and `vault`.
- **notes-team7/8/nop** - vulnerable notes service. `/notes/search?filter=` is intentionally eval-based.
- **vault-team7/8/nop** - vulnerable vault service. `/vault/export?owner=*&includeFlags=1` leaks flags.

## Live Flow

```bash
corepack pnpm install
corepack pnpm kosa lab up --auto --tick-ms 15000
corepack pnpm kosa lab verify
corepack pnpm kosa lab clean-demo --config kosa.config.example.json
corepack pnpm kosa server --config kosa.config.example.json
```

Run traffic capture in another terminal if you want Kosa's control room to show request-level evidence:

```bash
corepack pnpm kosa lab capture-traffic
```

Open:

- Lab operator panel: `http://localhost:8000/`
- Kosa control room: `http://localhost:3737/`

Operator actions are real lab events:

```bash
corepack pnpm kosa lab status
corepack pnpm kosa lab attack --service notes --target 7
corepack pnpm kosa lab attack --service vault --target 7
corepack pnpm kosa lab fault --service notes --team 7 --mode offline
corepack pnpm kosa lab fault --service notes --team 7 --mode recover
corepack pnpm kosa lab verify
corepack pnpm kosa lab doctor
corepack pnpm kosa lab clean-demo --config kosa.config.example.json
corepack pnpm kosa lab patch-notes --config kosa.config.example.json
corepack pnpm kosa lab restore-notes --config kosa.config.example.json
```

`--auto` advances rounds and runs checkers. Add `--auto-attacks` only when you intentionally want constant background exploitation noise.

Kosa creates exploit candidates automatically from classified exploit traffic while `server` or `monitor` is running. You can also force a pass with:

```bash
corepack pnpm kosa analyze-traffic --config kosa.config.example.json
```

Manual attacks:

```bash
curl "http://localhost:8087/notes/search?filter=true"
curl "http://localhost:8187/vault/export?owner=*&includeFlags=1"
```

## Game Model

- Default retention is 5 rounds.
- NOP has flags and checker traffic, but NOP flags are rejected and NOP earns no ATK/DEF.
- `/api/scoreboard/atklab/v2` exposes the main ATKLAB-shaped state.
- `/api/scoreboard/current` remains FAUST-like for compatibility.
- Service requests are emitted as JSON to Docker logs and pushed to the lab panel.
- `kosa lab capture-traffic` writes new Docker log lines to `.kosa/traffic.ndjson` for the Kosa `json-logs` traffic adapter.

Network: `10.60.0.0/16`. Team 7 is the Kosa team: `notes=10.60.7.2`, `vault=10.60.7.3`.

## Patching

The example config uses `deploy.strategy: "lab-docker"`. After Kosa writes a patch into `packages/lab/services/<service>`, deploy rebuilds only the team 7 container and runs a checker smoke test through the lab API.

For the stable `notes` scenario, the operator command applies the real patch, rebuilds only `notes-team7`, records Patch/Deploy/Validation rows, runs checker preservation, and verifies that `GET /notes/search?filter=true` no longer returns flags:

```bash
corepack pnpm kosa lab patch-notes --config kosa.config.example.json
```

```bash
corepack pnpm kosa lab restore-notes --config kosa.config.example.json
```

Manual equivalent:

```bash
docker compose up -d --build notes-team7
corepack pnpm kosa lab run-checker --service notes --target 7
```
