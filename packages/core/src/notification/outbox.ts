// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { ChangeSetNotificationKind, RunNotificationKind } from '../approval/model.js';
import type { AuditEventInput } from '../audit.js';

export type NotificationState = 'pending' | 'sent' | 'failed';

/** The closed list of failure codes; the only content of `last_error`, audit and logs (SEC-3). */
export type NotificationError =
  | 'channel_unconfigured'
  | 'target_unknown'
  | 'credential_missing'
  | 'credential_unusable'
  | 'host_not_allowed'
  | 'egress_denied'
  | 'timeout'
  | 'network'
  | 'http_status'
  | 'smtp_rejected'
  | 'internal';

/** The delivery fields of every notification row, whatever it is about. */
export interface NotificationRowBase {
  readonly id: string;
  readonly target: string;
  readonly state: NotificationState;
  readonly attempts: number;
  readonly nextAttemptAt: Date;
  readonly lastError?: NotificationError;
  readonly createdAt: Date;
  readonly sentAt?: Date;
}

/** A notification about a change-set: an approval step, a decision, the end of an execution or a rollback. */
export interface ChangeSetNotificationRow extends NotificationRowBase {
  readonly kind: ChangeSetNotificationKind;
  readonly changesetId: string;
  readonly round: number;
  readonly step: number;
}

/** NTF-1: a notification that a process run ended. It belongs to the run and to no change-set. */
export interface RunNotificationRow extends NotificationRowBase {
  readonly kind: RunNotificationKind;
  readonly processRunId: string;
}

/** A row belongs to a change-set or to a run, never to both; `kind` tells which. */
export type NotificationRow = ChangeSetNotificationRow | RunNotificationRow;

export function isRunNotification(row: NotificationRow): row is RunNotificationRow {
  return row.kind === 'run_completed' || row.kind === 'run_stopped';
}

/**
 * The claim and the marks of an outbox (NTF-3). Every mark is fenced by `attempt` (= `attempts`
 * returned by the claim) and `state = 'pending'`; false when fenced.
 */
export interface NotificationDeliveries<Row extends NotificationRowBase> {
  /** Due pending rows (`next_attempt_at <= now`), oldest due first, at most `limit`; each gets attempts + 1 and next_attempt_at = now + leaseMs. */
  claim(req: { now: Date; limit: number; leaseMs: number }): Promise<readonly Row[]>;
  /** state sent, sent_at = now, and `audit` in one transaction. */
  markSent(req: { id: string; attempt: number; now: Date; audit: AuditEventInput }): Promise<boolean>;
  markRetry(req: { id: string; attempt: number; error: NotificationError; nextAttemptAt: Date }): Promise<boolean>;
  /** state failed, last_error, and `audit` in one transaction. */
  markFailed(req: { id: string; attempt: number; error: NotificationError; audit: AuditEventInput }): Promise<boolean>;
}

/** NTF-3 delivery port of the notifications about change-sets and runs. */
export interface NotificationOutbox extends NotificationDeliveries<NotificationRow> {
  /** The rows of a change-set, ordered by created_at, kind, step, target. */
  listFor(changesetId: string): Promise<readonly ChangeSetNotificationRow[]>;
  /** The rows of a process run, ordered by created_at, kind, target. */
  listForRun(runId: string): Promise<readonly RunNotificationRow[]>;
}

export const NOTIFICATION_DISPATCH_INTERVAL_MS = 5_000;
export const NOTIFICATION_CLAIM_LIMIT = 20;
export const NOTIFICATION_LEASE_MS = 120_000;
export const NOTIFICATION_MAX_ATTEMPTS = 8;

const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 3_600_000;

/** Delay after the `attempts`-th failed attempt: min(30 s x 2^(attempts-1), 1 h) (NTF-3). */
export function retryDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts, 1) - 1, 20);
  return Math.min(BASE_DELAY_MS * 2 ** exponent, MAX_DELAY_MS);
}

export function afterFailure(
  attempts: number,
): { kind: 'retry'; delayMs: number } | { kind: 'failed' } {
  return attempts >= NOTIFICATION_MAX_ATTEMPTS
    ? { kind: 'failed' }
    : { kind: 'retry', delayMs: retryDelayMs(attempts) };
}

/** One audit event per final outcome, never per retry (AUD-1). */
export function notificationAuditEvent(input: {
  id: string;
  row: NotificationRow;
  outcome: 'sent' | 'failed';
  error?: NotificationError;
  correlationId: string;
}): AuditEventInput {
  const { row } = input;
  return {
    id: input.id,
    actor: 'system',
    action: input.outcome === 'sent' ? 'notification.sent' : 'notification.failed',
    subject: row.target,
    outcome: input.outcome === 'sent' ? 'ok' : 'error',
    correlationId: input.correlationId,
    ...(isRunNotification(row) ? {} : { changesetId: row.changesetId }),
    details: {
      kind: row.kind,
      target: row.target,
      attempts: row.attempts,
      // As the audit rows of a run name it (`processAuditEvent`).
      ...(isRunNotification(row) ? { run_id: row.processRunId } : {}),
      ...(input.outcome === 'failed' && input.error !== undefined ? { error: input.error } : {}),
    },
  };
}
