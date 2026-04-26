import { z } from 'zod';

export const Provenance = z.object({
  timestamp: z.string().datetime(),
  sourceAdapter: z.string(),
  confidence: z.number().min(0).max(1).default(1),
  rawArtifactRef: z.string().optional(),
});
export type Provenance = z.infer<typeof Provenance>;

export const ServiceState = z.object({
  name: z.string(),
  up: z.boolean(),
  availability: z.number().min(0).max(1),
  sla: z.number().min(0).max(1).optional(),
  attackPoints: z.number().default(0),
  defensePoints: z.number().default(0),
  flagsLost: z.number().int().default(0),
  flagsCaptured: z.number().int().default(0),
});
export type ServiceState = z.infer<typeof ServiceState>;

export const TeamState = z.object({
  id: z.union([z.string(), z.number()]),
  name: z.string(),
  rank: z.number().int().optional(),
  totalScore: z.number().default(0),
  services: z.record(z.string(), ServiceState),
});
export type TeamState = z.infer<typeof TeamState>;

export const RoundState = z.object({
  id: z.string(),
  tick: z.number().int(),
  startedAt: z.string().datetime(),
  endsAt: z.string().datetime().optional(),
  ownTeamId: z.union([z.string(), z.number()]),
  teams: z.array(TeamState),
  provenance: Provenance,
});
export type RoundState = z.infer<typeof RoundState>;

export const IncidentKind = z.enum([
  'availability-drop',
  'defense-points-drop',
  'rank-slip',
  'service-down',
  'checker-fail',
  'unknown',
]);
export type IncidentKind = z.infer<typeof IncidentKind>;

export const Incident = z.object({
  id: z.string(),
  kind: IncidentKind,
  service: z.string().optional(),
  fromTick: z.number().int(),
  toTick: z.number().int(),
  magnitude: z.number(),
  summary: z.string(),
  status: z.enum(['open', 'investigating', 'patched', 'resolved', 'rolled-back']).default('open'),
  relatedCandidateIds: z.array(z.string()).default([]),
  relatedPatchIds: z.array(z.string()).default([]),
  provenance: Provenance,
});
export type Incident = z.infer<typeof Incident>;

export const TrafficDirection = z.enum(['in', 'out', 'internal']);
export const TrafficClass = z.enum(['checker', 'exploit', 'unknown', 'benign']);

export const TrafficEvent = z.object({
  id: z.string(),
  service: z.string(),
  proto: z.enum(['http', 'tcp', 'udp', 'other']),
  direction: TrafficDirection,
  srcIp: z.string(),
  dstIp: z.string(),
  srcPort: z.number().int().optional(),
  dstPort: z.number().int().optional(),
  method: z.string().optional(),
  path: z.string().optional(),
  userAgent: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  bodyHash: z.string().optional(),
  bodyPreview: z.string().optional(),
  responseStatus: z.number().int().optional(),
  responseBodyHash: z.string().optional(),
  sessionId: z.string().optional(),
  tick: z.number().int().optional(),
  classification: TrafficClass.default('unknown'),
  classifierReasons: z.array(z.string()).default([]),
  provenance: Provenance,
});
export type TrafficEvent = z.infer<typeof TrafficEvent>;

export const ExploitCandidate = z.object({
  id: z.string(),
  service: z.string(),
  summary: z.string(),
  reproRequest: z.object({
    proto: z.enum(['http', 'tcp']),
    method: z.string().optional(),
    path: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    expectFlagRegex: z.string().optional(),
  }),
  sourceSessionIds: z.array(z.string()).default([]),
  reproducedAt: z.string().datetime().optional(),
  reproducedProof: z.string().optional(),
  status: z.enum(['candidate', 'reproduced', 'weaponized', 'approved', 'retired']).default('candidate'),
  confidence: z.number().min(0).max(1).default(0.5),
  provenance: Provenance,
});
export type ExploitCandidate = z.infer<typeof ExploitCandidate>;

export const PatchAttempt = z.object({
  id: z.string(),
  service: z.string(),
  incidentId: z.string().optional(),
  candidateId: z.string().optional(),
  branch: z.string(),
  commitSha: z.string().optional(),
  diff: z.string(),
  rationale: z.string(),
  smokeTest: z.enum(['passed', 'failed', 'skipped', 'pending']).default('pending'),
  checkerPreservation: z.enum(['passed', 'failed', 'skipped', 'pending']).default('pending'),
  exploitBlocked: z.enum(['yes', 'no', 'unknown', 'pending']).default('pending'),
  status: z.enum(['draft', 'tested', 'deployed', 'rolled-back', 'abandoned']).default('draft'),
  provenance: Provenance,
});
export type PatchAttempt = z.infer<typeof PatchAttempt>;

export const DeployRun = z.object({
  id: z.string(),
  patchId: z.string(),
  strategy: z.enum(['git-ci', 'ssh-docker', 'manual', 'lab-docker']),
  ciRunId: z.string().optional(),
  ciUrl: z.string().url().optional(),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().optional(),
  status: z.enum(['queued', 'running', 'success', 'failed', 'rolled-back']).default('queued'),
  log: z.string().optional(),
  provenance: Provenance,
});
export type DeployRun = z.infer<typeof DeployRun>;

export const ValidationRun = z.object({
  id: z.string(),
  patchId: z.string(),
  deployId: z.string(),
  ticksObserved: z.number().int().default(0),
  availabilityHeld: z.boolean().optional(),
  exploitStillLands: z.boolean().optional(),
  verdict: z.enum(['pending', 'pass', 'fail']).default('pending'),
  notes: z.string().optional(),
  provenance: Provenance,
});
export type ValidationRun = z.infer<typeof ValidationRun>;

export const ExploitRun = z.object({
  id: z.string(),
  candidateId: z.string(),
  targetTeamId: z.union([z.string(), z.number()]),
  targetIp: z.string(),
  service: z.string(),
  tick: z.number().int(),
  success: z.boolean(),
  capturedFlags: z.array(z.string()).default([]),
  submitResult: z
    .object({
      accepted: z.number().int(),
      rejected: z.number().int(),
      details: z.array(z.string()).default([]),
    })
    .optional(),
  durationMs: z.number().int().optional(),
  error: z.string().optional(),
  provenance: Provenance,
});
export type ExploitRun = z.infer<typeof ExploitRun>;

export const AuditEntry = z.object({
  id: z.string(),
  at: z.string().datetime(),
  actor: z.string(),
  tool: z.string(),
  action: z.string(),
  rationale: z.string().optional(),
  inputsJson: z.string(),
  outputSummary: z.string().optional(),
  approvedBy: z.string().optional(),
  result: z.enum(['ok', 'error', 'denied', 'pending']).default('ok'),
});
export type AuditEntry = z.infer<typeof AuditEntry>;
