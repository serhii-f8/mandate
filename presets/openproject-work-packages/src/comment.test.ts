// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';
import { recordedBody, replay, type ReplayExchange } from '../test/replay.ts';
import { comment } from './comment.ts';

const PATH = '/api/v3/work_packages/40';
const post = (status: number): RecordedExchange => ({ request: { method: 'POST', path: `${PATH}/activities`, body: { comment: { raw: 'Text.' } } }, response: { status, body: {} } });
const code = (c: 'timeout' | 'network' | 'busy' | 'mapping' | 'invalid_response' | 'egress_denied'): ReplayExchange => ({ request: { method: 'POST', path: `${PATH}/activities` }, response: { code: c } });
const ARGS = { id: '40', body: 'Text.' };

describe('OPS-5 OpenProject comment call', () => {
  it('OPS-5 without a scope the comment is one POST with the text as comment.raw', async () => {
    const r = replay([post(201)]);
    expect(await comment(r.ctx, ARGS)).toEqual({ ok: true });
    expect(r.sent()).toEqual(['POST /api/v3/work_packages/40/activities']);
    expect(r.bodies()).toEqual([{ comment: { raw: 'Text.' } }]);
  });

  it('POL-2 with a scope nothing is sent when the work package cannot be read or is not a work package of that project', async () => {
    const wp = await recordedBody('write/comment-40', `GET ${PATH}`);
    for (const read of [
      { request: { method: 'GET', path: PATH }, response: { status: 404 } },
      { request: { method: 'GET', path: PATH }, response: { status: 503 } },
      { request: { method: 'GET', path: PATH }, response: { code: 'timeout' as const } },
      { request: { method: 'GET', path: PATH }, response: { status: 200, body: { id: 40 } } },
      { request: { method: 'GET', path: PATH }, response: { status: 200, body: wp } },
    ]) {
      const r = replay([read]);
      // The recorded work package is of project 3; the scope asked for is 4.
      expect(await comment(r.ctx, { ...ARGS, scope: '4' })).toEqual({ ok: false, definite: true });
      expect(r.sent()).toEqual([`GET ${PATH}`]);
    }
  });

  it('EXE-4 a refusal is definite, an open outcome is not, and a 2xx the client cannot read is open too', async () => {
    for (const status of [400, 403, 404, 422, 429]) expect(await comment(replay([post(status)]).ctx, ARGS), String(status)).toEqual({ ok: false, definite: true });
    for (const c of ['mapping', 'busy', 'egress_denied'] as const) expect(await comment(replay([code(c)]).ctx, ARGS), c).toEqual({ ok: false, definite: true });
    for (const status of [408, 500, 503]) expect(await comment(replay([post(status)]).ctx, ARGS), String(status)).toEqual({ ok: false, definite: false });
    for (const c of ['timeout', 'network'] as const) expect(await comment(replay([code(c)]).ctx, ARGS), c).toEqual({ ok: false, definite: false });
    // Not JSON, as a proxy's login page is: nothing says the comment was stored, and no read follows an opaque call.
    expect(await comment(replay([code('invalid_response')]).ctx, ARGS)).toEqual({ ok: false, definite: false });
  });

  it('OPS-5 a bad argument is refused before any request', async () => {
    const r = replay([]);
    for (const args of [{ id: 40, body: 'x' }, { id: '40' }, { id: '40', body: '' }, { id: '40/../41', body: 'x' }, { id: '40', body: 'x', scope: 'acme' }, { id: '40', body: 'x', internal: true }]) {
      await expect(comment(r.ctx, args)).rejects.toThrow(TypeError);
    }
    expect(r.sent()).toEqual([]);
  });
});
