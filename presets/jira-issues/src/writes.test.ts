// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { CodeWriteOperation, WriteRecord } from '@mandate/connector-sdk';
import type { RecordedExchange } from '@mandate/testing';
import { recording, replay, type ReplayExchange } from '../test/replay.ts';
import { setLabels } from './labels.ts';
import { closeMilestones } from './milestones.ts';
import { pause, updateFields } from './update.ts';

const ARGS = { scope: 'WEB' };
const API = '/rest/api/3';
const PROJECT = { id: '10000', key: 'WEB', name: 'Website' };
const rec = (n: number, values: Record<string, unknown>, scope = 'WEB'): WriteRecord => ({ id: `WEB-${String(n)}`, scope, ...values });
const exchange = (method: string, path: string, body?: unknown, status = 204, answer?: unknown): RecordedExchange => ({
  request: { method, path: `${API}${path}`, ...(body === undefined ? {} : { body }) },
  response: { status, ...(answer === undefined ? {} : { body: answer }) },
});
const look = (n: number, more: { status?: string; versions?: string[]; project?: unknown; key?: string } = {}, code = 200): RecordedExchange => ({
  request: { method: 'GET', path: `${API}/issue/WEB-${String(n)}`, query: { fields: 'project,status,fixVersions' } },
  response: { status: code, body: { id: '1', key: more.key ?? `WEB-${String(n)}`, fields: { project: more.project ?? PROJECT, status: { id: '1', name: more.status ?? 'To Do' }, fixVersions: (more.versions ?? []).map((name) => ({ id: name, name })) } } },
});
const put = (n: number, fields: unknown, status = 204): RecordedExchange => exchange('PUT', `/issue/WEB-${String(n)}`, { fields }, status);
const transitions = (n: number, list: [string, string, boolean?][], status = 200): RecordedExchange =>
  exchange('GET', `/issue/WEB-${String(n)}/transitions`, undefined, status, { transitions: list.map(([id, name, isAvailable]) => ({ id, name: `to ${name}`, to: { id: '9', name }, ...(isAvailable === undefined ? {} : { isAvailable }) })) });
const move = (n: number, id: string, status = 204): RecordedExchange => exchange('POST', `/issue/WEB-${String(n)}/transitions`, { transition: { id } }, status);
const versions = (list: [number, string][], status = 200): RecordedExchange => exchange('GET', '/project/WEB/versions', undefined, status, list.map(([id, name]) => ({ id: String(id), name, released: false, archived: false, projectId: 10_000 })));
const project = exchange('GET', '/project/WEB', undefined, 200, PROJECT);
const version = (n: number, released: boolean, more: Record<string, unknown> = {}, status = 200): RecordedExchange => exchange('GET', `/version/${String(n)}`, undefined, status, { id: String(n), name: `v${String(n)}`, released, archived: false, projectId: 10_000, ...more });
const release = (n: number, released: boolean, status = 200): RecordedExchange => exchange('PUT', `/version/${String(n)}`, { released }, status, {});

/** For each writer: a record it writes, what it asks first per batch and per record, and the request that writes it. */
const WRITERS: [string, CodeWriteOperation['write'], (n: number, scope?: string) => WriteRecord, RecordedExchange[], (n: number) => RecordedExchange, (n: number, status?: number) => RecordedExchange][] = [
  ['update_fields', updateFields, (n, scope) => rec(n, { title: 'x' }, scope), [], look, (n, status) => put(n, { summary: 'x' }, status)],
  ['set_labels', setLabels, (n, scope) => rec(n, { labels: [] }, scope), [], look, (n, status) => put(n, { labels: [] }, status)],
  ['close_milestones', closeMilestones, (n, scope = 'WEB') => ({ id: String(n), scope, open: false }), [project], (n) => version(n, false), (n, status) => release(n, true, status)],
];

describe.each(WRITERS)('OPS-6 Jira writer %s', (_name, write, record, once, read, sent) => {
  it('POL-2 a record of another project, or a call without a valid scope, is failed and nothing is sent', async () => {
    const r = replay([...once, read(3), sent(3)]);
    expect(await write(r.ctx, [record(1, 'OPS'), { ...record(4), scope: undefined }, record(3)], ARGS)).toEqual(['failed', 'failed', 'ok']);
    const calls = r.calls();
    for (const args of [{}, { scope: 'web' }, { scope: 'WEB/..' }, { scope: ['WEB'] }, { scope: 'OPS' }]) expect(await write(r.ctx, [record(1)], args), JSON.stringify(args)).toEqual(['failed']);
    expect(r.calls()).toBe(calls);
  });

  it('OPS-5 a malformed id fails without a request, and an empty batch sends nothing', async () => {
    const r = replay([]);
    const bad = [1, 'web-1', 'WEB-0', 'WEB-1/../2', '01', '', undefined].map((id) => ({ ...record(1), id }));
    expect(await write(r.ctx, bad, ARGS)).toEqual(bad.map(() => 'failed'));
    expect(await write(r.ctx, [], ARGS)).toEqual([]);
    expect(r.calls()).toBe(0);
  });

  it('OPS-6 a retriable answer, to the read before or to the write, stops sending; a refusal fails that record only', async () => {
    for (const status of [429, 500, 503]) {
      const r = replay([...once, read(1), sent(1), read(2), sent(2, status)]);
      expect(await write(r.ctx, [record(1), record(2), record(3)], ARGS), String(status)).toEqual(['ok', 'retriable', 'retriable']);
      expect(r.pending()).toBe(0);
    }
    for (const code of ['timeout', 'network', 'busy'] as const) {
      const lost: ReplayExchange = { request: read(1).request, response: { code } };
      expect(await write(replay([...once, lost]).ctx, [record(1), record(2)], ARGS), code).toEqual(['retriable', 'retriable']);
    }
    for (const status of [302, 400, 401, 403, 404]) expect(await write(replay([...once, read(1), sent(1, status), read(2), sent(2)]).ctx, [record(1), record(2)], ARGS), String(status)).toEqual(['failed', 'ok']);
    const gone: ReplayExchange = { request: read(1).request, response: { status: 404 } };
    expect(await write(replay([...once, gone, read(2), sent(2)]).ctx, [record(1), record(2)], ARGS)).toEqual(['failed', 'ok']);
  });

  it('OPS-6 a 2xx the client could not read has landed and is ok, so core verifies it', async () => {
    expect(await write(replay([...once, read(1), { request: sent(1).request, response: { code: 'invalid_response', status: 200 } }]).ctx, [record(1)], ARGS)).toEqual(['ok']);
  });
});

describe('POL-2 Jira finds a moved issue by its former key', () => {
  it('POL-2 an issue that is in another project by now is not written', async () => {
    const moved = [look(4, { key: 'OPS-3', project: { id: '7', key: 'OPS' } }), look(4, { project: { id: '7', key: 'OPS' } }), look(4, { key: 'WEB-5' })];
    for (const answer of moved) {
      expect(await updateFields(replay([answer]).ctx, [rec(4, { title: 'x' })], ARGS)).toEqual(['failed']);
      expect(await setLabels(replay([answer]).ctx, [rec(4, { labels: ['bug'] })], ARGS)).toEqual(['failed']);
    }
  });
});

describe('OPS-6 Jira field writer: state', () => {
  it('OPS-6 performs the one transition whose target status has the name (update-state-4)', async () => {
    const r = replay(await recording('write/update-state-4'));
    expect(await updateFields(r.ctx, [rec(4, { state: 'In Progress' })], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('OPS-6 no transition to the status, or two, fails the record: nothing is picked and nothing is sent', async () => {
    for (const [name, state] of [['update-state-4-no-transition', 'In Review'], ['update-state-4-two-transitions', 'Done']] as const) {
      const r = replay(await recording(`write/${name}`));
      // The title is not sent either: the transition is decided before anything is written.
      expect(await updateFields(r.ctx, [rec(4, { title: 'x', state })], ARGS), name).toEqual(['failed']);
      expect([r.calls(), r.pending()], name).toEqual([2, 0]);
    }
  });

  it('OPS-6 the name of a transition is not the name of its status, case counts, and one that is not available does not', async () => {
    const list: [string, string, boolean?][] = [['11', 'Done'], ['12', 'Done', false], ['13', 'done']];
    expect(await updateFields(replay([look(4), transitions(4, list), move(4, '11')]).ctx, [rec(4, { state: 'Done' })], ARGS)).toEqual(['ok']);
    for (const state of ['to Done', 'DONE']) expect(await updateFields(replay([look(4), transitions(4, list)]).ctx, [rec(4, { state })], ARGS), state).toEqual(['failed']);
  });

  it('OPS-6 an issue that has the status already needs no transition, so a repeated record is harmless', async () => {
    const r = replay([look(4, { status: 'Done' }), look(5, { status: 'Done' }), put(5, { summary: 'x' })]);
    expect(await updateFields(r.ctx, [rec(4, { state: 'Done' }), rec(5, { title: 'x', state: 'Done' })], ARGS)).toEqual(['ok', 'ok']);
    expect(r.pending()).toBe(0);
  });

  it('EXE-8 a rollback takes the one transition back before it writes the fields, or fails the record', async () => {
    const back = replay([look(4, { status: 'Done' }), transitions(4, [['71', 'To Do']]), move(4, '71'), put(4, { summary: 'old' })], { direction: 'rollback' });
    expect(await updateFields(back.ctx, [rec(4, { title: 'old', state: 'To Do' })], ARGS)).toEqual(['ok']);
    expect(back.pending()).toBe(0);
    const none = replay(await recording('write/rollback-state-4-no-way-back'), { direction: 'rollback' });
    expect(await updateFields(none.ctx, [rec(4, { title: 'old', state: 'To Do' })], ARGS)).toEqual(['failed']);
    expect(none.pending()).toBe(0);
  });

  it('OPS-6 fields go before the transition; when only the first of the two lands, core is left to find the difference', async () => {
    const start = [look(4), transitions(4, [['11', 'Done']]), put(4, { summary: 'x' })];
    const record = [rec(4, { title: 'x', state: 'Done' })];
    expect(await updateFields(replay([...start, move(4, '11')]).ctx, record, ARGS)).toEqual(['ok']);
    // Not `failed`, which would say that nothing changed: the verify read shows the half that is missing.
    expect(await updateFields(replay([...start, move(4, '11', 400)]).ctx, record, ARGS)).toEqual(['ok']);
    expect(await updateFields(replay([...start.slice(0, 2), put(4, { summary: 'x' }, 400)]).ctx, record, ARGS)).toEqual(['failed']);
  });

  describe('a temporary failure of the second request', () => {
    const start = [look(4), transitions(4, [['11', 'Done']]), put(4, { summary: 'x' })];
    const records = [rec(4, { title: 'x', state: 'Done' }), rec(5, { title: 'x' })];
    const waits = (): { readonly waited: number[]; readonly wait: (ms: number) => Promise<boolean> } => {
      const waited: number[] = [];
      return { waited, wait: (ms) => (waited.push(ms), Promise.resolve(true)) };
    };

    it('OPS-6 is tried again in the writer, because the platform would find neither value and never send it', async () => {
      for (const status of [409, 429, 503]) {
        const { waited, wait } = waits();
        const r = replay([...start, move(4, '11', status), look(4), move(4, '11', status), look(4), move(4, '11'), look(5), put(5, { summary: 'x' })]);
        expect(await updateFields(r.ctx, records, ARGS, wait), String(status)).toEqual(['ok', 'ok']);
        expect([waited, r.pending()]).toEqual([[1000, 3000], 0]);
      }
    });

    it('OPS-6 a transition that landed without an answer is not performed twice, and another status by now stops it', async () => {
      const lost: ReplayExchange = { request: move(4, '11').request, response: { code: 'timeout' } };
      for (const status of ['Done', 'In Review']) {
        const r = replay([...start, lost, look(4, { status })]);
        expect(await updateFields(r.ctx, records.slice(0, 1), ARGS, waits().wait), status).toEqual(['ok']);
        expect(r.pending()).toBe(0);
      }
    });

    it('OPS-6 is retriable when every attempt failed, and the batch stops', async () => {
      const { waited, wait } = waits();
      const r = replay([...start, move(4, '11', 503), look(4), move(4, '11', 503), look(4, {}, 503)]);
      expect(await updateFields(r.ctx, records, ARGS, wait)).toEqual(['retriable', 'retriable']);
      expect([waited, r.pending()]).toEqual([[1000, 3000], 0]);
    });

    it('EXE-8 in a rollback the fields are the second request and are tried again', async () => {
      const back = [look(4, { status: 'Done' }), transitions(4, [['71', 'To Do']]), move(4, '71')];
      const old = [rec(4, { title: 'old', state: 'To Do' })];
      const r = replay([...back, put(4, { summary: 'old' }, 429), put(4, { summary: 'old' })], { direction: 'rollback' });
      expect(await updateFields(r.ctx, old, ARGS, waits().wait)).toEqual(['ok']);
      expect(r.pending()).toBe(0);
      const spent = replay([...back, ...[429, 503, 409].map((status) => put(4, { summary: 'old' }, status))], { direction: 'rollback' });
      expect(await updateFields(spent.ctx, old, ARGS, waits().wait)).toEqual(['retriable']);
      expect(spent.pending()).toBe(0);
    });

    it('OPS-6 an aborted signal ends the wait, and nothing more is sent', async () => {
      const r = replay([...start, move(4, '11', 503)]);
      const aborted = new AbortController();
      aborted.abort();
      expect(await updateFields({ ...r.ctx, signal: aborted.signal }, records, ARGS)).toEqual(['retriable', 'retriable']);
      expect([r.calls(), r.pending()]).toEqual([4, 0]);
      const later = new AbortController();
      const waiting = pause(60_000, later.signal);
      later.abort();
      expect(await waiting).toBe(false);
      expect(await pause(0, new AbortController().signal)).toBe(true);
    });
  });

  it('OPS-6 a title with a space at either end is refused unsent; a rollback restores the title it read', async () => {
    const r = replay([]);
    expect(await updateFields(r.ctx, [rec(1, { title: ' x' }), rec(2, { title: 'x ' })], ARGS)).toEqual(['failed', 'failed']);
    expect(r.calls()).toBe(0);
    expect(await updateFields(replay([look(1), put(1, { summary: ' x' })], { direction: 'rollback' }).ctx, [rec(1, { title: ' x' })], ARGS)).toEqual(['ok']);
  });

  it('OPS-6 a conflicting update (409) is worth another attempt; a failed or malformed list of transitions decides like a write', async () => {
    const record = [rec(4, { state: 'Done' })];
    expect(await updateFields(replay([look(4), transitions(4, [['11', 'Done']]), move(4, '11', 409)]).ctx, record, ARGS)).toEqual(['retriable']);
    expect(await updateFields(replay([look(4), transitions(4, [], 503)]).ctx, record, ARGS)).toEqual(['retriable']);
    expect(await updateFields(replay([look(4), transitions(4, [], 404)]).ctx, record, ARGS)).toEqual(['failed']);
    for (const answer of [{}, { transitions: [{ id: '11' }] }, { transitions: [{ id: '1/2', to: { name: 'Done' } }] }]) {
      expect(await updateFields(replay([look(4), exchange('GET', '/issue/WEB-4/transitions', undefined, 200, answer)]).ctx, record, ARGS)).toEqual(['failed']);
    }
  });
});

describe('OPS-6 Jira field writer: title and fix version', () => {
  it('OPS-6 null removes the version without a lookup, and the list is read once for the batch', async () => {
    const r = replay([look(1, { versions: ['1.0'] }), put(1, { fixVersions: [] }), look(2), versions([[7, '1.1'], [8, '1.0']]), put(2, { fixVersions: [{ id: '7' }] }), look(3), put(3, { fixVersions: [{ id: '8' }] })]);
    expect(await updateFields(r.ctx, [rec(1, { milestone: null }), rec(2, { milestone: '1.1' }), rec(3, { milestone: '1.0' })], ARGS)).toEqual(['ok', 'ok', 'ok']);
    expect(r.pending()).toBe(0);
  });

  it('PSET-10 a name no version has, or two have, fails the record unsent; so does an issue with several fix versions', async () => {
    const r = replay([look(1), versions([[1, '1.0'], [2, '1.0'], [3, '1.1']]), look(2), look(3, { versions: ['1.0', '1.1'] }), look(4, { versions: ['1.0', '1.1'] })]);
    expect(await updateFields(r.ctx, [rec(1, { milestone: '1.0' }), rec(2, { milestone: 'x' }), rec(3, { milestone: '1.1' }), rec(4, { milestone: null })], ARGS)).toEqual(['failed', 'failed', 'failed', 'failed']);
    expect(r.pending()).toBe(0);
    for (const [status, outcome] of [[503, 'retriable'], [404, 'failed']] as const) expect(await updateFields(replay([look(1), versions([], status)]).ctx, [rec(1, { milestone: '1.0' })], ARGS)).toEqual([outcome]);
  });

  it('OPS-5 a malformed value, or nothing to write, fails the record without a request', async () => {
    const r = replay([]);
    const records = [{}, { title: '' }, { title: 7 }, { state: '' }, { state: null }, { milestone: 3 }, { milestone: '' }, { milestone: ['1.0', '1.1'] }].map((values) => rec(1, values));
    expect(await updateFields(r.ctx, records, ARGS)).toEqual(records.map(() => 'failed'));
    expect(r.calls()).toBe(0);
  });
});

describe('OPS-6 Jira label writer', () => {
  it('OPS-6 puts the complete set (set-labels-4)', async () => {
    const r = replay(await recording('write/set-labels-4'));
    expect(await setLabels(r.ctx, [rec(4, { labels: ['bug', 'docs'] })], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('PSET-10 a list out of order, with a repeated label, a space or malformed, fails the record unsent', async () => {
    const r = replay([]);
    const records = [['triage', 'bug'], ['bug', 'bug'], ['a b'], [''], 'bug', [1], undefined].map((labels) => rec(1, { labels }));
    expect(await setLabels(r.ctx, records, ARGS)).toEqual(records.map(() => 'failed'));
    expect(r.calls()).toBe(0);
  });
});

describe('EXE-8 Jira version writer', () => {
  it('EXE-8 releases, and a rollback sets back to unreleased; a version that is as asked gets no PUT', async () => {
    const forward = { id: '10101', scope: 'WEB', open: false };
    expect(await closeMilestones(replay(await recording('write/close-milestone')).ctx, [forward], ARGS)).toEqual(['ok']);
    const back = replay(await recording('write/rollback-milestone'), { direction: 'rollback' });
    expect(await closeMilestones(back.ctx, [{ ...forward, open: true }], ARGS)).toEqual(['ok']);
    expect(back.pending()).toBe(0);
    const already = replay([project, version(1, true), version(2, false)], { direction: 'rollback' });
    expect(await closeMilestones(already.ctx, [{ id: '1', scope: 'WEB', open: false }, { id: '2', scope: 'WEB', open: true }], ARGS)).toEqual(['ok', 'ok']);
    expect(already.pending()).toBe(0);
  });

  it('POL-2 a version of another project, or a project that has another key by now, is not written', async () => {
    const record = [{ id: '1', scope: 'WEB', open: false }];
    expect(await closeMilestones(replay([project, version(1, false, { projectId: 7 })]).ctx, record, ARGS)).toEqual(['failed']);
    expect(await closeMilestones(replay([exchange('GET', '/project/WEB', undefined, 200, { id: '10000', key: 'NEW' })]).ctx, record, ARGS)).toEqual(['failed']);
    for (const [status, outcome] of [[503, 'retriable'], [404, 'failed']] as const) expect(await closeMilestones(replay([exchange('GET', '/project/WEB', undefined, status, {})]).ctx, [...record, ...record], ARGS)).toEqual([outcome, outcome]);
  });

  it('EXE-8 only a rollback unreleases, and open must be a boolean', async () => {
    const r = replay([]);
    expect(await closeMilestones(r.ctx, [true, 'false', undefined].map((open) => ({ id: '1', scope: 'WEB', open })), ARGS)).toEqual(['failed', 'failed', 'failed']);
    expect(r.calls()).toBe(0);
  });
});
