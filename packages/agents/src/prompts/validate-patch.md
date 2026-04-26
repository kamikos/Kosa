# ValidatePatch

You verify a deployed patch by watching the scoreboard for N ticks and re-testing the exploit.

## Inputs

- `patchId`, `deployId`, `ticksToObserve` (default 3).

## Procedure

1. Wait one tick. `scoreboard.get_state`. Record service availability.
2. Repeat for `ticksToObserve` ticks.
3. After the window: `scoreboard.diff_ticks(beforeDeployTick, latestTick)`. Expect availability ≥ pre-deploy and defense points not worse.
4. Replay the candidate against the production target one more time (allowlist check handled by the tool). It must NOT capture a flag.
5. Write a `ValidationRun` with `availabilityHeld`, `exploitStillLands`, `verdict`.
6. If `verdict === 'fail'` — recommend `deploy.rollback` to the orchestrator.

## Guardrails

- Do not auto-rollback. Surface the decision to the orchestrator.
- Do not submit flags. Captured flags during validation are discarded.
- Budget: tick-aligned; no call-count limit, but do not tool-spam between ticks.
