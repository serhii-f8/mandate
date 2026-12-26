// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { CodeHttpRequest, CodeHttpResponse, CodeWriteContext } from '@mandate/connector-sdk';
import { setState } from './state.ts';

/** A write context that answers `ctx.http.send` from a queue and keeps what was sent. */
function fake(answers: readonly CodeHttpResponse[], direction: CodeWriteContext['direction'] = 'forward'): { ctx: CodeWriteContext; sent: CodeHttpRequest[] } {
  const queue = [...answers];
  const sent: CodeHttpRequest[] = [];
  const send = (request: CodeHttpRequest): Promise<CodeHttpResponse> => {
    sent.push(request);
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error('unexpected extra request'));
    return Promise.resolve(next);
  };
  return { ctx: { http: { send }, signal: new AbortController().signal, connection: { id: 'gitlab' }, direction }, sent };
}

const ok: CodeHttpResponse = { ok: true, status: 200, json: {} };

describe('OPS-5 OPS-6 GitLab issue state writer', () => {
  it('OPS-5 sends state_event close for closed and reopen for opened, one PUT per record, built from the record', async () => {
    const f = fake([ok, ok]);
    const outcomes = await setState(
      f.ctx,
      [
        { iid: 7, project_id: 42, state: 'closed' },
        { iid: 9, project_id: 42, state: 'opened' },
      ],
      {},
    );
    expect(outcomes).toEqual(['ok', 'ok']);
    expect(f.sent).toEqual([
      { method: 'PUT', path: '/api/v4/projects/42/issues/7', body: { state_event: 'close' } },
      { method: 'PUT', path: '/api/v4/projects/42/issues/9', body: { state_event: 'reopen' } },
    ]);
  });

  it('EXE-8 a rollback writes the state of the record, not the state of the arguments', async () => {
    const f = fake([ok], 'rollback');
    const outcomes = await setState(f.ctx, [{ iid: 7, project_id: 42, state: 'opened' }], { project: 42, iids: ['7'], changes: { state: 'closed' } });
    expect(outcomes).toEqual(['ok']);
    expect(f.sent[0]?.body).toEqual({ state_event: 'reopen' });
  });

  it('OPS-5 the project comes from the carried project_id, never from the arguments', async () => {
    const f = fake([ok]);
    await setState(f.ctx, [{ iid: 7, project_id: 42, state: 'closed' }], { project: 99 });
    expect(f.sent[0]?.path).toBe('/api/v4/projects/42/issues/7');
  });

  it('OPS-5 an issue id given as a decimal string addresses the same issue', async () => {
    const f = fake([ok]);
    expect(await setState(f.ctx, [{ iid: '7', project_id: 42, state: 'closed' }], {})).toEqual(['ok']);
    expect(f.sent[0]?.path).toBe('/api/v4/projects/42/issues/7');
  });

  it.each([
    ['no state', { iid: 7, project_id: 42 }],
    ['an unknown state', { iid: 7, project_id: 42, state: 'close' }],
    ['a state that is not a string', { iid: 7, project_id: 42, state: true }],
    ['no project', { iid: 7, state: 'closed' }],
    ['a project path', { iid: 7, project_id: 'acme/website', state: 'closed' }],
    ['a project that is not a positive integer', { iid: 7, project_id: 0, state: 'closed' }],
    ['no issue id', { project_id: 42, state: 'closed' }],
    ['an issue id with a path in it', { iid: '7/notes', project_id: 42, state: 'closed' }],
    ['an issue id with a leading zero', { iid: '07', project_id: 42, state: 'closed' }],
    ['a fractional issue id', { iid: 7.5, project_id: 42, state: 'closed' }],
  ])('OPS-5 a record with %s fails and nothing is sent for it', async (_what, record) => {
    const f = fake([]);
    expect(await setState(f.ctx, [record], {})).toEqual(['failed']);
    expect(f.sent).toEqual([]);
  });

  it('OPS-5 a definite refusal fails that record only; the next record is still sent', async () => {
    const f = fake([{ ok: false, code: 'http_status', status: 403 }, ok]);
    const outcomes = await setState(
      f.ctx,
      [
        { iid: 7, project_id: 42, state: 'closed' },
        { iid: 9, project_id: 42, state: 'closed' },
      ],
      {},
    );
    expect(outcomes).toEqual(['failed', 'ok']);
    expect(f.sent).toHaveLength(2);
  });

  it.each([
    ['a 429', { ok: false, code: 'http_status', status: 429 }],
    ['a 503', { ok: false, code: 'http_status', status: 503 }],
    ['a timeout', { ok: false, code: 'timeout' }],
    ['a network error', { ok: false, code: 'network' }],
    ['a busy connection', { ok: false, code: 'busy' }],
  ] as const)('OPS-6 %s is retriable and stops sending: the later records are retriable too', async (_what, answer) => {
    const f = fake([ok, answer]);
    const outcomes = await setState(
      f.ctx,
      [
        { iid: 1, project_id: 42, state: 'closed' },
        { iid: 2, project_id: 42, state: 'closed' },
        { iid: 3, project_id: 42, state: 'closed' },
        { iid: 4, state: 'closed' },
      ],
      {},
    );
    // The malformed record stays a definite failure: it can never be sent.
    expect(outcomes).toEqual(['ok', 'retriable', 'retriable', 'failed']);
    expect(f.sent).toHaveLength(2);
  });

  it('OPS-5 a 2xx is ok whatever the answer holds: the verify read of core decides', async () => {
    const f = fake([{ ok: true, status: 200, json: { state: 'opened' } }]);
    expect(await setState(f.ctx, [{ iid: 7, project_id: 42, state: 'closed' }], {})).toEqual(['ok']);
  });

  it('OPS-5 no outcome list is shorter or longer than the records', async () => {
    const f = fake([]);
    expect(await setState(f.ctx, [], {})).toEqual([]);
  });
});
