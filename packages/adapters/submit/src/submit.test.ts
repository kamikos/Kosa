import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  enoflagHttpSubmitter,
  genericHttpSubmitter,
  getSubmitter,
} from './index.js';
import type { AttackConfig } from '@kosa/core';

const baseCfg: AttackConfig = {
  allowlist: ['10.60.0.0/16'],
  autonomy: 'human-approved-per-exploit',
  submitterAllowlist: [],
};

describe('submitters: safety', () => {
  it('refuses generic-http without submitterUrl', async () => {
    await expect(genericHttpSubmitter.submit(baseCfg, ['FLAG{x}'])).rejects.toThrow(
      /submitterUrl/,
    );
  });

  it('refuses enoflag-http without submitterUrl', async () => {
    await expect(enoflagHttpSubmitter.submit(baseCfg, ['FLAG{x}'])).rejects.toThrow(
      /submitterUrl/,
    );
  });
});

describe('genericHttpSubmitter happy path', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe('http://submitter.test/submit');
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body ?? '{}'));
        expect(body.flags).toEqual(['FLAG{a}', 'FLAG{b}']);
        return new Response(
          JSON.stringify({ accepted: 1, rejected: 1, details: ['ok', 'dup'] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  it('submits flags and parses the response', async () => {
    const cfg: AttackConfig = { ...baseCfg, submitterUrl: 'http://submitter.test/submit' };
    const result = await genericHttpSubmitter.submit(cfg, ['FLAG{a}', 'FLAG{b}']);
    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(1);
    expect(result.details).toEqual(['ok', 'dup']);
  });

  it('throws on HTTP non-2xx', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    const cfg: AttackConfig = { ...baseCfg, submitterUrl: 'http://submitter.test/submit' };
    await expect(genericHttpSubmitter.submit(cfg, ['x'])).rejects.toThrow(/HTTP 500/);
  });
});

describe('getSubmitter', () => {
  it('resolves each kind to the right adapter', () => {
    expect(getSubmitter('generic-http').kind).toBe('generic-http');
    expect(getSubmitter('enoflag-http').kind).toBe('enoflag-http');
    expect(getSubmitter('faust-tcp').kind).toBe('faust-tcp');
  });
});
