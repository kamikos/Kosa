export * from './types.js';
export * from './git-ci.js';
export * from './lab-docker.js';

import type { DeployConfig } from '@kosa/core';
import { gitCiAdapter } from './git-ci.js';
import { labDockerAdapter } from './lab-docker.js';
import type { DeployAdapter } from './types.js';

export function getDeployAdapter(strategy: DeployConfig['strategy']): DeployAdapter {
  switch (strategy) {
    case 'git-ci':
      return gitCiAdapter;
    case 'lab-docker':
      return labDockerAdapter;
    case 'ssh-docker':
    case 'manual':
      throw new Error(`deploy strategy '${strategy}' not implemented in V1`);
  }
}
