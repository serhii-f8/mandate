// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { AUDIT_ACTIONS } from '../audit.js';
import type { ChangeSetStatus } from '../changeset/model.js';
import { processAuditEvent, runAllowsRollback, runGoesOn, runStepMayStart, stepOutcomeOf, STOP_CODES } from './run.js';

describe('PRC-7 runGoesOn', () => {
  it('PRC-7 only a running run nobody asked to cancel may start a write', () => {
    expect(runGoesOn({ status: 'running', cancelRequested: false })).toBe(true);
    expect(runGoesOn({ status: 'running', cancelRequested: true })).toBe(false);
    for (const status of ['completed', 'stopped', 'cancelled'] as const) expect(runGoesOn({ status, cancelRequested: false }), status).toBe(false);
  });
});

describe('PRC-7 stepOutcomeOf', () => {
  const expected: Record<ChangeSetStatus, 'wait' | 'completed' | 'stopped'> = {
    preparing: 'wait',
    prepared: 'wait',
    pending_approval: 'wait',
    approved: 'wait',
    executing: 'wait',
    completed: 'completed',
    completed_with_errors: 'stopped',
    failed: 'stopped',
    rejected: 'stopped',
    expired: 'stopped',
    cancelled: 'stopped',
    rolling_back: 'stopped',
    rolled_back: 'stopped',
  };
  it.each(Object.entries(expected) as [ChangeSetStatus, string][])('%s is %s', (status, outcome) => {
    expect(stepOutcomeOf(status)).toBe(outcome);
  });

  it('PRC-7 PRC-12 TRG-2 the stop codes are the closed set of the specification', () => {
    expect([...STOP_CODES]).toEqual(['step_not_completed', 'policy_denied', 'invalid_arguments', 'requirement_failed', 'read_truncated', 'read_failed', 'operation_missing', 'preparation_failed', 'expired', 'wait_timeout', 'unconfirmed_write']);
  });
});

describe('PRC-8 rollback order inside a run', () => {
  const step = (position: number, status: ChangeSetStatus, written: number) => ({ position, changesetId: `cs-${String(position)}`, status, written });

  it('PRC-8 a later step with writes blocks rollback of an earlier one', () => {
    expect(runAllowsRollback(0, [step(0, 'completed', 3), step(2, 'completed', 1)])).toBe(false);
  });
  it('PRC-8 a later step that is rolled back no longer blocks', () => {
    expect(runAllowsRollback(0, [step(0, 'completed', 3), step(2, 'rolled_back', 1)])).toBe(true);
  });
  it('PRC-8 a later step that is executing or rolling back blocks, whatever it wrote', () => {
    expect(runAllowsRollback(0, [step(0, 'completed', 3), step(2, 'executing', 0)])).toBe(false);
    expect(runAllowsRollback(0, [step(0, 'completed', 3), step(2, 'rolling_back', 1)])).toBe(false);
  });
  it('PRC-8 a step that is not among the steps read is refused: an unreadable run fails closed', () => {
    expect(runAllowsRollback(0, [])).toBe(false);
    expect(runAllowsRollback(1, [step(0, 'completed', 3)])).toBe(false);
  });
  it('PRC-8 a later step that wrote nothing, and an earlier step, do not block', () => {
    expect(runAllowsRollback(2, [step(0, 'completed', 3), step(2, 'completed', 1), step(4, 'failed', 0)])).toBe(true);
  });
});

describe('PRC-9 process audit events', () => {
  it('PRC-9 a process audit event holds IDs and codes only', () => {
    const event = processAuditEvent({ id: 'e1', action: 'process.ended', actor: 'alice', runId: 'r1', processId: 'release.close', correlationId: 'c1', details: { status: 'stopped', stop_code: 'requirement_failed', step: 'closed' } });
    expect(event).toEqual({ id: 'e1', actor: 'alice', action: 'process.ended', subject: 'release.close', outcome: 'ok', correlationId: 'c1', details: { run_id: 'r1', status: 'stopped', stop_code: 'requirement_failed', step: 'closed' } });
  });
  it('PRC-9 a client ID is carried when the starter has one', () => {
    expect(processAuditEvent({ id: 'e1', action: 'process.started', actor: 'service:bot', clientId: 'bot', runId: 'r1', processId: 'p', correlationId: 'c1', details: { steps: 2 } }).clientId).toBe('bot');
  });
  it('PRC-9 the three actions are audit actions', () => {
    for (const action of ['process.started', 'process.step', 'process.ended']) expect(AUDIT_ACTIONS).toContain(action);
  });
});

describe('PRC-8 a step starts only over completed earlier steps', () => {
  const step = (position: number, status: ChangeSetStatus) => ({ position, changesetId: `cs-${String(position)}`, status, written: 1 });
  it('PRC-8 the first write step, and a step whose earlier steps completed, may start', () => {
    expect(runStepMayStart(0, [step(0, 'approved')])).toBe(true);
    expect(runStepMayStart(3, [step(1, 'completed'), step(3, 'prepared')])).toBe(true);
  });
  it.each(['rolled_back', 'rolling_back', 'executing', 'failed', 'completed_with_errors', 'prepared'] as const)('PRC-8 an earlier step that is %s blocks the start', (status) => {
    expect(runStepMayStart(2, [step(0, status), step(2, 'approved')])).toBe(false);
  });
  it('PRC-8 a step that is not among the steps of its run may not start (fail closed)', () => {
    expect(runStepMayStart(2, [step(0, 'completed')])).toBe(false);
    expect(runStepMayStart(0, [])).toBe(false);
  });
  it('PRC-8 a later step does not matter', () => {
    expect(runStepMayStart(0, [step(0, 'prepared'), step(1, 'failed')])).toBe(true);
  });
});
