// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `set_labels` (OPS-5, OPS-6): `PUT /repos/{owner}/{repo}/issues/{issue_number}/labels`
 * with the complete set of names. GitHub's documentation does not say what it does with a name that
 * is no label of the repository, so the writer reads the repository's label list first and refuses a
 * record with an unknown name without sending anything; the comparison is exact, also in case. A 2xx
 * has landed and is `ok` whatever the answer holds: core's verify read marks a difference as drift.
 * Upstream content is data (SEC-5): only label names are read, and every path is built from the
 * call's `scope` and the record's `id`.
 */
import type { CodeArgs, CodeContext, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { listOutcome, scopeOf, targetId, writeEach, writeOutcome } from './batch.js';
import { isRecord, repoPath } from './issue.js';
import { readWholeList, send } from './request.js';

interface Target {
  /** The issue number, a decimal string. */
  readonly id: string;
  readonly labels: readonly string[];
}

/** The names of the repository's labels, or the outcome every record gets when the list cannot be read. */
async function labelNames(ctx: CodeContext, base: string): Promise<ReadonlySet<string> | RecordOutcome> {
  const list = await readWholeList(ctx, `${base}/labels`);
  if (!list.ok) return listOutcome(list);
  const names = new Set<string>();
  for (const entry of list.entries) {
    if (!isRecord(entry) || typeof entry.name !== 'string') return 'failed';
    names.add(entry.name);
  }
  return names;
}

/**
 * Replaces the labels of each record's issue. The repository is the one the call names (`scope`);
 * a record that was read in another one is `failed` and nothing is sent for it (POL-2). The label
 * list is read once, before the first PUT that names a label.
 */
export async function setLabels(ctx: CodeContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const repo = scopeOf(args);
  if (repo === undefined) return records.map(() => 'failed');
  const base = repoPath(repo);
  let known: ReadonlySet<string> | RecordOutcome | undefined;

  const toTarget = (record: WriteRecord): Target | undefined => {
    const id = targetId(record, repo);
    const { labels } = record;
    if (id === undefined || !Array.isArray(labels) || !labels.every((l): l is string => typeof l === 'string')) return undefined;
    // Core compares the list by order and a read answers it sorted, each name once. Any other
    // list would be written, end as drift at the verify read and have its rollback skipped: a
    // change nobody can undo. A rollback record comes from a read and is always in this form.
    if (labels.some((name, i) => i > 0 && !((labels[i - 1] ?? '') < name))) return undefined;
    return { id, labels };
  };

  return writeEach(records, toTarget, async (target) => {
    if (target.labels.length > 0) {
      known ??= await labelNames(ctx, base);
      if (typeof known === 'string') return known;
      const names = known;
      if (!target.labels.every((name) => names.has(name))) return 'failed';
    }
    // The PUT replaces the whole set, so sending it again changes nothing.
    return writeOutcome(await send(ctx, { method: 'PUT', path: `${base}/issues/${target.id}/labels`, body: { labels: target.labels } }));
  });
}
