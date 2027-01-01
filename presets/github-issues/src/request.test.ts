// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import type { CodeHttpRequest, CodeWriteContext } from '@mandate/connector-sdk';
import { replay, SENT_HEADERS } from '../test/replay.ts';
import module from './index.ts';
import { send } from './request.ts';

describe('CONN-1 GitHub request headers', () => {
  it('CONN-1 every request carries user-agent and x-github-api-version and nothing else', async () => {
    const seen: CodeHttpRequest[] = [];
    const ctx: CodeWriteContext = {
      http: {
        send: (request) => {
          seen.push(request);
          return Promise.resolve({ ok: false, code: 'http_status', status: 404 });
        },
      },
      signal: new AbortController().signal,
      connection: { id: 'github' },
      direction: 'forward',
    };
    const scope = 'acme/website';
    const args: Record<string, Record<string, unknown>> = {
      search_issues: { scope, fields: ['id'] },
      get_issues: { scope, ids: ['1'], fields: ['id'] },
      list_milestones: { scope, fields: ['id'] },
      comment: { scope, id: '1', body: 'x' },
    };
    const records: Record<string, Record<string, unknown>> = {
      update_fields: { id: '1', scope, title: 'x' },
      set_labels: { id: '1', scope, labels: [] },
      close_milestones: { id: '1', scope, open: false },
    };
    for (const [name, operation] of Object.entries(module.operations)) {
      const before = seen.length;
      if (operation.kind === 'write') await operation.write(ctx, [records[name] ?? {}], { scope });
      else if (operation.kind === 'call') await operation.call(ctx, args[name] ?? {});
      // The 404 fails a list read; what it sent is all that matters here.
      else await operation.read(ctx, args[name] ?? {}).catch(() => undefined);
      expect(seen.length, name).toBeGreaterThan(before);
    }
    for (const request of seen) expect(request.headers).toEqual(SENT_HEADERS);
  });

  it('NFR-17 the replay helper takes exactly these two headers and refuses any other', async () => {
    const exchange = { request: { method: 'GET', path: '/x' }, response: { status: 200, body: {} } };
    expect(await send(replay([exchange]).ctx, { method: 'GET', path: '/x' })).toMatchObject({ ok: true });
    for (const headers of [undefined, {}, { 'user-agent': SENT_HEADERS['user-agent'] }, { ...SENT_HEADERS, accept: 'text/html' }, { ...SENT_HEADERS, 'x-github-api-version': '2022-11-28' }]) {
      await expect(replay([exchange]).ctx.http.send({ method: 'GET', path: '/x', ...(headers === undefined ? {} : { headers }) }), JSON.stringify(headers)).rejects.toThrow('unexpected headers');
    }
  });
});
