import { describe, expect, it } from 'vitest';
import { buildFingerprint, classify } from './classify.js';
import { candidateFromExploitTraffic, candidateMatchesTraffic } from './candidate.js';
import type { TrafficEvent } from '@kosa/core';

function ev(partial: Partial<TrafficEvent>): TrafficEvent {
  return {
    id: 'x',
    service: 'notes',
    proto: 'http',
    direction: 'in',
    srcIp: '10.60.7.1',
    dstIp: '10.60.7.2',
    method: 'GET',
    path: '/health',
    userAgent: 'checker-bot/1.0',
    classification: 'unknown',
    classifierReasons: [],
    provenance: { timestamp: new Date().toISOString(), sourceAdapter: 'test', confidence: 1 },
    ...partial,
  };
}

describe('classify', () => {
  it('flags checker traffic when UA + path match and ip in set', () => {
    const samples: TrafficEvent[] = [];
    for (let i = 0; i < 25; i++) samples.push(ev({}));
    const fp = buildFingerprint('notes', samples, 0);
    const out = classify(ev({ srcIp: '10.60.7.1', userAgent: 'checker-bot/1.0', path: '/health' }), new Map([['notes', fp]]), { minSamples: 20 });
    expect(out.classification).toBe('checker');
  });

  it('flags exploit-like traffic when UA is novel and path is unknown', () => {
    const samples: TrafficEvent[] = [];
    for (let i = 0; i < 25; i++) samples.push(ev({}));
    const fp = buildFingerprint('notes', samples, 0);
    const out = classify(
      ev({ srcIp: '10.61.9.9', userAgent: 'sqlmap/1.7', method: 'POST', path: '/admin' }),
      new Map([['notes', fp]]),
      { minSamples: 20 },
    );
    expect(out.classification).toBe('exploit');
  });

  it('returns unknown when fingerprint has too few samples', () => {
    const fp = buildFingerprint('notes', [ev({})], 0);
    const out = classify(ev({}), new Map([['notes', fp]]), { minSamples: 20 });
    expect(out.classification).toBe('unknown');
  });

  it('derives a reproducible candidate from exploit traffic', () => {
    const traffic = ev({
      id: 'tr_attack',
      classification: 'exploit',
      classifierReasons: ['lab exploit signature'],
      path: '/notes/search?filter=true',
      userAgent: 'kosa-lab-attacker/1.0',
    });

    const candidate = candidateFromExploitTraffic(traffic);

    expect(candidate?.service).toBe('notes');
    expect(candidate?.reproRequest.path).toBe('/notes/search?filter=true');
    expect(candidate?.reproRequest.expectFlagRegex).toBe('FLG[A-Z0-9]{16}');
    expect(candidateMatchesTraffic({ ...candidate!, id: 'cand_x' }, traffic)).toBe(true);
  });
});
