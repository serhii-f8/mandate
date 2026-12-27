// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code call `comment` (OPS-5). GitLab takes a comment as `{ "body": <text> }` on
 * `POST /api/v4/projects/{scope}/issues/{iid}/notes`. A mapping sends a body that is one literal,
 * one argument or one record field, so it cannot wrap the profile's `body` argument, a string,
 * into that object. The path names the project and the issue number from the arguments, so the
 * comment cannot land outside the scope of the call (POL-2). A project path is resolved first, as
 * the reads do it: GitLab takes a path in any letter case, and a scope that is not the project's
 * own path posts nothing. A text in which a line starts with a slash is refused before anything
 * is sent: GitLab would run the line as a quick action (SEC-5). Nothing is read from the answer
 * to the POST.
 */
import type { CodeCallOutcome, CodeContext, CodeHttpResponse } from '@mandate/connector-sdk';
import { parseCommentArgs } from './args.js';
import { ProjectError, projectOf, projectPath } from './gitlab.js';

/** GitLab refused, or the request never left: nothing was applied. */
const REFUSED: CodeCallOutcome = { ok: false, definite: true };
/** The comment may or may not exist. */
const UNKNOWN: CodeCallOutcome = { ok: false, definite: false };

/** The adapter's codes for a request that never left: the comment cannot exist. */
const NOT_SENT: ReadonlySet<string> = new Set(['mapping', 'busy', 'egress_denied', 'credential_missing', 'credential_unusable']);

/** True when the answer to the POST says the comment was not stored. */
function refused(res: Extract<CodeHttpResponse, { ok: false }>): boolean {
  if (NOT_SENT.has(res.code)) return true;
  // A 4xx is a refusal, also a 429; except 408: the request may have been worked on.
  return res.code === 'http_status' && res.status !== undefined && res.status >= 400 && res.status < 500 && res.status !== 408;
}

/** Adds one comment. The POST is sent at most once per call. */
export async function comment(ctx: CodeContext, args: unknown): Promise<CodeCallOutcome> {
  const a = parseCommentArgs(args);
  try {
    await projectOf(ctx, a.scope);
  } catch (err) {
    // The project is not the one the scope names, or could not be read: nothing was posted.
    if (err instanceof ProjectError) return REFUSED;
    throw err;
  }
  // The ID is a decimal string checked above, so the path needs no encoding.
  const res = await ctx.http.send({ method: 'POST', path: `${projectPath(a.scope)}/issues/${a.id}/notes`, body: { body: a.body } });
  if (res.ok) return { ok: true };
  // A timeout, a transport error, a 5xx or a redirect leaves the outcome open. So does a 2xx that
  // could not be read (`invalid_response`): it may be GitLab's answer or the page of a proxy in
  // front of it, and a call has no read afterwards that could tell (EXE-4).
  return refused(res) ? REFUSED : UNKNOWN;
}
