import { type TrafficEvent, type TrafficSourceConfig } from '@kosa/core';
import { z } from 'zod';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { shortHash } from './hash.js';
import type { TrafficAdapter, TrafficSearchQuery } from './types.js';

const JsonLogLine = z.object({
  ts: z.string().optional(),
  timestamp: z.string().optional(),
  service: z.string().optional(),
  src_ip: z.string().optional(),
  dst_ip: z.string().optional(),
  method: z.string().optional(),
  path: z.string().optional(),
  status: z.number().int().optional(),
  user_agent: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional(),
  response_body: z.string().optional(),
  session_id: z.string().optional(),
});

export const jsonLogsAdapter: TrafficAdapter = {
  kind: 'json-logs',

  async *ingest(cfg: TrafficSourceConfig, query: TrafficSearchQuery): AsyncIterable<TrafficEvent> {
    if (cfg.type !== 'json-logs') return;
    const stream = createReadStream(cfg.path, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let count = 0;
    for await (const line of rl) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = JsonLogLine.safeParse(parsed);
      if (!entry.success) continue;
      const d = entry.data;
      const ts = d.ts ?? d.timestamp;
      if (query.sinceIso && ts && ts < query.sinceIso) continue;
      if (query.untilIso && ts && ts > query.untilIso) continue;
      if (query.service && d.service && d.service !== query.service) continue;
      if (query.textMatch) {
        const hay = `${d.path ?? ''} ${d.body ?? ''} ${d.response_body ?? ''}`;
        if (!hay.includes(query.textMatch)) continue;
      }
      yield {
        id: `tr_${shortHash(`${cfg.path}:${count}`)}`,
        service: d.service ?? query.service ?? 'unknown',
        proto: 'http',
        direction: 'in',
        srcIp: d.src_ip ?? '0.0.0.0',
        dstIp: d.dst_ip ?? '0.0.0.0',
        method: d.method,
        path: d.path,
        userAgent: d.user_agent,
        headers: d.headers,
        bodyHash: d.body ? shortHash(d.body) : undefined,
        bodyPreview: d.body?.slice(0, 512),
        responseStatus: d.status,
        responseBodyHash: d.response_body ? shortHash(d.response_body) : undefined,
        sessionId: d.session_id,
        classification: 'unknown',
        classifierReasons: [],
        provenance: {
          timestamp: ts ?? new Date().toISOString(),
          sourceAdapter: 'json-logs',
          confidence: 0.8,
          rawArtifactRef: `${cfg.path}#${count}`,
        },
      };
      count++;
      if (query.limit && count >= query.limit) break;
    }
  },
};
