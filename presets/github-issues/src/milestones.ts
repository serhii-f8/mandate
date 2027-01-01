// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `close_milestones` (OPS-5, OPS-6, EXE-8) of `issues.close_milestone`: one
 * `PATCH /repos/{owner}/{repo}/milestones/{milestone_number}` per record with `state`. The change is
 * the profile's `open`, a boolean, and GitHub takes a word, so the value is translated: no mapping
 * can. Going forward only `false` is written; a rollback record holds what the read answered before,
 * true for a milestone that was open and false for one that was closed already. GitHub finds a
 * milestone by its number in the repository of the path, so nothing else can be changed. Setting a
 * state again changes nothing, and nothing is read from the answer (SEC-5).
 */
import type { CodeArgs, CodeWriteContext, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { scopeOf, targetId, writeEach, writeOutcome } from './batch.js';
import { repoPath } from './issue.js';
import { send } from './request.js';

interface Target {
  /** The milestone number, a decimal string. */
  readonly id: string;
  readonly open: boolean;
}

/** Closes each record's milestone, or in a rollback restores its state. A record of another repository than the call names is `failed` unsent (POL-2). */
export async function closeMilestones(ctx: CodeWriteContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const repo = scopeOf(args);
  if (repo === undefined) return records.map(() => 'failed');
  const base = `${repoPath(repo)}/milestones`;

  const toTarget = (record: WriteRecord): Target | undefined => {
    const id = targetId(record, repo);
    const { open } = record;
    if (id === undefined || typeof open !== 'boolean') return undefined;
    // The operation closes; only a rollback opens again.
    return open && ctx.direction !== 'rollback' ? undefined : { id, open };
  };

  return writeEach(records, toTarget, async (target) =>
    writeOutcome(await send(ctx, { method: 'PATCH', path: `${base}/${target.id}`, body: { state: target.open ? 'open' : 'closed' } })),
  );
}
