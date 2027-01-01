// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code call `comment` (OPS-5): `POST /issue/{key}/comment` with the text as a document. The issue is
 * read first, because Jira finds a moved issue by its former key and the comment would then land in
 * another project (POL-2). Nothing is read from the answer to the POST (SEC-5).
 *
 * Only an answer the client could read as a 2xx is a success (EXE-4). An opaque call has no verify
 * read behind it, so a 2xx nobody could read is unknown, not a success.
 */
import type { CodeCallOutcome, CodeContext } from '@mandate/connector-sdk';
import { documentOf } from './adf.js';
import { type CommentArgs, parseCommentArgs } from './args.js';
import { API } from './issue.js';
import { type FailedResponse, readIssueNow } from './lookup.js';

/** Nothing was sent, or Jira refused: nothing was applied. */
const REFUSED: CodeCallOutcome = { ok: false, definite: true };
/** The comment may or may not exist. */
const UNKNOWN: CodeCallOutcome = { ok: false, definite: false };

/** The adapter's codes for a request that never left: the comment cannot exist. */
const NOT_SENT: ReadonlySet<string> = new Set(['mapping', 'busy', 'egress_denied', 'credential_missing', 'credential_unusable']);

/** True when the answer to the POST says the comment was not stored. */
function refused(res: FailedResponse): boolean {
  // A 4xx is Jira saying no, also 429. Except 408: the request may have been worked on.
  if (res.code === 'http_status') return res.status !== undefined && res.status >= 400 && res.status < 500 && res.status !== 408;
  // A status means something answered, so the POST was sent, whatever the code beside it says.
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
  const now = await readIssueNow(ctx, a.scope, a.id);
  if (!now.ok || now.value === 'elsewhere') return REFUSED;
  const res = await ctx.http.send({ method: 'POST', path: `${API}/issue/${a.id}/comment`, body: { body: documentOf(a.body) } });
  if (res.ok) return { ok: true };
  // A timeout, a transport error, a redirect, a 5xx or a 2xx nobody could read leaves the outcome open.
  return refused(res) ? REFUSED : UNKNOWN;
}
