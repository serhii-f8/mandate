// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The notice that a scheduled firing of a trigger became no run (TRG-2, NTF-1). It belongs to a
 * trigger, not to a change-set or a run, and has a table and an outbox of its own: the claim of
 * `NotificationOutbox` has no filter by kind, so a worker of an earlier release would claim a row
 * it cannot render. The kind is therefore not a `NotificationKind`.
 */
import type { AuditEventInput } from '../audit.js';
import type { NotificationDeliveries, NotificationError, NotificationRowBase } from './outbox.js';

/** The firings somebody is told about. A trigger that is not configured has no account to tell. */
export type TriggerNoticeReason = 'previous_run_running' | 'policy_denied' | 'invalid_input';

/** What the audit and the log call such a notice, beside the kinds of `NotificationKind`. */
export const TRIGGER_NOTICE_KIND = 'trigger_not_started';

export interface TriggerNoticeRow extends NotificationRowBase {
  readonly triggerId: string;
  readonly processId: string;
  readonly reason: TriggerNoticeReason;
  /** The UTC day of the firing, `YYYY-MM-DD`. */
  readonly day: string;
}

/** Delivery port of the notices, with the claim and the marks of `NotificationOutbox` (NTF-3). */
export interface TriggerNotificationOutbox extends NotificationDeliveries<TriggerNoticeRow> {
  /**
   * Stores one row per target, due at `now`, and answers how many were stored. The same trigger,
   * reason, UTC day and target is stored once: a second notice of that day queues nothing.
   */
  queue(req: {
    triggerId: string;
    processId: string;
    reason: TriggerNoticeReason;
    now: Date;
    targets: readonly string[];
    newId: () => string;
  }): Promise<number>;
}

/** The UTC day of an instant, `YYYY-MM-DD`. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** One audit event per final outcome, as `notificationAuditEvent` (AUD-1). The subject is the trigger. */
export function triggerNoticeAuditEvent(input: {
  id: string;
  row: TriggerNoticeRow;
  outcome: 'sent' | 'failed';
  error?: NotificationError;
  correlationId: string;
}): AuditEventInput {
  const { row } = input;
  return {
    id: input.id,
    actor: 'system',
    action: input.outcome === 'sent' ? 'notification.sent' : 'notification.failed',
    subject: row.triggerId,
    outcome: input.outcome === 'sent' ? 'ok' : 'error',
    correlationId: input.correlationId,
    details: {
      kind: TRIGGER_NOTICE_KIND,
      target: row.target,
      attempts: row.attempts,
      process: row.processId,
      reason: row.reason,
      day: row.day,
      ...(input.outcome === 'failed' && input.error !== undefined ? { error: input.error } : {}),
    },
  };
}
