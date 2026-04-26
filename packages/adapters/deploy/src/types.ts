import type { DeployConfig, DeployRun, PatchAttempt } from '@kosa/core';

export interface DeployResult {
  status: DeployRun['status'];
  ciRunId?: string;
  ciUrl?: string;
  log?: string;
}

export interface DeployAdapter {
  readonly kind: DeployConfig['strategy'];
  apply(cfg: DeployConfig, patch: PatchAttempt, repoPath: string): Promise<DeployResult>;
  rollback(cfg: DeployConfig, patch: PatchAttempt, repoPath: string): Promise<DeployResult>;
  status(cfg: DeployConfig, ciRunId: string): Promise<DeployRun['status']>;
}
