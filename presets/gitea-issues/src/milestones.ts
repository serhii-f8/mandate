// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `close_milestones` (OPS-5, OPS-6, EXE-8) of `issues.close_milestone`. The change is
 * the profile's `open` (false to close; a rollback record holds what the read answered before,
 * true for a milestone that was open and false for one that was closed already), and Gitea takes
 * `state`, so the value is translated: no mapping can.
 *
 * Per record: read the milestone by its ID, then `PATCH /repos/{owner}/{repo}/milestones/{id}`
 * with the state the record asks for. The read is there because Gitea looks `{id}` up as an ID
 * and, when no milestone of the repository has it, as a title: a PATCH for an ID that no longer
 * exists would change the milestone that happens to be titled like it. Nothing is sent unless the
 * milestone read has the ID asked for. The path is built from the call's `scope` and the record's
 * `id`, never from an answer, and of the answer only the ID is read (SEC-5). Setting a state
 * again changes nothing, so a repeated record is safe.
 */
import type { CodeArgs, CodeContext, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { isRetriable, scopeOf, targetId, writeEach, writeOutcome } from './batch.js';
import { repoPath, toMilestone } from './issue.js';

interface Target {
  /** The milestone ID, a decimal string. */
  readonly id: string;
  readonly open: boolean;
}

/**
 * Sets each record's milestone to closed (`open: false`) or open (`open: true`). The repository
 * is the one the call names (`scope`); a record of another one is `failed` and nothing is sent
 * for it (POL-2).
 */
export async function closeMilestones(ctx: CodeContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const repo = scopeOf(args);
  if (repo === undefined) return records.map(() => 'failed');
  const base = `${repoPath(repo)}/milestones`;

  const toTarget = (record: WriteRecord): Target | undefined => {
    const id = targetId(record, repo);
    return id === undefined || typeof record.open !== 'boolean' ? undefined : { id, open: record.open };
  };

  return writeEach(records, toTarget, async (target) => {
    // The ID is a decimal string, checked above: it needs no encoding.
    const path = `${base}/${target.id}`;
    const read = await ctx.http.send({ method: 'GET', path });
    if (!read.ok) return isRetriable(read) ? 'retriable' : 'failed';
    // Found by title, or not a milestone at all: not the one the change-set shows.
    if (toMilestone(read.json)?.id !== target.id) return 'failed';
    return writeOutcome(await ctx.http.send({ method: 'PATCH', path, body: { state: target.open ? 'open' : 'closed' } }));
  });
}
