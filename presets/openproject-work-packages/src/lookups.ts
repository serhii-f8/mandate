// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The two lists a name is resolved in (OPS-5): the statuses of the installation and the versions a
 * project can use. The profile's `state` and `milestone` are names; OpenProject filters on IDs and
 * is written links, so every name is looked up, exactly and case-sensitively. The status list also
 * says which statuses are closed ones, which is where `open` of a searched work package comes
 * from. OpenProject 17.9 answers both lists whole and ignores `pageSize` on them; a list that holds
 * fewer elements than its total fails the read. Upstream content is data (SEC-5): only IDs, names,
 * `isClosed`, a version's status and end date, and the resources' own links are read.
 */
import type { CodeContext, CodeHttpResponse } from '@mandate/connector-sdk';
import { type Milestone, type Named, type Status, toMilestone, toNamed, toStatus, wholeList } from './hal.js';

/** A list, or the response that kept it from being read; `invalid` is a 2xx whose body is not the list. */
export type Listed<T> = { readonly ok: true; readonly list: readonly T[] } | { readonly ok: false; readonly res: Extract<CodeHttpResponse, { ok: false }> };

const INVALID: Extract<CodeHttpResponse, { ok: false }> = { ok: false, code: 'invalid_response' };

/** `/api/v3/projects/<id>/versions` for a project, `/api/v3/versions` without one. */
function versionsPath(scope: string | undefined): string {
  // The scope is the caller's argument, a decimal string (args.ts), so the path needs no encoding.
  // No caller passes a project read from an answer.
  return scope === undefined ? '/api/v3/versions' : `/api/v3/projects/${scope}/versions`;
}

async function list<T>(ctx: CodeContext, path: string, parse: (raw: unknown) => T | undefined): Promise<Listed<T>> {
  const res = await ctx.http.send({ method: 'GET', path });
  if (!res.ok) return { ok: false, res };
  const elements = wholeList(res.json);
  if (elements === undefined) return { ok: false, res: INVALID };
  const out: T[] = [];
  for (const raw of elements) {
    const parsed = parse(raw);
    if (parsed === undefined) return { ok: false, res: INVALID };
    out.push(parsed);
  }
  return { ok: true, list: out };
}

/** Every status of the installation, each with whether it is a closed one. */
export function listStatuses(ctx: CodeContext): Promise<Listed<Status>> {
  return list(ctx, '/api/v3/statuses', toStatus);
}

/** The versions the project can use (its own and those shared with it), or every version the token sees. */
export function listVersions(ctx: CodeContext, scope: string | undefined): Promise<Listed<Named>> {
  return list(ctx, versionsPath(scope), (raw) => toNamed(raw, 'versions'));
}

/** The same list under the profile's names for a milestone. */
export function listMilestones(ctx: CodeContext, scope: string | undefined): Promise<Listed<Milestone>> {
  return list(ctx, versionsPath(scope), toMilestone);
}

/** The entries with exactly this name. */
export function named<T extends Named>(listed: readonly T[], name: string): readonly T[] {
  return listed.filter((entry) => entry.name === name);
}
