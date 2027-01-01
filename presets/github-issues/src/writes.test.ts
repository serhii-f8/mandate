// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { CodeWriteOperation, WriteRecord } from '@mandate/connector-sdk';
import type { RecordedExchange } from '@mandate/testing';
import { recording, replay, type ReplayExchange } from '../test/replay.ts';
import { setLabels } from './labels.ts';
import { closeMilestones } from './milestones.ts';
import { updateFields } from './update.ts';

const ARGS = { scope: 'acme/website' };
const REPO = '/repos/acme/website';
const rec = (id: number, values: Record<string, unknown>, scope = 'acme/website'): WriteRecord => ({ id: String(id), scope, ...values });
const exchange = (method: string, path: string, body: unknown, status = 200, answer: unknown = {}): RecordedExchange => ({ request: { method, path: `${REPO}${path}`, body }, response: { status, body: answer } });
const list = (path: string, page: number, answer: unknown, status = 200, more: Record<string, string> = {}): RecordedExchange => ({
  request: { method: 'GET', path: `${REPO}${path}`, query: { ...more, per_page: '100', page: String(page) } },
  response: { status, body: answer },
});
const milestones = (answer: unknown, status = 200, page = 1): RecordedExchange => list('/milestones', page, answer, status, { state: 'all' });
const milestone = (number: number, title: string): Record<string, unknown> => ({ number, title, state: 'open', due_on: null, url: `https://github-api.example.test${REPO}/milestones/${String(number)}` });
const patch = (n: number, body: unknown, status = 200): RecordedExchange => exchange('PATCH', `/issues/${String(n)}`, body, status);
const labels = (names: readonly string[], page = 1, status = 200): RecordedExchange => list('/labels', page, names.map((name, i) => ({ id: i + 1, name })), status);
const put = (n: number, names: readonly string[], status = 200): RecordedExchange => exchange('PUT', `/issues/${String(n)}/labels`, { labels: names }, status, []);
const close = (n: number, state: string, status = 200): RecordedExchange => exchange('PATCH', `/milestones/${String(n)}`, { state }, status);

/** For each writer: a record it writes, and the one exchange that writes it. */
const WRITERS: [string, CodeWriteOperation['write'], (n: number, scope?: string) => WriteRecord, (n: number, status?: number) => RecordedExchange][] = [
  ['update_fields', updateFields, (n, scope) => rec(n, { title: 'x' }, scope), (n, status) => patch(n, { title: 'x' }, status)],
  ['set_labels', setLabels, (n, scope) => rec(n, { labels: [] }, scope), (n, status) => put(n, [], status)],
  ['close_milestones', closeMilestones, (n, scope) => rec(n, { open: false }, scope), (n, status) => close(n, 'closed', status)],
];

describe.each(WRITERS)('OPS-6 GitHub writer %s', (_name, write, record, sent) => {
  it('POL-2 a record of another repository, or a call without a valid scope, is failed and nothing is sent', async () => {
    const r = replay([sent(3)]);
    expect(await write(r.ctx, [record(1, 'acme/internal'), record(2, 'Acme/website'), { ...record(4), scope: undefined }, record(3)], ARGS)).toEqual(['failed', 'failed', 'failed', 'ok']);
    for (const args of [{}, { scope: 'acme' }, { scope: 'acme/website/x' }, { scope: '../website' }, { scope: 'acme/..' }, { scope: ['acme/website'] }]) {
      expect(await write(r.ctx, [record(1)], args), JSON.stringify(args)).toEqual(['failed']);
    }
    expect(r.calls()).toBe(1);
  });

  it('OPS-5 a malformed id fails without a request, and an empty batch sends nothing', async () => {
    const r = replay([]);
    const bad = [1, '01', '0', '1/../2', '', undefined].map((id) => ({ ...record(1), id }));
    expect(await write(r.ctx, bad, ARGS)).toEqual(bad.map(() => 'failed'));
    expect(await write(r.ctx, [], ARGS)).toEqual([]);
    expect(r.calls()).toBe(0);
  });

  it('OPS-6 a retriable answer stops sending; a refusal, also a 403, a 410 or an unfollowed 301, fails that record and the batch goes on', async () => {
    for (const status of [429, 500, 503]) {
      const r = replay([sent(1), sent(2, status)]);
      expect(await write(r.ctx, [record(1), record(2), record(3)], ARGS), String(status)).toEqual(['ok', 'retriable', 'retriable']);
      expect(r.calls()).toBe(2);
    }
    for (const code of ['timeout', 'network', 'busy'] as const) {
      const lost: ReplayExchange = { request: sent(1).request, response: { code } };
      expect(await write(replay([lost]).ctx, [record(1), record(2)], ARGS), code).toEqual(['retriable', 'retriable']);
    }
    for (const status of [301, 403, 404, 410, 422]) {
      expect(await write(replay([sent(1, status), sent(2)]).ctx, [record(1), record(2)], ARGS), String(status)).toEqual(['failed', 'ok']);
    }
  });

  it('OPS-6 a 2xx the client could not read has landed and is ok, so core verifies it', async () => {
    expect(await write(replay([{ request: sent(1).request, response: { code: 'invalid_response', status: 200 } }]).ctx, [record(1)], ARGS)).toEqual(['ok']);
  });
});

describe('OPS-6 GitHub field writer', () => {
  it('OPS-6 sends the record values, the milestone by its number (update-fields-4)', async () => {
    const r = replay(await recording('write/update-fields-4'));
    expect(await updateFields(r.ctx, [rec(4, { title: 'Website issue 4 (changed)', state: 'open', milestone: '1.1' })], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('OPS-6 null removes the milestone without a lookup, and the list is read once for the batch', async () => {
    const r = replay([patch(1, { milestone: null }), milestones([milestone(1, '1.0'), milestone(7, '1.1')]), milestones([], 200, 2), patch(2, { milestone: 7 }), patch(3, { state: 'closed', milestone: 1 })]);
    expect(await updateFields(r.ctx, [rec(1, { milestone: null }), rec(2, { milestone: '1.1' }), rec(3, { state: 'closed', milestone: '1.0' })], ARGS)).toEqual(['ok', 'ok', 'ok']);
    expect(r.pending()).toBe(0);
  });

  it('PSET-10 a title no milestone has, or two have, fails the record unsent; the others are written', async () => {
    const recorded = replay(await recording('write/update-fields-unknown-milestone'));
    expect(await updateFields(recorded.ctx, [rec(4, { title: 'x', milestone: 'no-such-milestone' })], ARGS)).toEqual(['failed']);
    expect(recorded.calls()).toBe(2);
    const r = replay([milestones([milestone(1, '1.0'), milestone(2, '1.0'), milestone(3, '1.1')]), milestones([], 200, 2), patch(2, { milestone: 3 })]);
    expect(await updateFields(r.ctx, [rec(1, { milestone: '1.0' }), rec(2, { milestone: '1.1' })], ARGS)).toEqual(['failed', 'ok']);
  });

  it('OPS-6 a failed milestone lookup decides like a write: retriable on 5xx, failed on 403 or a malformed list', async () => {
    const two = [rec(1, { milestone: '1.0' }), rec(2, { milestone: '1.0' })];
    for (const [lookup, outcome] of [[[milestones(null, 503)], 'retriable'], [[milestones(null, 403)], 'failed'], [[milestones([{ number: 1 }]), milestones([], 200, 2)], 'failed']] as const) {
      const r = replay(lookup);
      expect(await updateFields(r.ctx, two, ARGS)).toEqual([outcome, outcome]);
      expect(r.pending()).toBe(0);
    }
  });

  it('OPS-5 a malformed value, or nothing to write, fails the record without a request', async () => {
    const r = replay([]);
    const records = [rec(1, {}), rec(1, { title: '' }), rec(1, { title: 7 }), rec(1, { state: 'merged' }), rec(1, { state: 'all' }), rec(1, { milestone: 3 }), rec(1, { milestone: '' })];
    expect(await updateFields(r.ctx, records, ARGS)).toEqual(records.map(() => 'failed'));
    expect(r.calls()).toBe(0);
  });
});

describe('OPS-6 GitHub label writer', () => {
  it('OPS-6 puts the complete set by name after reading the label list (set-labels-4)', async () => {
    const r = replay(await recording('write/set-labels-4'));
    expect(await setLabels(r.ctx, [rec(4, { labels: ['bug', 'docs'] })], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('OPS-5 an unknown name, also one that differs in case only, is refused unsent (set-labels-unknown-name)', async () => {
    for (const names of [['feature', 'no-such-label'], ['Bug']]) {
      const r = replay(await recording('write/set-labels-unknown-name'));
      expect(await setLabels(r.ctx, [rec(4, { labels: names })], ARGS), names.join()).toEqual(['failed']);
      expect(r.calls()).toBe(2);
    }
  });

  it('OPS-6 the list is read once for the batch, past a short page to the empty one, and not at all for an empty set', async () => {
    const first = Array.from({ length: 100 }, (_, i) => `l-${String(i)}`);
    const r = replay([put(1, []), labels(first.slice(0, 40)), labels(['zz'], 2), labels([], 3), put(2, ['l-5', 'zz']), put(3, ['l-1'])]);
    expect(await setLabels(r.ctx, [rec(1, { labels: [] }), rec(2, { labels: ['l-5', 'zz'] }), rec(3, { labels: ['l-1'] })], ARGS)).toEqual(['ok', 'ok', 'ok']);
    expect(r.pending()).toBe(0);
  });

  it('PSET-10 a list out of order, with a repeated name or malformed, fails the record unsent', async () => {
    const r = replay([]);
    const records = [['triage', 'bug'], ['bug', 'bug'], 'bug', [1], undefined].map((value) => rec(1, { labels: value }));
    expect(await setLabels(r.ctx, records, ARGS)).toEqual(records.map(() => 'failed'));
    expect(r.calls()).toBe(0);
  });

  it('OPS-6 a failed label list decides the group, and a list with more than 20 pages of entries fails it', async () => {
    const two = [rec(1, { labels: ['bug'] }), rec(2, { labels: ['bug'] })];
    expect(await setLabels(replay([labels([], 1, 502)]).ctx, two, ARGS)).toEqual(['retriable', 'retriable']);
    expect(await setLabels(replay([labels([], 1, 403)]).ctx, two, ARGS)).toEqual(['failed', 'failed']);
    expect(await setLabels(replay([list('/labels', 1, [{ id: 1 }]), labels([], 2)]).ctx, two, ARGS)).toEqual(['failed', 'failed']);
    const r = replay(Array.from({ length: 21 }, (_, p) => labels(Array.from({ length: 100 }, (_unused, i) => `l-${String(p)}-${String(i)}`), p + 1)));
    expect(await setLabels(r.ctx, [rec(1, { labels: ['l-0-1'] })], ARGS)).toEqual(['failed']);
    expect(r.calls()).toBe(21);
  });
});

describe('EXE-8 GitHub milestone writer', () => {
  it('OPS-6 closes by number, and a rollback restores the state read before', async () => {
    for (const [name, id, open, direction] of [['close-milestone', 2, false, 'forward'], ['rollback-milestone-open-before', 2, true, 'rollback'], ['rollback-milestone-closed-before', 1, false, 'rollback']] as const) {
      const r = replay(await recording(`write/${name}`), direction);
      expect(await closeMilestones(r.ctx, [rec(id, { open })], ARGS), name).toEqual(['ok']);
      expect(r.pending(), name).toBe(0);
    }
  });

  it('OPS-5 an unknown number is failed (close-milestone-unknown)', async () => {
    expect(await closeMilestones(replay(await recording('write/close-milestone-unknown')).ctx, [rec(77, { open: false })], ARGS)).toEqual(['failed']);
  });

  it('EXE-8 only a rollback reopens, and open must be a boolean', async () => {
    const r = replay([]);
    expect(await closeMilestones(r.ctx, [rec(2, { open: true }), rec(2, { open: 'false' }), rec(2, {}), rec(2, { state: 'closed' })], ARGS)).toEqual(['failed', 'failed', 'failed', 'failed']);
    expect(r.calls()).toBe(0);
  });
});
