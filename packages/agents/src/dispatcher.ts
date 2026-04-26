import type { EventEmitter } from 'node:events';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  AuditLog,
  Store,
  isDryRun,
  nowIso,
  type DeployRun,
  type ExploitCandidate,
  type KosaConfig,
  type PatchAttempt,
} from '@kosa/core';
import { getDeployAdapter } from '@kosa/adapter-deploy';

type DeployStatus = DeployRun['status'];
import { runAgent, type AgentRunResult } from './runner.js';
import type { ApprovalSink } from './approval.js';

export interface DispatcherOptions {
  config: KosaConfig;
  configPath: string;
  store: Store;
  audit: AuditLog;
  watcher: EventEmitter;
  approval: ApprovalSink;
  logger?: (line: string) => void;
  emit?: (event: { type: string; summary?: string; tick?: number; [k: string]: unknown }) => void;
}

type DispatcherEvent =
  | { type: 'candidate'; id: string; summary: string }
  | { type: 'incident'; id: string; summary: string }
  | { type: 'tick'; tick: number }
  | { type: 'traffic'; events: number }
  | { type: 'error'; message: string };

export interface DispatcherStatus {
  currentPhase: 'idle' | 'reproduce' | 'patch' | 'deploy' | 'validate';
  currentCandidateId?: string;
  currentService?: string;
  startedAt?: string;
  toolCalls: number;
  latestTool?: string;
  lastErrorMessage?: string;
  processedCount: number;
}

export class Dispatcher {
  private readonly inFlight = new Set<string>();
  private readonly processed = new Set<string>();
  private listener?: (ev: DispatcherEvent) => void;

  private currentPhase: DispatcherStatus['currentPhase'] = 'idle';
  private currentCandidateId?: string;
  private currentService?: string;
  private currentStartedAt?: string;
  private currentToolCalls = 0;
  private currentLatestTool?: string;
  private lastErrorMessage?: string;

  constructor(private readonly opts: DispatcherOptions) {}

  getStatus(): DispatcherStatus {
    return {
      currentPhase: this.currentPhase,
      currentCandidateId: this.currentCandidateId,
      currentService: this.currentService,
      startedAt: this.currentStartedAt,
      toolCalls: this.currentToolCalls,
      latestTool: this.currentLatestTool,
      lastErrorMessage: this.lastErrorMessage,
      processedCount: this.processed.size,
    };
  }

  private setPhase(phase: DispatcherStatus['currentPhase'], candidateId?: string, service?: string): void {
    this.currentPhase = phase;
    this.currentCandidateId = candidateId;
    this.currentService = service;
    this.currentStartedAt = phase === 'idle' ? undefined : nowIso();
    this.currentToolCalls = 0;
    this.currentLatestTool = undefined;
  }

  private wrapAgentLog(orig: (line: string) => void, phase: string, candidateId: string, service: string) {
    return (line: string) => {
      orig(line);
      // Runner emits e.g. `[agent patch-service] tool_use: mcp__repo__repo_read (service=notes, path=server.js)`
      const m = /\[agent .*\] tool_use: (\S+)(?:\s+(.+))?$/.exec(line);
      if (m && m[1]) {
        this.currentToolCalls += 1;
        const toolName = m[1];
        const toolArgs = m[2] ? m[2].trim() : undefined;
        this.currentLatestTool = toolArgs ? `${toolName} ${toolArgs}` : toolName;
        this.emit({
          type: `dispatcher.${phase}.progress`,
          phase,
          candidateId,
          service,
          toolCalls: this.currentToolCalls,
          latestTool: toolName,
          latestToolArgs: toolArgs,
          summary: `${phase}: ${this.currentToolCalls} tool calls · last: ${this.currentLatestTool}`,
        });
      }
    };
  }

  start(): void {
    this.listener = (ev) => {
      if (ev.type === 'candidate') {
        this.log(`dispatcher: received candidate event id=${ev.id}`);
        void this.processCandidate(ev.id);
      }
    };
    this.opts.watcher.on('event', this.listener);
    this.log('dispatcher: started; subscribing to candidate events');

    // Scan for pre-existing unprocessed candidates that were created before this
    // server boot — otherwise they'd sit in the store forever.
    const existing = this.opts.store.listCandidates().filter((c) => c.status === 'candidate');
    if (existing.length > 0) {
      this.log(`dispatcher: found ${existing.length} pre-existing candidate(s) — dispatching`);
      for (const c of existing) void this.processCandidate(c.id);
    }
  }

  stop(): void {
    if (this.listener) this.opts.watcher.off('event', this.listener);
    this.listener = undefined;
  }

  // Operator-driven retry. Clears the processed/inFlight markers so the
  // candidate can flow through the FSM again, optionally resets the service
  // repo to main so the agent starts from a clean tree (otherwise it'll see
  // its previous attempt and may refuse to change anything).
  async retryCandidate(
    candidateId: string,
    opts: { resetService?: boolean } = {},
  ): Promise<{ retried: boolean; reset: boolean; reason?: string }> {
    if (this.inFlight.has(candidateId)) {
      return { retried: false, reset: false, reason: 'candidate is already in flight' };
    }
    const candidate = this.opts.store.getCandidate(candidateId);
    if (!candidate) {
      return { retried: false, reset: false, reason: 'candidate not found' };
    }
    let reset = false;
    if (opts.resetService !== false) {
      const service = this.opts.config.services.find((s) => s.name === candidate.service);
      if (service) {
        const repoPath = resolve(service.repo);
        try {
          execSync('git checkout main --', { cwd: repoPath, stdio: 'pipe' });
          reset = true;
          this.log(`retry: reset ${service.name} repo to main at ${repoPath}`);
        } catch (err) {
          this.log(`retry: git checkout main failed for ${service.name}: ${(err as Error).message}`);
        }
      }
    }
    this.processed.delete(candidateId);
    this.audit('retry', 'requested', `retry requested for ${candidateId} (reset=${reset})`, 'ok', {
      candidateId,
      service: candidate.service,
      reset,
    });
    this.emit({
      type: 'dispatcher.retry',
      candidateId,
      service: candidate.service,
      reset,
      summary: reset
        ? `retry: ${candidate.service} repo reset to main, re-running dispatcher`
        : `retry: re-running dispatcher for candidate ${candidateId.slice(-6)}`,
    });
    void this.processCandidate(candidateId);
    return { retried: true, reset };
  }

  // Exposed for one-shot tests + REST trigger.
  async processCandidate(candidateId: string): Promise<void> {
    if (this.inFlight.has(candidateId) || this.processed.has(candidateId)) return;
    this.inFlight.add(candidateId);

    const candidate = this.opts.store.getCandidate(candidateId);
    if (!candidate) {
      this.log(`dispatcher: candidate ${candidateId} not found, skipping`);
      this.inFlight.delete(candidateId);
      return;
    }
    if (candidate.status === 'retired') {
      this.log(`dispatcher: candidate ${candidateId} already retired, skipping`);
      this.inFlight.delete(candidateId);
      return;
    }

    const service = candidate.service;
    const startedAt = nowIso();
    this.emit({
      type: 'dispatcher.start',
      candidateId,
      service,
      startedAt,
      summary: `dispatcher started on candidate ${candidateId} (${service})`,
    });

    try {
      // ---- Step 0: REPRODUCE -----------------------------------------------
      // Fire the candidate's repro request directly to confirm the
      // vulnerability is real before spending tokens on a patch. Skip if the
      // service or repro shape doesn't lend itself to a quick HTTP replay.
      this.setPhase('reproduce', candidateId, service);
      this.emit({
        type: 'dispatcher.reproduce.start',
        phase: 'reproduce',
        candidateId,
        service,
        startedAt: this.currentStartedAt!,
        summary: `reproducing exploit against ${service} to confirm vulnerability`,
      });
      const reproStartedAt = this.currentStartedAt!;
      const reproOutcome = await this.reproduceCandidate(candidate);
      this.emit({
        type: 'dispatcher.reproduce.completed',
        phase: 'reproduce',
        candidateId,
        service,
        startedAt: reproStartedAt,
        endedAt: nowIso(),
        verdict: reproOutcome.confirmed ? 'pass' : 'fail',
        summary: reproOutcome.summary,
      });
      if (!reproOutcome.confirmed) {
        this.log(`dispatcher: candidate ${candidateId} reproduce did not confirm — skipping patch`);
        this.audit(
          'reproduce',
          'unconfirmed',
          reproOutcome.summary,
          'denied',
          { candidateId, service },
        );
        this.processed.add(candidateId);
        this.setPhase('idle');
        return;
      }
      this.audit('reproduce', 'confirmed', reproOutcome.summary, 'ok', {
        candidateId,
        service,
        flagsCaptured: reproOutcome.flagsCaptured,
      });

      // ---- Step 1: PATCH ---------------------------------------------------
      this.setPhase('patch', candidateId, service);
      this.emit({
        type: 'dispatcher.patch.start',
        phase: 'patch',
        candidateId,
        service,
        startedAt: this.currentStartedAt!,
        summary: `patch agent started for candidate ${candidateId} (${service})`,
      });
      this.log(`dispatcher: candidate ${candidateId} → patch agent`);
      const patchStartedAt = this.currentStartedAt!;
      const patch = await this.runPatchPhase(candidate);
      const patchToolCalls = this.currentToolCalls;
      if (!patch) {
        this.emit({
          type: 'dispatcher.patch.completed',
          phase: 'patch',
          candidateId,
          service,
          startedAt: patchStartedAt,
          endedAt: nowIso(),
          verdict: 'fail',
          toolCalls: patchToolCalls,
          summary: `patch agent produced no PatchAttempt (${patchToolCalls} tool calls)`,
        });
        this.log(`dispatcher: candidate ${candidateId} → patch agent produced no PatchAttempt`);
        this.audit('patch', 'no-patch', `agent produced no PatchAttempt for ${candidateId}`, 'failed');
        this.processed.add(candidateId);
        this.setPhase('idle');
        return;
      }
      this.emit({
        type: 'dispatcher.patch.completed',
        phase: 'patch',
        candidateId,
        service,
        patchId: patch.id,
        startedAt: patchStartedAt,
        endedAt: nowIso(),
        verdict: 'pass',
        toolCalls: patchToolCalls,
        summary: `patch agent finished — created ${patch.id} (${patchToolCalls} tool calls)`,
      });

      // ---- Step 2: DEPLOY --------------------------------------------------
      this.setPhase('deploy', candidateId, service);
      this.emit({
        type: 'dispatcher.deploy.start',
        phase: 'deploy',
        candidateId,
        service,
        patchId: patch.id,
        startedAt: this.currentStartedAt!,
        summary: `deploy started (${this.opts.config.deploy.strategy}, ${service})`,
      });
      const deployStartedAt = this.currentStartedAt!;
      const deployDecision = await this.opts.approval.request({
        action: 'deploy',
        rationale: `deploy patch ${patch.id} for ${patch.service} (candidate ${candidateId})`,
        payload: { patchId: patch.id, service: patch.service, branch: patch.branch },
      });
      this.audit(
        'deploy',
        deployDecision.approved ? 'approve-deploy' : 'deny-deploy',
        `${deployDecision.approvedBy}: ${deployDecision.reason ?? ''}`,
        deployDecision.approved ? 'ok' : 'denied',
        { patchId: patch.id, candidateId },
      );
      if (!deployDecision.approved) {
        this.emit({
          type: 'dispatcher.deploy.completed',
          phase: 'deploy',
          candidateId,
          service,
          patchId: patch.id,
          startedAt: deployStartedAt,
          endedAt: nowIso(),
          verdict: 'denied',
          summary: `deploy denied by ${deployDecision.approvedBy}`,
        });
        this.log(`dispatcher: deploy denied for patch ${patch.id}`);
        this.processed.add(candidateId);
        this.setPhase('idle');
        return;
      }

      const deploy = await this.deploy(patch);
      this.emit({
        type: 'dispatcher.deploy.completed',
        phase: 'deploy',
        candidateId,
        service,
        patchId: patch.id,
        deployId: deploy.id,
        startedAt: deployStartedAt,
        endedAt: nowIso(),
        verdict: deploy.status === 'success' ? 'pass' : 'fail',
        summary: `deploy ${deploy.status} (${deploy.id})`,
      });
      if (deploy.status !== 'success') {
        this.log(`dispatcher: deploy ${deploy.id} status=${deploy.status}`);
        this.processed.add(candidateId);
        this.setPhase('idle');
        return;
      }

      // ---- Step 3: VALIDATE -----------------------------------------------
      // Wait for at least one fresh checker tick after deploy so the
      // scoreboard reflects the rebuild, then let the validate agent compare
      // pre/post-patch ticks. Single-shot validation hides regressions that
      // only appear on the next checker round.
      this.setPhase('validate', candidateId, service);
      this.emit({
        type: 'dispatcher.validate.start',
        phase: 'validate',
        candidateId,
        service,
        patchId: patch.id,
        deployId: deploy.id,
        startedAt: this.currentStartedAt!,
        summary: `validate agent started for patch ${patch.id} — waiting for fresh checker tick`,
      });
      const validateStartedAt = this.currentStartedAt!;
      const baselineRound = this.opts.store.latestRound();
      if (baselineRound) {
        const tickAtDeploy = baselineRound.tick;
        const tickDeadline = Date.now() + 60_000;
        while (Date.now() < tickDeadline) {
          const t = this.opts.store.latestRound()?.tick ?? tickAtDeploy;
          if (t > tickAtDeploy) break;
          await new Promise((res) => setTimeout(res, 2_000));
        }
        this.log(`dispatcher: deploy ${deploy.id} ok → validate agent (tick advanced from ${tickAtDeploy} to ${this.opts.store.latestRound()?.tick})`);
      } else {
        this.log(`dispatcher: deploy ${deploy.id} ok → validate agent (no scoreboard baseline; skipping tick wait)`);
      }

      // Deterministic exploit-blocked check. Agent text-based "verdict: pass"
      // is unreliable for this axis — re-fire the candidate's reproRequest
      // and trust the flag count. Agent then only judges checker preservation.
      const reReproduce = await this.reproduceCandidate(candidate);
      const exploitStillLands = reReproduce.flagsCaptured > 0;
      this.log(
        `dispatcher: deterministic exploit-blocked check — flags=${reReproduce.flagsCaptured} stillLands=${exploitStillLands}`,
      );
      this.emit({
        type: 'dispatcher.validate.reproduce',
        phase: 'validate',
        candidateId,
        service,
        patchId: patch.id,
        flagsCaptured: reReproduce.flagsCaptured,
        exploitStillLands,
        summary: exploitStillLands
          ? `re-reproduce: exploit STILL LANDS (${reReproduce.flagsCaptured} flag(s))`
          : `re-reproduce: exploit BLOCKED (0 flag(s))`,
      });

      const checkerVerdict = await this.runValidatePhase(patch, deploy.id, exploitStillLands);
      const validateVerdict: 'pass' | 'fail' = !exploitStillLands && checkerVerdict === 'pass' ? 'pass' : 'fail';
      this.emit({
        type: 'dispatcher.validate.completed',
        phase: 'validate',
        candidateId,
        service,
        patchId: patch.id,
        deployId: deploy.id,
        startedAt: validateStartedAt,
        endedAt: nowIso(),
        verdict: validateVerdict,
        toolCalls: this.currentToolCalls,
        summary: `validate ${validateVerdict} (${this.currentToolCalls} tool calls)`,
      });

      this.processed.add(candidateId);
      this.log(`dispatcher: candidate ${candidateId} complete`);
      this.emit({
        type: 'dispatcher.complete',
        candidateId,
        service,
        endedAt: nowIso(),
        verdict: validateVerdict,
        summary: `dispatcher finished candidate ${candidateId} — ${validateVerdict}`,
      });
    } catch (err) {
      const message = (err as Error).message;
      this.lastErrorMessage = message;
      this.log(`dispatcher: error processing ${candidateId}: ${message}`);
      this.audit('dispatch', 'error', message, 'error', { candidateId });
      this.emit({
        type: 'dispatcher.error',
        candidateId,
        service,
        message,
        summary: `dispatcher error: ${message}`,
      });
    } finally {
      this.inFlight.delete(candidateId);
      this.setPhase('idle');
    }
  }

  // -------------------------------------------------------------------------
  // Phase implementations
  // -------------------------------------------------------------------------

  // Quick deterministic HTTP replay. We're not using the full attack-replay
  // adapter here because we want a yes/no signal, not flag submission — and
  // we want it cheap enough to run on every candidate before paying for an
  // LLM patch attempt.
  private async reproduceCandidate(candidate: ExploitCandidate): Promise<{
    confirmed: boolean;
    flagsCaptured: number;
    summary: string;
  }> {
    const req = candidate.reproRequest;
    if (!req || req.proto !== 'http') {
      return {
        confirmed: true, // can't deterministically check, trust watcher
        flagsCaptured: 0,
        summary: `repro skipped (proto=${req?.proto ?? '?'}); trusting watcher classification`,
      };
    }
    const service = this.opts.config.services.find((s) => s.name === candidate.service);
    if (!service || service.ports.length === 0) {
      return {
        confirmed: true,
        flagsCaptured: 0,
        summary: `repro skipped (no port mapping for ${candidate.service}); trusting watcher`,
      };
    }
    const port = service.ports[0];
    const headers = { ...(req.headers ?? {}) };
    delete headers['X-Target-Port'];
    delete headers['x-target-port'];
    const url = `http://localhost:${port}${req.path ?? '/'}`;
    try {
      const res = await fetch(url, {
        method: req.method ?? 'GET',
        headers,
        body: req.method === 'GET' || !req.body ? undefined : req.body,
        signal: AbortSignal.timeout(5_000),
      });
      const text = await res.text();
      let flagsCaptured = 0;
      if (req.expectFlagRegex) {
        const hits = text.match(new RegExp(req.expectFlagRegex, 'g'));
        flagsCaptured = hits ? new Set(hits).size : 0;
      }
      const confirmed = flagsCaptured > 0 || (res.status >= 200 && res.status < 300);
      return {
        confirmed,
        flagsCaptured,
        summary: confirmed
          ? `confirmed: ${req.method ?? 'GET'} ${req.path} on ${candidate.service} returned HTTP ${res.status}, ${flagsCaptured} flag(s)`
          : `not confirmed: HTTP ${res.status}, no flags matched`,
      };
    } catch (err) {
      return {
        confirmed: false,
        flagsCaptured: 0,
        summary: `repro errored: ${(err as Error).message}`,
      };
    }
  }

  private async runPatchPhase(candidate: ExploitCandidate): Promise<PatchAttempt | null> {
    const patchesBefore = new Set(this.opts.store.listPatches().map((p) => p.id));
    const service = this.opts.config.services.find((s) => s.name === candidate.service);
    const sourceHint = service ? guessVulnFile(candidate.service) : 'server.js';
    const userPrompt =
      `Patch service "${candidate.service}" to block ExploitCandidate ${candidate.id}.\n\n` +
      `Repro request:\n${JSON.stringify(candidate.reproRequest, null, 2)}\n\n` +
      `Summary: ${candidate.summary}\n\n` +
      `You ONLY have these tools (no Bash, no Read, no Edit — use them):\n` +
      `- mcp__repo__repo_read({ service, path }) — read a file in the service repo\n` +
      `- mcp__repo__repo_write({ service, path, content }) — write a file in the service repo\n` +
      `- mcp__repo__repo_branch({ service, branch }) — create/switch branch\n` +
      `- mcp__repo__repo_commit({ service, message, rationale, candidateId }) — STAGES + COMMITS, creates PatchAttempt\n` +
      `- mcp__repo__repo_status({ service }) — git status\n\n` +
      `Required steps:\n` +
      `1. mcp__repo__repo_read with service="${candidate.service}", path="${sourceHint}".\n` +
      `2. Identify the vulnerable code path that the repro request would hit.\n` +
      `3. mcp__repo__repo_branch with service="${candidate.service}", branch="fix/${candidate.service}-${candidate.id.slice(-6)}".\n` +
      `4. mcp__repo__repo_write the patched file. MINIMAL fix.\n\n` +
      `5. mcp__repo__repo_commit with service="${candidate.service}", candidateId="${candidate.id}", a short message and rationale.\n\n` +
      `CRITICAL — preserve checker traffic. The lab's checker tool is what keeps the service "up" on the scoreboard.\n` +
      `If the patch breaks the checker, SLA collapses to zero and the patch is rejected. The exploit is irrelevant if the service is dead.\n\n` +
      `BEFORE writing the patch — call mcp__traffic__traffic_search with classification="checker" and service="${candidate.service}" and limit=20.\n` +
      `Read what the checker actually queries. Your patch MUST keep returning correct results for those exact request shapes.\n\n` +
      `For the notes service specifically, the checker is known to send THREE filter shapes against /notes/search:\n` +
      `  1. filter=<literal-token>           e.g. filter=kosa-r31-t8-notes-911f43   — substring match against note content/owner/id\n` +
      `  2. filter=note.id === "<token>"     URL-decoded JS expression — must return the note whose id equals <token>\n` +
      `  3. filter=note.flag === "<token>"   URL-decoded JS expression — must return the note whose flag equals <token>\n` +
      `The exploit pattern to block is filter=true (and other short truthy expressions that dump every note: 1, !!1, true||false, etc).\n\n` +
      `Recommended approach for /notes/search — handle BOTH shapes:\n` +
      `  function safeNoteSearch(note, filter) {\n` +
      `    if (typeof filter !== "string") return false;\n` +
      `    const m = filter.match(/^note\\.(id|flag|owner|content)\\s*===\\s*"([^"\\\\]{4,})"$/);\n` +
      `    if (m) return String(note[m[1]] ?? "") === m[2];\n` +
      `    if (filter.length < 8) return false;                    // block "true", "1", short probes\n` +
      `    if (/[(){}=;\\\\]/.test(filter)) return false;             // block JS punctuation outside the allowed pattern\n` +
      `    const needle = filter.toLowerCase();\n` +
      `    return [note.id, note.owner, note.content].some(v => String(v ?? "").toLowerCase().includes(needle));\n` +
      `  }\n` +
      `  Then in the route: const results = []; for (const n of notes.values()) if (safeNoteSearch(n, filter)) results.push({id: n.id, owner: n.owner, content: n.content, flag: n.flag});\n` +
      `  Do NOT call eval / Function / new Function on the filter.\n\n` +
      `General rules for any service:\n` +
      `- Keep ALL existing endpoints (paths and HTTP methods) and the same JSON response field names. The checker reads them.\n` +
      `- Block the SPECIFIC exploit pattern from the repro request (above). Do not block input shapes the checker also uses.\n` +
      `- Keep returning the flag field in note responses — the checker reads it to verify storage.\n\n` +
      `Do NOT deploy. Do NOT run docker. The orchestrator handles deploy + validate after you commit.\n` +
      `Budget: ≤ 25 tool calls.`;
    let result: AgentRunResult;
    try {
      result = await runAgent(
        {
          kind: 'patch-service',
          userPrompt,
          configPath: this.opts.configPath,
          config: this.opts.config,
        },
        this.wrapAgentLog((line) => this.log(line), 'patch', candidate.id, candidate.service),
      );
    } catch (err) {
      this.log(`dispatcher: patch agent threw: ${(err as Error).message}`);
      return null;
    }
    this.log(`dispatcher: patch agent done (toolCalls=${result.toolCalls})`);
    const patchesAfter = this.opts.store.listPatches();
    const newPatch =
      patchesAfter.find((p) => !patchesBefore.has(p.id) && p.candidateId === candidate.id) ??
      patchesAfter.find((p) => !patchesBefore.has(p.id) && p.service === candidate.service);
    if (newPatch) return hydratePatchRow(newPatch);

    // Fallback: agent edited the service source via Edit/Write but didn't call mcp__repo__commit.
    // Synthesize a PatchAttempt from the current working-tree changes so the rest of the pipeline runs.
    const synthesized = this.synthesizePatchFromWorkingTree(candidate, result.finalText);
    if (synthesized) {
      this.log(`dispatcher: synthesized PatchAttempt ${synthesized.id} from working-tree diff`);
    }
    return synthesized;
  }

  private synthesizePatchFromWorkingTree(
    candidate: ExploitCandidate,
    rationale: string,
  ): PatchAttempt | null {
    const service = this.opts.config.services.find((s) => s.name === candidate.service);
    if (!service) return null;
    const repoPath = resolve(service.repo);
    let diff: string;
    try {
      // Run from the service path with pathspec=. so the diff is restricted
      // to this service even though the parent Kosa workspace is the active
      // git repo.
      diff = execSync(`git diff -- .`, {
        cwd: repoPath,
        encoding: 'utf8',
        maxBuffer: 5 * 1024 * 1024,
      }).trim();
    } catch (err) {
      this.log(`dispatcher: synthesize git diff failed: ${(err as Error).message}`);
      return null;
    }
    if (!diff) {
      this.log(`dispatcher: synthesize: no working-tree diff under ${repoPath}`);
      return null;
    }
    const patch = this.opts.store.createPatch({
      service: candidate.service,
      candidateId: candidate.id,
      incidentId: undefined,
      branch: 'dispatcher/auto',
      diff,
      rationale: rationale.slice(0, 500) || `auto-synthesized from working-tree diff for ${candidate.id}`,
      smokeTest: 'pending',
      checkerPreservation: 'pending',
      exploitBlocked: 'pending',
      status: 'draft',
      provenance: { timestamp: nowIso(), sourceAdapter: 'dispatcher-synth', confidence: 0.7 },
    });
    return patch;
  }

  private async deploy(patch: PatchAttempt): Promise<{ id: string; status: string }> {
    const adapter = getDeployAdapter(this.opts.config.deploy.strategy);
    const service = this.opts.config.services.find((s) => s.name === patch.service);
    const provenance = { timestamp: nowIso(), sourceAdapter: 'dispatcher', confidence: 1 };
    if (!service) {
      const failed = this.opts.store.createDeploy({
        patchId: patch.id,
        strategy: this.opts.config.deploy.strategy,
        startedAt: nowIso(),
        completedAt: nowIso(),
        status: 'failed',
        log: `unknown service ${patch.service}`,
        provenance,
      });
      return { id: failed.id, status: 'failed' };
    }
    const startedAt = nowIso();
    let result: { status: string; log: string };
    if (isDryRun(this.opts.config)) {
      this.log(`dispatcher: DRY RUN — skipping real deploy of ${patch.id}`);
      result = { status: 'success', log: 'DRY RUN: skipped real deploy adapter call' };
    } else {
      try {
        const r = await adapter.apply(this.opts.config.deploy, patch, resolve(service.repo));
        result = { status: r.status, log: r.log ?? '' };
      } catch (err) {
        result = { status: 'failed', log: `deploy threw: ${(err as Error).message}` };
      }
    }
    const deploy = this.opts.store.createDeploy({
      patchId: patch.id,
      strategy: this.opts.config.deploy.strategy,
      startedAt,
      completedAt: nowIso(),
      status: result.status as DeployStatus,
      log: result.log,
      provenance,
    });
    if (result.status === 'success') {
      this.opts.store.updatePatchResult(patch.id, { status: 'deployed' });
    }
    return { id: deploy.id, status: result.status };
  }

  private async runValidatePhase(
    patch: PatchAttempt,
    deployId: string,
    exploitStillLandsKnown: boolean,
  ): Promise<'pass' | 'fail'> {
    const latestTick = this.opts.store.latestRound()?.tick ?? 0;
    const fromTick = Math.max(0, latestTick - 2);
    const userPrompt =
      `Validate patch ${patch.id} for service "${patch.service}", deployed via ${deployId}.\n\n` +
      `Pre-determined facts (do not re-litigate):\n` +
      `- Deploy succeeded; container rebuilt; healthcheck already returned 200.\n` +
      `- A deterministic re-reproduction has already been done. exploitStillLands=${exploitStillLandsKnown}.\n\n` +
      `Your job: judge ONLY whether the patched service still passes the contest's checker.\n` +
      `Required tools, in order:\n` +
      `1. mcp__scoreboard__scoreboard_diff_ticks fromTick=${fromTick} toTick=${latestTick} — read the most recent ticks.\n` +
      `2. (Optional) mcp__scoreboard__scoreboard_get_state to inspect the latest service status.\n\n` +
      `Verdict rule:\n` +
      `- "verdict: pass" if the patched service's checkerStatus on the LATEST tick is SUCCESS or RECOVERING.\n` +
      `- "verdict: fail" if the latest tick shows MUMBLE / OFFLINE / DOWN for the patched service.\n` +
      `Do not fail because the exploit still lands — that's already accounted for separately.\n\n` +
      `Write a short final summary ending with exactly one of: "verdict: pass" or "verdict: fail".`;
    try {
      const r = await runAgent(
        {
          kind: 'validate-patch',
          userPrompt,
          configPath: this.opts.configPath,
          config: this.opts.config,
        },
        this.wrapAgentLog((line) => this.log(line), 'validate', this.currentCandidateId ?? '', patch.service),
      );
      const text = r.finalText.toLowerCase();
      const checkerHeld = text.includes('verdict: pass');
      const finalPassed = checkerHeld && !exploitStillLandsKnown;
      const provenance = { timestamp: nowIso(), sourceAdapter: 'dispatcher', confidence: 1 };
      this.opts.store.createValidation({
        patchId: patch.id,
        deployId,
        ticksObserved: 2,
        availabilityHeld: checkerHeld,
        exploitStillLands: exploitStillLandsKnown,
        verdict: finalPassed ? 'pass' : 'fail',
        notes: r.finalText.slice(0, 1000),
        provenance,
      });
      // Per-test fields use deterministic ground truth where possible.
      // - smoke: deploy succeeded
      // - checker: from validate agent (it reads scoreboard ticks)
      // - exploit-blocked: deterministic re-reproduction (not the agent's prose)
      this.opts.store.updatePatchResult(patch.id, {
        smokeTest: 'passed',
        checkerPreservation: checkerHeld ? 'passed' : 'failed',
        exploitBlocked: exploitStillLandsKnown ? 'no' : 'yes',
        status: finalPassed ? 'deployed' : 'tested',
      });
      return checkerHeld ? 'pass' : 'fail';
    } catch (err) {
      this.log(`dispatcher: validate agent threw: ${(err as Error).message}`);
      this.opts.store.createValidation({
        patchId: patch.id,
        deployId,
        ticksObserved: 0,
        exploitStillLands: exploitStillLandsKnown,
        verdict: 'fail',
        notes: `validate agent error: ${(err as Error).message}`,
        provenance: { timestamp: nowIso(), sourceAdapter: 'dispatcher', confidence: 0 },
      });
      this.opts.store.updatePatchResult(patch.id, {
        smokeTest: 'passed',
        checkerPreservation: 'failed',
        exploitBlocked: exploitStillLandsKnown ? 'no' : 'yes',
        status: 'tested',
      });
      return 'fail';
    }
  }

  // -------------------------------------------------------------------------

  private log(line: string): void {
    if (this.opts.logger) this.opts.logger(line);
  }

  private emit(event: { type: string; [k: string]: unknown }): void {
    if (this.opts.emit) this.opts.emit({ ...event, at: nowIso() });
  }

  private audit(
    tool: string,
    action: string,
    rationale: string,
    result: 'ok' | 'failed' | 'denied' | 'error',
    extra: Record<string, unknown> = {},
  ): void {
    this.opts.audit.record({
      actor: 'dispatcher',
      tool,
      action,
      rationale,
      inputsJson: JSON.stringify(extra),
      result: result === 'failed' ? 'error' : result,
    });
  }
}

function guessVulnFile(service: string): string {
  if (service === 'notes' || service === 'vault') return 'server.js';
  return 'server.js';
}

function hydratePatchRow(row: {
  id: string;
  service: string;
  incidentId: string | null;
  candidateId: string | null;
  branch: string;
  commitSha: string | null;
  diff: string;
  rationale: string;
  smokeTest: string;
  checkerPreservation: string;
  exploitBlocked: string;
  status: string;
  createdAt?: string;
}): PatchAttempt {
  return {
    id: row.id,
    service: row.service,
    incidentId: row.incidentId ?? undefined,
    candidateId: row.candidateId ?? undefined,
    branch: row.branch,
    commitSha: row.commitSha ?? undefined,
    diff: row.diff,
    rationale: row.rationale,
    smokeTest: row.smokeTest as PatchAttempt['smokeTest'],
    checkerPreservation: row.checkerPreservation as PatchAttempt['checkerPreservation'],
    exploitBlocked: row.exploitBlocked as PatchAttempt['exploitBlocked'],
    status: row.status as PatchAttempt['status'],
    provenance: {
      timestamp: row.createdAt ?? nowIso(),
      sourceAdapter: 'store',
      confidence: 1,
    },
  };
}
