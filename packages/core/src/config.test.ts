import { describe, expect, it } from 'vitest';
import { KosaConfig, parseConfig } from './config.js';

const MINIMAL = {
  team: { id: 7, name: 'us', ownRanges: ['10.60.7.0/24'] },
  scoreboard: { url: 'http://sb.test', type: 'auto' },
  services: [{ name: 'notes', repo: './s/notes', compose: 'notes' }],
};

describe('KosaConfig', () => {
  it('parses a minimal config with defaults', () => {
    const cfg = parseConfig(MINIMAL);
    expect(cfg.team.id).toBe(7);
    expect(cfg.scoreboard.pollIntervalMs).toBe(10_000);
    expect(cfg.deploy.strategy).toBe('git-ci');
    expect(cfg.attack.autonomy).toBe('human-approved-per-exploit');
    expect(cfg.llm.approval.deploy).toBe(true);
    expect(cfg.stateDir).toBe('.kosa');
  });

  it('rejects a config missing team', () => {
    const bad = { ...MINIMAL };
    // @ts-expect-error — intentional
    delete bad.team;
    expect(() => parseConfig(bad)).toThrow();
  });

  it('rejects a scoreboard with non-URL url', () => {
    expect(() =>
      parseConfig({ ...MINIMAL, scoreboard: { url: 'not-a-url', type: 'auto' } }),
    ).toThrow();
  });

  it('requires at least one service', () => {
    expect(() => parseConfig({ ...MINIMAL, services: [] })).toThrow();
  });

  it('enforces the trafficSources discriminated union', () => {
    expect(() =>
      parseConfig({
        ...MINIMAL,
        trafficSources: [{ type: 'unknown', path: '/tmp' }],
      }),
    ).toThrow();

    const ok = parseConfig({
      ...MINIMAL,
      trafficSources: [
        { type: 'tulip', url: 'http://tulip.test' },
        { type: 'json-logs', path: '/var/logs/traffic.ndjson' },
      ],
    });
    expect(ok.trafficSources).toHaveLength(2);
  });

  it('accepts all valid autonomy modes and defaults to human-approved', () => {
    for (const mode of ['dry-run', 'human-approved-per-exploit', 'autonomous'] as const) {
      const cfg = parseConfig({ ...MINIMAL, attack: { autonomy: mode } });
      expect(cfg.attack.autonomy).toBe(mode);
    }
  });

  it('accepts the atklab scoreboard adapter type', () => {
    const cfg = parseConfig({ ...MINIMAL, scoreboard: { url: 'http://sb.test', type: 'atklab' } });
    expect(cfg.scoreboard.type).toBe('atklab');
  });

  it('produces a config whose type matches the inferred KosaConfig', () => {
    const cfg = parseConfig(MINIMAL);
    // Type-only assertion — compile-time check that KosaConfig.parse returns KosaConfig.
    const _typed: KosaConfig = cfg;
    expect(_typed).toBeDefined();
  });
});
