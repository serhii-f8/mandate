// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { startFakeUpstream, type FakeUpstream } from './fake-upstream.js';

export type CursorPage = readonly Readonly<Record<string, unknown>>[];

export interface CursorUpstream {
  readonly url: string;
  /** What each `GET /issues` so far asked for, in order; `cursor` is null when none was sent. */
  asked(): readonly { readonly state: string | null; readonly cursor: string | null; readonly limit: string | null }[];
  /** Replaces the pages of one list. */
  setPages(state: string, pages: readonly CursorPage[]): void;
  close(): Promise<void>;
}

/**
 * An upstream that pages by an opaque cursor (PRC-5, ADR 0099): `GET /issues?state=&cursor=&limit=`
 * answers `{ issues, page: { next } }`, without `next` on the last page. The pages are the ones given
 * for the state, so a test decides which is short or empty; `limit` is recorded and not applied. A
 * state without pages is one empty page. A cursor it did not give for that state is a 400, and a
 * request without a bearer token a 401.
 */
export async function startCursorUpstream(lists: Readonly<Record<string, readonly CursorPage[]>> = {}): Promise<CursorUpstream> {
  const pages = new Map(Object.entries(lists));
  const fake: FakeUpstream = await startFakeUpstream();
  const cursorOf = (state: string, index: number): string => Buffer.from(`${state}:${String(index)}`).toString('base64url');
  fake.route('GET', '/issues', (req) => {
    if (!/^Bearer \S+$/.test(req.headers.authorization ?? '')) return { status: 401, body: { error: 'unauthorized' } };
    const state = req.query.get('state') ?? '';
    const cursor = req.query.get('cursor');
    const list = pages.get(state) ?? [[]];
    const index = cursor === null ? 0 : list.findIndex((_, i) => i > 0 && cursorOf(state, i) === cursor);
    const issues = list[index];
    if (issues === undefined) return { status: 400, body: { error: 'unknown cursor' } };
    return { status: 200, body: { issues, page: index + 1 < list.length ? { next: cursorOf(state, index + 1) } : {} } };
  });
  return {
    url: fake.url,
    asked: () => fake.requests.map(({ query }) => ({ state: query.get('state'), cursor: query.get('cursor'), limit: query.get('limit') })),
    setPages: (state, next) => {
      pages.set(state, next);
    },
    close: () => fake.close(),
  };
}
