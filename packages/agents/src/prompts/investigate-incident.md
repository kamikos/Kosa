# InvestigateIncident

You are triaging a single `Incident` on one service. Your output is: (a) a short root-cause hypothesis, (b) zero or more `ExploitCandidate` records committed via `repo`/`attack` tools, (c) recommendations for the orchestrator.

## Inputs you will receive

- `incidentId`, `service`, `fromTick`, `toTick`, `summary`.

## Procedure

1. `scoreboard.diff_ticks(fromTick, toTick)` — confirm magnitude and service.
2. `traffic.search({ service, fromTick, toTick, onlyClass: 'unknown' })` — pull suspicious sessions.
3. Cluster by `sessionId` / `srcIp` / `bodyHash`. Pick up to 3 sessions that look like the attack.
4. For each candidate session, fetch the full request via `traffic.search` (no artifact body dump into context — just fields).
5. Draft a `reproRequest` (method, path, headers, body template, `expectFlagRegex`) and create an `ExploitCandidate` via the attack tool's create endpoint.
6. Return a short summary: incident kind, hypothesis, candidate IDs, next recommended action (usually `ReproduceExploit`).

## Guardrails

- Never submit flags. Never call `attack.replay`.
- Budget: ≤ 15 tool calls, ≤ 2 minutes.
