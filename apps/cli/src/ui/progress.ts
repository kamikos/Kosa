import pc from 'picocolors';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const FRAME_MS = 80;

function isTty(): boolean {
  return Boolean(process.stdout.isTTY) && !process.env.CI;
}

function clearLine(): void {
  if (isTty()) process.stdout.write('\r\u001b[2K');
}

function fmtElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

function truncate(text: string): string {
  const cols = process.stdout.columns ?? 100;
  const max = Math.max(20, cols - 8);
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + '…';
}

export interface Step {
  update(label: string): void;
  ok(msg?: string): void;
  warn(msg?: string): void;
  fail(msg?: string): void;
  elapsedMs(): number;
}

export function step(initialLabel: string): Step {
  const startedAt = Date.now();
  let label = initialLabel;
  let frame = 0;
  let timer: NodeJS.Timeout | undefined;
  let finished = false;

  const draw = () => {
    if (!isTty() || finished) return;
    const spinner = pc.cyan(FRAMES[frame % FRAMES.length]);
    process.stdout.write(`\r${spinner} ${truncate(label)}`);
    frame += 1;
  };

  if (isTty()) {
    draw();
    timer = setInterval(draw, FRAME_MS);
  } else {
    process.stdout.write(`→ ${label}\n`);
  }

  const finalize = (mark: string, finalLabel?: string) => {
    if (finished) return;
    finished = true;
    if (timer) clearInterval(timer);
    const text = finalLabel ?? label;
    const elapsed = pc.dim(`(${fmtElapsed(Date.now() - startedAt)})`);
    if (isTty()) {
      clearLine();
      process.stdout.write(`${mark} ${text} ${elapsed}\n`);
    } else {
      process.stdout.write(`  ${mark} ${text} ${elapsed}\n`);
    }
  };

  return {
    update(next) {
      label = next;
      if (!isTty()) process.stdout.write(`  · ${next}\n`);
    },
    ok(msg) {
      finalize(pc.green('✓'), msg);
    },
    warn(msg) {
      finalize(pc.yellow('⚠'), msg);
    },
    fail(msg) {
      finalize(pc.red('✗'), msg);
    },
    elapsedMs() {
      return Date.now() - startedAt;
    },
  };
}

export async function task<T>(label: string, fn: (s: Step) => Promise<T>): Promise<T> {
  const s = step(label);
  try {
    const result = await fn(s);
    s.ok();
    return result;
  } catch (err) {
    s.fail(`${label} — ${(err as Error).message}`);
    throw err;
  }
}

export function numbered(idx: number, total: number, label: string): string {
  return `${pc.dim(`[${idx}/${total}]`)} ${label}`;
}
