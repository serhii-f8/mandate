// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ReadErrorCode } from '@mandate/connector-sdk';
import type { RecordedExchange } from '@mandate/testing';
import { recording, replay, type ReplayExchange } from '../test/replay.ts';
import { comment } from './comment.ts';

const ARGS = { scope: 'WEB', id: 'WEB-4', body: 'Recorded comment\non two lines' };
const REFUSED = { ok: false, definite: true };

async function recorded(): Promise<[RecordedExchange, RecordedExchange]> {
  const [lookup, post] = await recording('write/comment-4');
  if (lookup === undefined || post === undefined) throw new Error('two exchanges expected');
  return [lookup, post];
}

describe('OPS-5 Jira comment call', () => {
  it('OPS-5 reads the issue, then sends the recorded document once (comment-4)', async () => {
    const r = replay(await recorded());
    expect(await comment(r.ctx, ARGS)).toEqual({ ok: true });
    expect([r.calls(), r.pending()]).toEqual([2, 0]);
  });

  it('EXE-4 a refusal of the POST is definite; anything that may have been worked on leaves the outcome open', async () => {
    const [lookup, post] = await recorded();
    const answered = (response: { readonly code: ReadErrorCode; readonly status?: number }): ReplayExchange[] => [lookup, { request: post.request, response }];
    for (const status of [400, 401, 403, 404, 413, 429]) expect(await comment(replay(answered({ code: 'http_status', status })).ctx, ARGS), String(status)).toEqual(REFUSED);
    for (const code of ['mapping', 'busy', 'egress_denied', 'credential_missing', 'credential_unusable'] as const) expect(await comment(replay(answered({ code })).ctx, ARGS), code).toEqual(REFUSED);
    const open = [{ code: 'timeout' }, { code: 'network' }, { code: 'http_status', status: 500 }, { code: 'http_status', status: 503 }, { code: 'http_status', status: 408 }, { code: 'http_status', status: 302 }, { code: 'egress_denied', status: 302 }, { code: 'invalid_response', status: 201 }] as const;
    for (const response of open) expect(await comment(replay(answered(response)).ctx, ARGS), JSON.stringify(response)).toEqual({ ok: false, definite: false });
  });

  it('POL-2 an issue that was moved to another project, or cannot be read, gets no comment', async () => {
    const [lookup] = await recorded();
    const body = lookup.response.body as Record<string, unknown>;
    const fields = body.fields as Record<string, unknown>;
    const answers: ReplayExchange['response'][] = [
      { status: 200, body: { ...body, key: 'OPS-3', fields: { ...fields, project: { id: '7', key: 'OPS' } } } },
      { status: 200, body: { ...body, fields: { ...fields, project: { id: '7', key: 'OPS' } } } },
      { status: 200, body: {} },
      { status: 404 },
      { code: 'timeout' },
      { code: 'invalid_response', status: 200 },
    ];
    for (const response of answers) {
      const r = replay([{ request: lookup.request, response } as ReplayExchange]);
      expect(await comment(r.ctx, ARGS), JSON.stringify(response).slice(0, 60)).toEqual(REFUSED);
      expect(r.calls()).toBe(1);
    }
  });

  it('OPS-5 malformed arguments are refused definitely and nothing is sent', async () => {
    const r = replay([]);
    for (const args of [{ ...ARGS, scope: 'web' }, { ...ARGS, scope: 'OPS' }, { id: 'WEB-4', body: 'x' }, { ...ARGS, id: 4 }, { ...ARGS, id: 'WEB-4/../5' }, { ...ARGS, body: '' }, { ...ARGS, body: '\n \n' }, { ...ARGS, body: { type: 'doc' } }, { ...ARGS, body: 'x'.repeat(32_768) }]) {
      expect(await comment(r.ctx, args), JSON.stringify(args).slice(0, 80)).toEqual(REFUSED);
    }
    expect(r.calls()).toBe(0);
  });
});
