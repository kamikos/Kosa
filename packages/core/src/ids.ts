import { randomBytes } from 'node:crypto';

export function makeId(prefix: string): string {
  const rand = randomBytes(6).toString('hex');
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}_${rand}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
