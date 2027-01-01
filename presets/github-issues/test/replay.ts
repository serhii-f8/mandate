// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * A test-only `CodeContext` that answers `ctx.http.send` from recorded exchanges, in order.
 * A request that differs from the next exchange (method, path, query, body) or an extra call
 * throws, and so does a request whose headers are not exactly the two GitHub asks for. Query values are compared as the adapter sends them:
 * `String()`-ed, arrays as repeated parameters (queryPairs of packages/adapters/src/code/http.ts).
 * A non-2xx exchange answers like the adapter: `{ ok: false, code: 'http_status', status }`, no body.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { CodeHttpRequest, CodeHttpResponse, CodeWriteContext, CodeWriteDirection, ReadErrorCode } from '@mandate/connector-sdk';
import type { RecordedExchange } from '@mandate/testing';

/** A recorded exchange, or one whose answer is a transport code (`timeout`, `network`, `busy`, …). */
export type ReplayExchange =
  | RecordedExchange
  | {
      readonly request: { readonly method: string; readonly path: string; readonly query?: Readonly<Record<string, string | readonly string[]>>; readonly body?: unknown };
      readonly response: { readonly code: ReadErrorCode; readonly status?: number };
    };

export interface Replay {
  /** A write context; a read and a call take it as it is. */
  readonly ctx: CodeWriteContext;
  /** Requests the code sent, matched or not. */
  readonly calls: () => number;
  /** Exchanges not yet asked for. */
  readonly pending: () => number;
}

/** The headers of every request (src/request.ts), written out: a changed value is a change of the preset. */
export const SENT_HEADERS = { 'user-agent': 'mandate-github-issues', 'x-github-api-version': '2026-03-10' };

const root = fileURLToPath(new URL('..', import.meta.url));

/** The exchanges of `test/recordings/<name>.json` (`write/<name>` for a write recording). */
export async function recording(name: string): Promise<RecordedExchange[]> {
  const parsed = JSON.parse(await readFile(join(root, 'test', 'recordings', `${name}.json`), 'utf8')) as { exchanges: RecordedExchange[] };
  return parsed.exchanges;
}

function pairs(query: Readonly<Record<string, unknown>> | undefined): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(query ?? {})) {
    for (const v of Array.isArray(value) ? (value as unknown[]) : [value]) out.push(`${key}=${String(v)}`);
  }
  return out.sort();
}

function describe(r: { method: string; path: string; query?: unknown }): string {
  return `${r.method} ${r.path} ${JSON.stringify(r.query ?? {})}`;
}

export function replay(exchanges: readonly ReplayExchange[], direction: CodeWriteDirection = 'forward'): Replay {
  const queue = [...exchanges];
  let calls = 0;
  const send = (request: CodeHttpRequest): Promise<CodeHttpResponse> => {
    calls += 1;
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error(`replay: unexpected extra request ${describe(request)}`));
    if (!isDeepStrictEqual(request.headers, SENT_HEADERS)) return Promise.reject(new Error(`replay: unexpected headers ${JSON.stringify(request.headers ?? {})}`));
    const want = next.request;
    const sentBody: unknown = request.body === undefined ? undefined : JSON.parse(JSON.stringify(request.body));
    const same =
      request.method === want.method.toUpperCase() &&
      request.path === want.path &&
      isDeepStrictEqual(pairs(request.query), pairs(want.query)) &&
      isDeepStrictEqual(sentBody, want.body);
    if (!same) return Promise.reject(new Error(`replay: got ${describe(request)}, expected ${describe(want)}`));
    const res = next.response;
    if ('code' in res) return Promise.resolve({ ok: false, code: res.code, ...(res.status === undefined ? {} : { status: res.status }) });
    if (res.status >= 200 && res.status < 300) return Promise.resolve({ ok: true, status: res.status, json: res.body });
    return Promise.resolve({ ok: false, code: 'http_status', status: res.status });
  };
  const ctx: CodeWriteContext = { http: { send }, signal: new AbortController().signal, connection: { id: 'github' }, direction };
  return { ctx, calls: () => calls, pending: () => queue.length };
}
