// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  notificationAuditEvent,
  type AuditEventInput,
  type NewNotification,
  type NotificationError,
  type NotificationOutbox,
  type NotificationRow,
  type RunNotificationKind,
} from '@mandate/core';
import { LEASE, notificationDeliveryCases, only, plus, T0 } from './notification-deliveries-contract.js';

export interface NotificationOutboxHarness {
  readonly outbox: NotificationOutbox;
  /** Creates a change-set of its own and stores `notifications` for it at `at`; returns the change-set ID. */
  seed(notifications: readonly NewNotification[], at: Date): Promise<string>;
  /** Stores `notifications` for an existing change-set (the producer insert, ON CONFLICT DO NOTHING). */
  seedInto(changesetId: string, notifications: readonly NewNotification[], at: Date): Promise<void>;
  auditEvents(changesetId: string): Promise<readonly AuditEventInput[]>;
  /** NTF-1: creates a process run of its own and stores one notification of `kind` per target for it; returns the run ID. */
  seedRun(kind: RunNotificationKind, targets: readonly string[], at: Date): Promise<string>;
  /** The producer insert for an existing run. */
  seedRunInto(runId: string, kind: RunNotificationKind, targets: readonly string[], at: Date): Promise<void>;
  /** The notification events whose details name the run. */
  runAuditEvents(runId: string): Promise<readonly AuditEventInput[]>;
  readonly close?: () => Promise<void>;
}

function requested(target: string): NewNotification {
  return { kind: 'approval_requested', round: 1, step: 1, target };
}

function audit(row: NotificationRow, outcome: 'sent' | 'failed', error?: NotificationError): AuditEventInput {
  return notificationAuditEvent({
    id: randomUUID(),
    row,
    outcome,
    ...(error === undefined ? {} : { error }),
    correlationId: 'corr-n',
  });
}

/**
 * Behavior every NotificationOutbox implementation must have (NTF-3, NFR-4). A PostgreSQL harness
 * must give every case an outbox of its own: claims are global, not per change-set.
 */
export function describeNotificationOutboxContract(label: string, setup: () => Promise<NotificationOutboxHarness>): void {
  describe(`${label} NTF-3 NFR-4 notification outbox`, () => {
    async function withOutbox(body: (h: NotificationOutboxHarness) => Promise<void>): Promise<void> {
      const h = await setup();
      try {
        await body(h);
      } finally {
        await h.close?.();
      }
    }

    notificationDeliveryCases<NotificationRow>((body) =>
      withOutbox(async (h) => {
        const changesetId = await h.seed([], T0);
        await body({
          outbox: h.outbox,
          seed: (targets, at) => h.seedInto(changesetId, targets.map(requested), at),
          stored: () => h.outbox.listFor(changesetId),
          audit,
          auditEvents: () => h.auditEvents(changesetId),
          expected: () => ({
            row: { changesetId, kind: 'approval_requested', round: 1, step: 1 },
            failed: { subject: 'chat', changesetId, details: { kind: 'approval_requested', target: 'chat', attempts: 1, error: 'http_status' } },
          }),
        });
      }),
    );

    it('NTF-3 the same producer key is stored once', async () =>
      withOutbox(async (h) => {
        const changesetId = await h.seed([], T0);
        const rows = [requested('chat'), { kind: 'approval_requested' as const, round: 1, step: 2, target: 'chat' }];
        await h.seedInto(changesetId, rows, T0);
        await h.seedInto(changesetId, rows, plus(1_000));
        const stored = await h.outbox.listFor(changesetId);
        expect(stored.map((r) => [r.step, r.target, r.createdAt.getTime()])).toEqual([
          [1, 'chat', T0.getTime()],
          [2, 'chat', T0.getTime()],
        ]);
        expect(stored.every((r) => r.state === 'pending' && r.attempts === 0)).toBe(true);
      }));

    it('NTF-1 NTF-3 a notification of a run is claimed, retried and sent like any other, and names its run and no change-set', async () =>
      withOutbox(async (h) => {
        const runId = await h.seedRun('run_stopped', ['chat'], T0);
        const row = only(await h.outbox.claim({ now: T0, limit: 20, leaseMs: LEASE }));
        expect(row).toMatchObject({ kind: 'run_stopped', processRunId: runId, target: 'chat', state: 'pending', attempts: 1 });
        for (const key of ['changesetId', 'round', 'step']) expect(row).not.toHaveProperty(key);
        expect(await h.outbox.markRetry({ id: row.id, attempt: 1, error: 'timeout', nextAttemptAt: plus(30_000) })).toBe(true);
        expect(await h.outbox.listForRun(runId)).toEqual([expect.objectContaining({ id: row.id, state: 'pending', lastError: 'timeout' })]);
        const again = only(await h.outbox.claim({ now: plus(30_000), limit: 20, leaseMs: LEASE }));
        expect(again).toMatchObject({ id: row.id, attempts: 2, processRunId: runId });
        expect(await h.outbox.markSent({ id: row.id, attempt: 2, now: plus(31_000), audit: audit(again, 'sent') })).toBe(true);
        const [stored] = await h.outbox.listForRun(runId);
        expect(stored).toMatchObject({ state: 'sent', attempts: 2, processRunId: runId });
        expect(stored?.sentAt?.getTime()).toBe(T0.getTime() + 31_000);
        expect(stored).not.toHaveProperty('lastError');
        const events = await h.runAuditEvents(runId);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ action: 'notification.sent', subject: 'chat', outcome: 'ok', details: { kind: 'run_stopped', target: 'chat', attempts: 2, run_id: runId } });
        expect(events[0]).not.toHaveProperty('changesetId');
      }));

    it('NTF-3 notifications of a run and of a change-set are claimed by the one claim and listed apart', async () =>
      withOutbox(async (h) => {
        const changesetId = await h.seed([requested('of-changeset')], plus(1_000));
        const runId = await h.seedRun('run_completed', ['of-run'], T0);
        const claimed = await h.outbox.claim({ now: plus(1_000), limit: 20, leaseMs: LEASE });
        // One lease for both, so their order within the claim is by ID.
        expect(claimed.map((r) => r.target).sort()).toEqual(['of-changeset', 'of-run']);
        expect((await h.outbox.listFor(changesetId)).map((r) => r.target)).toEqual(['of-changeset']);
        expect((await h.outbox.listForRun(runId)).map((r) => r.target)).toEqual(['of-run']);
        // A run's ID names no change-set, and the other way round.
        expect(await h.outbox.listFor(runId)).toEqual([]);
        expect(await h.outbox.listForRun(changesetId)).toEqual([]);
      }));

    it('NTF-1 NTF-3 the same run, kind and target is stored once', async () =>
      withOutbox(async (h) => {
        const runId = await h.seedRun('run_stopped', ['chat', 'mail'], T0);
        await h.seedRunInto(runId, 'run_stopped', ['mail', 'chat', 'late'], plus(1_000));
        const stored = await h.outbox.listForRun(runId);
        expect(stored.map((r) => [r.target, r.createdAt.getTime()])).toEqual([
          ['chat', T0.getTime()],
          ['mail', T0.getTime()],
          ['late', T0.getTime() + 1_000],
        ]);
      }));

    it('NTF-3 malformed identifiers are not found, never an error', async () =>
      withOutbox(async (h) => {
        expect(await h.outbox.listForRun('not-a-uuid')).toEqual([]);
        expect(await h.outbox.listForRun(randomUUID())).toEqual([]);
        expect(await h.outbox.listFor('not-a-uuid')).toEqual([]);
        expect(await h.outbox.listFor(randomUUID())).toEqual([]);
        expect(await h.outbox.markRetry({ id: 'not-a-uuid', attempt: 1, error: 'timeout', nextAttemptAt: T0 })).toBe(false);
        expect(await h.outbox.markRetry({ id: randomUUID(), attempt: 1, error: 'timeout', nextAttemptAt: T0 })).toBe(false);
      }));
  });
}
