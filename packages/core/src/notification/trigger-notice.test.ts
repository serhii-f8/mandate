// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { triggerNoticeAuditEvent, utcDay, type TriggerNoticeReason, type TriggerNoticeRow } from './trigger-notice.js';

const row: TriggerNoticeRow = {
  id: 'n1',
  triggerId: 'nightly',
  processId: 'release.close',
  reason: 'previous_run_running',
  day: '2026-12-28',
  target: 'ops-mail',
  state: 'pending',
  attempts: 2,
  nextAttemptAt: new Date(0),
  createdAt: new Date(0),
};

describe('NTF-1 the day of a notice', () => {
  it('NTF-1 is the UTC day, whatever the zone of the server', () => {
    expect(utcDay(new Date('2026-12-28T00:00:00.000Z'))).toBe('2026-12-28');
    expect(utcDay(new Date('2026-12-28T23:59:59.999Z'))).toBe('2026-12-28');
    expect(utcDay(new Date('2026-12-29T01:00:00.000+02:00'))).toBe('2026-12-28');
  });
});

describe('AUD-1 the audit event of a notice about a firing', () => {
  it('AUD-1 NTF-1 is about the trigger and names the channel, the process, the reason and the day', () => {
    const e = triggerNoticeAuditEvent({ id: 'a1', row, outcome: 'sent', correlationId: 'corr-1' });
    expect(e).toEqual({
      id: 'a1',
      actor: 'system',
      action: 'notification.sent',
      subject: 'nightly',
      outcome: 'ok',
      correlationId: 'corr-1',
      details: { kind: 'trigger_not_started', target: 'ops-mail', attempts: 2, process: 'release.close', reason: 'previous_run_running', day: '2026-12-28' },
    });
  });

  it.each<TriggerNoticeReason>(['policy_denied', 'invalid_input'])('AUD-1 a notice of %s that failed for good carries the fixed error code', (reason) => {
    const e = triggerNoticeAuditEvent({ id: 'a1', row: { ...row, reason }, outcome: 'failed', error: 'timeout', correlationId: 'corr-1' });
    expect(e).toMatchObject({ action: 'notification.failed', outcome: 'error', details: { reason, error: 'timeout' } });
  });
});
