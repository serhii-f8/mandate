// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `update_fields` (OPS-5, OPS-6): one `PATCH /repos/{owner}/{repo}/issues/{issue_number}`
 * per record. Code, because the path needs the owner and the repository as two segments and the call
 * names them in one argument, and because a milestone is a title here and a number at GitHub. The
 * path is built from the call's `scope` and the record's `id`, the body from the record's values
 * only, so a rollback (records carry the values read before) restores them, and sending a record
 * again asks for what the issue already has. Of GitHub's answers only the titles and numbers of the
 * milestone list are read (SEC-5).
 */
import type { CodeArgs, CodeContext, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { listOutcome, scopeOf, targetId, writeEach, writeOutcome } from './batch.js';
import { repoPath } from './issue.js';
import { type MilestoneNumbers, milestoneNumbers } from './lookup.js';
import { send } from './request.js';

interface Target {
  /** The issue number, a decimal string. */
  readonly id: string;
  readonly title?: string;
  readonly state?: 'open' | 'closed';
  /** A milestone's title, or null for none. */
  readonly milestone?: string | null;
}

/**
 * Writes each record's title, state and milestone. The repository is the one the call names
 * (`scope`); a record that was read in another one is `failed` and nothing is sent for it (POL-2).
 * A milestone title that none or two milestones have fails the record unsent (PSET-10).
 */
export async function updateFields(ctx: CodeContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const repo = scopeOf(args);
  if (repo === undefined) return records.map(() => 'failed');
  const base = repoPath(repo);
  let milestones: MilestoneNumbers | undefined;

  const toTarget = (record: WriteRecord): Target | undefined => {
    const id = targetId(record, repo);
    const { title, state, milestone } = record;
    if (id === undefined) return undefined;
    if (title !== undefined && (typeof title !== 'string' || title === '')) return undefined;
    if (state !== undefined && state !== 'open' && state !== 'closed') return undefined;
    if (milestone !== undefined && milestone !== null && (typeof milestone !== 'string' || milestone === '')) return undefined;
    if (title === undefined && state === undefined && milestone === undefined) return undefined;
    return { id, ...(title === undefined ? {} : { title }), ...(state === undefined ? {} : { state }), ...(milestone === undefined ? {} : { milestone }) };
  };

  return writeEach(records, toTarget, async ({ id, milestone, ...fields }) => {
    let number: number | null | undefined;
    if (milestone === null) number = null;
    else if (milestone !== undefined) {
      milestones ??= await milestoneNumbers(ctx, base);
      if (!milestones.ok) return listOutcome(milestones);
      const found = milestones.numbers.get(milestone);
      if (typeof found !== 'number') return 'failed';
      number = found;
    }
    return writeOutcome(await send(ctx, { method: 'PATCH', path: `${base}/issues/${id}`, body: { ...fields, ...(number === undefined ? {} : { milestone: number }) } }));
  });
}
