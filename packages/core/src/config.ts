import { z } from 'zod';

export const TeamConfig = z.object({
  id: z.union([z.string(), z.number()]),
  name: z.string(),
  ownRanges: z.array(z.string()).min(1),
});
export type TeamConfig = z.infer<typeof TeamConfig>;

export const ScoreboardConfig = z.object({
  url: z.string().url(),
  type: z.enum(['auto', 'faust', 'enoflag', 'generic', 'atklab']).default('auto'),
  token: z.string().optional(),
  pollIntervalMs: z.number().int().positive().default(10_000),
});
export type ScoreboardConfig = z.infer<typeof ScoreboardConfig>;

export const ServiceConfig = z.object({
  name: z.string(),
  repo: z.string(),
  compose: z.string(),
  ports: z.array(z.number().int()).default([]),
  healthcheck: z.string().url().optional(),
  // Operator-defined smoke-test commands, keyed by a name the LLM can pick.
  // Keeps the command line off the LLM's surface — the LLM chooses WHICH test
  // to run, not WHAT the test runs. See `docker.smoke_test` in mcp-tools.
  tests: z.record(z.string(), z.array(z.string()).min(1)).default({}),
});
export type ServiceConfig = z.infer<typeof ServiceConfig>;

export const TrafficSourceConfig = z.discriminatedUnion('type', [
  z.object({ type: z.literal('tulip'), url: z.string().url(), token: z.string().optional() }),
  z.object({ type: z.literal('pcap-dir'), path: z.string() }),
  z.object({ type: z.literal('http-logs'), path: z.string() }),
  z.object({ type: z.literal('json-logs'), path: z.string() }),
]);
export type TrafficSourceConfig = z.infer<typeof TrafficSourceConfig>;

export const DeployConfig = z.object({
  strategy: z.enum(['git-ci', 'ssh-docker', 'manual', 'lab-docker']).default('git-ci'),
  remote: z.string().optional(),
  branch: z.string().default('main'),
  ciProvider: z.enum(['github-actions', 'gitlab-ci', 'generic']).default('github-actions'),
  ciStatusUrl: z.string().url().optional(),
  ciToken: z.string().optional(),
});
export type DeployConfig = z.infer<typeof DeployConfig>;

export const AttackConfig = z.object({
  allowlist: z.array(z.string()).default([]),
  autonomy: z
    .enum(['dry-run', 'human-approved-per-exploit', 'autonomous'])
    .default('human-approved-per-exploit'),
  submitterUrl: z.string().url().optional(),
  submitterToken: z.string().optional(),
  // Pre-authorized hostnames for flag submission. Checked by
  // `assertSubmitterAllowed` before any submit. Entries may be full URLs or
  // bare hostnames (port ignored). Empty falls back to "must match scoreboard
  // origin" — fine for the lab, insufficient for real CTFs where the
  // submitter lives on a different subdomain.
  submitterAllowlist: z.array(z.string()).default([]),
});
export type AttackConfig = z.infer<typeof AttackConfig>;

export const LlmConfig = z.object({
  provider: z.enum(['anthropic']).default('anthropic'),
  model: z.string().default('claude-opus-4-7'),
  maxTokensPerTask: z.number().int().positive().default(200_000),
  // Per-agent-call limits. The defaults match the previous hardcoded values in
  // packages/agents/src/runner.ts; lower them to cap cost during noisy rounds.
  maxTurns: z.number().int().positive().default(30),
  maxBudgetUsdPerCall: z.number().positive().default(2),
  approval: z
    .object({
      deploy: z.boolean().default(true),
      rollback: z.boolean().default(true),
      replay: z.boolean().default(true),
      submit: z.boolean().default(true),
      patch: z.boolean().default(false),
    })
    .default({}),
});
export type LlmConfig = z.infer<typeof LlmConfig>;

export const KosaConfig = z.object({
  team: TeamConfig,
  scoreboard: ScoreboardConfig,
  services: z.array(ServiceConfig).min(1),
  trafficSources: z.array(TrafficSourceConfig).default([]),
  deploy: DeployConfig.default({}),
  attack: AttackConfig.default({}),
  llm: LlmConfig.default({}),
  stateDir: z.string().default('.kosa'),
});
export type KosaConfig = z.infer<typeof KosaConfig>;

export function env(name: string, fallback?: string): string | undefined {
  return process.env[name] ?? fallback;
}

export function parseConfig(raw: unknown): KosaConfig {
  return KosaConfig.parse(raw);
}

// Returns true when Kosa should refuse real-world side effects (replay,
// deploy, validate). Either the config marks the team as dry-run, or the
// operator set KOSA_DRY_RUN=1 in the environment.
export function isDryRun(config: KosaConfig): boolean {
  return config.attack.autonomy === 'dry-run' || process.env.KOSA_DRY_RUN === '1';
}
