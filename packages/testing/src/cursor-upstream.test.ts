// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startCursorUpstream, type CursorUpstream } from './cursor-upstream.js';

describe('PRC-5 the fake upstream that pages by cursor', () => {
  let up: CursorUpstream;
  beforeEach(async () => {
    up = await startCursorUpstream({ open: [[{ id: '1' }], [], [{ id: '2' }]] });
  });
  afterEach(() => up.close());

  const get = async (query: string): Promise<{ status: number; body: { issues?: unknown; page?: { next?: string } } }> => {
    const res = await fetch(`${up.url}/issues?${query}`, { headers: { authorization: 'Bearer fake' } });
    return { status: res.status, body: (await res.json()) as { issues?: unknown; page?: { next?: string } } };
  };

  it('answers each page under the cursor of the one before, and no cursor on the last', async () => {
    const first = await get('state=open&limit=2');
    expect(first.body.issues).toEqual([{ id: '1' }]);
    const second = await get(`state=open&cursor=${first.body.page?.next ?? ''}`);
    expect(second.body.issues).toEqual([]);
    const third = await get(`state=open&cursor=${second.body.page?.next ?? ''}`);
    expect(third.body).toEqual({ issues: [{ id: '2' }], page: {} });
    expect(up.asked()[0]).toEqual({ state: 'open', cursor: null, limit: '2' });
  });

  it('refuses a cursor it did not give for the list, and a request without a token', async () => {
    const first = await get('state=open');
    expect((await get(`state=closed&cursor=${first.body.page?.next ?? ''}`)).status).toBe(400);
    expect((await get('state=open&cursor=made-up')).status).toBe(400);
    expect((await fetch(`${up.url}/issues?state=open`)).status).toBe(401);
  });

  it('a list without pages is one empty page, until it is given some', async () => {
    expect((await get('state=closed')).body).toEqual({ issues: [], page: {} });
    up.setPages('closed', [[{ id: '9' }]]);
    expect((await get('state=closed')).body.issues).toEqual([{ id: '9' }]);
  });
});
