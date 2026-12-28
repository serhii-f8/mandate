// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { EMPTY_STATS, encodeCursor, type ChangeSetRecord } from '@mandate/core';
import { executionAnswer, preparedAnswer, executionSummaryText, expiredDuringPreparationAnswer, preparationErrorAnswer, preparingAnswer, toCallToolResult } from './results.js';

const stats = { ...EMPTY_STATS, total: 3, included: 3, written: 2, failed: 0, skipped: 1 };

function record(status: ChangeSetRecord['status'], extra: Partial<ChangeSetRecord> = {}): ChangeSetRecord {
  return {
    id: 'cs-1',
    operation: 'magento.update',
    connection: 'c',
    requester: 'alice',
    args: {},
    status,
    stats,
    configHash: 'h',
    correlationId: 'corr',
    createdAt: new Date(0),
    expiresAt: new Date(1),
    approvalRound: 0,
    ...extra,
  };
}

describe('change-set answers', () => {
  it('MCP-7 MCP-4 preparedAnswer takes 20 items and sets the next cursor only for more', async () => {
    const item = (n: number) => ({ targetId: `t${String(n)}`, status: 'pending' as const, before: null, after: null });
    const calls: unknown[] = [];
    const repo = {
      itemsPage: (_id: string, q: unknown) => {
        calls.push(q);
        return Promise.resolve(Array.from({ length: 20 }, (_v, i) => item(i)));
      },
    };
    const more = await preparedAnswer(repo, record('prepared', { stats: { ...stats, total: 25 } }));
    expect(calls).toEqual([{ limit: 20 }]);
    expect(more.structured).toHaveProperty('nextCursor', encodeCursor('t19'));
    const exact = await preparedAnswer(repo, record('prepared', { stats: { ...stats, total: 20 } }));
    expect(exact.structured).not.toHaveProperty('nextCursor');
  });

  it('APR-5 MCP-4 a create or delete prepared answer carries its action; an update carries none', async () => {
    const repo = { itemsPage: () => Promise.resolve([]) };
    const changeset = async (extra: Partial<ChangeSetRecord>): Promise<Record<string, unknown>> =>
      ((await preparedAnswer(repo, record('prepared', extra))).structured as { changeset: Record<string, unknown> }).changeset;
    expect((await changeset({ action: 'create' })).action).toBe('create');
    expect((await changeset({ action: 'delete' })).action).toBe('delete');
    expect('action' in (await changeset({ action: 'update' }))).toBe(false);
    expect('action' in (await changeset({}))).toBe(false);
  });

  it('SEC-5 CS-7 executionSummaryText counts only', () => {
    expect(executionSummaryText('completed_with_errors', stats, 1)).toBe(
      'completed_with_errors: 2 written, 0 failed, 1 skipped (1 changed upstream since preparation).',
    );
  });

  it('EXE-12 executionSummaryText adds the verification counts when present', () => {
    expect(executionSummaryText('completed_with_errors', { ...stats, verification: { pending: 0, confirmed: 1, unconfirmed: 1 } }, 1)).toBe(
      'completed_with_errors: 2 written, 0 failed, 1 skipped (1 changed upstream since preparation); 1 confirmed, 1 not confirmed.',
    );
  });

  it('MCP-7 preparingAnswer text', () => {
    expect(preparingAnswer('cs-1')).toEqual({
      text: 'Change-set cs-1 is being prepared. Call get_changeset with this ID to see the result.',
      structured: { changesetId: 'cs-1', status: 'preparing' },
    });
  });

  it('MCP-7 executionAnswer marks failed as error', () => {
    const failed = executionAnswer(record('failed'), { drift: 1 });
    expect(failed.isError).toBe(true);
    expect(failed.structured).toEqual({ changesetId: 'cs-1', status: 'failed', stats: { written: 2, failed: 0, skipped: 1, drift: 1 } });
    expect(executionAnswer(record('completed'), {}).isError).toBeUndefined();
  });

  it('MCP-4 EXE-12 executionAnswer carries the verification counts when verified, and nothing otherwise', () => {
    const verification = { pending: 0, confirmed: 2, unconfirmed: 1 };
    const verified = executionAnswer(record('completed_with_errors', { stats: { ...stats, verification } }), {});
    expect(verified.structured).toEqual({ changesetId: 'cs-1', status: 'completed_with_errors', stats: { written: 2, failed: 0, skipped: 1, drift: 0, verification } });
    expect(verified.text).toContain('2 confirmed, 1 not confirmed');
    expect((executionAnswer(record('completed'), {}).structured as { stats: object }).stats).not.toHaveProperty('verification');
  });

  it('MCP-7 preparation errors and expiry', () => {
    expect(preparationErrorAnswer(record('failed', { errorCode: 'targets_missing' })).isError).toBe(true);
    expect(preparationErrorAnswer(record('cancelled')).structured).toMatchObject({ changeset: { status: 'cancelled', errorCode: 'cancelled' } });
    expect(expiredDuringPreparationAnswer(record('expired'))).toMatchObject({
      text: 'magento.update could not prepare a change-set: it expired before preparation finished (change-set cs-1).',
      isError: true,
    });
  });

  it('MCP-6 expired during preparation names the change-set in structured data', () => {
    const structured = { changeset: { id: 'cs-1', status: 'expired', errorCode: 'expired' } };
    expect(expiredDuringPreparationAnswer(record('expired'))).toEqual({
      text: 'magento.update could not prepare a change-set: it expired before preparation finished (change-set cs-1).',
      structured,
      dataText: JSON.stringify(structured),
      isError: true,
    });
  });

  it('MCP-7 toCallToolResult maps text, data text, structured and error flag', () => {
    expect(toCallToolResult({ text: 'a', dataText: 'b', structured: { x: 1 } }, 'corr-1')).toEqual({
      content: [
        { type: 'text', text: 'a' },
        { type: 'text', text: 'b' },
      ],
      structuredContent: { x: 1 },
    });
    expect(toCallToolResult({ text: 'a', dataText: '{"x":1}', structured: { x: 1 }, isError: true, auditDetails: { errorCode: 'timeout' } }, 'corr-1')).toEqual({
      content: [
        { type: 'text', text: 'a Give the correlation ID corr-1 to the operator.' },
        { type: 'text', text: '{"x":1,"code":"timeout"}' },
      ],
      structuredContent: { x: 1, code: 'timeout' },
      isError: true,
    });
    expect(toCallToolResult({ text: 'a' }, 'corr-1')).toEqual({ content: [{ type: 'text', text: 'a' }] });
  });

  it('SEC-11 a failed preparation is prepared again; without the execution service the operator is told', () => {
    const correlated = (r: Parameters<typeof toCallToolResult>[0]) => toCallToolResult(r, 'corr-1');
    for (const [answer, code] of [
      [preparationErrorAnswer(record('failed', { errorCode: 'timeout' })), 'timeout'],
      [preparationErrorAnswer(record('cancelled')), 'cancelled'],
      [expiredDuringPreparationAnswer(record('expired')), 'expired'],
      // A code nobody listed is not served as one; the change-set block carries it as before.
      [preparationErrorAnswer(record('failed', { errorCode: 'new_code' })), 'internal'],
    ] as const) {
      const result = correlated(answer);
      expect(result.structuredContent, code).toEqual({ ...answer.structured, code });
      expect(result.content[0], code).toEqual({ type: 'text', text: `${answer.text} Prepare the change-set again.` });
    }
    const down = preparationErrorAnswer(record('failed', { errorCode: 'executor_unavailable' }));
    expect(correlated(down)).toMatchObject({ content: [{ text: `${down.text} Give the correlation ID corr-1 to the operator.` }, {}], structuredContent: { code: 'executor_unavailable' } });
  });

  it('SEC-11 a failed execution is not prepared again: it started, so it may have written', () => {
    const answer = executionAnswer(record('failed'), {});
    expect(toCallToolResult(answer, 'corr-1')).toEqual({
      isError: true,
      content: [{ type: 'text', text: `${answer.text} Call it again with other arguments.` }],
      structuredContent: { ...answer.structured, code: 'execution_failed' },
    });
  });

  it('SEC-11 a failed preparation that the same call cannot put right says what can', () => {
    const administrator = 'Ask whoever administers this installation.';
    const other = 'Call it again with other arguments.';
    for (const [errorCode, sentence] of [
      ['credential_missing', administrator],
      ['credential_unusable', administrator],
      ['egress_denied', administrator],
      ['operation_unavailable', administrator],
      ['too_many_targets', other],
      ['targets_missing', other],
      ['duplicate_targets', other],
      ['upstream_changed', 'Give the correlation ID corr-1 to the operator.'],
    ] as const) {
      const answer = preparationErrorAnswer(record('failed', { errorCode }));
      expect(toCallToolResult(answer, 'corr-1'), errorCode).toMatchObject({ content: [{ text: `${answer.text} ${sentence}` }, {}], structuredContent: { ...answer.structured, code: errorCode } });
    }
  });

  it('SEC-11 a failed read says who can help, by its code; a code that is not listed is internal', () => {
    for (const [errorCode, code, sentence] of [
      ['busy', 'busy', 'Wait 60 seconds and call it again.'],
      ['credential_missing', 'credential_missing', 'Ask whoever administers this installation.'],
      ['http_status', 'http_status', 'Give the correlation ID corr-1 to the operator.'],
      ['not_bound', 'internal', 'Give the correlation ID corr-1 to the operator.'],
      ['constructor', 'internal', 'Give the correlation ID corr-1 to the operator.'],
    ] as const) {
      expect(toCallToolResult({ text: 'It failed.', isError: true, auditDetails: { errorCode } }, 'corr-1'), errorCode).toEqual({
        isError: true,
        content: [{ type: 'text', text: `It failed. ${sentence}` }],
        structuredContent: { code },
      });
    }
    expect(toCallToolResult({ text: 'It failed.', isError: true }, 'corr-1').structuredContent).toEqual({ code: 'internal' });
  });
});
