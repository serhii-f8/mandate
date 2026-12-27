// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `update_fields` (OPS-5, OPS-6): one `PATCH /repos/{owner}/{repo}/issues/{index}` per
 * record. Code, because the path needs the owner and the repository as two segments and the call
 * names them in one argument, `scope`; a mapping fills a path segment with a whole argument or a
 * whole record field. The path is built from the call's `scope` and the record's `id`, the body
 * from the record's values only, so a rollback (records carry the values read before) restores
 * them, and sending a record again asks for what the issue already has. Nothing is read from
 * Gitea's answer (SEC-5).
 */
import type { CodeArgs, CodeContext, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { scopeOf, targetId, writeEach, writeOutcome } from './batch.js';
import { repoPath } from './issue.js';

interface Target {
  /** The issue number, a decimal string. */
  readonly id: string;
  readonly body: { title?: string; state?: 'open' | 'closed' };
}

/**
 * Writes each record's title and state. The repository is the one the call names (`scope`); a
 * record that was read in another one is `failed` and nothing is sent for it (POL-2).
 */
export async function updateFields(ctx: CodeContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const repo = scopeOf(args);
  if (repo === undefined) return records.map(() => 'failed');
  const base = repoPath(repo);

  const toTarget = (record: WriteRecord): Target | undefined => {
    const id = targetId(record, repo);
    const { title, state } = record;
    if (id === undefined) return undefined;
    // Gitea refuses an empty title; in a rollback the title is whatever the read answered before.
    if (title !== undefined && (typeof title !== 'string' || title === '')) return undefined;
    if (state !== undefined && state !== 'open' && state !== 'closed') return undefined;
    if (title === undefined && state === undefined) return undefined;
    return { id, body: { ...(title === undefined ? {} : { title }), ...(state === undefined ? {} : { state }) } };
  };

  return writeEach(records, toTarget, async (target) => writeOutcome(await ctx.http.send({ method: 'PATCH', path: `${base}/issues/${target.id}`, body: target.body })));
}
