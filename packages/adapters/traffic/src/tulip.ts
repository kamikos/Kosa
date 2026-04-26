import { makeId, nowIso, type TrafficEvent, type TrafficSourceConfig } from '@kosa/core';
import { z } from 'zod';
import { shortHash } from './hash.js';
import type { TrafficAdapter, TrafficSearchQuery } from './types.js';

// Tulip session shape (loose — Tulip has changed a bit over versions).
const TulipFlow = z.object({
  _id: z.union([z.string(), z.number()]).optional(),
  id: z.union([z.string(), z.number()]).optional(),
  src_ip: z.string(),
  dst_ip: z.string(),
  src_port: z.number().int().optional(),
  dst_port: z.number().int().optional(),
  time: z.union([z.string(), z.number()]).optional(),
  timestamp: z.union([z.string(), z.number()]).optional(),
  service: z.string().optional(),
  service_tag: z.string().optional(),
  tags: z.array(z.string()).default([]),
  flow: z
    .array(
      z.object({
        from: z.enum(['c', 's', 'client', 'server']).optional(),
        data: z.string().optional(),
        b64: z.string().optional(),
      }),
    )
    .default([]),
});

const TulipSearch = z.object({
  flows: z.array(TulipFlow).optional(),
  results: z.array(TulipFlow).optional(),
});

export const tulipAdapter: TrafficAdapter = {
  kind: 'tulip',

  async *ingest(cfg: TrafficSourceConfig, query: TrafficSearchQuery): AsyncIterable<TrafficEvent> {
    if (cfg.type !== 'tulip') return;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (cfg.token) headers['Authorization'] = `Bearer ${cfg.token}`;
    const params = new URLSearchParams();
    if (query.service) params.set('service_name', query.service);
    if (query.sinceIso) params.set('from', String(Date.parse(query.sinceIso)));
    if (query.untilIso) params.set('to', String(Date.parse(query.untilIso)));
    if (query.textMatch) params.set('flag.text', query.textMatch);
    if (query.limit) params.set('limit', String(query.limit));
    const base = cfg.url.replace(/\/$/, '');
    const url = `${base}/query?${params.toString()}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`tulip fetch failed: ${res.status}`);
    const raw = await res.json();
    const parsed = TulipSearch.safeParse(raw);
    const flows = parsed.success
      ? parsed.data.flows ?? parsed.data.results ?? []
      : Array.isArray(raw)
      ? raw.map((f) => TulipFlow.safeParse(f).data).filter((x): x is z.infer<typeof TulipFlow> => Boolean(x))
      : [];
    for (const f of flows) {
      yield flowToEvent(f, cfg.url);
    }
  },
};

function flowToEvent(f: z.infer<typeof TulipFlow>, sourceUrl: string): TrafficEvent {
  const clientPayload = f.flow
    .filter((p) => p.from === 'c' || p.from === 'client')
    .map((p) => p.data ?? (p.b64 ? Buffer.from(p.b64, 'base64').toString('utf8') : ''))
    .join('');
  const serverPayload = f.flow
    .filter((p) => p.from === 's' || p.from === 'server')
    .map((p) => p.data ?? (p.b64 ? Buffer.from(p.b64, 'base64').toString('utf8') : ''))
    .join('');
  const firstLine = clientPayload.split(/\r?\n/, 1)[0] ?? '';
  const reqLine = /^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s+(\S+)/i.exec(firstLine);
  const uaMatch = /^user-agent:\s*(.+)$/im.exec(clientPayload);
  const statusMatch = /^HTTP\/\S+\s+(\d{3})/im.exec(serverPayload);
  const ts =
    typeof f.time === 'string'
      ? f.time
      : typeof f.time === 'number'
      ? new Date(f.time).toISOString()
      : typeof f.timestamp === 'string'
      ? f.timestamp
      : typeof f.timestamp === 'number'
      ? new Date(f.timestamp).toISOString()
      : nowIso();
  return {
    id: makeId('tr'),
    service: f.service ?? f.service_tag ?? 'unknown',
    proto: reqLine ? 'http' : 'tcp',
    direction: 'in',
    srcIp: f.src_ip,
    dstIp: f.dst_ip,
    srcPort: f.src_port,
    dstPort: f.dst_port,
    method: reqLine?.[1]?.toUpperCase(),
    path: reqLine?.[2],
    userAgent: uaMatch?.[1]?.trim(),
    bodyHash: clientPayload ? shortHash(clientPayload) : undefined,
    bodyPreview: clientPayload.slice(0, 512),
    responseStatus: statusMatch ? Number(statusMatch[1]) : undefined,
    responseBodyHash: serverPayload ? shortHash(serverPayload) : undefined,
    sessionId: String(f._id ?? f.id ?? shortHash(clientPayload + serverPayload, 12)),
    classification: 'unknown',
    classifierReasons: [],
    provenance: {
      timestamp: ts,
      sourceAdapter: 'tulip',
      confidence: 0.9,
      rawArtifactRef: `${sourceUrl}#${f._id ?? f.id ?? ''}`,
    },
  };
}
