import pc from 'picocolors';

export function hint(message: string): void {
  process.stdout.write(`${pc.dim('→')} ${pc.dim(message)}\n`);
}
