// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { ReadErrorCode } from '@mandate/connector-sdk';
import { recording, replay, type ReplayExchange } from '../test/replay.ts';
import { comment } from './comment.ts';

const ARGS = { scope: 'acme/website', id: '30', body: 'Recorded comment' };
const request = { method: 'POST', path: '/repos/acme/website/issues/30/comments', body: { body: 'Recorded comment' } };
const answered = (response: { readonly code: ReadErrorCode; readonly status?: number }): ReplayExchange => ({ request, response });

describe('OPS-5 Gitea comment call', () => {
  it('OPS-5 sends the recorded POST once (comment-30)', async () => {
    const exchanges = await recording('write/comment-30');
    expect(exchanges.map((e) => e.request)).toEqual([request]);
    const r = replay(exchanges);
    expect(await comment(r.ctx, ARGS)).toEqual({ ok: true });
    expect(r.calls()).toBe(1);
    expect(r.pending()).toBe(0);
  });

  it('EXE-4 a refusal is definite; anything that may have been worked on leaves the outcome open', async () => {
    // Gitea answered and said no, also when it only says "too many requests".
    for (const status of [400, 403, 404, 422, 423, 429]) {
      expect(await comment(replay([answered({ code: 'http_status', status })]).ctx, ARGS), String(status)).toEqual({ ok: false, definite: true });
    }
    // The request never left.
    for (const code of ['mapping', 'busy', 'egress_denied', 'credential_missing', 'credential_unusable'] as const) {
      expect(await comment(replay([answered({ code })]).ctx, ARGS), code).toEqual({ ok: false, definite: true });
    }
    const open = [
      { code: 'timeout' as const },
      { code: 'network' as const },
      { code: 'http_status' as const, status: 500 },
      { code: 'http_status' as const, status: 503 },
      { code: 'http_status' as const, status: 408 },
      // A redirect is not followed and comes back with its status: the POST was sent, to
      // something that may or may not have stored it.
      { code: 'http_status' as const, status: 301 },
      { code: 'http_status' as const, status: 307 },
      // The same, should a layer report the unfollowed redirect as a refused egress with the status.
      { code: 'egress_denied' as const, status: 302 },
      // A 2xx nobody could read (not JSON: a proxy's login page, say). An opaque call has no
      // verify read behind it, so this is not a success.
      { code: 'invalid_response' as const },
    ];
    for (const response of open) {
      expect(await comment(replay([answered(response)]).ctx, ARGS), JSON.stringify(response)).toEqual({ ok: false, definite: false });
    }
  });

  it('OPS-5 malformed arguments are refused definitely: nothing is sent, so nothing can have been stored', async () => {
    const r = replay([]);
    const refused = { ok: false, definite: true };
    for (const args of [
      { ...ARGS, scope: 'acme' },
      { ...ARGS, scope: 'acme/../x' },
      { id: '30', body: 'x' },
      { ...ARGS, id: 30 },
      { ...ARGS, id: '30/../31' },
      { ...ARGS, body: '' },
      { ...ARGS, body: { body: 'x' } },
      { ...ARGS, body: 'x'.repeat(65_536) },
      // The 1.x shape is gone.
      { owner: 'acme', repo: 'website', number: 30, comment: { body: 'x' } },
    ]) {
      expect(await comment(r.ctx, args), JSON.stringify(args).slice(0, 80)).toEqual(refused);
    }
    expect(r.calls()).toBe(0);
  });
});
