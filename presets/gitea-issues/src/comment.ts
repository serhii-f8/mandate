// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code call `comment` (OPS-5): `POST /repos/{owner}/{repo}/issues/{index}/comments` with
 * `{ "body": <text> }`. Code, because the path needs the owner and the repository as two segments
 * and the call names them in one argument, `scope`, and because a mapping sends a body that is one
 * argument as it is, so it cannot wrap the profile's `body` string into that object. The path
 * names the repository, so Gitea itself keeps the comment inside the scope of the call. Nothing
 * is read from the answer (SEC-5).
 *
 * The outcome follows what the declarative binding of 1.x reported (EXE-4): only an answer the
 * client could read as a 2xx is a success. An opaque call has no verify read behind it, so a 2xx
 * nobody could read (`invalid_response`: a proxy's page instead of Gitea's JSON, say) is unknown,
 * not a success.
 */
import type { CodeCallOutcome, CodeContext, CodeHttpResponse } from '@mandate/connector-sdk';
import { type CommentArgs, parseCommentArgs } from './args.js';
import { repoPath } from './issue.js';

/** Nothing was sent, or Gitea refused: nothing was applied. */
const REFUSED: CodeCallOutcome = { ok: false, definite: true };
/** The comment may or may not exist. */
const UNKNOWN: CodeCallOutcome = { ok: false, definite: false };

/** The adapter's codes for a request that never left: the comment cannot exist. */
const NOT_SENT: ReadonlySet<string> = new Set(['mapping', 'busy', 'egress_denied', 'credential_missing', 'credential_unusable']);

/** True when the answer to the POST says the comment was not stored. */
function refused(res: Extract<CodeHttpResponse, { ok: false }>): boolean {
  // A 4xx is Gitea saying no, also 429. Except 408: the request may have been worked on.
  if (res.code === 'http_status') return res.status !== undefined && res.status >= 400 && res.status < 500 && res.status !== 408;
  // A status means something answered, so the POST was sent, whatever the code beside it says.
  // (A redirect is never followed; it comes as `http_status` with its 3xx and is handled above.)
  return NOT_SENT.has(res.code) && res.status === undefined;
}

/** Adds one comment. The POST is sent at most once per call. */
export async function comment(ctx: CodeContext, args: unknown): Promise<CodeCallOutcome> {
  let a: CommentArgs;
  try {
    a = parseCommentArgs(args);
  } catch (err) {
    // Arguments the input schema would have refused: nothing is sent, so nothing was stored. A
    // throw would be reported as an outcome nobody knows.
    if (err instanceof TypeError) return REFUSED;
    throw err;
  }
  // The ID is a decimal string, checked above: it needs no encoding.
  const res = await ctx.http.send({ method: 'POST', path: `${repoPath(a.repo)}/issues/${a.id}/comments`, body: { body: a.body } });
  if (res.ok) return { ok: true };
  // A timeout, a transport error, a redirect, a 5xx or a 2xx nobody could read leaves the outcome open.
  return refused(res) ? REFUSED : UNKNOWN;
}
