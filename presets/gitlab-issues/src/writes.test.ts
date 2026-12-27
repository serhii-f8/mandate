// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { CodeHttpResponse } from '@mandate/connector-sdk';
import { fake, milestone, ok, status } from '../test/fake.ts';
import { comment } from './comment.ts';
import { writeOutcome } from './gitlab.ts';
import { setLabels } from './labels.ts';
import { closeMilestones } from './milestones.ts';
import { updateFields } from './update.ts';

const ARGS = { scope: '42', ids: ['7'], changes: { state: 'closed' } };
const RETRIABLE: readonly (readonly [string, CodeHttpResponse])[] = [
  ['a 429', status(429)],
  ['a 503', status(503)],
  ['a timeout', { ok: false, code: 'timeout' }],
  ['a network error', { ok: false, code: 'network' }],
  ['a busy connection', { ok: false, code: 'busy' }],
];

describe('OPS-5 OPS-6 issues.update_fields writer', () => {
  it('OPS-5 sends state_event close for closed and reopen for opened, one PUT per record, the project from the scope of the call', async () => {
    const f = fake([ok(), ok()]);
    const outcomes = await updateFields(
      f.ctx,
      [
        { id: '7', project: '42', state: 'closed' },
        { id: '9', project: '42', state: 'opened' },
      ],
      ARGS,
    );
    expect(outcomes).toEqual(['ok', 'ok']);
    expect(f.sent).toEqual([
      { method: 'PUT', path: '/api/v4/projects/42/issues/7', body: { state_event: 'close' } },
      { method: 'PUT', path: '/api/v4/projects/42/issues/9', body: { state_event: 'reopen' } },
    ]);
  });

  it('OPS-5 a title, a state and a milestone go out in one PUT; the milestone title is looked up once per batch, among the project\'s and its groups\' milestones', async () => {
    const f = fake([ok([milestone(31, 2, { title: '1.1' })]), ok(), ok()]);
    const outcomes = await updateFields(
      f.ctx,
      [
        { id: '7', project: 'acme/website', title: 'New title', state: 'closed', milestone: '1.1' },
        { id: '8', project: 'acme/website', milestone: '1.1' },
      ],
      { ...ARGS, scope: 'acme/website' },
    );
    expect(outcomes).toEqual(['ok', 'ok']);
    expect(f.sent).toEqual([
      { method: 'GET', path: '/api/v4/projects/acme%2Fwebsite/milestones', query: { title: '1.1', include_ancestors: true, per_page: 100 } },
      { method: 'PUT', path: '/api/v4/projects/acme%2Fwebsite/issues/7', body: { title: 'New title', state_event: 'close', milestone_id: 31 } },
      { method: 'PUT', path: '/api/v4/projects/acme%2Fwebsite/issues/8', body: { milestone_id: 31 } },
    ]);
  });

  it('OPS-5 a milestone of null removes it, without a lookup', async () => {
    const f = fake([ok()]);
    expect(await updateFields(f.ctx, [{ id: '7', project: '42', milestone: null }], ARGS)).toEqual(['ok']);
    expect(f.sent).toEqual([{ method: 'PUT', path: '/api/v4/projects/42/issues/7', body: { milestone_id: null } }]);
  });

  it.each([
    ['no milestone has the title', []],
    ['two milestones have the title', [milestone(31, 2, { title: '1.1' }), milestone(40, 1, { title: '1.1', project_id: undefined, group_id: 2 })]],
    ['the answer names another title only', [milestone(31, 2, { title: '1.10' })]],
  ])('PSET-10 when %s the record fails and nothing is written: a name is never guessed', async (_what, list) => {
    const f = fake([ok(list)]);
    expect(await updateFields(f.ctx, [{ id: '7', project: '42', milestone: '1.1' }, { id: '8', project: '42', milestone: '1.1' }], ARGS)).toEqual(['failed', 'failed']);
    // One lookup, no PUT.
    expect(f.lines()).toEqual(['GET /api/v4/projects/42/milestones']);
  });

  it('EXE-8 a rollback writes the values of the record, not those of the arguments, and restores a title the schema would not let a caller write', async () => {
    const f = fake([ok()], 'rollback');
    const outcomes = await updateFields(f.ctx, [{ id: '7', project: '42', state: 'opened', title: 'old\ttitle' }], { ...ARGS, changes: { state: 'closed', title: 'New' } });
    expect(outcomes).toEqual(['ok']);
    expect(f.sent[0]?.body).toEqual({ title: 'old\ttitle', state_event: 'reopen' });
    // Going forward the same title is refused.
    const g = fake([]);
    expect(await updateFields(g.ctx, [{ id: '7', project: '42', title: 'old\ttitle' }], ARGS)).toEqual(['failed']);
  });

  it('POL-2 PSET-10 a record whose project, as GitLab answered it, is not the scope of the call fails and nothing is sent; without a valid scope nothing is sent at all', async () => {
    const f = fake([ok()]);
    expect(await updateFields(f.ctx, [{ id: '7', project: '43', state: 'closed' }, { id: '8', state: 'closed' }, { id: '9', project: '42', state: 'closed' }], ARGS)).toEqual(['failed', 'failed', 'ok']);
    expect(f.lines()).toEqual(['PUT /api/v4/projects/42/issues/9']);
    for (const scope of [undefined, 42, 'website', 'acme/../x']) {
      const g = fake([]);
      expect(await updateFields(g.ctx, [{ id: '7', project: '42', state: 'closed' }], { ...ARGS, scope })).toEqual(['failed']);
      expect(g.sent).toEqual([]);
    }
  });

  it('POL-2 the project a record carries is what GitLab answered, not the argument echoed: a record of another project is not written though its scope field says the scope of the call', async () => {
    const f = fake(Array.from({ length: 6 }, () => ok()));
    expect(await updateFields(f.ctx, [{ id: '7', scope: '42', project: '43', state: 'closed' }, { id: '8', scope: '42', state: 'closed' }], ARGS)).toEqual(['failed', 'failed']);
    expect(await setLabels(f.ctx, [{ id: '7', scope: '42', project: '43', labels: [] }, { id: '8', scope: '42', labels: [] }], ARGS)).toEqual(['failed', 'failed']);
    expect(await closeMilestones(f.ctx, [{ id: '2', scope: '42', project: '43', global_id: 31, open: false }, { id: '1', scope: '42', global_id: 30, open: false }], ARGS)).toEqual(['failed', 'failed']);
    expect(f.sent).toEqual([]);
    const g = fake([ok()]);
    expect(await updateFields(g.ctx, [{ id: '7', scope: 'acme/website', project: 'acme/website', state: 'closed' }], { ...ARGS, scope: 'acme/website' })).toEqual(['ok']);
  });

  it.each(['Fix footer ', ' Fix footer', ' '])('PSET-10 EXE-4 going forward a title with a space at an end (%j) fails and nothing is sent: GitLab would strip it, and the change-set would say the title did not change', async (title) => {
    const f = fake([ok()]);
    expect(await updateFields(f.ctx, [{ id: '7', project: '42', title }], ARGS)).toEqual(['failed']);
    expect(f.sent).toEqual([]);
  });

  it('EXE-8 a rollback restores a milestone by its title, through the same lookup, and removes one that was not there before', async () => {
    const f = fake([ok([milestone(30, 1, { title: '1.0' })]), ok(), ok()], 'rollback');
    const outcomes = await updateFields(f.ctx, [{ id: '7', project: '42', milestone: '1.0' }, { id: '8', project: '42', milestone: null }], { ...ARGS, changes: { milestone: '1.1' } });
    expect(outcomes).toEqual(['ok', 'ok']);
    expect(f.sent).toEqual([
      { method: 'GET', path: '/api/v4/projects/42/milestones', query: { title: '1.0', include_ancestors: true, per_page: 100 } },
      { method: 'PUT', path: '/api/v4/projects/42/issues/7', body: { milestone_id: 30 } },
      { method: 'PUT', path: '/api/v4/projects/42/issues/8', body: { milestone_id: null } },
    ]);
    // The milestone was deleted meanwhile: the record fails, nothing is written.
    const g = fake([ok([])], 'rollback');
    expect(await updateFields(g.ctx, [{ id: '7', project: '42', milestone: '1.0' }], ARGS)).toEqual(['failed']);
    expect(g.lines()).toEqual(['GET /api/v4/projects/42/milestones']);
  });

  it.each([
    ['no value to write', { id: '7', project: '42' }],
    ['an unknown state', { id: '7', project: '42', state: 'close' }],
    ['a state that is not a string', { id: '7', project: '42', state: true }],
    ['no issue id', { project: '42', state: 'closed' }],
    ['an issue id with a path in it', { id: '7/notes', project: '42', state: 'closed' }],
    ['an issue id with a leading zero', { id: '07', project: '42', state: 'closed' }],
    ['a fractional issue id', { id: 7.5, project: '42', state: 'closed' }],
    ['an empty title', { id: '7', project: '42', title: '' }],
    ['a milestone that is not a title', { id: '7', project: '42', milestone: 7 }],
  ])('OPS-5 a record with %s fails and nothing is sent for it', async (_what, record) => {
    const f = fake([]);
    expect(await updateFields(f.ctx, [record], ARGS)).toEqual(['failed']);
    expect(f.sent).toEqual([]);
  });

  it('OPS-5 a definite refusal fails that record only; a 2xx is ok whatever the answer holds', async () => {
    const f = fake([status(403), ok({ state: 'opened' })]);
    expect(await updateFields(f.ctx, [{ id: '7', project: '42', state: 'closed' }, { id: 9, project: '42', state: 'closed' }], ARGS)).toEqual(['failed', 'ok']);
    expect(f.sent).toHaveLength(2);
    expect(await updateFields(fake([]).ctx, [], ARGS)).toEqual([]);
  });

  it.each(RETRIABLE)('OPS-6 %s is retriable and stops sending: the later records are retriable too', async (_what, answer) => {
    const f = fake([ok(), answer]);
    const outcomes = await updateFields(
      f.ctx,
      [
        { id: '1', project: '42', state: 'closed' },
        { id: '2', project: '42', state: 'closed' },
        { id: '3', project: '42', state: 'closed' },
        { id: '4', state: 'closed' },
      ],
      ARGS,
    );
    // The malformed record stays a definite failure: it can never be sent.
    expect(outcomes).toEqual(['ok', 'retriable', 'retriable', 'failed']);
    expect(f.sent).toHaveLength(2);
  });

  it('OPS-6 a milestone lookup that cannot be answered now is retriable and stops the batch', async () => {
    const f = fake([status(503)]);
    expect(await updateFields(f.ctx, [{ id: '7', project: '42', milestone: '1.1' }, { id: '8', project: '42', state: 'closed' }], ARGS)).toEqual(['retriable', 'retriable']);
    expect(f.sent).toHaveLength(1);
  });
});

describe('OPS-5 OPS-6 issues.set_labels writer', () => {
  const LABELS = { scope: '42', ids: ['7'], changes: { labels: ['bug'] } };
  const list = (...names: string[]): CodeHttpResponse => ok(names.map((name, i) => ({ id: i + 1, name })));

  it('OPS-5 replaces the label set with one PUT per record, after one read of the label list, which asks for the labels of the groups too', async () => {
    const f = fake([list('bug', 'docs'), ok(), ok()]);
    const outcomes = await setLabels(f.ctx, [{ id: '7', project: '42', labels: ['bug', 'docs'] }, { id: '8', project: '42', labels: [] }], LABELS);
    expect(outcomes).toEqual(['ok', 'ok']);
    expect(f.sent).toEqual([
      { method: 'GET', path: '/api/v4/projects/42/labels', query: { include_ancestor_groups: true, page: 1, per_page: 100 } },
      { method: 'PUT', path: '/api/v4/projects/42/issues/7', body: { labels: ['bug', 'docs'] } },
      { method: 'PUT', path: '/api/v4/projects/42/issues/8', body: { labels: [] } },
    ]);
  });

  it('PSET-10 a name the project does not have is refused and nothing is written for that record: GitLab would create the label', async () => {
    const f = fake([list('bug', 'docs'), ok()]);
    const outcomes = await setLabels(f.ctx, [{ id: '7', project: '42', labels: ['bug', 'new'] }, { id: '8', project: '42', labels: ['Bug'] }, { id: '9', project: '42', labels: ['docs'] }], LABELS);
    expect(outcomes).toEqual(['failed', 'failed', 'ok']);
    expect(f.lines()).toEqual(['GET /api/v4/projects/42/labels', 'PUT /api/v4/projects/42/issues/9']);
  });

  it('OPS-5 the label list is read page by page until a short page', async () => {
    const full = ok(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `l${String(i)}` })));
    const f = fake([full, list('last'), ok()]);
    expect(await setLabels(f.ctx, [{ id: '7', project: '42', labels: ['l5', 'last'] }], LABELS)).toEqual(['ok']);
    expect(f.sent.slice(0, 2).map((r) => r.query)).toEqual([{ include_ancestor_groups: true, page: 1, per_page: 100 }, { include_ancestor_groups: true, page: 2, per_page: 100 }]);
  });

  it('OPS-5 a label list that never ends, or that is not a list of names, fails every record and writes nothing', async () => {
    const full = ok(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `l${String(i)}` })));
    const f = fake(Array.from({ length: 20 }, () => full));
    expect(await setLabels(f.ctx, [{ id: '7', project: '42', labels: ['l1'] }], LABELS)).toEqual(['failed']);
    expect(f.sent).toHaveLength(20);
    const g = fake([ok({ message: 'no' })]);
    expect(await setLabels(g.ctx, [{ id: '7', project: '42', labels: ['bug'] }, { id: '8', project: '42', labels: ['bug'] }], LABELS)).toEqual(['failed', 'failed']);
    expect(g.sent).toHaveLength(1);
  });

  it('PSET-10 EXE-4 going forward a set that is not in the order the reads return fails and nothing is sent: core would compare by order, report no change and skip the rollback', async () => {
    const f = fake([list('bug', 'docs'), ok(), ok()]);
    expect(await setLabels(f.ctx, [{ id: '7', project: '42', labels: ['docs', 'bug'] }, { id: '8', project: '42', labels: ['bug', 'docs'] }], LABELS)).toEqual(['failed', 'ok']);
    expect(f.lines()).toEqual(['GET /api/v4/projects/42/labels', 'PUT /api/v4/projects/42/issues/8']);
    // The order is by code point, as the reads sort: U+FF5E before U+1F600, which UTF-16 units would put the other way round.
    const g = fake([list('\uff5e', '\u{1f600}'), ok(), ok()]);
    expect(await setLabels(g.ctx, [{ id: '7', project: '42', labels: ['\u{1f600}', '\uff5e'] }, { id: '8', project: '42', labels: ['\uff5e', '\u{1f600}'] }], LABELS)).toEqual(['failed', 'ok']);
    expect(g.lines()).toEqual(['GET /api/v4/projects/42/labels', 'PUT /api/v4/projects/42/issues/8']);
  });

  it('PSET-10 a rollback never creates a label again that was deleted meanwhile: a name the project no longer has fails the record and nothing is written', async () => {
    const f = fake([list('bug')], 'rollback');
    expect(await setLabels(f.ctx, [{ id: '7', project: '42', labels: ['docs'] }], LABELS)).toEqual(['failed']);
    expect(f.lines()).toEqual(['GET /api/v4/projects/42/labels']);
  });

  it.each(['forward', 'rollback'] as const)('OPS-5 an empty set is written without reading the label list (%s): there is no name to check', async (direction) => {
    const f = fake([ok(), ok()], direction);
    expect(await setLabels(f.ctx, [{ id: '7', project: '42', labels: [] }, { id: '8', project: '42', labels: [] }], LABELS)).toEqual(['ok', 'ok']);
    expect(f.sent).toEqual([
      { method: 'PUT', path: '/api/v4/projects/42/issues/7', body: { labels: [] } },
      { method: 'PUT', path: '/api/v4/projects/42/issues/8', body: { labels: [] } },
    ]);
  });

  it('OPS-6 a PUT of labels that was answered with a 2xx nobody could read counts as landed: the verify read decides', async () => {
    const f = fake([list('bug'), { ok: false, code: 'invalid_response' }]);
    expect(await setLabels(f.ctx, [{ id: '7', project: '42', labels: ['bug'] }], LABELS)).toEqual(['ok']);
    expect(writeOutcome({ ok: false, code: 'invalid_response' })).toBe('ok');
    expect(writeOutcome(status(302))).toBe('failed');
  });

  it('EXE-8 a rollback restores the set of the record', async () => {
    const f = fake([list('bug', 'docs'), ok()], 'rollback');
    expect(await setLabels(f.ctx, [{ id: '7', project: '42', labels: ['docs'] }], LABELS)).toEqual(['ok']);
    expect(f.sent[1]?.body).toEqual({ labels: ['docs'] });
  });

  it('POL-2 PSET-10 a record of another project, or without a list of names, fails and nothing is sent for it', async () => {
    const f = fake([]);
    const outcomes = await setLabels(f.ctx, [{ id: '7', project: '43', labels: ['bug'] }, { id: '7', project: '42' }, { id: '7', project: '42', labels: 'bug' }, { id: '7', project: '42', labels: ['a,b'] }, { id: '0', project: '42', labels: [] }], LABELS);
    expect(outcomes).toEqual(['failed', 'failed', 'failed', 'failed', 'failed']);
    expect(f.sent).toEqual([]);
    expect(await setLabels(fake([]).ctx, [{ id: '7', project: '42', labels: [] }], { ...LABELS, scope: 'website' })).toEqual(['failed']);
  });

  it.each(RETRIABLE)('OPS-6 %s on the label list or on a PUT is retriable and stops sending', async (_what, answer) => {
    const f = fake([answer]);
    expect(await setLabels(f.ctx, [{ id: '7', project: '42', labels: ['bug'] }, { id: '8', project: '42', labels: ['bug'] }], LABELS)).toEqual(['retriable', 'retriable']);
    expect(f.sent).toHaveLength(1);
    const g = fake([list('bug'), answer]);
    expect(await setLabels(g.ctx, [{ id: '7', project: '42', labels: ['bug'] }, { id: '8', project: '42', labels: ['bug'] }, { id: '9', project: '43', labels: [] }], LABELS)).toEqual(['retriable', 'retriable', 'failed']);
    expect(g.sent).toHaveLength(2);
  });
});

describe('OPS-5 OPS-6 issues.close_milestone writer', () => {
  const CLOSE = { scope: '42', ids: ['2'], changes: { open: false } };

  it('OPS-5 closes each milestone with one PUT on the ID GitLab\'s path takes, which the record carries beside the number', async () => {
    const f = fake([ok(), ok()]);
    const outcomes = await closeMilestones(f.ctx, [{ id: '2', project: '42', global_id: 31, open: false }, { id: '1', project: '42', global_id: 30, open: false }], CLOSE);
    expect(outcomes).toEqual(['ok', 'ok']);
    expect(f.sent).toEqual([
      { method: 'PUT', path: '/api/v4/projects/42/milestones/31', body: { state_event: 'close' } },
      { method: 'PUT', path: '/api/v4/projects/42/milestones/30', body: { state_event: 'close' } },
    ]);
  });

  it('EXE-8 a rollback activates a milestone that was open before and leaves one that was closed before closed', async () => {
    const f = fake([ok(), ok()], 'rollback');
    const outcomes = await closeMilestones(f.ctx, [{ id: '2', project: '42', global_id: 31, open: true }, { id: '1', project: '42', global_id: 30, open: false }], CLOSE);
    expect(outcomes).toEqual(['ok', 'ok']);
    expect(f.sent.map((r) => r.body)).toEqual([{ state_event: 'activate' }, { state_event: 'close' }]);
  });

  it('OPS-5 going forward the operation only closes: a record that asks to open fails and nothing is sent', async () => {
    const f = fake([]);
    expect(await closeMilestones(f.ctx, [{ id: '2', project: '42', global_id: 31, open: true }], CLOSE)).toEqual(['failed']);
    expect(f.sent).toEqual([]);
  });

  it.each([
    ['another project', { id: '2', project: '43', global_id: 31, open: false }],
    ['no project', { id: '2', global_id: 31, open: false }],
    ['no carried ID', { id: '2', project: '42', open: false }],
    ['a carried ID that is not a positive integer', { id: '2', project: '42', global_id: '31/x', open: false }],
    ['no number', { project: '42', global_id: 31, open: false }],
    ['an open that is not a boolean', { id: '2', project: '42', global_id: 31, open: 'false' }],
  ])('POL-2 PSET-10 a record with %s fails and nothing is sent', async (_what, record) => {
    const f = fake([]);
    expect(await closeMilestones(f.ctx, [record], CLOSE)).toEqual(['failed']);
    expect(f.sent).toEqual([]);
  });

  it.each(RETRIABLE)('OPS-6 %s is retriable and stops sending; a 404 fails that record only', async (_what, answer) => {
    const f = fake([status(404), answer]);
    const records = [1, 2, 3].map((n) => ({ id: String(n), project: '42', global_id: 30 + n, open: false }));
    expect(await closeMilestones(f.ctx, records, CLOSE)).toEqual(['failed', 'retriable', 'retriable']);
    expect(f.sent).toHaveLength(2);
  });
});

describe('OPS-5 issues.comment call', () => {
  it('OPS-5 sends the text as body in one POST to the issue of the scope', async () => {
    const f = fake([{ ok: true, status: 201, json: {} }]);
    expect(await comment(f.ctx, { scope: '42', id: '3', body: 'Reproduced.' })).toEqual({ ok: true });
    expect(f.sent).toEqual([{ method: 'POST', path: '/api/v4/projects/42/issues/3/notes', body: { body: 'Reproduced.' } }]);
  });

  it('SEC-5 a quick action or another bad argument throws before anything is sent', async () => {
    const f = fake([]);
    await expect(comment(f.ctx, { scope: '42', id: '3', body: 'Done.\n/close' })).rejects.toThrow(TypeError);
    await expect(comment(f.ctx, { scope: '42', id: 3, body: 'x' })).rejects.toThrow(TypeError);
    expect(f.sent).toEqual([]);
  });

  it('POL-2 a project path is resolved first, as the reads do: a spelling that is not the project\'s own path posts nothing', async () => {
    const f = fake([ok({ id: 42, path_with_namespace: 'acme/website' }), { ok: true, status: 201, json: {} }]);
    expect(await comment(f.ctx, { scope: 'acme/website', id: '3', body: 'x' })).toEqual({ ok: true });
    expect(f.lines()).toEqual(['GET /api/v4/projects/acme%2Fwebsite', 'POST /api/v4/projects/acme%2Fwebsite/issues/3/notes']);
    const g = fake([ok({ id: 42, path_with_namespace: 'acme/website' })]);
    expect(await comment(g.ctx, { scope: 'Acme/Website', id: '3', body: 'x' })).toEqual({ ok: false, definite: true });
    expect(g.lines()).toEqual(['GET /api/v4/projects/Acme%2FWebsite']);
    // Whatever stops the project read, nothing was posted: the refusal is definite.
    for (const answer of [status(404), status(503), { ok: false, code: 'timeout' } as const, ok({ path_with_namespace: 'acme/website' })]) {
      const h = fake([answer]);
      expect(await comment(h.ctx, { scope: 'acme/website', id: '3', body: 'x' })).toEqual({ ok: false, definite: true });
      expect(h.sent).toHaveLength(1);
    }
  });

  it('EXE-4 a refusal is definite, also a 429; a timeout, a 5xx, a 3xx and a 2xx nobody could read leave the outcome open: nothing reads the comment back', async () => {
    const outcome = async (answer: CodeHttpResponse): Promise<unknown> => comment(fake([answer]).ctx, { scope: '42', id: '3', body: 'x' });
    expect(await outcome(status(404))).toEqual({ ok: false, definite: true });
    expect(await outcome(status(403))).toEqual({ ok: false, definite: true });
    expect(await outcome(status(429))).toEqual({ ok: false, definite: true });
    expect(await outcome({ ok: false, code: 'egress_denied' })).toEqual({ ok: false, definite: true });
    expect(await outcome(status(408))).toEqual({ ok: false, definite: false });
    expect(await outcome(status(502))).toEqual({ ok: false, definite: false });
    expect(await outcome(status(302))).toEqual({ ok: false, definite: false });
    expect(await outcome({ ok: false, code: 'timeout' })).toEqual({ ok: false, definite: false });
    // A proxy's login page is a 2xx too.
    expect(await outcome({ ok: false, code: 'invalid_response' })).toEqual({ ok: false, definite: false });
  });
});
