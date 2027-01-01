// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import type { ChangeSetRecord } from '@mandate/core';
import { completeRefusal, NEXT_STEP_TEXT, refusal, refusalInStatus, splitNextStep, type NextStep } from './refusals.js';
import { TASK_POLL_INTERVAL_MS } from './tasks/task-result.js';

const CORRELATION = '7d0a4c52-3f0e-4e0f-9a53-1f0a7a0f0c11';

const STEPS = {
  other_arguments: 'Call it again with other arguments.',
  prepare_again: 'Prepare the change-set again.',
  wait: 'Wait 30 seconds and call it again.',
  ask_administrator: 'Ask whoever administers this installation.',
  tell_operator: `Give the correlation ID ${CORRELATION} to the operator.`,
} as const satisfies Record<NextStep, string>;

describe('SEC-11 the shape of a refusal', () => {
  it('SEC-11 a refusal ends with one of the five next steps and carries its code beside what it already carried', () => {
    const structured = { reason: 'gone', changesetId: 'cs-1', rollback: { available: false } };
    const refusals: Record<NextStep, CallToolResult> = {
      other_arguments: refusal('gone', 'It is gone.', 'other_arguments', { structured }),
      prepare_again: refusal('gone', 'It is gone.', 'prepare_again', { structured }),
      wait: refusal('gone', 'It is gone.', 'wait', { seconds: 30, structured }),
      ask_administrator: refusal('gone', 'It is gone.', 'ask_administrator', { structured }),
      tell_operator: refusal('gone', 'It is gone.', 'tell_operator', { correlationId: CORRELATION, structured }),
    };
    expect(Object.keys(NEXT_STEP_TEXT).sort()).toEqual(Object.keys(STEPS).sort());
    for (const step of Object.keys(STEPS) as NextStep[]) {
      expect(refusals[step], step).toEqual({
        isError: true,
        content: [{ type: 'text', text: `It is gone. ${STEPS[step]}` }],
        structuredContent: { ...structured, code: 'gone' },
      });
    }
    expect(refusal('gone', 'It is gone.', 'other_arguments').structuredContent).toEqual({ code: 'gone' });
  });

  it('SEC-11 the next step at the end of a text is found again, and only there', () => {
    for (const sentence of Object.values(STEPS)) expect(splitNextStep(`It is gone. ${sentence}`)).toEqual({ lead: 'It is gone.', sentence });
    expect(splitNextStep('It is gone.')).toBeUndefined();
    expect(splitNextStep('Prepare the change-set again. It is gone.')).toBeUndefined();
  });
});

describe('SEC-11 completeRefusal', () => {
  it('SEC-11 completes a bare error with the code internal and the operator sentence, and keeps what it carried', () => {
    const structured = { changesetId: 'cs-1' };
    const bare: CallToolResult = { isError: true, content: [{ type: 'text', text: 'No.' }, { type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
    const completed = { changesetId: 'cs-1', code: 'internal' };
    expect(completeRefusal(bare, CORRELATION)).toEqual({
      isError: true,
      content: [{ type: 'text', text: `No. ${STEPS.tell_operator}` }, { type: 'text', text: JSON.stringify(completed) }],
      structuredContent: completed,
    });
    expect(bare.structuredContent).toEqual({ changesetId: 'cs-1' });
    expect(completeRefusal({ isError: true, content: [] }, CORRELATION)).toEqual({
      isError: true,
      content: [{ type: 'text', text: STEPS.tell_operator }],
      structuredContent: { code: 'internal' },
    });
  });

  it('SEC-11 an error with its own code but no next step keeps the code and gets the operator sentence', () => {
    const coded: CallToolResult = {
      isError: true,
      content: [{ type: 'text', text: 'It broke.' }, { type: 'text', text: '{"code":"own"}' }],
      structuredContent: { code: 'own' },
    };
    const completed = completeRefusal(coded, CORRELATION);
    expect(completed).toEqual({
      isError: true,
      content: [{ type: 'text', text: `It broke. ${STEPS.tell_operator}` }, { type: 'text', text: '{"code":"own"}' }],
      structuredContent: { code: 'own' },
    });
    expect(completeRefusal(completed, CORRELATION)).toBe(completed);
    // And the other way round: a sentence without a code gets no second one.
    const worded = completeRefusal({ isError: true, content: [{ type: 'text', text: `Gone. ${STEPS.prepare_again}` }] }, CORRELATION);
    expect(worded).toEqual({ isError: true, content: [{ type: 'text', text: `Gone. ${STEPS.prepare_again}` }], structuredContent: { code: 'internal' } });
  });

  it('SEC-11 the next step follows the status of the change-set: prepared again only when it is dead', () => {
    const alone = {};
    const sentences = {
      preparing: 'Wait 2 seconds and call it again.',
      prepared: STEPS.other_arguments,
      pending_approval: STEPS.other_arguments,
      approved: STEPS.other_arguments,
      executing: STEPS.other_arguments,
      completed: STEPS.other_arguments,
      completed_with_errors: STEPS.other_arguments,
      rejected: STEPS.other_arguments,
      rolling_back: STEPS.other_arguments,
      rolled_back: STEPS.other_arguments,
      failed: STEPS.prepare_again,
      expired: STEPS.prepare_again,
      cancelled: STEPS.other_arguments,
    } as const;
    for (const [status, sentence] of Object.entries(sentences) as [keyof typeof sentences, string][]) {
      expect(refusalInStatus('wrong_status', 'No.', status, alone, { changesetId: 'cs-1' }), status).toEqual({
        isError: true,
        content: [{ type: 'text', text: `No. ${sentence}` }],
        structuredContent: { changesetId: 'cs-1', code: 'wrong_status' },
      });
    }
  });

  it('SEC-11 EXE-13 PRC-7 a dead change-set is not prepared again once its execution started, or when it is a step of a plan or a run', () => {
    // Only that it is there matters.
    const started = { executionRequest: {} } as Pick<ChangeSetRecord, 'executionRequest'>;
    const members = [started, { plan: { id: 'plan-1', step: 1 } }, { processRun: { id: 'run-1', position: 0 } }, undefined];
    for (const status of ['failed', 'expired', 'cancelled'] as const) {
      for (const record of members) {
        expect(refusalInStatus('wrong_status', 'No.', status, record, {}).content, `${status} ${JSON.stringify(record)}`).toEqual([{ type: 'text', text: `No. ${STEPS.other_arguments}` }]);
      }
    }
  });

  it('SEC-11 the wait for a preparation is a whole number of seconds, or its sentence would not be found again', () => {
    expect(TASK_POLL_INTERVAL_MS % 1000).toBe(0);
    const [first] = refusalInStatus('wrong_status', 'No.', 'preparing', {}, {}).content;
    const text = first?.type === 'text' ? first.text : '';
    expect(text).toMatch(/ Wait \d+ seconds and call it again\.$/);
    expect(splitNextStep(text)?.lead).toBe('No.');
  });

  it('SEC-11 leaves a refusal with a code and a successful answer as they are', () => {
    const coded = refusal('gone', 'It is gone.', 'other_arguments');
    const ok: CallToolResult = { content: [{ type: 'text', text: 'done' }] };
    expect(completeRefusal(coded, CORRELATION)).toBe(coded);
    expect(completeRefusal(ok, CORRELATION)).toBe(ok);
  });
});
