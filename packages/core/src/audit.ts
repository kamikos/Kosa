import { desc } from 'drizzle-orm';
import { type KosaDb, schema } from './db/index.js';
import { makeId, nowIso } from './ids.js';
import type { AuditEntry } from './models.js';
import { identityRedactor, type RedactFn } from './secrets.js';

export interface AuditLogOptions {
  /**
   * String redactor run against every attacker-visible-or-durable field
   * (`inputsJson`, `outputSummary`, `rationale`) before insert. In production
   * pass `createRedactor(config)` so the stored rows and any later `kosa audit`
   * output don't leak scoreboard / Tulip / Anthropic tokens.
   */
  redact?: RedactFn;
}

export class AuditLog {
  private readonly redact: RedactFn;
  constructor(private readonly db: KosaDb, opts: AuditLogOptions = {}) {
    this.redact = opts.redact ?? identityRedactor;
  }

  record(
    entry: Omit<AuditEntry, 'id' | 'at' | 'result'> & {
      id?: string;
      at?: string;
      result?: AuditEntry['result'];
    },
  ): AuditEntry {
    // Redact BEFORE we persist. The stored row should never contain secrets;
    // the object returned to the caller matches what hit the DB.
    const safeInputs = this.redact(entry.inputsJson);
    const safeOutput =
      entry.outputSummary == null ? undefined : this.redact(entry.outputSummary);
    const safeRationale =
      entry.rationale == null ? undefined : this.redact(entry.rationale);
    const full: AuditEntry = {
      id: entry.id ?? makeId('aud'),
      at: entry.at ?? nowIso(),
      actor: entry.actor,
      tool: entry.tool,
      action: entry.action,
      rationale: safeRationale,
      inputsJson: safeInputs,
      outputSummary: safeOutput,
      approvedBy: entry.approvedBy,
      result: entry.result ?? 'ok',
    };
    this.db
      .insert(schema.auditEntries)
      .values({
        id: full.id,
        at: full.at,
        actor: full.actor,
        tool: full.tool,
        action: full.action,
        rationale: full.rationale ?? null,
        inputsJson: full.inputsJson,
        outputSummary: full.outputSummary ?? null,
        approvedBy: full.approvedBy ?? null,
        result: full.result,
      })
      .run();
    return full;
  }

  recent(limit = 50): AuditEntry[] {
    return this.db
      .select()
      .from(schema.auditEntries)
      .orderBy(desc(schema.auditEntries.at))
      .limit(limit)
      .all()
      .map((row) => ({
        id: row.id,
        at: row.at,
        actor: row.actor,
        tool: row.tool,
        action: row.action,
        rationale: row.rationale ?? undefined,
        inputsJson: row.inputsJson,
        outputSummary: row.outputSummary ?? undefined,
        approvedBy: row.approvedBy ?? undefined,
        result: row.result as AuditEntry['result'],
      }));
  }
}
