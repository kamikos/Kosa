import { makeId, nowIso, type TrafficEvent, type TrafficSourceConfig } from '@kosa/core';
import { readdirSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { shortHash } from './hash.js';
import type { TrafficAdapter, TrafficSearchQuery } from './types.js';

// Runs tshark to extract HTTP requests from pcap files in a directory.
// Falls through silently if tshark is not on PATH — the adapter is only useful where it is.
export const pcapAdapter: TrafficAdapter = {
  kind: 'pcap-dir',

  async *ingest(cfg: TrafficSourceConfig, query: TrafficSearchQuery): AsyncIterable<TrafficEvent> {
    if (cfg.type !== 'pcap-dir') return;
    let entries: string[];
    try {
      entries = readdirSync(cfg.path)
        .filter((f) => f.endsWith('.pcap') || f.endsWith('.pcapng'))
        .map((f) => join(cfg.path, f))
        .filter((p) => {
          if (!query.sinceIso) return true;
          const mtime = statSync(p).mtime.toISOString();
          return mtime >= query.sinceIso;
        });
    } catch {
      return;
    }

    for (const pcap of entries) {
      try {
        for await (const ev of tsharkRequests(pcap, query)) yield ev;
      } catch {
        // ignore bad files / tshark failures per file
      }
    }
  },
};

async function* tsharkRequests(
  pcap: string,
  query: TrafficSearchQuery,
): AsyncIterable<TrafficEvent> {
  const fields = [
    'frame.time_epoch',
    'ip.src',
    'ip.dst',
    'tcp.srcport',
    'tcp.dstport',
    'http.request.method',
    'http.request.uri',
    'http.user_agent',
    'http.response.code',
    'http.file_data',
  ];
  const args = [
    '-r',
    pcap,
    '-T',
    'fields',
    '-E',
    'separator=\t',
    '-E',
    'occurrence=f',
    '-Y',
    'http',
    ...fields.flatMap((f) => ['-e', f]),
  ];
  const child = spawn('tshark', args, { stdio: ['ignore', 'pipe', 'ignore'] });
  let buf = '';
  for await (const chunk of child.stdout) {
    buf += chunk.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const ev = parseTsharkLine(line, pcap, query);
      if (ev) yield ev;
    }
  }
}

function parseTsharkLine(
  line: string,
  pcap: string,
  query: TrafficSearchQuery,
): TrafficEvent | null {
  if (!line.trim()) return null;
  const [epoch, srcIp, dstIp, srcPort, dstPort, method, uri, ua, status, body] = line.split('\t');
  if (!method && !status) return null;
  if (query.service && uri && !uri.includes(query.service)) return null;
  const ts = epoch ? new Date(Number(epoch) * 1000).toISOString() : nowIso();
  return {
    id: makeId('tr'),
    service: query.service ?? 'unknown',
    proto: 'http',
    direction: 'in',
    srcIp: srcIp || '0.0.0.0',
    dstIp: dstIp || '0.0.0.0',
    srcPort: srcPort ? Number(srcPort) : undefined,
    dstPort: dstPort ? Number(dstPort) : undefined,
    method: method || undefined,
    path: uri || undefined,
    userAgent: ua || undefined,
    bodyHash: body ? shortHash(body) : undefined,
    bodyPreview: body?.slice(0, 512),
    responseStatus: status ? Number(status) : undefined,
    classification: 'unknown',
    classifierReasons: [],
    provenance: {
      timestamp: ts,
      sourceAdapter: 'pcap',
      confidence: 0.7,
      rawArtifactRef: pcap,
    },
  };
}
