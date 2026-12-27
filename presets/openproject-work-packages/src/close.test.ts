// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';
import { replay, type ReplayExchange } from '../test/replay.ts';
import { closeMilestones } from './close.ts';

const V = '/api/v3/versions';
const ARGS = { scope: '3', ids: ['5'], changes: { open: false } };

const version = (id: number, status: string, project = 3): unknown => ({ _type: 'Version', id, name: `v${String(id)}`, status, endDate: null, _links: { self: { href: `${V}/${String(id)}` }, definingProject: { href: `/api/v3/projects/${String(project)}` } } });
const get = (id: number, status: number, body?: unknown): RecordedExchange => ({ request: { method: 'GET', path: `${V}/${String(id)}` }, response: { status, ...(body === undefined ? {} : { body }) } });
const patch = (id: number, to: string, status = 200): RecordedExchange => ({ request: { method: 'PATCH', path: `${V}/${String(id)}`, body: { status: to } }, response: { status, body: {} } });
const code = (method: string, id: number, c: 'timeout' | 'network' | 'invalid_response'): ReplayExchange => ({ request: { method, path: `${V}/${String(id)}` }, response: { code: c } });

describe('OPS-5 OPS-6 OpenProject version closer', () => {
  it('OPS-5 open false closes a version: one read, then one PATCH with the status closed, whether it was open or locked', async () => {
    const r = replay([get(5, 200, version(5, 'open')), patch(5, 'closed'), get(6, 200, version(6, 'locked')), patch(6, 'closed')]);
    expect(await closeMilestones(r.ctx, [{ id: '5', scope: '3', open: false }, { id: '6', scope: '3', open: false }], ARGS)).toEqual(['ok', 'ok']);
    expect(r.pending()).toBe(0);
    expect(r.bodies()).toEqual([{ status: 'closed' }, { status: 'closed' }]);
  });

  it('EXE-8 a rollback is built from the record: open true sets the status open, whatever the arguments of the forward change say', async () => {
    const r = replay([get(5, 200, version(5, 'closed')), patch(5, 'open')], 'rollback');
    expect(await closeMilestones(r.ctx, [{ id: '5', scope: '3', open: true }], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('OPS-6 NFR-2 a repeated record is safe: a version that is already as the record says is not written again', async () => {
    const forward = replay([get(5, 200, version(5, 'closed'))]);
    expect(await closeMilestones(forward.ctx, [{ id: '5', scope: '3', open: false }], ARGS)).toEqual(['ok']);
    expect(forward.sent()).toEqual([`GET ${V}/5`]);
    // In a rollback a version that is open again, or was locked by someone since, is open already.
    for (const status of ['open', 'locked']) {
      const back = replay([get(5, 200, version(5, status))], 'rollback');
      expect(await closeMilestones(back.ctx, [{ id: '5', scope: '3', open: true }], ARGS)).toEqual(['ok']);
      expect(back.sent()).toEqual([`GET ${V}/5`]);
    }
  });

  it('OPS-6 going forward only a close is written and in a rollback only a reopening: any other record fails and sends nothing', async () => {
    const r = replay([]);
    expect(await closeMilestones(r.ctx, [{ id: '5', scope: '3', open: true }, { id: '5', scope: '3' }, { id: '5', scope: '3', open: 'false' }, { id: '5', scope: '3', state: 'closed' }], ARGS)).toEqual(['failed', 'failed', 'failed', 'failed']);
    const back = replay([], 'rollback');
    expect(await closeMilestones(back.ctx, [{ id: '5', scope: '3', open: false }, { id: 'x', scope: '3', open: true }, { id: '5/../6', scope: '3', open: true }], ARGS)).toEqual(['failed', 'failed', 'failed']);
    expect([...r.sent(), ...back.sent()]).toEqual([]);
  });

  it('POL-2 a record whose own scope is not the scope of the call, or a call without a valid scope, sends nothing', async () => {
    const r = replay([]);
    expect(await closeMilestones(r.ctx, [{ id: '5', scope: '2', open: false }, { id: '5', open: false }, { id: '5', scope: 3, open: false }], ARGS)).toEqual(['failed', 'failed', 'failed']);
    for (const args of [{ ids: ['5'], changes: { open: false } }, { scope: 'acme-website', ids: ['5'], changes: { open: false } }, null]) {
      expect(await closeMilestones(r.ctx, [{ id: '5', scope: '3', open: false }], args as never)).toEqual(['failed']);
    }
    expect(r.sent()).toEqual([]);
  });

  it('POL-2 a version that another project defines when the writer reads it is not written: nothing follows the read, and the next record is written as usual', async () => {
    const r = replay([get(5, 200, version(5, 'open', 2)), get(6, 200, version(6, 'open')), patch(6, 'closed')]);
    expect(await closeMilestones(r.ctx, [{ id: '5', scope: '3', open: false }, { id: '6', scope: '3', open: false }], ARGS)).toEqual(['failed', 'ok']);
    expect(r.sent()).toEqual([`GET ${V}/5`, `GET ${V}/6`, `PATCH ${V}/6`]);
  });

  it('POL-2 a version without a visible defining project has no scope and is never written: not when the record says so, and not when the writer reads it so', async () => {
    const hidden = { _type: 'Version', id: 5, name: 'v5', status: 'open', endDate: null, _links: { self: { href: `${V}/5` } } };
    const unread = replay([]);
    expect(await closeMilestones(unread.ctx, [{ id: '5', scope: null, open: false }], ARGS)).toEqual(['failed']);
    expect(unread.sent()).toEqual([]);
    const r = replay([get(5, 200, hidden)]);
    expect(await closeMilestones(r.ctx, [{ id: '5', scope: '3', open: false }], ARGS)).toEqual(['failed']);
    expect(r.sent()).toEqual([`GET ${V}/5`]);
  });

  it('OPS-6 an answer that is not the version asked for, or a version OpenProject does not have, fails that record only', async () => {
    const r = replay([get(5, 200, version(6, 'open')), get(6, 404), get(7, 200, { id: 7 }), get(8, 200, version(8, 'open')), patch(8, 'closed')]);
    expect(await closeMilestones(r.ctx, [5, 6, 7, 8].map((id) => ({ id: String(id), scope: '3', open: false })), ARGS)).toEqual(['failed', 'failed', 'failed', 'ok']);
    expect(r.sent().filter((s) => s.startsWith('PATCH'))).toEqual([`PATCH ${V}/8`]);
  });

  it('OPS-6 a 429, a 5xx and a transport error are retriable and stop the batch; a 403 or a 422 fails one record; a 2xx the client cannot read has landed', async () => {
    for (const answer of [patch(5, 'closed', 429), patch(5, 'closed', 503), code('PATCH', 5, 'timeout'), code('PATCH', 5, 'network')]) {
      const r = replay([get(5, 200, version(5, 'open')), answer]);
      expect(await closeMilestones(r.ctx, [{ id: '5', scope: '3', open: false }, { id: '6', scope: '3', open: false }, { scope: '3', open: false }], ARGS)).toEqual(['retriable', 'retriable', 'failed']);
      expect(r.sent()).toEqual([`GET ${V}/5`, `PATCH ${V}/5`]);
    }
    expect(await closeMilestones(replay([get(5, 503)]).ctx, [{ id: '5', scope: '3', open: false }, { id: '6', scope: '3', open: false }], ARGS)).toEqual(['retriable', 'retriable']);
    const r = replay([get(5, 200, version(5, 'open')), patch(5, 'closed', 403), get(6, 200, version(6, 'open')), patch(6, 'closed', 422), get(7, 200, version(7, 'open')), code('PATCH', 7, 'invalid_response')]);
    expect(await closeMilestones(r.ctx, [5, 6, 7].map((id) => ({ id: String(id), scope: '3', open: false })), ARGS)).toEqual(['failed', 'failed', 'ok']);
  });
});
