// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * How the preset talks to GitHub (OPS-5, CONN-1): the two headers GitHub asks for on every request,
 * and the one rule for lists. Headers are sent here and not by the connection, so an installation
 * cannot leave them out: GitHub refuses a request without `user-agent`, and without
 * `x-github-api-version` it answers in the version it takes for the default. The adapter adds
 * `accept: application/json` and the credential; this code sees neither. Of a failed answer it sees
 * the code and the status only, no header and no body.
 */
import type { CodeContext, CodeHttpRequest, CodeHttpResponse } from '@mandate/connector-sdk';

/** The API version the preset was written for, and the version of the vendored spec. */
const API_VERSION = '2026-03-10';
const HEADERS: Readonly<Record<string, string>> = Object.freeze({ 'user-agent': 'mandate-github-issues', 'x-github-api-version': API_VERSION });

/** GitHub's largest page. */
export const MAX_PAGE_SIZE = 100;
/**
 * The most pages with entries a whole list may have, 2000 labels or milestones when they are full. A
 * longer list is refused rather than read forever or taken as complete.
 */
const MAX_LIST_PAGES = 20;

export type FailedResponse = Extract<CodeHttpResponse, { ok: false }>;

/** The only way a request of this preset leaves. */
export function send(ctx: CodeContext, request: Omit<CodeHttpRequest, 'headers'>): Promise<CodeHttpResponse> {
  return ctx.http.send({ ...request, headers: HEADERS });
}

/** Every entry of a list, or why it could not be read: the failed answer, an answer that is no list, or too many pages. */
export type WholeList = { readonly ok: true; readonly entries: readonly unknown[] } | { readonly ok: false; readonly why: FailedResponse | 'invalid' | 'too_long' };

/**
 * Reads a list to its end, which is an empty page. A page that is not full says nothing: GitHub does
 * not promise full pages, and the code cannot see its `Link` header.
 */
export async function readWholeList(ctx: CodeContext, path: string, query: Readonly<Record<string, string>> = {}): Promise<WholeList> {
  const entries: unknown[] = [];
  for (let page = 1; page <= MAX_LIST_PAGES + 1; page += 1) {
    const res = await send(ctx, { method: 'GET', path, query: { ...query, per_page: MAX_PAGE_SIZE, page } });
    if (!res.ok) return { ok: false, why: res };
    if (!Array.isArray(res.json)) return { ok: false, why: 'invalid' };
    if (res.json.length === 0) return { ok: true, entries };
    entries.push(...(res.json as unknown[]));
  }
  return { ok: false, why: 'too_long' };
}
