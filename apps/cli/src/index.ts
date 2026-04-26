#!/usr/bin/env node
import { Command } from 'commander';
import { initCommand } from './commands/init.js';
import { setupCommand } from './commands/setup.js';
import { monitorCommand } from './commands/monitor.js';
import { analyzeTrafficCommand } from './commands/analyze-traffic.js';
import { attackCommand } from './commands/attack.js';
import { labCommand } from './commands/lab.js';
import { agentCommand } from './commands/agent.js';
import { auditCommand } from './commands/audit.js';
import { serverCommand } from './commands/server.js';

const program = new Command();
program
  .name('kosa')
  .description('Agentic Attack/Defense CTF toolkit')
  .version('0.1.0')
  .addCommand(initCommand())
  .addCommand(setupCommand())
  .addCommand(monitorCommand())
  .addCommand(analyzeTrafficCommand())
  .addCommand(attackCommand())
  .addCommand(labCommand())
  .addCommand(serverCommand())
  .addCommand(agentCommand())
  .addCommand(auditCommand());

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});
