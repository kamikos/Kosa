// Flag submission is the only path Kosa has to *publish* captured flags. A
// wrong submitter URL = we hand-deliver every flag to the opponent. These
// tests lock in the gate's behavior before `flags.submit` is wired into a
// dispatcher replay loop that fires N times per tick.

import { describe, expect, it } from 'vitest';
import { isSubmitterAllowed, assertSubmitterAllowed } from './submitter-gate.js';
import type { KosaConfig } from './config.js';

function mkCfg(over: Partial<KosaConfig['attack']> = {}, scoreboardUrl = 'http://scoreboard.lab'): KosaConfig {
  return {
    team: { id: 7, name: 'us', ownRanges: ['10.60.7.0/24'] },
    scoreboard: { url: scoreboardUrl, type: 'auto', pollIntervalMs: 10_000 },
    services: [{ name: 'notes', repo: './s/notes', compose: 'notes', ports: [], tests: {} }],
    trafficSources: [],
    deploy: {
      strategy: 'git-ci',
      branch: 'main',
      ciProvider: 'github-actions',
    },
    attack: {
      allowlist: ['10.60.0.0/16'],
      autonomy: 'human-approved-per-exploit',
      submitterAllowlist: [],
      ...over,
    },
    llm: {
      provider: 'anthropic',
      model: 'claude-opus-4-7',
      maxTokensPerTask: 200_000,
      maxTurns: 30,
      maxBudgetUsdPerCall: 2,
      approval: { deploy: true, rollback: true, replay: true, submit: true, patch: false },
    },
    stateDir: '.kosa',
  } as KosaConfig;
}

describe('isSubmitterAllowed', () => {
  it('accepts when host matches explicit allowlist entry', () => {
    expect(
      isSubmitterAllowed({
        submitterUrl: 'http://submit.faustctf.net:8080/api',
        submitterAllowlist: ['submit.faustctf.net'],
      }),
    ).toBe(true);
  });

  it('accepts allowlist entries given as full URLs', () => {
    expect(
      isSubmitterAllowed({
        submitterUrl: 'http://submit.faustctf.net/api',
        submitterAllowlist: ['tcp://submit.faustctf.net:31337'],
      }),
    ).toBe(true);
  });

  it('accepts allowlist entries with explicit port suffix', () => {
    expect(
      isSubmitterAllowed({
        submitterUrl: 'http://submit.ecsc.test:31337',
        submitterAllowlist: ['submit.ecsc.test:31337'],
      }),
    ).toBe(true);
  });

  it('rejects when host is NOT in allowlist', () => {
    expect(
      isSubmitterAllowed({
        submitterUrl: 'http://opponent.evil/api',
        submitterAllowlist: ['submit.faustctf.net'],
      }),
    ).toBe(false);
  });

  it('falls back to scoreboard-origin match when allowlist is empty', () => {
    expect(
      isSubmitterAllowed({
        submitterUrl: 'http://scoreboard.lab:8080/submit',
        submitterAllowlist: [],
        scoreboardUrl: 'http://scoreboard.lab:9000/api',
      }),
    ).toBe(true);
  });

  it('rejects different-host submitter when allowlist empty and no scoreboard', () => {
    expect(
      isSubmitterAllowed({
        submitterUrl: 'http://opponent.evil/',
        submitterAllowlist: [],
      }),
    ).toBe(false);
  });

  it('rejects different-host submitter when allowlist empty but scoreboard elsewhere', () => {
    expect(
      isSubmitterAllowed({
        submitterUrl: 'http://opponent.evil/',
        submitterAllowlist: [],
        scoreboardUrl: 'http://scoreboard.lab/',
      }),
    ).toBe(false);
  });

  it('is case-insensitive on host', () => {
    expect(
      isSubmitterAllowed({
        submitterUrl: 'http://Submit.FaustCTF.net/api',
        submitterAllowlist: ['submit.faustctf.NET'],
      }),
    ).toBe(true);
  });

  it('rejects malformed submitter URL', () => {
    expect(
      isSubmitterAllowed({
        submitterUrl: 'not-a-url',
        submitterAllowlist: ['anything'],
      }),
    ).toBe(false);
  });
});

describe('assertSubmitterAllowed', () => {
  it('throws when submitterUrl is missing', () => {
    const cfg = mkCfg({ submitterUrl: undefined });
    expect(() => assertSubmitterAllowed(cfg)).toThrow(/not configured/);
  });

  it('throws when host is not allowlisted and no scoreboard match', () => {
    const cfg = mkCfg(
      { submitterUrl: 'http://opponent.evil/submit', submitterAllowlist: ['submit.lab'] },
      'http://scoreboard.lab',
    );
    expect(() => assertSubmitterAllowed(cfg)).toThrow(/not in attack\.submitterAllowlist/);
    // Error message must name the bad host so the operator can see it in logs.
    expect(() => assertSubmitterAllowed(cfg)).toThrow(/opponent\.evil/);
  });

  it('passes when submitter matches scoreboard origin (lab default)', () => {
    const cfg = mkCfg({ submitterUrl: 'http://scoreboard.lab:4000/submit' }, 'http://scoreboard.lab');
    expect(() => assertSubmitterAllowed(cfg)).not.toThrow();
  });

  it('passes when submitter is explicitly allowlisted even if different from scoreboard', () => {
    const cfg = mkCfg(
      {
        submitterUrl: 'tcp://submit.faustctf.net:31337',
        submitterAllowlist: ['submit.faustctf.net'],
      },
      'http://scoreboard.faustctf.net',
    );
    expect(() => assertSubmitterAllowed(cfg)).not.toThrow();
  });

  it('rejects when allowlist is non-empty and host NOT in it (scoreboard is not a fallback)', () => {
    // If operator set an explicit allowlist, trust only that — don't silently
    // fall back to scoreboard origin. Explicit wins.
    const cfg = mkCfg(
      {
        submitterUrl: 'http://scoreboard.lab/submit',
        submitterAllowlist: ['submit.other.lab'],
      },
      'http://scoreboard.lab',
    );
    expect(() => assertSubmitterAllowed(cfg)).toThrow();
  });
});
