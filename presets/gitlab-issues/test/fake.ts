// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * A test-only code context that answers `ctx.http.send` from a queue, in order, and keeps what was
 * sent. An extra request rejects, so a test that expects nothing to be sent fails loudly.
 */
import type { CodeHttpRequest, CodeHttpResponse, CodeWriteContext } from '@mandate/connector-sdk';

export interface Fake {
  readonly ctx: CodeWriteContext;
  readonly sent: CodeHttpRequest[];
  /** The requests as `METHOD path`. */
  readonly lines: () => string[];
}

export function fake(answers: readonly CodeHttpResponse[], direction: CodeWriteContext['direction'] = 'forward'): Fake {
  const queue = [...answers];
  const sent: CodeHttpRequest[] = [];
  const send = (request: CodeHttpRequest): Promise<CodeHttpResponse> => {
    sent.push(request);
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error(`unexpected extra request ${request.method} ${request.path}`));
    return Promise.resolve(next);
  };
  return { ctx: { http: { send }, signal: new AbortController().signal, connection: { id: 'gitlab' }, direction }, sent, lines: () => sent.map((r) => `${r.method} ${r.path}`) };
}

export const ok = (json: unknown = {}): CodeHttpResponse => ({ ok: true, status: 200, json });
export const status = (code: number): CodeHttpResponse => ({ ok: false, code: 'http_status', status: code });

/** An issue as GitLab answers it, reduced to what the preset reads. */
export function issue(iid: number, over: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 100 + iid,
    iid,
    project_id: 42,
    title: `Issue ${String(iid)}`,
    description: null,
    state: 'opened',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    closed_at: null,
    labels: [],
    milestone: null,
    assignees: [],
    due_date: null,
    confidential: false,
    web_url: `https://gitlab.example.test/acme/website/-/work_items/${String(iid)}`,
    ...over,
  };
}

/** A milestone as GitLab answers it. */
export function milestone(id: number, iid: number, over: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { id, iid, project_id: 42, title: `M${String(iid)}`, state: 'active', due_date: null, ...over };
}
