import { z } from 'zod';
import { Store } from '@kosa/core';
import {
  buildFingerprint,
  classifyBatch,
  getTrafficAdapter,
  sanitizeForLlm,
  type CheckerFingerprint,
} from '@kosa/adapter-traffic';
import { McpServer, loadKosaContext, runStdio, textResult, errorResult } from './server-helpers.js';

// Every attacker-controlled string that appears in a tool response MUST be
// routed through `sanitizeForLlm` before it leaves this server. The LLM calling
// these tools treats tool results as ~trusted context; unsanitized paths /
// user-agents / body previews are a prompt-injection vector.
// See: packages/adapters/traffic/src/sanitize.ts

export function createTrafficServer(): McpServer {
  const ctx = loadKosaContext();
  const store = new Store(ctx.db);
  const fingerprints = new Map<string, CheckerFingerprint>();
  const server = new McpServer({ name: 'kosa-traffic', version: '0.1.0' });

  server.tool(
    'traffic.ingest',
    'Pull traffic from configured sources and store normalized events.',
    {
      service: z.string().optional(),
      sinceIso: z.string().datetime().optional(),
      untilIso: z.string().datetime().optional(),
      textMatch: z.string().optional(),
      limit: z.number().int().positive().optional(),
    },
    async (args) => {
      let count = 0;
      const bySource: Record<string, number> = {};
      try {
        for (const src of ctx.config.trafficSources) {
          const adapter = getTrafficAdapter(src.type);
          bySource[src.type] = 0;
          for await (const ev of adapter.ingest(src, args)) {
            store.insertTraffic(ev);
            count++;
            bySource[src.type]!++;
            if (args.limit && count >= args.limit) break;
          }
          if (args.limit && count >= args.limit) break;
        }
        return textResult({ ingested: count, bySource });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'traffic.search',
    'Search stored traffic events for a service and tick range.',
    {
      service: z.string(),
      fromTick: z.number().int().optional(),
      toTick: z.number().int().optional(),
      onlyClass: z.enum(['checker', 'exploit', 'unknown', 'benign']).optional(),
      limit: z.number().int().positive().default(50),
    },
    async ({ service, fromTick, toTick, onlyClass, limit }) => {
      let events = store.trafficForService(service, fromTick, toTick);
      if (onlyClass) events = events.filter((e) => e.classification === onlyClass);
      const trimmed = events.slice(0, limit);
      return textResult(
        trimmed.map((e) => ({
          id: e.id,
          tick: e.tick,
          srcIp: e.srcIp, // structured, parsed earlier — no sanitize
          method: sanitizeForLlm(e.method, { maxLen: 16, fence: false }),
          path: sanitizeForLlm(e.path, { maxLen: 256 }),
          userAgent: sanitizeForLlm(e.userAgent, { maxLen: 128 }),
          bodyPreview: sanitizeForLlm(e.bodyPreview, { maxLen: 256 }),
          status: e.responseStatus,
          classification: e.classification,
          sessionId: e.sessionId,
          artifact: e.provenance.rawArtifactRef,
        })),
      );
    },
  );

  server.tool(
    'traffic.build_fingerprint',
    'Build a checker-traffic fingerprint for a service from stored events.',
    {
      service: z.string(),
      fromTick: z.number().int().optional(),
      toTick: z.number().int().optional(),
    },
    async ({ service, fromTick, toTick }) => {
      const events = store.trafficForService(service, fromTick, toTick);
      const fp = buildFingerprint(service, events, toTick ?? 0);
      fingerprints.set(service, fp);
      return textResult({
        service,
        samples: fp.samples,
        uniqueUserAgents: [...fp.userAgents].map((u) => sanitizeForLlm(u, { maxLen: 128 })),
        uniquePaths: [...fp.paths]
          .slice(0, 20)
          .map((p) => sanitizeForLlm(p, { maxLen: 200 })),
        periodMsMedian: fp.periodMsMedian,
        srcIpCount: fp.srcIps.size,
      });
    },
  );

  server.tool(
    'traffic.classify_pending',
    'Classify unclassified events using the current fingerprints.',
    { service: z.string() },
    async ({ service }) => {
      const events = store.trafficForService(service).filter((e) => e.classification === 'unknown');
      const classified = classifyBatch(events, fingerprints);
      let changed = 0;
      for (const e of classified) {
        if (e.classification !== 'unknown') {
          store.insertTraffic(e);
          changed++;
        }
      }
      return textResult({ total: events.length, changed });
    },
  );

  return server;
}

export async function main(): Promise<void> {
  await runStdio(createTrafficServer());
}
