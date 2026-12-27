// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Audit actions (AUD-1), once each. Runtime list for the audit search query parser (AUD-6).
 * Later phases extend it.
 */
export const AUDIT_ACTIONS = [
  'tool.call',
  'tools.list',
  'policy.decision',
  'auth.rejected',
  'auth.login',
  'auth.logout',
  'credential.set',
  'credential.rotate',
  'connection.test',
  'changeset.transition',
  'changeset.batch',
  'task.cancel',
  'approval.requested',
  'approval.decision',
  'changeset.start',
  'changeset.export',
  'changeset.submit',
  'changeset.exclude',
  'changeset.rollback',
  /** EXE-12: once, when verification of an executed change-set ends; counts only. */
  'changeset.verification',
  /** CS-9: once, when a plan orders prepared change-sets; the plan ID and step count, never the title. */
  'plan.created',
  /** PRC-9: a run of a process started, a step of it changed, the run ended; IDs and codes only. */
  'process.started',
  'process.step',
  'process.ended',
  /** TRG-3: one row per firing of a schedule trigger: a run started, skipped behind a running one, or refused; never the input. */
  'trigger.fired',
  'trigger.skipped',
  'trigger.refused',
  /** RPT-5: a report was computed and shown. */
  'report.viewed',
  /** RPT-8: a table of a report was computed for a file; the report and the block, never the input or a row. */
  'report.exported',
  /** CS-10: once per staged file; the file ID, size and media type, never the name or content. */
  'file.staged',
  /** CS-10: once per purge run that removed content; the count only. */
  'files.purged',
  'notification.sent',
  'notification.failed',
  'audit.search',
  'audit.export',
  'audit.retention',
  'config.apply',
  'config.load',
  'upstream.pin',
  /** SEC-10: the first over-limit request of a (key, minute window). */
  'rate.limited',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export type AuditOutcome = 'ok' | 'error' | 'denied';

/** Policy decision attached to an event (POL-8, from Phase 2). */
export type AuditDecision = 'allow' | 'deny';

/** One audit event as handed to the audit log. The store adds sequence, timestamp and chain hashes. */
export interface AuditEventInput {
  readonly id: string;
  readonly actor: string;
  readonly clientId?: string;
  readonly action: AuditAction;
  readonly subject?: string;
  readonly decision?: AuditDecision;
  readonly outcome: AuditOutcome;
  readonly correlationId: string;
  readonly changesetId?: string;
  /** Structured, non-sensitive context. Never credentials, tokens or call arguments (SEC-3). */
  readonly details: Readonly<Record<string, unknown>>;
}

/** Append-only audit log port (AUD-3). Implemented in `@mandate/db`. */
export interface AuditLog {
  append(event: AuditEventInput): Promise<void>;
}
