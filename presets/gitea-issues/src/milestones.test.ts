// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';
import { recording, replay } from '../test/replay.ts';
import { closeMilestones } from './milestones.ts';

const ARGS = { scope: 'acme/website', ids: ['2'], changes: { open: false } };

/** A milestone as Gitea answers it. */
const milestone = (id: number, title: string, state: string): Record<string, unknown> => ({ id, title, description: '', state, open_issues: 0, closed_issues: 0, closed_at: null, due_on: null });

const get = (id: number, status: number, body: unknown): RecordedExchange => ({ request: { method: 'GET', path: `/repos/acme/website/milestones/${id}` }, response: { status, body } });
const patch = (id: number, state: string, status = 200): RecordedExchange => ({
  request: { method: 'PATCH', path: `/repos/acme/website/milestones/${id}`, body: { state } },
  response: { status, body: milestone(id, 'x', state) },
});

/** A record as core builds it: the `id` the read answered, the carried `scope`, then `open`. */
const rec = (id: number, open: unknown, scope = 'acme/website'): Record<string, unknown> => ({ id: String(id), scope, open });

describe('OPS-5 OPS-6 Gitea milestone writer', () => {
  it('OPS-6 closes an open milestone: reads it by ID, then sets state closed (close-milestone)', async () => {
    const exchanges = await recording('write/close-milestone');
    expect(exchanges.map((e) => [e.request.method, e.request.path, e.request.body])).toEqual([
      ['GET', '/repos/acme/website/milestones/2', undefined],
      ['PATCH', '/repos/acme/website/milestones/2', { state: 'closed' }],
    ]);
    const r = replay(exchanges);
    expect(await closeMilestones(r.ctx, [rec(2, false)], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('EXE-8 a rollback record of a milestone that was open before reopens it (rollback-milestone-open-before)', async () => {
    const r = replay(await recording('write/rollback-milestone-open-before'));
    // The arguments still describe the forward change; the record holds the value to restore.
    expect(await closeMilestones(r.ctx, [rec(2, true)], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('EXE-8 a rollback record of a milestone that was closed beforehand leaves it closed (rollback-milestone-closed-before)', async () => {
    const exchanges = await recording('write/rollback-milestone-closed-before');
    expect(exchanges.map((e) => (e.response.body as { state: string }).state)).toEqual(['closed', 'closed']);
    expect(exchanges[1]?.request.body).toEqual({ state: 'closed' });
    const r = replay(exchanges);
    expect(await closeMilestones(r.ctx, [rec(1, false)], { ...ARGS, ids: ['1'] })).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('POL-2 the ID of a milestone of another repository is not written: Gitea does not know it under this scope (close-milestone-other-repository)', async () => {
    const exchanges = await recording('write/close-milestone-other-repository');
    expect(exchanges.map((e) => [e.request.method, e.request.path, e.response.status])).toEqual([['GET', '/repos/acme/website/milestones/3', 404]]);
    const r = replay(exchanges);
    expect(await closeMilestones(r.ctx, [rec(3, false)], { ...ARGS, ids: ['3'] })).toEqual(['failed']);
    expect(r.calls()).toBe(1);
  });

  it('OPS-5 a milestone Gitea found by title instead of by ID is not written', async () => {
    // No milestone of the repository has the ID 7 any more; one is titled "7", and Gitea answers that one.
    const r = replay([get(7, 200, milestone(12, '7', 'open')), get(8, 200, { message: 'no milestone' }), get(9, 404, null), get(3, 200, milestone(3, '2.0', 'open')), patch(3, 'closed')]);
    expect(await closeMilestones(r.ctx, [rec(7, false), rec(8, false), rec(9, false), rec(3, false)], ARGS)).toEqual(['failed', 'failed', 'failed', 'ok']);
    expect(r.pending()).toBe(0);
  });

  it('POL-2 a record of another repository than the scope of the call is failed and nothing is sent for it', async () => {
    const r = replay([]);
    expect(await closeMilestones(r.ctx, [rec(2, false, 'acme/internal'), rec(2, false, 'Acme/website'), { id: '2', open: false }], ARGS)).toEqual(['failed', 'failed', 'failed']);
    for (const args of [{}, { scope: 'acme' }, { scope: 'acme/website/x' }, { scope: '../website' }, { owner: 'acme', repo: 'website' }]) {
      expect(await closeMilestones(r.ctx, [rec(2, false)], args), JSON.stringify(args)).toEqual(['failed']);
    }
    expect(r.calls()).toBe(0);
  });

  it('OPS-5 a malformed record fails without a request', async () => {
    const r = replay([]);
    const records = [rec(2, 'false'), rec(2, null), rec(2, undefined), { id: 2, scope: 'acme/website', open: false }, { id: '1.0', scope: 'acme/website', open: false }, { id: '2/../3', scope: 'acme/website', open: false }, { id: '2', scope: 'acme/website', state: 'closed' }];
    expect(await closeMilestones(r.ctx, records, ARGS)).toEqual(records.map(() => 'failed'));
    expect(r.calls()).toBe(0);
  });

  it('OPS-6 a retriable answer to the read or to the PATCH stops sending; a refusal fails that record and the batch goes on', async () => {
    const readDown = replay([get(1, 503, null)]);
    expect(await closeMilestones(readDown.ctx, [rec(1, false), rec(2, false)], ARGS)).toEqual(['retriable', 'retriable']);
    expect(readDown.calls()).toBe(1);
    const patchDown = replay([get(1, 200, milestone(1, '1.0', 'open')), patch(1, 'closed', 502)]);
    expect(await closeMilestones(patchDown.ctx, [rec(1, false), rec(2, false)], ARGS)).toEqual(['retriable', 'retriable']);
    expect(patchDown.calls()).toBe(2);
    const refused = replay([get(1, 200, milestone(1, '1.0', 'open')), patch(1, 'closed', 403), get(2, 200, milestone(2, '1.1', 'open')), patch(2, 'closed')]);
    expect(await closeMilestones(refused.ctx, [rec(1, false), rec(2, false)], ARGS)).toEqual(['failed', 'ok']);
    expect(refused.pending()).toBe(0);
  });

  it('OPS-6 an empty batch sends nothing', async () => {
    const r = replay([]);
    expect(await closeMilestones(r.ctx, [], ARGS)).toEqual([]);
    expect(r.calls()).toBe(0);
  });
});
