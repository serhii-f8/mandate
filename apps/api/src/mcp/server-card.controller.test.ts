// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import 'reflect-metadata';
import type { Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import type { ApiEnv, ConfigurationHolder } from '@mandate/config';
import type { EndpointRateLimiter, LimitCheck, LimitResult } from '../http/rate-limiter.js';
import { ServerCardController } from './server-card.controller.js';

const env = { mcpResource: new URL('https://mandate.example.test/mcp') } as unknown as ApiEnv;
const configuration = { current: { rateLimits: { unauthenticatedPerMinute: 60 } } } as unknown as ConfigurationHolder;

class FakeResponse {
  statusCode = 200;
  readonly headers = new Map<string, string>();
  body: unknown;
  status(code: number): this {
    this.statusCode = code;
    return this;
  }
  json(body: unknown): this {
    this.body = body;
    return this;
  }
  send(body: unknown): this {
    this.body = body;
    return this;
  }
  end(): this {
    return this;
  }
  setHeader(name: string, value: string): this {
    this.headers.set(name, value);
    return this;
  }
  getHeader(name: string): string | undefined {
    return this.headers.get(name);
  }
}

/** Serves one `GET /mcp/server-card` with a limiter that answers `result`; `checks` receives what it was asked. */
async function serve(result: LimitResult, headers: Record<string, string> = {}, checks: LimitCheck[] = []): Promise<FakeResponse> {
  const limiter = {
    check: (c: LimitCheck) => {
      checks.push(c);
      return Promise.resolve(result);
    },
  } as unknown as EndpointRateLimiter;
  const res = new FakeResponse();
  await new ServerCardController(env, limiter, configuration).serve({ headers, ip: '192.0.2.5' } as unknown as Request, res as unknown as Response);
  return res;
}

describe('MCP-14 SEC-10 the server card route', () => {
  it('MCP-14 SEC-10 the card counts against the unauthenticated limit: 429 over it, 503 when the counter fails', async () => {
    const checks: LimitCheck[] = [];
    const over = await serve({ allowed: false, retryAfterSeconds: 17 }, {}, checks);
    expect(checks).toEqual([{ key: 'anon:192.0.2.5', limit: 60, scope: 'unauthenticated' }]);
    expect(over.statusCode).toBe(429);
    expect(over.body).toEqual({ error: 'rate_limited', retryAfterSeconds: 17 });
    expect(over.getHeader('retry-after')).toBe('17');

    const failed = await serve({ allowed: false, unavailable: true });
    expect(failed.statusCode).toBe(503);
    expect(failed.body).toEqual({ error: 'rate_limit_unavailable' });
    expect(failed.getHeader('retry-after')).toBe('5');
    // A refusal is never cached in place of the card.
    for (const res of [over, failed]) {
      expect(res.getHeader('cache-control')).toBe('no-store');
      expect(res.getHeader('etag')).toBeUndefined();
    }
  });

  it('MCP-14 If-None-Match is compared weakly, over a list and with *; another tag gets the card', async () => {
    const etag = (await serve({ allowed: true })).getHeader('etag') ?? '';
    expect(etag).toMatch(/^"[^"]+"$/);
    for (const value of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      const res = await serve({ allowed: true }, { 'if-none-match': value });
      expect(res.statusCode, value).toBe(304);
      expect(res.body, value).toBeUndefined();
    }
    const other = await serve({ allowed: true }, { 'if-none-match': '"other"' });
    expect(other.statusCode).toBe(200);
    expect(other.body).toBeDefined();
  });
});
