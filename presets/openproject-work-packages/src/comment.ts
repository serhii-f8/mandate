// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code call `comment` (OPS-5). OpenProject takes a comment as `{ "comment": { "raw": <text> } }`
 * on `POST /api/v3/work_packages/{id}/activities`. A mapping sends a body that is one literal, one
 * argument or one record field, so it cannot wrap the profile's `body` argument into that object.
 * The path names no project either: with a `scope` the work package is read first and the comment
 * is sent only when it belongs to that project, which is what makes a grant's scope hold (POL-2).
 * Nothing is read from the answers but the project link of the work package (SEC-5).
 */
import type { CodeCallOutcome, CodeContext, CodeHttpResponse } from '@mandate/connector-sdk';
import { parseCommentArgs } from './args.js';
import { toCurrent } from './hal.js';

/** Nothing was sent, or OpenProject refused: nothing was applied. */
const REFUSED: CodeCallOutcome = { ok: false, definite: true };
/** The comment may or may not exist. */
const UNKNOWN: CodeCallOutcome = { ok: false, definite: false };

/** The adapter's codes for a request that never left: the comment cannot exist. */
const NOT_SENT: ReadonlySet<string> = new Set(['mapping', 'busy', 'egress_denied', 'credential_missing', 'credential_unusable']);

/** True when the answer to the POST says the comment was not stored. */
function refused(res: Extract<CodeHttpResponse, { ok: false }>): boolean {
  if (NOT_SENT.has(res.code)) return true;
  // A 4xx is a refusal, except 408: the request may have been worked on.
  return res.code === 'http_status' && res.status !== undefined && res.status >= 400 && res.status < 500 && res.status !== 408;
}

/** Adds one comment. The POST is sent at most once per call. */
export async function comment(ctx: CodeContext, args: unknown): Promise<CodeCallOutcome> {
  const a = parseCommentArgs(args);
  // The ID is an integer checked above, so the path needs no encoding.
  const path = `/api/v3/work_packages/${String(a.id)}`;
  if (a.scope !== undefined) {
    // A failed read has changed nothing, whatever its reason.
    const read = await ctx.http.send({ method: 'GET', path });
    if (!read.ok) return REFUSED;
    const current = toCurrent(read.json);
    if (current?.scope !== a.scope) return REFUSED;
  }
  const res = await ctx.http.send({ method: 'POST', path: `${path}/activities`, body: { comment: { raw: a.body } } });
  if (res.ok) return { ok: true };
  // A 2xx the client could not read (`invalid_response`: not JSON, as a proxy's page is) is open
  // like a timeout: an opaque call has no read after it that would say whether it was stored.
  // A timeout, a transport error or a 5xx leaves the outcome open.
  return refused(res) ? REFUSED : UNKNOWN;
}
