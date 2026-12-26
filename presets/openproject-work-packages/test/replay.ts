// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * A test-only `CodeContext` that answers `ctx.http.send` from exchanges, in order. A request that
 * differs from the next exchange (method, path, query, body), an extra call or a header the code
 * should not set throws. Query values are compared as the adapter sends them: `String()`-ed. A
 * non-2xx exchange answers like the adapter: `{ ok: false, code: 'http_status', status }`, no body.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { CodeHttpRequest, CodeHttpResponse, CodeWriteContext, ReadErrorCode } from '@mandate/connector-sdk';
import type { RecordedExchange } from '@mandate/testing';

/** A recorded exchange, or one whose answer is a transport code (`timeout`, `network`, `busy`, …). */
export type ReplayExchange =
  | RecordedExchange
  | { readonly request: RecordedExchange['request']; readonly response: { readonly code: ReadErrorCode; readonly status?: number } };

export interface Replay {
  /** A write context; a read or a call takes it as well. */
  readonly ctx: CodeWriteContext;
  /** The requests the code sent, as `METHOD path`. */
  readonly sent: () => readonly string[];
  /** The bodies the code sent, in order. */
  readonly bodies: () => readonly unknown[];
  /** Exchanges not yet asked for. */
  readonly pending: () => number;
}

const root = fileURLToPath(new URL('..', import.meta.url));

/** The exchanges of `test/recordings/<name>.json` (`write/<name>` for a write recording). */
export async function recording(name: string): Promise<RecordedExchange[]> {
  const parsed = JSON.parse(await readFile(join(root, 'test', 'recordings', `${name}.json`), 'utf8')) as { exchanges: RecordedExchange[] };
  return parsed.exchanges;
}

/** The recorded body of the first exchange of `name` whose request is `METHOD path`, as a copy that may be changed. */
export async function recordedBody(name: string, request: string): Promise<Record<string, unknown>> {
  const found = (await recording(name)).find((e) => `${e.request.method} ${e.request.path}` === request);
  if (found === undefined) throw new Error(`no ${request} in recording ${name}`);
  return structuredClone(found.response.body) as Record<string, unknown>;
}

function pairs(query: Readonly<Record<string, unknown>> | undefined): string[] {
  return Object.entries(query ?? {})
    .map(([key, value]) => `${key}=${String(value)}`)
    .sort();
}

export function replay(exchanges: readonly ReplayExchange[], direction: 'forward' | 'rollback' = 'forward'): Replay {
  const queue = [...exchanges];
  const sent: string[] = [];
  const bodies: unknown[] = [];
  const send = (request: CodeHttpRequest): Promise<CodeHttpResponse> => {
    sent.push(`${request.method} ${request.path}`);
    if (request.body !== undefined) bodies.push(JSON.parse(JSON.stringify(request.body)));
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error(`replay: unexpected extra request ${request.method} ${request.path}`));
    const want = next.request;
    const sentBody: unknown = request.body === undefined ? undefined : JSON.parse(JSON.stringify(request.body));
    const same =
      request.method === want.method &&
      request.path === want.path &&
      isDeepStrictEqual(pairs(request.query), pairs(want.query)) &&
      (want.body === undefined || isDeepStrictEqual(sentBody, want.body)) &&
      request.headers === undefined;
    if (!same) return Promise.reject(new Error(`replay: got ${request.method} ${request.path} ${JSON.stringify(request.query ?? {})}, expected ${want.method} ${want.path} ${JSON.stringify(want.query ?? {})}`));
    const res = next.response;
    if ('code' in res) return Promise.resolve({ ok: false, code: res.code, ...(res.status === undefined ? {} : { status: res.status }) });
    if (res.status >= 200 && res.status < 300) return Promise.resolve({ ok: true, status: res.status, json: res.body });
    return Promise.resolve({ ok: false, code: 'http_status', status: res.status });
  };
  const ctx: CodeWriteContext = { http: { send }, signal: new AbortController().signal, connection: { id: 'openproject' }, direction };
  return { ctx, sent: () => sent, bodies: () => bodies, pending: () => queue.length };
}
