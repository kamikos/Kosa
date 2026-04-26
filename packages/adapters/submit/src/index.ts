import type { AttackConfig } from '@kosa/core';

export type SubmitKind = 'faust-tcp' | 'enoflag-http' | 'generic-http';

export interface SubmitResult {
  accepted: number;
  rejected: number;
  details: string[];
}

export interface FlagSubmitter {
  readonly kind: SubmitKind;
  submit(cfg: AttackConfig, flags: string[]): Promise<SubmitResult>;
}

// Generic HTTP submitter: POST { flags: string[] } to submitterUrl, expect JSON { accepted, rejected, details? }.
export const genericHttpSubmitter: FlagSubmitter = {
  kind: 'generic-http',
  async submit(cfg, flags): Promise<SubmitResult> {
    if (!cfg.submitterUrl) throw new Error('attack.submitterUrl not configured');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (cfg.submitterToken) headers['Authorization'] = `Bearer ${cfg.submitterToken}`;
    const res = await fetch(cfg.submitterUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ flags }),
    });
    if (!res.ok) throw new Error(`flag submitter: HTTP ${res.status}`);
    const body = (await res.json()) as { accepted?: number; rejected?: number; details?: string[] };
    return {
      accepted: body.accepted ?? 0,
      rejected: body.rejected ?? 0,
      details: body.details ?? [],
    };
  },
};

// FAUST-style TCP submitter: one flag per line, server returns "OK"/"ERR" per flag.
export const faustTcpSubmitter: FlagSubmitter = {
  kind: 'faust-tcp',
  async submit(cfg, flags): Promise<SubmitResult> {
    if (!cfg.submitterUrl) throw new Error('attack.submitterUrl not configured');
    const u = new URL(cfg.submitterUrl);
    const host = u.hostname;
    const port = Number(u.port || '31337');
    const { createConnection } = await import('node:net');
    return await new Promise<SubmitResult>((resolve, reject) => {
      const socket = createConnection({ host, port });
      let buf = '';
      let accepted = 0;
      let rejected = 0;
      const details: string[] = [];
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        socket.write(flags.map((f) => `${f}\n`).join(''));
      });
      socket.on('data', (chunk) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          details.push(line);
          if (/OK|accepted/i.test(line)) accepted++;
          else rejected++;
          if (accepted + rejected >= flags.length) socket.end();
        }
      });
      socket.on('end', () => resolve({ accepted, rejected, details }));
      socket.on('error', reject);
      socket.setTimeout(10_000, () => {
        socket.destroy();
        reject(new Error('faust submitter: timeout'));
      });
    });
  },
};

export const enoflagHttpSubmitter: FlagSubmitter = {
  kind: 'enoflag-http',
  async submit(cfg, flags): Promise<SubmitResult> {
    if (!cfg.submitterUrl) throw new Error('attack.submitterUrl not configured');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (cfg.submitterToken) headers['x-team-token'] = cfg.submitterToken;
    const res = await fetch(cfg.submitterUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify(flags),
    });
    if (!res.ok) throw new Error(`enoflag submitter: HTTP ${res.status}`);
    const body = (await res.json()) as Array<{ flag: string; status: string; msg?: string }>;
    let accepted = 0;
    let rejected = 0;
    const details = body.map((r) => {
      const ok = /ok|accepted/i.test(r.status);
      if (ok) accepted++;
      else rejected++;
      return `${r.flag}: ${r.status}${r.msg ? ` (${r.msg})` : ''}`;
    });
    return { accepted, rejected, details };
  },
};

export function getSubmitter(kind: SubmitKind): FlagSubmitter {
  switch (kind) {
    case 'faust-tcp':
      return faustTcpSubmitter;
    case 'enoflag-http':
      return enoflagHttpSubmitter;
    case 'generic-http':
      return genericHttpSubmitter;
  }
}
