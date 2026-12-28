// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { Request, Response } from 'express';
import type { ConfigurationHolder } from '@mandate/config';
import { clientAddress } from './client-address.js';
import { UNAVAILABLE_RETRY_AFTER_SECONDS } from './rate-limit-answer.js';
import type { EndpointRateLimiter } from './rate-limiter.js';

/**
 * SEC-10: counts a request of a public route against the anonymous per-address budget it shares
 * with `/mcp` 401s. Answers 429, or 503 when the counter fails (fail closed), and returns true
 * when refused; the route calls it before it reads or writes anything.
 */
export async function refusedByAnonymousLimit(
  limiter: EndpointRateLimiter,
  configuration: ConfigurationHolder,
  req: Request,
  res: Response,
  correlationId: string,
): Promise<boolean> {
  // Read per request: the configurationGate lets no request through while none is active (CFG-2).
  const limit = configuration.current.rateLimits.unauthenticatedPerMinute;
  const result = await limiter.check({ key: `anon:${clientAddress(req)}`, limit, scope: 'unauthenticated' }, { actor: 'unknown', correlationId });
  if (result.allowed) return false;
  res.setHeader('cache-control', 'no-store');
  if ('unavailable' in result) {
    res.setHeader('retry-after', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
    res.status(503).json({ error: 'rate_limit_unavailable' });
  } else {
    res.setHeader('retry-after', String(result.retryAfterSeconds));
    res.status(429).json({ error: 'rate_limited', retryAfterSeconds: result.retryAfterSeconds });
  }
  return true;
}
