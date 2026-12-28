// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { completeRefusal, NEXT_STEP_TEXT, refusal, splitNextStep, type NextStep } from './refusals.js';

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

  it('SEC-11 leaves a refusal with a code and a successful answer as they are', () => {
    const coded = refusal('gone', 'It is gone.', 'other_arguments');
    const ok: CallToolResult = { content: [{ type: 'text', text: 'done' }] };
    expect(completeRefusal(coded, CORRELATION)).toBe(coded);
    expect(completeRefusal(ok, CORRELATION)).toBe(ok);
  });
});
