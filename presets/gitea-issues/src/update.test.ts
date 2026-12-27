// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { RecordedExchange } from '@mandate/testing';
import { recording, replay } from '../test/replay.ts';
import { updateFields } from './update.ts';

const ARGS = { scope: 'acme/website', ids: ['30'], changes: { title: 'never read by the writer' } };

const patch = (n: number, body: unknown, status = 201): RecordedExchange => ({
  request: { method: 'PATCH', path: `/repos/acme/website/issues/${n}`, body },
  response: { status, body: {} },
});

/** A record as core builds it: the `id` the read answered, the carried `scope`, then the values to write. */
const rec = (number: number, values: Record<string, unknown>, scope = 'acme/website'): Record<string, unknown> => ({ id: String(number), scope, ...values });

describe('OPS-5 OPS-6 Gitea field writer', () => {
  it('OPS-6 sends the recorded PATCH with the record values only (update-fields-30)', async () => {
    const exchanges = await recording('write/update-fields-30');
    expect(exchanges[0]?.request).toEqual({ method: 'PATCH', path: '/repos/acme/website/issues/30', body: { title: 'Website issue 30 (recorded)' } });
    const r = replay(exchanges);
    expect(await updateFields(r.ctx, [rec(30, { title: 'Website issue 30 (recorded)' })], ARGS)).toEqual(['ok']);
    expect(r.pending()).toBe(0);
  });

  it('OPS-6 the values come from each record, so a rollback restores what the record holds', async () => {
    const r = replay([patch(1, { state: 'closed' }), patch(2, { title: 'Before', state: 'open' })]);
    expect(await updateFields(r.ctx, [rec(1, { state: 'closed' }), rec(2, { title: 'Before', state: 'open' })], ARGS)).toEqual(['ok', 'ok']);
    expect(r.pending()).toBe(0);
  });

  it('POL-2 a record of another repository than the scope of the call is failed and nothing is sent for it', async () => {
    const r = replay([patch(3, { title: 'x' })]);
    const outcomes = await updateFields(r.ctx, [rec(1, { title: 'x' }, 'acme/internal'), rec(2, { title: 'x' }, 'Acme/website'), { id: '4', title: 'x' }, rec(3, { title: 'x' })], ARGS);
    expect(outcomes).toEqual(['failed', 'failed', 'failed', 'ok']);
    expect(r.calls()).toBe(1);
  });

  it('POL-2 without a valid scope argument nothing is in scope and nothing is sent', async () => {
    const r = replay([]);
    for (const args of [{}, { scope: 'acme' }, { scope: 'acme/website/x' }, { scope: '../website' }, { scope: 'acme/..' }, { owner: 'acme', repo: 'website' }]) {
      expect(await updateFields(r.ctx, [rec(1, { title: 'x' })], args), JSON.stringify(args)).toEqual(['failed']);
    }
    expect(r.calls()).toBe(0);
  });

  it('OPS-5 a malformed record fails without a request', async () => {
    const r = replay([patch(9, { title: 'x' })]);
    const outcomes = await updateFields(
      r.ctx,
      [
        { id: 1, scope: 'acme/website', title: 'x' },
        { id: '02', scope: 'acme/website', title: 'x' },
        { id: '3/../4', scope: 'acme/website', title: 'x' },
        rec(5, {}),
        rec(6, { title: '' }),
        rec(7, { title: 7 }),
        rec(8, { state: 'merged' }),
        rec(9, { title: 'x' }),
      ],
      ARGS,
    );
    expect(outcomes).toEqual(['failed', 'failed', 'failed', 'failed', 'failed', 'failed', 'failed', 'ok']);
    expect(r.calls()).toBe(1);
  });

  it('OPS-6 a retriable failure stops sending; a refusal fails that record and the batch goes on', async () => {
    const stopped = replay([patch(1, { title: 'x' }), patch(2, { title: 'x' }, 503)]);
    expect(await updateFields(stopped.ctx, [rec(1, { title: 'x' }), rec(2, { title: 'x' }), rec(3, { title: 'x' })], ARGS)).toEqual(['ok', 'retriable', 'retriable']);
    expect(stopped.calls()).toBe(2);
    const refused = replay([patch(1, { title: 'x' }, 404), patch(2, { title: 'x' })]);
    expect(await updateFields(refused.ctx, [rec(1, { title: 'x' }), rec(2, { title: 'x' })], ARGS)).toEqual(['failed', 'ok']);
    for (const response of [{ code: 'timeout' as const }, { code: 'network' as const }, { code: 'busy' as const }, { code: 'http_status' as const, status: 429 }]) {
      const r = replay([{ request: patch(1, { title: 'x' }).request, response }]);
      expect(await updateFields(r.ctx, [rec(1, { title: 'x' }), rec(2, { title: 'x' })], ARGS)).toEqual(['retriable', 'retriable']);
    }
  });

  it('OPS-6 a 2xx the client could not read has landed and is ok, so core verifies it', async () => {
    const r = replay([{ request: patch(1, { title: 'x' }).request, response: { code: 'invalid_response', status: 201 } }]);
    expect(await updateFields(r.ctx, [rec(1, { title: 'x' })], ARGS)).toEqual(['ok']);
  });

  it('OPS-6 an empty batch sends nothing', async () => {
    const r = replay([]);
    expect(await updateFields(r.ctx, [], ARGS)).toEqual([]);
    expect(r.calls()).toBe(0);
  });
});
