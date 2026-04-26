import { nowIso, type ExploitCandidate, type TrafficEvent } from '@kosa/core';

export type ExploitCandidateDraft = Omit<ExploitCandidate, 'id'>;

function eventMethod(event: TrafficEvent): string {
  return event.method ?? 'GET';
}

function eventPath(event: TrafficEvent): string | undefined {
  return event.path || undefined;
}

export function candidateKey(service: string, method: string | undefined, path: string | undefined): string {
  return `${service}:${method ?? 'GET'}:${path ?? '/'}`;
}

export function candidateMatchesTraffic(candidate: ExploitCandidate, event: TrafficEvent): boolean {
  return (
    candidateKey(candidate.service, candidate.reproRequest.method, candidate.reproRequest.path) ===
    candidateKey(event.service, eventMethod(event), eventPath(event))
  );
}

export function candidateFromExploitTraffic(event: TrafficEvent): ExploitCandidateDraft | null {
  if (event.classification !== 'exploit') return null;
  if (event.proto !== 'http') return null;
  const path = eventPath(event);
  if (!path) return null;

  const headers: Record<string, string> = {};
  if (event.userAgent) headers['user-agent'] = event.userAgent;

  const method = eventMethod(event);
  const source = event.sessionId ?? event.id;
  const reason = event.classifierReasons[0] ?? 'traffic differs from checker fingerprint';

  return {
    service: event.service,
    summary: `Suspicious ${method} ${path} observed on ${event.service} (${reason})`,
    reproRequest: {
      proto: 'http',
      method,
      path,
      headers: Object.keys(headers).length ? headers : undefined,
      body: event.bodyPreview,
      expectFlagRegex: 'FLG[A-Z0-9]{16}',
    },
    sourceSessionIds: [source],
    status: 'candidate',
    confidence: Math.max(0.55, Math.min(0.95, event.provenance.confidence)),
    provenance: {
      timestamp: nowIso(),
      sourceAdapter: 'traffic-classifier',
      confidence: Math.max(0.55, Math.min(0.95, event.provenance.confidence)),
      rawArtifactRef: event.provenance.rawArtifactRef,
    },
  };
}
