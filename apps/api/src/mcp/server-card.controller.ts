// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { createHash } from 'node:crypto';
import { Controller, Get, Inject, Options, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { ApiEnv, ConfigurationHolder } from '@mandate/config';
import { refusedByAnonymousLimit } from '../http/anonymous-limit.js';
import type { EndpointRateLimiter } from '../http/rate-limiter.js';
import { API_ENV, CONFIGURATION, RATE_LIMITER } from '../tokens.js';
import { Public } from '../web/access.js';
import { pageCorrelation } from '../web/correlation.js';
import { SERVER_CARD_MEDIA_TYPE, serverCard } from './server-card.js';

/** SEP-2127: a browser-based client on any origin may read the card. */
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET',
  'access-control-allow-headers': 'Content-Type, If-None-Match',
  'access-control-expose-headers': 'ETag',
} as const;

function setCorsHeaders(res: Response): void {
  for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader(name, value);
}

/** RFC 9110 If-None-Match: `*`, or a list of tags compared weakly. */
function matches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (ifNoneMatch === undefined) return false;
  return ifNoneMatch.split(',').some((tag) => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag);
}

/** The server card at the path SEP-2127 reserves, `<mcp address>/server-card` (MCP-14). */
@Controller('mcp/server-card')
@Public()
export class ServerCardController {
  /** The card is fixed for the life of the process. Bytes: Express adds a charset to a string's media type. */
  private readonly body: Buffer;
  private readonly etag: string;

  constructor(
    @Inject(API_ENV) env: ApiEnv,
    @Inject(RATE_LIMITER) private readonly limiter: EndpointRateLimiter,
    @Inject(CONFIGURATION) private readonly configuration: ConfigurationHolder,
  ) {
    this.body = Buffer.from(JSON.stringify(serverCard(env)), 'utf8');
    this.etag = `"${createHash('sha256').update(this.body).digest('base64url')}"`;
  }

  @Get()
  async serve(@Req() req: Request, @Res() res: Response): Promise<void> {
    // On a refusal too, so a browser client can read why.
    setCorsHeaders(res);
    if (await refusedByAnonymousLimit(this.limiter, this.configuration, req, res, pageCorrelation(req, res))) return;
    res.setHeader('cache-control', 'public, max-age=3600');
    res.setHeader('etag', this.etag);
    // Not left to Express: it ignores If-None-Match next to `Cache-Control: no-cache`, which `fetch` adds to such a request.
    if (matches(req.headers['if-none-match'], this.etag)) {
      res.status(304).end();
      return;
    }
    res.setHeader('content-type', SERVER_CARD_MEDIA_TYPE);
    res.status(200).send(this.body);
  }

  /** The preflight a browser sends before a GET with If-None-Match. Fixed headers, no work: not counted. */
  @Options()
  preflight(@Res() res: Response): void {
    setCorsHeaders(res);
    res.status(204).end();
  }
}
