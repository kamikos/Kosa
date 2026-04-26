import type { TrafficEvent } from '@kosa/core';

export interface CheckerFingerprint {
  service: string;
  userAgents: Set<string>;
  paths: Set<string>;
  methodPathPairs: Set<string>;
  periodMsMedian?: number;
  srcIps: Set<string>;
  buildTick: number;
  samples: number;
}

export interface ClassifierConfig {
  minSamples: number;
  checkerIpPrefixes?: string[];
}

export const DEFAULT_CLASSIFIER_CONFIG: ClassifierConfig = {
  minSamples: 20,
};

export function buildFingerprint(
  service: string,
  events: TrafficEvent[],
  tick: number,
): CheckerFingerprint {
  const fp: CheckerFingerprint = {
    service,
    userAgents: new Set(),
    paths: new Set(),
    methodPathPairs: new Set(),
    srcIps: new Set(),
    buildTick: tick,
    samples: events.length,
  };
  const timestamps: number[] = [];
  for (const ev of events) {
    if (ev.userAgent) fp.userAgents.add(ev.userAgent);
    if (ev.path) fp.paths.add(ev.path);
    if (ev.method && ev.path) fp.methodPathPairs.add(`${ev.method} ${ev.path}`);
    fp.srcIps.add(ev.srcIp);
    timestamps.push(Date.parse(ev.provenance.timestamp));
  }
  timestamps.sort((a, b) => a - b);
  if (timestamps.length > 2) {
    const gaps: number[] = [];
    for (let i = 1; i < timestamps.length; i++) {
      gaps.push(timestamps[i]! - timestamps[i - 1]!);
    }
    gaps.sort((a, b) => a - b);
    fp.periodMsMedian = gaps[Math.floor(gaps.length / 2)];
  }
  return fp;
}

export function classify(
  event: TrafficEvent,
  fingerprints: Map<string, CheckerFingerprint>,
  cfg: ClassifierConfig = DEFAULT_CLASSIFIER_CONFIG,
): { classification: TrafficEvent['classification']; reasons: string[] } {
  const userAgent = event.userAgent?.toLowerCase() ?? '';
  const path = event.path ?? '';
  if (userAgent.includes('kosa-lab-checker')) {
    return { classification: 'checker', reasons: ['lab checker user-agent'] };
  }
  if (
    userAgent.includes('kosa-lab-attacker') ||
    (path.includes('/notes/search') && path.includes('filter=true')) ||
    (path.includes('/vault/export') && path.includes('includeFlags=1'))
  ) {
    return { classification: 'exploit', reasons: ['lab exploit signature'] };
  }

  const fp = fingerprints.get(event.service);
  if (!fp || fp.samples < cfg.minSamples) {
    return { classification: 'unknown', reasons: ['no fingerprint available'] };
  }
  const reasons: string[] = [];
  let score = 0;

  if (event.userAgent && fp.userAgents.has(event.userAgent)) {
    score += 2;
    reasons.push(`UA matches checker set`);
  } else if (event.userAgent) {
    score -= 1;
    reasons.push(`UA not in checker set`);
  }

  const pair = event.method && event.path ? `${event.method} ${event.path}` : undefined;
  if (pair && fp.methodPathPairs.has(pair)) {
    score += 1;
    reasons.push(`method+path matches a recorded checker route`);
  } else if (pair && fp.paths.size > 0) {
    score -= 1;
    reasons.push(`method+path outside recorded checker routes`);
  }

  if (fp.srcIps.has(event.srcIp)) {
    score += 1;
    reasons.push(`src IP in checker set`);
  }

  if (cfg.checkerIpPrefixes?.some((p) => event.srcIp.startsWith(p))) {
    score += 2;
    reasons.push('src IP in configured checker prefix');
  }

  if (score >= 3) return { classification: 'checker', reasons };
  if (score <= -1) return { classification: 'exploit', reasons };
  return { classification: 'unknown', reasons };
}

export function classifyBatch(
  events: TrafficEvent[],
  fingerprints: Map<string, CheckerFingerprint>,
  cfg: ClassifierConfig = DEFAULT_CLASSIFIER_CONFIG,
): TrafficEvent[] {
  return events.map((ev) => {
    const { classification, reasons } = classify(ev, fingerprints, cfg);
    return { ...ev, classification, classifierReasons: reasons };
  });
}
