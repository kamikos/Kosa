import { and, desc, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import { type KosaDb, schema } from './db/index.js';
import { makeId, nowIso } from './ids.js';
import type {
  ExploitCandidate,
  ExploitRun,
  Incident,
  PatchAttempt,
  RoundState,
  TrafficEvent,
  DeployRun,
  ValidationRun,
} from './models.js';

export class Store {
  constructor(public readonly db: KosaDb) {}

  // --- RoundState -----------------------------------------------------------

  insertRoundState(r: RoundState): void {
    this.db
      .insert(schema.roundStates)
      .values({
        id: r.id,
        tick: r.tick,
        startedAt: r.startedAt,
        endsAt: r.endsAt ?? null,
        ownTeamId: String(r.ownTeamId),
        teamsJson: JSON.stringify(r.teams),
        sourceAdapter: r.provenance.sourceAdapter,
        confidence: r.provenance.confidence,
        rawArtifactRef: r.provenance.rawArtifactRef ?? null,
        capturedAt: r.provenance.timestamp,
      })
      .onConflictDoNothing()
      .run();
  }

  latestRound(): RoundState | null {
    const row = this.db
      .select()
      .from(schema.roundStates)
      .orderBy(desc(schema.roundStates.capturedAt))
      .limit(1)
      .get();
    return row ? hydrateRound(row) : null;
  }

  roundByTick(tick: number): RoundState | null {
    const row = this.db
      .select()
      .from(schema.roundStates)
      .where(eq(schema.roundStates.tick, tick))
      .get();
    return row ? hydrateRound(row) : null;
  }

  // --- Incident -------------------------------------------------------------

  createIncident(i: Omit<Incident, 'id'> & { id?: string }): Incident {
    const id = i.id ?? makeId('inc');
    const now = nowIso();
    this.db
      .insert(schema.incidents)
      .values({
        id,
        kind: i.kind,
        service: i.service ?? null,
        fromTick: i.fromTick,
        toTick: i.toTick,
        magnitude: i.magnitude,
        summary: i.summary,
        status: i.status ?? 'open',
        relatedCandidateIdsJson: JSON.stringify(i.relatedCandidateIds ?? []),
        relatedPatchIdsJson: JSON.stringify(i.relatedPatchIds ?? []),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return { ...i, id } as Incident;
  }

  upsertOpenIncident(i: Omit<Incident, 'id'> & { id?: string }): { incident: Incident; created: boolean } {
    const existing = this.db
      .select()
      .from(schema.incidents)
      .where(
        and(
          eq(schema.incidents.status, 'open'),
          eq(schema.incidents.kind, i.kind),
          i.service ? eq(schema.incidents.service, i.service) : isNull(schema.incidents.service),
        ),
      )
      .orderBy(desc(schema.incidents.updatedAt))
      .limit(1)
      .get();

    if (!existing) return { incident: this.createIncident(i), created: true };

    const current = hydrateIncident(existing);
    const magnitude =
      i.kind === 'defense-points-drop' ? current.magnitude + i.magnitude : Math.max(current.magnitude, i.magnitude);
    const toTick = Math.max(current.toTick, i.toTick);
    const fromTick = Math.min(current.fromTick, i.fromTick);
    const relatedCandidateIds = unique([...(current.relatedCandidateIds ?? []), ...(i.relatedCandidateIds ?? [])]);
    const relatedPatchIds = unique([...(current.relatedPatchIds ?? []), ...(i.relatedPatchIds ?? [])]);
    const summary = mergeIncidentSummary(current, i, magnitude, toTick);

    this.db
      .update(schema.incidents)
      .set({
        fromTick,
        toTick,
        magnitude,
        summary,
        relatedCandidateIdsJson: JSON.stringify(relatedCandidateIds),
        relatedPatchIdsJson: JSON.stringify(relatedPatchIds),
        updatedAt: nowIso(),
      })
      .where(eq(schema.incidents.id, existing.id))
      .run();

    return { incident: this.getIncident(existing.id)!, created: false };
  }

  getIncident(id: string): Incident | null {
    const row = this.db
      .select()
      .from(schema.incidents)
      .where(eq(schema.incidents.id, id))
      .get();
    return row ? hydrateIncident(row) : null;
  }

  openIncidents(): Incident[] {
    const rows = this.db
      .select()
      .from(schema.incidents)
      .where(eq(schema.incidents.status, 'open'))
      .orderBy(desc(schema.incidents.updatedAt))
      .all();
    return rows.map(hydrateIncident);
  }

  linkCandidateToOpenIncident(candidate: Pick<ExploitCandidate, 'id' | 'service'>): Incident | null {
    const row = this.db
      .select()
      .from(schema.incidents)
      .where(and(eq(schema.incidents.status, 'open'), eq(schema.incidents.service, candidate.service)))
      .orderBy(desc(schema.incidents.updatedAt))
      .limit(1)
      .get();
    if (!row) return null;
    const incident = hydrateIncident(row);
    if (incident.relatedCandidateIds.includes(candidate.id)) return incident;
    const relatedCandidateIds = unique([...incident.relatedCandidateIds, candidate.id]);
    this.db
      .update(schema.incidents)
      .set({ relatedCandidateIdsJson: JSON.stringify(relatedCandidateIds), updatedAt: nowIso() })
      .where(eq(schema.incidents.id, row.id))
      .run();
    return this.getIncident(row.id);
  }

  linkPatchToIncident(patch: Pick<PatchAttempt, 'id' | 'incidentId'>): Incident | null {
    if (!patch.incidentId) return null;
    const row = this.db
      .select()
      .from(schema.incidents)
      .where(eq(schema.incidents.id, patch.incidentId))
      .get();
    if (!row) return null;
    const incident = hydrateIncident(row);
    if (incident.relatedPatchIds.includes(patch.id)) return incident;
    const relatedPatchIds = unique([...incident.relatedPatchIds, patch.id]);
    this.db
      .update(schema.incidents)
      .set({ relatedPatchIdsJson: JSON.stringify(relatedPatchIds), updatedAt: nowIso() })
      .where(eq(schema.incidents.id, row.id))
      .run();
    return this.getIncident(row.id);
  }

  approveCandidate(id: string): void {
    this.db
      .update(schema.exploitCandidates)
      .set({ status: 'approved', updatedAt: nowIso() })
      .where(eq(schema.exploitCandidates.id, id))
      .run();
  }

  // --- Traffic --------------------------------------------------------------

  insertTraffic(e: TrafficEvent): void {
    this.db
      .insert(schema.trafficEvents)
      .values({
        id: e.id,
        service: e.service,
        proto: e.proto,
        direction: e.direction,
        srcIp: e.srcIp,
        dstIp: e.dstIp,
        srcPort: e.srcPort ?? null,
        dstPort: e.dstPort ?? null,
        method: e.method ?? null,
        path: e.path ?? null,
        userAgent: e.userAgent ?? null,
        headersJson: e.headers ? JSON.stringify(e.headers) : null,
        bodyHash: e.bodyHash ?? null,
        bodyPreview: e.bodyPreview ?? null,
        responseStatus: e.responseStatus ?? null,
        responseBodyHash: e.responseBodyHash ?? null,
        sessionId: e.sessionId ?? null,
        tick: e.tick ?? null,
        classification: e.classification,
        classifierReasonsJson: JSON.stringify(e.classifierReasons),
        sourceAdapter: e.provenance.sourceAdapter,
        confidence: e.provenance.confidence,
        rawArtifactRef: e.provenance.rawArtifactRef ?? null,
        capturedAt: e.provenance.timestamp,
      })
      .onConflictDoUpdate({
        target: schema.trafficEvents.id,
        set: {
          classification: e.classification,
          classifierReasonsJson: JSON.stringify(e.classifierReasons),
        },
      })
      .run();
  }

  trafficForService(service: string, fromTick?: number, toTick?: number): TrafficEvent[] {
    const filters = [eq(schema.trafficEvents.service, service)];
    if (fromTick !== undefined) filters.push(gte(schema.trafficEvents.tick, fromTick));
    if (toTick !== undefined) filters.push(lte(schema.trafficEvents.tick, toTick));
    const rows = this.db
      .select()
      .from(schema.trafficEvents)
      .where(and(...filters))
      .all();
    return rows.map(hydrateTraffic);
  }

  recentTraffic(limit = 80): TrafficEvent[] {
    const rows = this.db
      .select()
      .from(schema.trafficEvents)
      .orderBy(desc(schema.trafficEvents.capturedAt))
      .limit(Math.max(1, Math.min(2000, limit)))
      .all();
    return rows.map(hydrateTraffic);
  }

  trafficBySessionIds(ids: string[], limit = 500): TrafficEvent[] {
    if (!ids.length) return [];
    const rows = this.db
      .select()
      .from(schema.trafficEvents)
      .where(inArray(schema.trafficEvents.sessionId, ids))
      .orderBy(desc(schema.trafficEvents.capturedAt))
      .limit(Math.max(1, Math.min(2000, limit)))
      .all();
    return rows.map(hydrateTraffic);
  }

  // --- Exploit --------------------------------------------------------------

  createCandidate(c: Omit<ExploitCandidate, 'id'> & { id?: string }): ExploitCandidate {
    const id = c.id ?? makeId('cand');
    const now = nowIso();
    this.db
      .insert(schema.exploitCandidates)
      .values({
        id,
        service: c.service,
        summary: c.summary,
        reproRequestJson: JSON.stringify(c.reproRequest),
        sourceSessionIdsJson: JSON.stringify(c.sourceSessionIds ?? []),
        reproducedAt: c.reproducedAt ?? null,
        reproducedProof: c.reproducedProof ?? null,
        status: c.status ?? 'candidate',
        confidence: c.confidence ?? 0.5,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return { ...c, id } as ExploitCandidate;
  }

  listCandidates(): ExploitCandidate[] {
    return this.db
      .select()
      .from(schema.exploitCandidates)
      .all()
      .map(hydrateCandidate);
  }

  listPatches(limit = 50): Array<typeof schema.patchAttempts.$inferSelect> {
    return this.db
      .select()
      .from(schema.patchAttempts)
      .orderBy(desc(schema.patchAttempts.createdAt))
      .limit(limit)
      .all();
  }

  getPatch(id: string): typeof schema.patchAttempts.$inferSelect | null {
    return (
      this.db
        .select()
        .from(schema.patchAttempts)
        .where(eq(schema.patchAttempts.id, id))
        .get() ?? null
    );
  }

  listDeploys(limit = 50): Array<typeof schema.deployRuns.$inferSelect> {
    return this.db
      .select()
      .from(schema.deployRuns)
      .orderBy(desc(schema.deployRuns.startedAt))
      .limit(limit)
      .all();
  }

  getCandidate(id: string): ExploitCandidate | null {
    const row = this.db
      .select()
      .from(schema.exploitCandidates)
      .where(eq(schema.exploitCandidates.id, id))
      .get();
    return row ? hydrateCandidate(row) : null;
  }

  // --- Patch / Deploy / Validation ------------------------------------------

  createPatch(p: Omit<PatchAttempt, 'id'> & { id?: string }): PatchAttempt {
    const id = p.id ?? makeId('patch');
    const now = nowIso();
    this.db
      .insert(schema.patchAttempts)
      .values({
        id,
        service: p.service,
        incidentId: p.incidentId ?? null,
        candidateId: p.candidateId ?? null,
        branch: p.branch,
        commitSha: p.commitSha ?? null,
        diff: p.diff,
        rationale: p.rationale,
        smokeTest: p.smokeTest ?? 'pending',
        checkerPreservation: p.checkerPreservation ?? 'pending',
        exploitBlocked: p.exploitBlocked ?? 'pending',
        status: p.status ?? 'draft',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return { ...p, id } as PatchAttempt;
  }

  updatePatchResult(
    id: string,
    p: Partial<Pick<PatchAttempt, 'smokeTest' | 'checkerPreservation' | 'exploitBlocked' | 'status'>>,
  ): PatchAttempt | null {
    this.db
      .update(schema.patchAttempts)
      .set({
        ...(p.smokeTest ? { smokeTest: p.smokeTest } : {}),
        ...(p.checkerPreservation ? { checkerPreservation: p.checkerPreservation } : {}),
        ...(p.exploitBlocked ? { exploitBlocked: p.exploitBlocked } : {}),
        ...(p.status ? { status: p.status } : {}),
        updatedAt: nowIso(),
      })
      .where(eq(schema.patchAttempts.id, id))
      .run();
    const row = this.getPatch(id);
    return row ? hydratePatch(row) : null;
  }

  createDeploy(d: Omit<DeployRun, 'id'> & { id?: string }): DeployRun {
    const id = d.id ?? makeId('deploy');
    this.db
      .insert(schema.deployRuns)
      .values({
        id,
        patchId: d.patchId,
        strategy: d.strategy,
        ciRunId: d.ciRunId ?? null,
        ciUrl: d.ciUrl ?? null,
        startedAt: d.startedAt,
        completedAt: d.completedAt ?? null,
        status: d.status ?? 'queued',
        log: d.log ?? null,
      })
      .run();
    return { ...d, id } as DeployRun;
  }

  createValidation(v: Omit<ValidationRun, 'id'> & { id?: string }): ValidationRun {
    const id = v.id ?? makeId('val');
    this.db
      .insert(schema.validationRuns)
      .values({
        id,
        patchId: v.patchId,
        deployId: v.deployId,
        ticksObserved: v.ticksObserved ?? 0,
        availabilityHeld: v.availabilityHeld === undefined ? null : v.availabilityHeld ? 1 : 0,
        exploitStillLands:
          v.exploitStillLands === undefined ? null : v.exploitStillLands ? 1 : 0,
        verdict: v.verdict ?? 'pending',
        notes: v.notes ?? null,
        startedAt: nowIso(),
      })
      .run();
    return { ...v, id } as ValidationRun;
  }

  // --- Exploit runs ---------------------------------------------------------

  recordExploitRun(r: Omit<ExploitRun, 'id'> & { id?: string }): ExploitRun {
    const id = r.id ?? makeId('run');
    this.db
      .insert(schema.exploitRuns)
      .values({
        id,
        candidateId: r.candidateId,
        targetTeamId: String(r.targetTeamId),
        targetIp: r.targetIp,
        service: r.service,
        tick: r.tick,
        success: r.success ? 1 : 0,
        capturedFlagsJson: JSON.stringify(r.capturedFlags ?? []),
        submitResultJson: r.submitResult ? JSON.stringify(r.submitResult) : null,
        durationMs: r.durationMs ?? null,
        error: r.error ?? null,
        executedAt: nowIso(),
      })
      .run();
    return { ...r, id } as ExploitRun;
  }

  clearRuntimeState(): void {
    for (const table of [
      schema.auditEntries,
      schema.exploitRuns,
      schema.validationRuns,
      schema.deployRuns,
      schema.patchAttempts,
      schema.exploitCandidates,
      schema.trafficEvents,
      schema.incidents,
      schema.roundStates,
    ]) {
      this.db.delete(table).run();
    }
  }
}

// --- hydration --------------------------------------------------------------

type RoundRow = typeof schema.roundStates.$inferSelect;
type IncidentRow = typeof schema.incidents.$inferSelect;
type TrafficRow = typeof schema.trafficEvents.$inferSelect;
type CandidateRow = typeof schema.exploitCandidates.$inferSelect;
type PatchRow = typeof schema.patchAttempts.$inferSelect;

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function mergeIncidentSummary(
  current: Incident,
  incoming: Omit<Incident, 'id'>,
  magnitude: number,
  toTick: number,
): string {
  if (current.kind === 'defense-points-drop') {
    const service = incoming.service ?? current.service ?? 'service';
    return `${service}: ongoing flag loss, total magnitude ${magnitude.toFixed(2)} through tick ${toTick}`;
  }
  return incoming.summary || current.summary;
}

function hydrateRound(row: RoundRow): RoundState {
  return {
    id: row.id,
    tick: row.tick,
    startedAt: row.startedAt,
    endsAt: row.endsAt ?? undefined,
    ownTeamId: row.ownTeamId,
    teams: JSON.parse(row.teamsJson),
    provenance: {
      timestamp: row.capturedAt,
      sourceAdapter: row.sourceAdapter,
      confidence: row.confidence,
      rawArtifactRef: row.rawArtifactRef ?? undefined,
    },
  };
}

function hydrateIncident(row: IncidentRow): Incident {
  return {
    id: row.id,
    kind: row.kind as Incident['kind'],
    service: row.service ?? undefined,
    fromTick: row.fromTick,
    toTick: row.toTick,
    magnitude: row.magnitude,
    summary: row.summary,
    status: row.status as Incident['status'],
    relatedCandidateIds: JSON.parse(row.relatedCandidateIdsJson),
    relatedPatchIds: JSON.parse(row.relatedPatchIdsJson),
    provenance: {
      timestamp: row.createdAt,
      sourceAdapter: 'store',
      confidence: 1,
    },
  };
}

function hydrateTraffic(row: TrafficRow): TrafficEvent {
  return {
    id: row.id,
    service: row.service,
    proto: row.proto as TrafficEvent['proto'],
    direction: row.direction as TrafficEvent['direction'],
    srcIp: row.srcIp,
    dstIp: row.dstIp,
    srcPort: row.srcPort ?? undefined,
    dstPort: row.dstPort ?? undefined,
    method: row.method ?? undefined,
    path: row.path ?? undefined,
    userAgent: row.userAgent ?? undefined,
    headers: row.headersJson ? JSON.parse(row.headersJson) : undefined,
    bodyHash: row.bodyHash ?? undefined,
    bodyPreview: row.bodyPreview ?? undefined,
    responseStatus: row.responseStatus ?? undefined,
    responseBodyHash: row.responseBodyHash ?? undefined,
    sessionId: row.sessionId ?? undefined,
    tick: row.tick ?? undefined,
    classification: row.classification as TrafficEvent['classification'],
    classifierReasons: JSON.parse(row.classifierReasonsJson),
    provenance: {
      timestamp: row.capturedAt,
      sourceAdapter: row.sourceAdapter,
      confidence: row.confidence,
      rawArtifactRef: row.rawArtifactRef ?? undefined,
    },
  };
}

function hydrateCandidate(row: CandidateRow): ExploitCandidate {
  return {
    id: row.id,
    service: row.service,
    summary: row.summary,
    reproRequest: JSON.parse(row.reproRequestJson),
    sourceSessionIds: JSON.parse(row.sourceSessionIdsJson),
    reproducedAt: row.reproducedAt ?? undefined,
    reproducedProof: row.reproducedProof ?? undefined,
    status: row.status as ExploitCandidate['status'],
    confidence: row.confidence,
    provenance: {
      timestamp: row.createdAt,
      sourceAdapter: 'store',
      confidence: row.confidence,
    },
  };
}

function hydratePatch(row: PatchRow): PatchAttempt {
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
      timestamp: row.createdAt,
      sourceAdapter: 'store',
      confidence: 1,
    },
  };
}
