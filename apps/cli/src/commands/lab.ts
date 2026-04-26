import { Command } from "commander";
import { spawn } from "node:child_process";
import {
  createWriteStream,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pc from "picocolors";
import {
  Store,
  isDryRun,
  nowIso,
  type KosaConfig,
  type PatchAttempt,
  type ServiceConfig,
} from "@kosa/core";
import { detectScoreboard, getAdapter } from "@kosa/adapter-scoreboard";
import { getDeployAdapter } from "@kosa/adapter-deploy";
import { loadContext } from "../context.js";
import { numbered, step, task } from "../ui/progress.js";
import { hint } from "../ui/hint.js";

const DEFAULT_URL = "http://localhost:8000";
const TRAFFIC_SERVICES = [
  "notes-team7",
  "vault-team7",
  "notes-team8",
  "vault-team8",
];
const FLAG_RE = /FLG[A-Z0-9]{16}/g;

const VULNERABLE_NOTES_SEARCH = `// VULN: /notes/search accepts a \`filter\` that ends up evaluated. Classic CTF fare.
// Patch target: treat \`filter\` as a plain substring match instead of eval.
app.get('/notes/search', (req, res) => {
  const filter = String(req.query.filter ?? '');
  const results = [];
  for (const n of notes.values()) {
    try {
      // eslint-disable-next-line no-new-func
      const matches = filter ? Function('note', \`return \${filter}\`)(n) : true;
      if (matches) results.push({ id: n.id, owner: n.owner, content: n.content, flag: n.flag });
    } catch {
      /* ignore bad filter */
    }
  }
  res.json({ results });
});`;

const PATCHED_NOTES_SEARCH = `// Patched search: the query is data, never JavaScript. Keep checker markers searchable,
// but block the original filter=true flag dump and short broad probes.
function safeNoteSearch(note, filter) {
  const needle = String(filter ?? '').trim().toLowerCase();
  if (needle.length < 8) return false;
  return [note.id, note.owner, note.content].some((value) =>
    String(value ?? '').toLowerCase().includes(needle),
  );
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
});`;

function labDir(): string {
  // From apps/cli/src/commands to repo root packages/lab.
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "../../../../packages/lab");
}

function repoRoot(): string {
  return resolve(labDir(), "../..");
}

function runCompose(
  args: string[],
  env: Record<string, string> = {},
): Promise<number> {
  return new Promise((res) => {
    const child = spawn("docker", ["compose", ...args], {
      cwd: labDir(),
      env: { ...process.env, ...env },
      stdio: "inherit",
    });
    child.on("close", (code) => res(code ?? -1));
  });
}

function execTool(
  command: string,
  args: string[],
  cwd = repoRoot(),
): Promise<{ ok: boolean; output: string }> {
  return new Promise((res) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.on("error", (err) => res({ ok: false, output: err.message }));
    child.on("close", (code) => res({ ok: code === 0, output: output.trim() }));
  });
}

async function labApi(
  baseUrl: string,
  path: string,
  body?: unknown,
): Promise<any> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok)
    throw new Error(`${path}: HTTP ${res.status} ${await res.text()}`);
  return await res.json();
}

async function waitForLab(baseUrl: string, timeoutMs = 45_000): Promise<void> {
  const s = step(`Waiting for lab health at ${baseUrl}`);
  const deadline = Date.now() + timeoutMs;
  let last = "";
  let attempt = 0;
  while (Date.now() < deadline) {
    try {
      const health = await labApi(baseUrl, "/api/health");
      s.ok(
        `lab healthy${health?.tick != null ? ` (tick ${health.tick})` : ""}`,
      );
      return;
    } catch (err) {
      last = (err as Error).message;
      attempt += 1;
      s.update(
        `Waiting for lab health (attempt ${attempt}, ${Math.round((deadline - Date.now()) / 1000)}s left)`,
      );
      await new Promise((res) => setTimeout(res, 1000));
    }
  }
  s.fail(`lab not healthy after ${Math.round(timeoutMs / 1000)}s — ${last}`);
  throw new Error(`lab did not become healthy at ${baseUrl}: ${last}`);
}

async function waitForHttp(
  url: string,
  label: string,
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`${label} did not become healthy at ${url}: ${last}`);
}

function serviceConfig(config: KosaConfig, service: string): ServiceConfig {
  const svc = config.services.find((item) => item.name === service);
  if (!svc) throw new Error(`unknown configured service: ${service}`);
  return svc;
}

function notesServerFile(config: KosaConfig): string {
  return join(serviceConfig(config, "notes").repo, "server.js");
}

function replaceBlock(
  content: string,
  from: string,
  to: string,
): string | null {
  const variants: Array<[string, string]> = [
    [from, to],
    [from.replace(/\n/g, "\r\n"), to.replace(/\n/g, "\r\n")],
  ];
  for (const [source, target] of variants) {
    if (content.includes(source)) return content.replace(source, target);
  }
  return null;
}

function notesSourceState(
  config: KosaConfig,
): "vulnerable" | "patched" | "unknown" {
  const content = readFileSync(notesServerFile(config), "utf8");
  if (
    replaceBlock(content, VULNERABLE_NOTES_SEARCH, VULNERABLE_NOTES_SEARCH) !==
    null
  )
    return "vulnerable";
  if (
    replaceBlock(content, PATCHED_NOTES_SEARCH, PATCHED_NOTES_SEARCH) !== null
  )
    return "patched";
  return "unknown";
}

async function rebuildService(svc: ServiceConfig): Promise<void> {
  const code = await runCompose(["up", "-d", "--build", svc.compose]);
  if (code !== 0)
    throw new Error(`docker compose rebuild failed for ${svc.compose}`);
  if (svc.healthcheck) await waitForHttp(svc.healthcheck, svc.compose);
}

async function restoreNotesSource(
  ctx: ReturnType<typeof loadContext>,
  rebuild: boolean,
): Promise<boolean> {
  const file = notesServerFile(ctx.config);
  const content = readFileSync(file, "utf8");
  const restored = replaceBlock(
    content,
    PATCHED_NOTES_SEARCH,
    VULNERABLE_NOTES_SEARCH,
  );
  if (restored !== null) {
    writeFileSync(file, restored, "utf8");
    if (rebuild) await rebuildService(serviceConfig(ctx.config, "notes"));
    return true;
  }
  if (notesSourceState(ctx.config) === "vulnerable") return false;
  // Unknown shape (e.g. autonomous-dispatcher patch on a fix/* branch). Restore the
  // file from the canonical baseline on `main` so the demo can be re-run.
  const git = await import("node:child_process");
  const result = git.spawnSync("git", ["checkout", "main", "--", file], {
    cwd: repoRoot(),
    encoding: "utf8",
  });
  if (result.status === 0 && notesSourceState(ctx.config) === "vulnerable") {
    if (rebuild) await rebuildService(serviceConfig(ctx.config, "notes"));
    return true;
  }
  throw new Error(
    `notes source is neither known vulnerable nor known patched: ${file}`,
  );
}

function applyNotesPatchSource(ctx: ReturnType<typeof loadContext>): boolean {
  const file = notesServerFile(ctx.config);
  const content = readFileSync(file, "utf8");
  const patched = replaceBlock(
    content,
    VULNERABLE_NOTES_SEARCH,
    PATCHED_NOTES_SEARCH,
  );
  if (patched === null) {
    if (notesSourceState(ctx.config) === "patched") return false;
    throw new Error(
      `notes source is neither known vulnerable nor known patched: ${file}`,
    );
  }
  writeFileSync(file, patched, "utf8");
  return true;
}

function notesPatchDiff(): string {
  return [
    "--- packages/lab/services/notes/server.js",
    "+++ packages/lab/services/notes/server.js",
    "@@ /notes/search @@",
    VULNERABLE_NOTES_SEARCH,
    PATCHED_NOTES_SEARCH,
  ].join("\n");
}

function toPatchAttempt(patch: PatchAttempt): PatchAttempt {
  return patch;
}

function latestNotesLinks(store: Store): {
  incidentId?: string;
  candidateId?: string;
} {
  const incident = store
    .openIncidents()
    .find((item) => item.service === "notes");
  const candidateId =
    incident?.relatedCandidateIds.at(-1) ??
    store
      .listCandidates()
      .filter((candidate) => candidate.service === "notes")
      .at(-1)?.id;
  return { incidentId: incident?.id, candidateId };
}

async function validateNotesPatch(
  baseUrl: string,
  svc: ServiceConfig,
): Promise<{
  checkerOk: boolean;
  exploitStillLands: boolean;
  notes: string;
}> {
  let checker = await labApi(baseUrl, "/api/lab/run-checker", {
    service: "notes",
    target: 7,
  });
  let recoveryNote = "";
  if (Number(checker.failed ?? 0) > 0) {
    const recovered = await labApi(baseUrl, "/api/lab/next-round", {
      checks: true,
    });
    checker = recovered.checker ?? checker;
    recoveryNote = `recovery_round=${recovered.round ?? "?"}`;
  }
  const checkerOk = Number(checker.failed ?? 0) === 0;
  const port = svc.ports[0] ?? 8087;
  const res = await fetch(`http://localhost:${port}/notes/search?filter=true`, {
    headers: { "user-agent": "kosa-cli-patch-validator/1.0" },
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  const flags = [...text.matchAll(FLAG_RE)].map((match) => match[0]);
  const exploitStillLands = flags.length > 0;
  return {
    checkerOk,
    exploitStillLands,
    notes: [
      `checker failed=${checker.failed ?? 0}`,
      recoveryNote.trim(),
      `GET /notes/search?filter=true HTTP ${res.status}`,
      `flags_visible=${flags.length}`,
    ]
      .filter(Boolean)
      .join("; "),
  };
}

async function patchNotes(opts: {
  config?: string;
  url: string;
}): Promise<void> {
  const ctx = loadContext(opts);
  const store = new Store(ctx.db);
  const dryRun = isDryRun(ctx.config);
  if (dryRun) {
    console.log(
      pc.yellow(
        "⚠ DRY RUN: lab patch-notes will skip the real rebuild and validation",
      ),
    );
    hint(
      "unset KOSA_DRY_RUN or change attack.autonomy in the config to run for real",
    );
  }
  try {
    const svc = serviceConfig(ctx.config, "notes");
    const changed = applyNotesPatchSource(ctx);
    const links = latestNotesLinks(store);
    const patch = store.createPatch({
      service: "notes",
      incidentId: links.incidentId,
      candidateId: links.candidateId,
      branch: "lab/local-notes-safe-search",
      diff: notesPatchDiff(),
      rationale:
        "Replace eval-based /notes/search filter with bounded substring search; preserve checker marker lookups.",
      smokeTest: "pending",
      checkerPreservation: "pending",
      exploitBlocked: "pending",
      status: "draft",
      provenance: {
        timestamp: nowIso(),
        sourceAdapter: "lab-cli",
        confidence: 1,
      },
    });
    store.linkPatchToIncident(patch);

    ctx.audit.record({
      actor: "cli",
      tool: "lab.patch-notes",
      action: "write-patch",
      rationale: patch.rationale,
      inputsJson: JSON.stringify({
        changed,
        file: notesServerFile(ctx.config),
        patchId: patch.id,
      }),
      outputSummary: changed
        ? "notes source patched"
        : "notes source was already patched",
      result: "ok",
    });

    console.log(
      numbered(
        1,
        4,
        `Patch source: ${changed ? "wrote" : "already patched"} notes source`,
      ),
    );
    const deployStep = step(
      numbered(
        2,
        4,
        `Deploying ${svc.compose} via ${ctx.config.deploy.strategy}${dryRun ? " (DRY RUN)" : ""}`,
      ),
    );
    const adapter = getDeployAdapter(ctx.config.deploy.strategy);
    const startedAt = nowIso();
    let result;
    if (dryRun) {
      result = {
        status: "success" as const,
        log: "DRY RUN: skipped real deploy adapter call",
      };
      deployStep.warn(`DRY RUN — skipped real deploy of ${svc.compose}`);
    } else {
      try {
        result = await adapter.apply(
          ctx.config.deploy,
          toPatchAttempt(patch),
          resolve(svc.repo),
        );
      } catch (err) {
        deployStep.fail(`deploy failed — ${(err as Error).message}`);
        throw err;
      }
      if (result.status === "success") deployStep.ok(`deployed ${svc.compose}`);
      else deployStep.fail(`deploy status=${result.status}`);
    }
    const completedAt = nowIso();
    const deploy = store.createDeploy({
      patchId: patch.id,
      strategy: ctx.config.deploy.strategy,
      startedAt,
      completedAt,
      status: result.status,
      log: result.log,
      provenance: {
        timestamp: startedAt,
        sourceAdapter: "lab-cli",
        confidence: 1,
      },
    });

    ctx.audit.record({
      actor: "cli",
      tool: "lab.patch-notes",
      action: "deploy",
      rationale: patch.rationale,
      inputsJson: JSON.stringify({ patchId: patch.id, service: svc.compose }),
      outputSummary: `deploy ${deploy.id} status=${result.status}`,
      result: result.status === "failed" ? "error" : "ok",
    });

    const validateStep = step(
      numbered(
        3,
        4,
        `Validating checker preservation and exploit block${dryRun ? " (DRY RUN)" : ""}`,
      ),
    );
    let validationResult;
    if (dryRun) {
      validationResult = {
        checkerOk: true,
        exploitStillLands: false,
        notes: "DRY RUN: skipped real checker + exploit probes",
      };
      validateStep.warn("DRY RUN — skipped real validation");
    } else {
      try {
        validationResult = await validateNotesPatch(opts.url, svc);
      } catch (err) {
        validateStep.fail(`validation errored — ${(err as Error).message}`);
        throw err;
      }
    }
    const checkerMark = validationResult.checkerOk
      ? "checker preserved"
      : "checker BROKEN";
    const exploitMark = validationResult.exploitStillLands
      ? "exploit STILL LANDS"
      : "exploit blocked";
    if (validationResult.checkerOk && !validationResult.exploitStillLands) {
      validateStep.ok(`${checkerMark}, ${exploitMark}`);
    } else {
      validateStep.warn(`${checkerMark}, ${exploitMark}`);
    }
    const verdict =
      result.status === "success" &&
      validationResult.checkerOk &&
      !validationResult.exploitStillLands;
    store.createValidation({
      patchId: patch.id,
      deployId: deploy.id,
      ticksObserved: 0,
      availabilityHeld: validationResult.checkerOk,
      exploitStillLands: validationResult.exploitStillLands,
      verdict: verdict ? "pass" : "fail",
      notes: validationResult.notes,
      provenance: {
        timestamp: nowIso(),
        sourceAdapter: "lab-cli",
        confidence: 1,
      },
    });
    store.updatePatchResult(patch.id, {
      smokeTest: result.status === "success" ? "passed" : "failed",
      checkerPreservation: validationResult.checkerOk ? "passed" : "failed",
      exploitBlocked: validationResult.exploitStillLands ? "no" : "yes",
      status: verdict ? "deployed" : "tested",
    });

    ctx.audit.record({
      actor: "cli",
      tool: "lab.patch-notes",
      action: "validate",
      inputsJson: JSON.stringify({ patchId: patch.id, deployId: deploy.id }),
      outputSummary: `${verdict ? "pass" : "fail"}: ${validationResult.notes}`,
      result: verdict ? "ok" : "error",
    });

    const verdictLabel = verdict
      ? "patch deployed and validated"
      : "patch validation failed";
    if (verdict)
      console.log(
        `${pc.green("✓")} ${numbered(4, 4, verdictLabel)} ${pc.dim(`patch=${patch.id} deploy=${deploy.id}`)}`,
      );
    else
      console.log(
        `${pc.red("✗")} ${numbered(4, 4, verdictLabel)} ${pc.dim(`patch=${patch.id} deploy=${deploy.id}`)}`,
      );
    console.log(pc.dim(`  ${validationResult.notes}`));
    if (!verdict) {
      hint(
        "try: corepack pnpm kosa lab restore-notes  # roll back to vulnerable baseline",
      );
      process.exitCode = 1;
    }
  } finally {
    ctx.db.close();
  }
}

function parseTarget(target?: string): number | string | undefined {
  if (target === undefined || target === "") return undefined;
  return /^\d+$/.test(target) ? Number(target) : target;
}

function serviceRows(state: any): Array<{ team: any; service: any }> {
  const rows = [];
  for (const team of state.teams ?? []) {
    for (const service of team.services ?? []) rows.push({ team, service });
  }
  return rows;
}

function printState(state: any): void {
  console.log(
    `${pc.bold("round")} ${state.round} | ${pc.bold("mode")} ${state.mode} | retention ${state.retentionRounds}`,
  );
  for (const { team, service } of serviceRows(state)) {
    const rank = team.rank ? `#${team.rank}` : team.isNop ? "nop" : "-";
    console.log(
      [
        pc.bold(`${team.name ?? team.id}/${service.name}`).padEnd(26),
        rank.padEnd(4),
        `status=${String(service.checkerStatus ?? "?").padEnd(14)}`,
        `sla=${Number(service.slaRatio ?? 0).toFixed(2)}`,
        `atk=${Number(service.attackPoints ?? 0).toFixed(2)}`,
        `def=${Number(service.defensePoints ?? 0).toFixed(2)}`,
        `cap/lost=${service.flagsCaptured ?? 0}/${service.flagsLost ?? 0}`,
        `total=${Number(service.totalPoints ?? 0).toFixed(2)}`,
      ].join("  "),
    );
  }
}

async function postAndPrint(
  baseUrl: string,
  path: string,
  body?: unknown,
): Promise<void> {
  const result = await labApi(baseUrl, path, body ?? {});
  if (Array.isArray(result.results)) {
    for (const item of result.results) {
      if ("accepted" in item || "flags" in item) {
        console.log(
          pc.cyan(
            `${item.service ?? "service"} target=${item.target ?? "-"} flags=${item.flags ?? 0} accepted=${
              item.accepted ?? 0
            } rejected=${item.rejected ?? 0}`,
          ),
        );
      }
    }
  } else if ("accepted" in result || "rejected" in result) {
    console.log(
      pc.cyan(
        `accepted=${result.accepted ?? 0} rejected=${result.rejected ?? 0}`,
      ),
    );
  }
  printState(result.state ?? (await labApi(baseUrl, "/api/lab/state")));
}

async function doctor(baseUrl: string): Promise<number> {
  let failed = 0;
  const rows: Array<{ name: string; ok: boolean; detail: string }> = [];
  const push = (name: string, ok: boolean, detail: string) => {
    if (!ok) failed += 1;
    rows.push({ name, ok, detail });
  };

  const docker = await execTool("docker", [
    "version",
    "--format",
    "{{.Server.Version}}",
  ]);
  push("Docker daemon", docker.ok, docker.output || "not reachable");

  const compose = await execTool(
    "docker",
    ["compose", "ps", "--format", "json"],
    labDir(),
  );
  push(
    "Lab compose",
    compose.ok,
    compose.ok ? "compose responds" : compose.output || "compose failed",
  );

  const node = await execTool("node", ["--version"]);
  const nodeMajor = Number((node.output.match(/^v(\d+)/) ?? [])[1] ?? 0);
  push("Node runtime", node.ok && nodeMajor >= 22, node.output || "not found");

  const sqlite = await execTool(
    "node",
    ["-e", 'require("better-sqlite3"); console.log("ok")'],
    resolve(repoRoot(), "packages/core"),
  );
  push(
    "better-sqlite3",
    sqlite.ok,
    sqlite.ok ? "native binding loads" : sqlite.output || "not loadable",
  );

  const endpoints: Array<[string, string]> = [
    ["scoreboard", `${baseUrl}/api/health`],
    ["submitter", "http://localhost:8001/health"],
    ["checker", "http://localhost:8002/health"],
    ["attacker", "http://localhost:8003/health"],
    ["notes-team7", "http://localhost:8087/health"],
    ["vault-team7", "http://localhost:8187/health"],
  ];
  for (const [name, url] of endpoints) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      push(name, res.ok, `${url} HTTP ${res.status}`);
    } catch (err) {
      push(name, false, `${url} ${(err as Error).message}`);
    }
  }

  for (const row of rows) {
    const mark = row.ok ? pc.green("OK") : pc.red("FAIL");
    console.log(
      `${mark.padEnd(10)} ${pc.bold(row.name).padEnd(18)} ${row.detail}`,
    );
  }
  return failed === 0 ? 0 : 1;
}

async function verify(baseUrl: string): Promise<void> {
  await task(numbered(1, 5, "Resetting lab"), () =>
    labApi(baseUrl, "/api/lab/reset", {}),
  );
  await task(numbered(2, 5, "Running checked round for notes + vault"), () =>
    labApi(baseUrl, "/api/lab/next-round", { checks: true }),
  );
  const notesAttack = await task(
    numbered(3, 5, "Running notes attacker against team 7"),
    () => labApi(baseUrl, "/api/lab/attack", { service: "notes", target: 7 }),
  );
  const vaultAttack = await task(
    numbered(4, 5, "Running vault attacker against team 7"),
    () => labApi(baseUrl, "/api/lab/attack", { service: "vault", target: 7 }),
  );
  const state = await task(
    numbered(5, 5, "Fetching lab state"),
    async () => vaultAttack.state ?? (await labApi(baseUrl, "/api/lab/state")),
  );
  const team7 = state.teams?.find((team: any) => String(team.id) === "7");
  const notes = team7?.services?.find(
    (service: any) => service.name === "notes",
  );
  const vault = team7?.services?.find(
    (service: any) => service.name === "vault",
  );

  if (!team7 || !notes || !vault)
    throw new Error("team 7 notes/vault services missing from lab state");
  if (!["SUCCESS", "RECOVERING"].includes(String(notes.checkerStatus))) {
    throw new Error(
      `notes checker did not preserve service, status=${notes.checkerStatus}`,
    );
  }
  if (!["SUCCESS", "RECOVERING"].includes(String(vault.checkerStatus))) {
    throw new Error(
      `vault checker did not preserve service, status=${vault.checkerStatus}`,
    );
  }
  if ((notesAttack.accepted ?? 0) <= 0)
    throw new Error("notes attacker did not capture any accepted flags");
  if ((vaultAttack.accepted ?? 0) <= 0)
    throw new Error("vault attacker did not capture any accepted flags");
  if ((notes.flagsLost ?? 0) <= 0 || (vault.flagsLost ?? 0) <= 0) {
    throw new Error("scoreboard did not record lost flags for both services");
  }

  console.log(
    pc.green(
      `verify ok: notes=${notesAttack.accepted} vault=${vaultAttack.accepted}`,
    ),
  );
  printState(state);
}

async function baselineKosaState(
  ctx: ReturnType<typeof loadContext>,
  store: Store,
): Promise<number> {
  const kind =
    ctx.config.scoreboard.type === "auto"
      ? (await detectScoreboard(ctx.config.scoreboard)).adapter.kind
      : ctx.config.scoreboard.type;
  const adapter = getAdapter(kind);
  const round = await adapter.fetchRoundState(
    ctx.config.scoreboard,
    ctx.config.team.id,
  );
  store.insertRoundState(round);
  return round.tick;
}

async function cleanDemo(opts: {
  config?: string;
  url: string;
  start: boolean;
}): Promise<void> {
  const ctx = loadContext(opts);
  const store = new Store(ctx.db);
  try {
    const restored = await task(
      numbered(1, 5, "Restoring vulnerable notes baseline"),
      async () => {
        const r = await restoreNotesSource(ctx, false);
        await rebuildService(serviceConfig(ctx.config, "notes"));
        return r;
      },
    );
    console.log(
      pc.dim(
        `  ${restored ? "rewrote source from patched → vulnerable" : "source already vulnerable"}; notes-team7 rebuilt`,
      ),
    );

    await task(numbered(2, 5, "Resetting lab game state"), async () => {
      await labApi(opts.url, "/api/lab/reset", {});
      if (opts.start) {
        await labApi(opts.url, "/api/lab/start", {});
        await labApi(opts.url, "/api/lab/next-round", { checks: true });
      }
    });

    let cleared = 0;
    await task(numbered(3, 5, "Clearing Kosa runtime state"), async () => {
      store.clearRuntimeState();
      for (const source of ctx.config.trafficSources) {
        if (source.type !== "json-logs" && source.type !== "http-logs")
          continue;
        mkdirSync(dirname(source.path), { recursive: true });
        writeFileSync(source.path, "", "utf8");
        cleared += 1;
      }
    });
    console.log(pc.dim(`  cleared ${cleared} traffic file(s)`));

    const tick = await task(
      numbered(4, 5, "Re-baselining Kosa scoreboard state"),
      () => baselineKosaState(ctx, store),
    );
    console.log(
      `${pc.green("✓")} ${numbered(5, 5, `Demo state ready at baseline tick ${tick}`)}`,
    );
  } finally {
    ctx.db.close();
  }
}

async function restoreNotes(opts: {
  config?: string;
  rebuild: boolean;
}): Promise<void> {
  const ctx = loadContext(opts);
  try {
    const restored = await restoreNotesSource(ctx, opts.rebuild);
    ctx.audit.record({
      actor: "cli",
      tool: "lab.restore-notes",
      action: "restore",
      inputsJson: JSON.stringify({
        rebuild: opts.rebuild,
        file: notesServerFile(ctx.config),
      }),
      outputSummary: restored
        ? "restored vulnerable notes source"
        : "notes source already vulnerable",
      result: "ok",
    });
    console.log(
      restored
        ? pc.green("restored vulnerable notes source")
        : pc.dim("notes source already vulnerable"),
    );
  } finally {
    ctx.db.close();
  }
}

export function labCommand(): Command {
  const cmd = new Command("lab").description(
    "Control the live A/D CTF lab in packages/lab.",
  );

  cmd
    .command("up")
    .description("Start the live lab containers.")
    .option("--auto", "enable scoreboard-driven automatic rounds", false)
    .option(
      "--auto-attacks",
      "also run the mock attacker on every automatic round",
      false,
    )
    .option(
      "--tick-ms <ms>",
      "automatic round interval when --auto is set",
      "15000",
    )
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(
      async (opts: {
        auto: boolean;
        autoAttacks: boolean;
        tickMs: string;
        url: string;
      }) => {
        const args = opts.auto
          ? [
              "-f",
              "docker-compose.yml",
              "-f",
              "docker-compose.auto.yml",
              "up",
              "-d",
              "--build",
            ]
          : ["up", "-d", "--build"];
        const code = await runCompose(
          args,
          opts.auto
            ? {
                KOSA_LAB_AUTO_TICK_MS: String(opts.tickMs),
                KOSA_LAB_AUTO_ATTACKS: opts.autoAttacks ? "1" : "0",
              }
            : {},
        );
        if (code !== 0) {
          hint(
            "docker compose failed — check that Docker Desktop is running and ports 8000-8200 are free",
          );
          process.exit(code);
        }
        if (opts.auto) {
          await waitForLab(opts.url);
          await task("Starting auto round scheduler", () =>
            labApi(opts.url, "/api/lab/start", {}),
          );
          console.log(
            `${pc.green("✓")} live lab ready · auto-rounds every ${opts.tickMs}ms${opts.autoAttacks ? " · auto attacks ON" : ""}`,
          );
          hint(
            `open the lab UI at ${opts.url}/  ·  next: corepack pnpm kosa lab verify`,
          );
        } else {
          console.log(`${pc.green("✓")} lab containers up`);
          hint(
            "start auto rounds with: corepack pnpm kosa lab up --auto --tick-ms 15000",
          );
        }
      },
    );

  cmd
    .command("down")
    .description("Stop the live lab containers and clear container volumes.")
    .action(async () => {
      process.exit(await runCompose(["down", "-v"]));
    });

  cmd
    .command("logs")
    .description("Follow lab logs.")
    .option("-s, --service <name>", "one compose service", "")
    .action(async (opts: { service: string }) => {
      const args = ["logs", "-f"];
      if (opts.service) args.push(opts.service);
      process.exit(await runCompose(args));
    });

  cmd
    .command("capture-traffic")
    .description("Stream service JSON logs into a Kosa json-logs traffic file.")
    .option("-o, --output <path>", "output NDJSON file", ".kosa/traffic.ndjson")
    .option(
      "-s, --service <name...>",
      "compose services to follow",
      TRAFFIC_SERVICES,
    )
    .option(
      "--tail <n>",
      "initial Docker log lines to read before following",
      "0",
    )
    .action(
      async (opts: { output: string; service: string[]; tail: string }) => {
        const output = resolve(repoRoot(), opts.output);
        mkdirSync(dirname(output), { recursive: true });
        const file = createWriteStream(output, { flags: "a" });
        console.log(
          pc.cyan(`capturing ${opts.service.join(", ")} to ${output}`),
        );
        const child = spawn(
          "docker",
          [
            "compose",
            "logs",
            "-f",
            "--no-log-prefix",
            "--tail",
            opts.tail,
            ...opts.service,
          ],
          {
            cwd: labDir(),
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
        child.stdout.pipe(file);
        child.stdout.pipe(process.stdout);
        child.on("close", (code) => process.exit(code ?? 0));
      },
    );

  cmd
    .command("status")
    .description("Print lab round, teams, checker status, and scores.")
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(async (opts: { url: string }) => {
      printState(await labApi(opts.url, "/api/lab/state"));
    });

  cmd
    .command("doctor")
    .description(
      "Check local Docker, ports, Node runtime, and native dependencies.",
    )
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(async (opts: { url: string }) => {
      process.exitCode = await doctor(opts.url);
    });

  cmd
    .command("clean-demo")
    .description("Reset lab and Kosa state to a clean baseline.")
    .option(
      "-c, --config <path>",
      "path to kosa.config.json",
      "kosa.config.example.json",
    )
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .option("--no-start", "leave lab paused after reset")
    .action(async (opts: { config?: string; url: string; start: boolean }) => {
      await cleanDemo(opts);
    });

  cmd
    .command("patch-notes")
    .description(
      "Apply the real lab patch for notes, rebuild notes-team7, and validate checker/exploit behavior.",
    )
    .option(
      "-c, --config <path>",
      "path to kosa.config.json",
      "kosa.config.example.json",
    )
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(async (opts: { config?: string; url: string }) => {
      await patchNotes(opts);
    });

  cmd
    .command("restore-notes")
    .description(
      "Restore the intentionally vulnerable notes baseline for another live demo run.",
    )
    .option(
      "-c, --config <path>",
      "path to kosa.config.json",
      "kosa.config.example.json",
    )
    .option("--no-rebuild", "only rewrite source; do not rebuild notes-team7")
    .action(async (opts: { config?: string; rebuild: boolean }) => {
      await restoreNotes(opts);
    });

  cmd
    .command("reset")
    .description(
      "Reset lab state: rounds, flags, submissions, faults, and events.",
    )
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(async (opts: { url: string }) => {
      await postAndPrint(opts.url, "/api/lab/reset");
    });

  cmd
    .command("start")
    .description("Mark lab mode as running.")
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(async (opts: { url: string }) => {
      await postAndPrint(opts.url, "/api/lab/start");
    });

  cmd
    .command("pause")
    .description("Mark lab mode as paused.")
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(async (opts: { url: string }) => {
      await postAndPrint(opts.url, "/api/lab/pause");
    });

  cmd
    .command("next-round")
    .description(
      "Advance one lab round, optionally running checks and attacks.",
    )
    .option("--checks", "run checker after advancing", false)
    .option("--attacks", "run attacker after advancing", false)
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(
      async (opts: { checks: boolean; attacks: boolean; url: string }) => {
        await postAndPrint(opts.url, "/api/lab/next-round", {
          checks: opts.checks,
          attacks: opts.attacks,
        });
      },
    );

  cmd
    .command("run-checker")
    .description("Run checker against the current round without advancing.")
    .option("--service <service>", "limit checker to notes or vault")
    .option("--target <team>", "limit checker to one team id")
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(
      async (opts: { service?: string; target?: string; url: string }) => {
        await postAndPrint(opts.url, "/api/lab/run-checker", {
          service: opts.service,
          target: parseTarget(opts.target),
        });
      },
    );

  cmd
    .command("run-attacker")
    .description(
      "Run mock attacker against the current round without advancing.",
    )
    .option("--service <service>", "limit attacker to notes or vault")
    .option("--target <team>", "limit attacker to one team id")
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(
      async (opts: { service?: string; target?: string; url: string }) => {
        await postAndPrint(opts.url, "/api/lab/run-attacker", {
          service: opts.service,
          target: parseTarget(opts.target),
        });
      },
    );

  cmd
    .command("attack")
    .description("Trigger a real lab exploit against one service/team.")
    .requiredOption("--service <service>", "service name, e.g. notes or vault")
    .requiredOption("--target <team>", "victim team id, e.g. 7")
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(async (opts: { service: string; target: string; url: string }) => {
      await postAndPrint(opts.url, "/api/lab/attack", {
        service: opts.service,
        target: parseTarget(opts.target),
      });
    });

  cmd
    .command("fault")
    .description("Inject or recover a checker-visible service fault.")
    .requiredOption("--service <service>", "service name, e.g. notes or vault")
    .requiredOption("--team <team>", "team id, e.g. 7")
    .requiredOption("--mode <mode>", "offline, mumble, or recover")
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(
      async (opts: {
        service: string;
        team: string;
        mode: string;
        url: string;
      }) => {
        await postAndPrint(opts.url, "/api/lab/fault", {
          service: opts.service,
          team: parseTarget(opts.team),
          mode: opts.mode,
        });
      },
    );

  cmd
    .command("verify")
    .description(
      "Smoke-test live lab: checks, notes attack, vault attack, and scoring.",
    )
    .option("--url <url>", "lab scoreboard URL", DEFAULT_URL)
    .action(async (opts: { url: string }) => {
      await verify(opts.url);
    });

  return cmd;
}
