// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { expect, it } from 'vitest';
import type { AuditEventInput, NotificationDeliveries, NotificationError, NotificationRowBase } from '@mandate/core';

/** What the delivery cases need of an outbox, whatever its rows are about. */
export interface NotificationDeliveriesHarness<Row extends NotificationRowBase> {
  readonly outbox: NotificationDeliveries<Row>;
  /** Queues one row per target, due at `at`; called again, it adds rows of the same subject. */
  seed(targets: readonly string[], at: Date): Promise<void>;
  /** Every row seeded so far, as it is stored. */
  stored(): Promise<readonly Row[]>;
  /** The production audit event of an outcome. */
  audit(row: Row, outcome: 'sent' | 'failed', error?: NotificationError): AuditEventInput;
  auditEvents(): Promise<readonly AuditEventInput[]>;
  /** What a claimed row for `chat`, and the event of its one failed attempt (`http_status`), say of their subject. */
  expected(): { readonly row: object; readonly failed: object };
}

export const T0 = new Date('2026-03-01T00:00:00.000Z');
export const LEASE = 120_000;

export function plus(ms: number): Date {
  return new Date(T0.getTime() + ms);
}

export function only<Row>(rows: readonly Row[]): Row {
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (row === undefined) throw new Error('expected one row');
  return row;
}

/**
 * The claim, the lease and the marks every outbox must have (NTF-3, NFR-4); called inside the
 * `describe` of the outbox's own contract.
 */
export function notificationDeliveryCases<Row extends NotificationRowBase>(
  withHarness: (body: (h: NotificationDeliveriesHarness<Row>) => Promise<void>) => Promise<void>,
): void {
  it('NTF-3 claim leases a due row for 2 minutes and counts the attempt', async () =>
    withHarness(async (h) => {
      await h.seed(['chat'], T0);
      const row = only(await h.outbox.claim({ now: T0, limit: 20, leaseMs: LEASE }));
      expect(row).toMatchObject({ ...h.expected().row, target: 'chat' });
      expect(row.state).toBe('pending');
      expect(row.attempts).toBe(1);
      expect(row.nextAttemptAt.getTime()).toBe(T0.getTime() + LEASE);
      expect(await h.outbox.claim({ now: plus(LEASE - 1), limit: 20, leaseMs: LEASE })).toEqual([]);
      const again = only(await h.outbox.claim({ now: plus(LEASE), limit: 20, leaseMs: LEASE }));
      expect(again.id).toBe(row.id);
      expect(again.attempts).toBe(2);
      expect(again.nextAttemptAt.getTime()).toBe(T0.getTime() + 2 * LEASE);
    }));

  it('NTF-3 claim skips rows that are not due, sent or failed', async () =>
    withHarness(async (h) => {
      await h.seed(['a', 'b', 'c'], T0);
      await h.seed(['d'], plus(3_600_000));
      const claimed = await h.outbox.claim({ now: T0, limit: 20, leaseMs: LEASE });
      expect(claimed.map((r) => r.target).sort()).toEqual(['a', 'b', 'c']);
      const of = (target: string): Row => only(claimed.filter((r) => r.target === target));
      const [a, b, c] = [of('a'), of('b'), of('c')];
      expect(await h.outbox.markSent({ id: a.id, attempt: 1, now: T0, audit: h.audit(a, 'sent') })).toBe(true);
      expect(await h.outbox.markFailed({ id: b.id, attempt: 1, error: 'http_status', audit: h.audit(b, 'failed', 'http_status') })).toBe(true);
      expect(await h.outbox.markRetry({ id: c.id, attempt: 1, error: 'timeout', nextAttemptAt: plus(600_000) })).toBe(true);
      expect(await h.outbox.claim({ now: plus(LEASE), limit: 20, leaseMs: LEASE })).toEqual([]);
      const due = only(await h.outbox.claim({ now: plus(600_000), limit: 20, leaseMs: LEASE }));
      expect(due.target).toBe('c');
      expect(due.attempts).toBe(2);
    }));

  it('NTF-3 claim takes the oldest due rows first, at most limit', async () =>
    withHarness(async (h) => {
      await h.seed(['late'], plus(2_000));
      await h.seed(['early'], plus(1_000));
      await h.seed(['earliest'], T0);
      const first = await h.outbox.claim({ now: plus(5_000), limit: 2, leaseMs: LEASE });
      // Claimed rows share the leased next_attempt_at, so they come back ordered by ID.
      expect(first.map((r) => r.target).sort()).toEqual(['earliest', 'early'].sort());
      expect(first.map((r) => r.id)).toEqual(first.map((r) => r.id).sort());
      const rest = only(await h.outbox.claim({ now: plus(5_000), limit: 2, leaseMs: LEASE }));
      expect(rest.target).toBe('late');
    }));

  it('NFR-4 two concurrent claims never return the same row', async () =>
    withHarness(async (h) => {
      await h.seed(
        Array.from({ length: 30 }, (_, i) => `t-${String(i).padStart(2, '0')}`),
        T0,
      );
      const [x, y] = await Promise.all([
        h.outbox.claim({ now: T0, limit: 20, leaseMs: LEASE }),
        h.outbox.claim({ now: T0, limit: 20, leaseMs: LEASE }),
      ]);
      const xs = new Set(x.map((r) => r.id));
      const ys = new Set(y.map((r) => r.id));
      expect([...xs].filter((id) => ys.has(id))).toEqual([]);
      expect(new Set([...xs, ...ys]).size).toBe(30);
      expect([...x, ...y].every((r) => r.attempts === 1)).toBe(true);
    }));

  it('NTF-3 marks are fenced by the attempt', async () =>
    withHarness(async (h) => {
      await h.seed(['chat'], T0);
      only(await h.outbox.claim({ now: T0, limit: 20, leaseMs: LEASE }));
      const second = only(await h.outbox.claim({ now: plus(LEASE), limit: 20, leaseMs: LEASE }));
      expect(second.attempts).toBe(2);
      expect(await h.outbox.markSent({ id: second.id, attempt: 1, now: plus(LEASE), audit: h.audit(second, 'sent') })).toBe(false);
      expect(await h.outbox.markRetry({ id: second.id, attempt: 1, error: 'timeout', nextAttemptAt: plus(LEASE) })).toBe(false);
      expect(await h.outbox.markFailed({ id: second.id, attempt: 1, error: 'timeout', audit: h.audit(second, 'failed') })).toBe(false);
      expect(await h.outbox.markSent({ id: second.id, attempt: 2, now: plus(LEASE + 5), audit: h.audit(second, 'sent') })).toBe(true);
      const stored = only(await h.stored());
      expect(stored.state).toBe('sent');
      expect(stored.sentAt?.getTime()).toBe(T0.getTime() + LEASE + 5);
      expect(stored.lastError).toBeUndefined();
      expect((await h.auditEvents()).map((e) => e.action)).toEqual(['notification.sent']);
      expect(await h.outbox.markSent({ id: second.id, attempt: 2, now: plus(LEASE + 6), audit: h.audit(second, 'sent') })).toBe(false);
      expect(await h.auditEvents()).toHaveLength(1);
    }));

  it('NTF-3 markRetry keeps the row pending with the error code and the next attempt time', async () =>
    withHarness(async (h) => {
      await h.seed(['chat'], T0);
      const row = only(await h.outbox.claim({ now: T0, limit: 20, leaseMs: LEASE }));
      expect(await h.outbox.markRetry({ id: row.id, attempt: 1, error: 'network', nextAttemptAt: plus(30_000) })).toBe(true);
      const stored = only(await h.stored());
      expect(stored).toMatchObject({ state: 'pending', attempts: 1, lastError: 'network' });
      expect(stored.nextAttemptAt.getTime()).toBe(T0.getTime() + 30_000);
      expect(stored.sentAt).toBeUndefined();
      expect(await h.auditEvents()).toEqual([]);
      expect(await h.outbox.claim({ now: plus(29_999), limit: 20, leaseMs: LEASE })).toEqual([]);
      const next = only(await h.outbox.claim({ now: plus(30_000), limit: 20, leaseMs: LEASE }));
      expect(next.attempts).toBe(2);
      expect(next.lastError).toBe('network');
      expect(await h.outbox.markSent({ id: next.id, attempt: 2, now: plus(30_001), audit: h.audit(next, 'sent') })).toBe(true);
      expect(only(await h.stored()).lastError).toBeUndefined();
    }));

  it('AUD-1 markFailed sets failed and appends notification.failed once', async () =>
    withHarness(async (h) => {
      await h.seed(['chat'], T0);
      const row = only(await h.outbox.claim({ now: T0, limit: 20, leaseMs: LEASE }));
      expect(await h.outbox.markFailed({ id: row.id, attempt: 1, error: 'http_status', audit: h.audit(row, 'failed', 'http_status') })).toBe(true);
      const stored = only(await h.stored());
      expect(stored).toMatchObject({ state: 'failed', attempts: 1, lastError: 'http_status' });
      expect(stored.sentAt).toBeUndefined();
      expect(await h.outbox.markFailed({ id: row.id, attempt: 1, error: 'http_status', audit: h.audit(row, 'failed', 'http_status') })).toBe(false);
      const event = only(await h.auditEvents());
      expect(event).toMatchObject({ action: 'notification.failed', actor: 'system', outcome: 'error', ...h.expected().failed });
    }));
}
