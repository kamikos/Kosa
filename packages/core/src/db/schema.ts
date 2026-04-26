import { sqliteTable, text, integer, real } from 'drizzle-orm/sqlite-core';

export const roundStates = sqliteTable('round_states', {
  id: text('id').primaryKey(),
  tick: integer('tick').notNull(),
  startedAt: text('started_at').notNull(),
  endsAt: text('ends_at'),
  ownTeamId: text('own_team_id').notNull(),
  teamsJson: text('teams_json').notNull(),
  sourceAdapter: text('source_adapter').notNull(),
  confidence: real('confidence').notNull().default(1),
  rawArtifactRef: text('raw_artifact_ref'),
  capturedAt: text('captured_at').notNull(),
});

export const incidents = sqliteTable('incidents', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  service: text('service'),
  fromTick: integer('from_tick').notNull(),
  toTick: integer('to_tick').notNull(),
  magnitude: real('magnitude').notNull(),
  summary: text('summary').notNull(),
  status: text('status').notNull().default('open'),
  relatedCandidateIdsJson: text('related_candidate_ids_json').notNull().default('[]'),
  relatedPatchIdsJson: text('related_patch_ids_json').notNull().default('[]'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const trafficEvents = sqliteTable('traffic_events', {
  id: text('id').primaryKey(),
  service: text('service').notNull(),
  proto: text('proto').notNull(),
  direction: text('direction').notNull(),
  srcIp: text('src_ip').notNull(),
  dstIp: text('dst_ip').notNull(),
  srcPort: integer('src_port'),
  dstPort: integer('dst_port'),
  method: text('method'),
  path: text('path'),
  userAgent: text('user_agent'),
  headersJson: text('headers_json'),
  bodyHash: text('body_hash'),
  bodyPreview: text('body_preview'),
  responseStatus: integer('response_status'),
  responseBodyHash: text('response_body_hash'),
  sessionId: text('session_id'),
  tick: integer('tick'),
  classification: text('classification').notNull().default('unknown'),
  classifierReasonsJson: text('classifier_reasons_json').notNull().default('[]'),
  sourceAdapter: text('source_adapter').notNull(),
  confidence: real('confidence').notNull().default(1),
  rawArtifactRef: text('raw_artifact_ref'),
  capturedAt: text('captured_at').notNull(),
});

export const exploitCandidates = sqliteTable('exploit_candidates', {
  id: text('id').primaryKey(),
  service: text('service').notNull(),
  summary: text('summary').notNull(),
  reproRequestJson: text('repro_request_json').notNull(),
  sourceSessionIdsJson: text('source_session_ids_json').notNull().default('[]'),
  reproducedAt: text('reproduced_at'),
  reproducedProof: text('reproduced_proof'),
  status: text('status').notNull().default('candidate'),
  confidence: real('confidence').notNull().default(0.5),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const patchAttempts = sqliteTable('patch_attempts', {
  id: text('id').primaryKey(),
  service: text('service').notNull(),
  incidentId: text('incident_id'),
  candidateId: text('candidate_id'),
  branch: text('branch').notNull(),
  commitSha: text('commit_sha'),
  diff: text('diff').notNull(),
  rationale: text('rationale').notNull(),
  smokeTest: text('smoke_test').notNull().default('pending'),
  checkerPreservation: text('checker_preservation').notNull().default('pending'),
  exploitBlocked: text('exploit_blocked').notNull().default('pending'),
  status: text('status').notNull().default('draft'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const deployRuns = sqliteTable('deploy_runs', {
  id: text('id').primaryKey(),
  patchId: text('patch_id').notNull(),
  strategy: text('strategy').notNull(),
  ciRunId: text('ci_run_id'),
  ciUrl: text('ci_url'),
  startedAt: text('started_at').notNull(),
  completedAt: text('completed_at'),
  status: text('status').notNull().default('queued'),
  log: text('log'),
});

export const validationRuns = sqliteTable('validation_runs', {
  id: text('id').primaryKey(),
  patchId: text('patch_id').notNull(),
  deployId: text('deploy_id').notNull(),
  ticksObserved: integer('ticks_observed').notNull().default(0),
  availabilityHeld: integer('availability_held'),
  exploitStillLands: integer('exploit_still_lands'),
  verdict: text('verdict').notNull().default('pending'),
  notes: text('notes'),
  startedAt: text('started_at').notNull(),
});

export const exploitRuns = sqliteTable('exploit_runs', {
  id: text('id').primaryKey(),
  candidateId: text('candidate_id').notNull(),
  targetTeamId: text('target_team_id').notNull(),
  targetIp: text('target_ip').notNull(),
  service: text('service').notNull(),
  tick: integer('tick').notNull(),
  success: integer('success').notNull(),
  capturedFlagsJson: text('captured_flags_json').notNull().default('[]'),
  submitResultJson: text('submit_result_json'),
  durationMs: integer('duration_ms'),
  error: text('error'),
  executedAt: text('executed_at').notNull(),
});

export const auditEntries = sqliteTable('audit_entries', {
  id: text('id').primaryKey(),
  at: text('at').notNull(),
  actor: text('actor').notNull(),
  tool: text('tool').notNull(),
  action: text('action').notNull(),
  rationale: text('rationale'),
  inputsJson: text('inputs_json').notNull(),
  outputSummary: text('output_summary'),
  approvedBy: text('approved_by'),
  result: text('result').notNull().default('ok'),
});
