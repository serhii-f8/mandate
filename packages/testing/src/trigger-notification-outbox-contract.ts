// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { triggerNoticeAuditEvent, type AuditEventInput, type TriggerNoticeRow, type TriggerNotificationOutbox } from '@mandate/core';
import { LEASE, notificationDeliveryCases, only, plus, T0 } from './notification-deliveries-contract.js';

export interface TriggerNotificationOutboxHarness {
  readonly outbox: TriggerNotificationOutbox;
  /** Every stored row, in any order. */
  rows(): Promise<readonly TriggerNoticeRow[]>;
  /** The `notification.*` events. */
  auditEvents(): Promise<readonly AuditEventInput[]>;
  readonly close?: () => Promise<void>;
}

type Notice = Parameters<TriggerNotificationOutbox['queue']>[0];

function notice(over: Partial<Notice> = {}): Notice {
  return { triggerId: 'nightly', processId: 'release.close', reason: 'previous_run_running', now: T0, targets: ['chat'], newId: randomUUID, ...over };
}

/**
 * Behavior every TriggerNotificationOutbox implementation must have (NTF-1, NTF-3, NFR-4). Every
 * case needs an outbox of its own: claims are global.
 */
export function describeTriggerNotificationOutboxContract(label: string, setup: () => Promise<TriggerNotificationOutboxHarness>): void {
  describe(`${label} NTF-1 NTF-3 trigger notification outbox`, () => {
    async function withOutbox(body: (h: TriggerNotificationOutboxHarness) => Promise<void>): Promise<void> {
      const h = await setup();
      try {
        await body(h);
      } finally {
        await h.close?.();
      }
    }

    notificationDeliveryCases<TriggerNoticeRow>((body) =>
      withOutbox((h) =>
        body({
          outbox: h.outbox,
          seed: async (targets, at) => {
            await h.outbox.queue(notice({ targets, now: at }));
          },
          stored: () => h.rows(),
          audit: (row, outcome, error) => triggerNoticeAuditEvent({ id: randomUUID(), row, outcome, ...(error === undefined ? {} : { error }), correlationId: 'corr-n' }),
          auditEvents: () => h.auditEvents(),
          expected: () => ({
            row: { triggerId: 'nightly', processId: 'release.close', reason: 'previous_run_running', day: '2026-03-01' },
            failed: {
              subject: 'nightly',
              details: { kind: 'trigger_not_started', target: 'chat', attempts: 1, process: 'release.close', reason: 'previous_run_running', day: '2026-03-01', error: 'http_status' },
            },
          }),
        }),
      ),
    );

    it('NTF-1 a second notice of the same trigger, reason and day queues nothing', async () =>
      withOutbox(async (h) => {
        expect(await h.outbox.queue(notice())).toBe(1);
        const lastOfDay = new Date('2026-03-01T23:59:59.999Z');
        expect(await h.outbox.queue(notice({ now: lastOfDay }))).toBe(0);
        const row = only(await h.rows());
        expect(row).toMatchObject({ state: 'pending', attempts: 0, day: '2026-03-01', createdAt: T0, nextAttemptAt: T0 });
        // Nor after it was sent.
        const claimed = only(await h.outbox.claim({ now: T0, limit: 20, leaseMs: LEASE }));
        const audit = triggerNoticeAuditEvent({ id: randomUUID(), row: claimed, outcome: 'sent', correlationId: 'corr-n' });
        expect(await h.outbox.markSent({ id: claimed.id, attempt: 1, now: plus(1_000), audit })).toBe(true);
        expect(await h.outbox.queue(notice({ now: lastOfDay }))).toBe(0);
        expect(only(await h.rows()).state).toBe('sent');
      }));

    it('NTF-1 another trigger, another reason, another UTC day and another target each queue', async () =>
      withOutbox(async (h) => {
        expect(await h.outbox.queue(notice())).toBe(1);
        expect(await h.outbox.queue(notice({ triggerId: 'hourly' }))).toBe(1);
        expect(await h.outbox.queue(notice({ reason: 'policy_denied' }))).toBe(1);
        expect(await h.outbox.queue(notice({ reason: 'invalid_input' }))).toBe(1);
        expect(await h.outbox.queue(notice({ now: new Date('2026-03-02T00:00:00.000Z') }))).toBe(1);
        // Of the two targets one is told already.
        expect(await h.outbox.queue(notice({ targets: ['chat', 'mail'] }))).toBe(1);
        const rows = await h.rows();
        expect(rows.map((r) => [r.triggerId, r.reason, r.day, r.target].join(' ')).sort()).toEqual([
          'hourly previous_run_running 2026-03-01 chat',
          'nightly invalid_input 2026-03-01 chat',
          'nightly policy_denied 2026-03-01 chat',
          'nightly previous_run_running 2026-03-01 chat',
          'nightly previous_run_running 2026-03-01 mail',
          'nightly previous_run_running 2026-03-02 chat',
        ]);
      }));

    it('NTF-1 a target named twice is stored once, and no target stores nothing', async () =>
      withOutbox(async (h) => {
        expect(await h.outbox.queue(notice({ targets: [] }))).toBe(0);
        expect(await h.outbox.queue(notice({ targets: ['chat', 'mail', 'chat'] }))).toBe(2);
        expect((await h.rows()).map((r) => r.target).sort()).toEqual(['chat', 'mail']);
      }));

    it('NTF-1 firings that queue at the same moment store one row', async () =>
      withOutbox(async (h) => {
        const stored = await Promise.all(Array.from({ length: 5 }, () => h.outbox.queue(notice())));
        expect(stored.reduce((sum, n) => sum + n, 0)).toBe(1);
        only(await h.rows());
      }));

    it('NTF-3 malformed identifiers are not found, never an error', async () =>
      withOutbox(async (h) => {
        expect(await h.outbox.markRetry({ id: 'not-a-uuid', attempt: 1, error: 'timeout', nextAttemptAt: T0 })).toBe(false);
        expect(await h.outbox.markRetry({ id: randomUUID(), attempt: 1, error: 'timeout', nextAttemptAt: T0 })).toBe(false);
      }));
  });
}
