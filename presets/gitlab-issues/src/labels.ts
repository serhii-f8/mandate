// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `set_labels` (OPS-5, OPS-6). `PUT /api/v4/projects/{scope}/issues/{iid}` with
 * `labels` replaces the label set of an issue, and GitLab creates, as a new project label, every
 * name the project does not have yet (also `Bug` beside `bug`). A mapping would turn a typing
 * mistake into a new label that no rollback removes. So this writer reads the labels the project
 * can use (its own and those of its groups, `include_ancestor_groups`) once per batch and refuses
 * a record with a name that is not among them, exactly as written, without sending anything for
 * it. That holds in a rollback too: a label deleted since the change is not created again. A
 * record with an empty set has no name to check, so the list is not read for it.
 *
 * The order. Core compares a label list position by position, and every read of this preset
 * returns the names sorted by code point. Going forward a record whose names are in another order
 * is refused before anything is sent: the PUT would land, core would see a list that differs from
 * the one asked for, report that nothing changed and skip the rollback.
 *
 * One PUT per record with the complete set the record holds, so a rollback (records carry the set
 * read before) restores it, and a repeated record asks for the set the issue already has. A 2xx
 * has landed and is `ok` whatever the answer holds; core's verify read decides. Of GitLab's
 * answers only the label names are read (SEC-5). The request path is built from the call's `scope`
 * argument; a record whose `project`, the project as GitLab answered it in core's read, is not
 * that scope is not written (POL-2).
 */
import type { CodeArgs, CodeWriteContext, CodeWriteDirection, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { MAX_PAGE_SIZE, isDecimal, isLabel, isScope } from './args.js';
import { isRecord, isSorted, ofProject, outcomeOf, projectPath, writeEach, writeOutcome } from './gitlab.js';

/** 2000 labels; a project with more, or an upstream that never answers a short page, is refused rather than paged forever. */
const MAX_LABEL_PAGES = 20;

interface Target {
  readonly id: string;
  readonly labels: readonly string[];
}

/** The record as a write target; undefined when it is malformed, of another project than the call, or, going forward, not in the reads' order. */
function toTarget(record: WriteRecord, scope: string, direction: CodeWriteDirection): Target | undefined {
  const raw = record.id;
  const id = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 ? String(raw) : isDecimal(raw) ? raw : undefined;
  if (id === undefined || !ofProject(record, scope)) return undefined;
  const { labels } = record;
  // Going forward a name is the caller's and is held to the input schema; in a rollback it is a name GitLab returned.
  const writable = direction === 'rollback' ? (value: unknown): value is string => typeof value === 'string' : isLabel;
  if (!Array.isArray(labels) || !labels.every(writable)) return undefined;
  if (direction !== 'rollback' && !isSorted(labels)) return undefined;
  return { id, labels };
}

/** The names of the labels the project can use, or the outcome every record gets when the list cannot be read. */
async function labelNames(ctx: CodeWriteContext, base: string): Promise<ReadonlySet<string> | 'failed' | 'retriable'> {
  const names = new Set<string>();
  for (let page = 1; page <= MAX_LABEL_PAGES; page += 1) {
    const res = await ctx.http.send({ method: 'GET', path: `${base}/labels`, query: { include_ancestor_groups: true, page, per_page: MAX_PAGE_SIZE } });
    if (!res.ok) return outcomeOf(res);
    if (!Array.isArray(res.json)) return 'failed';
    for (const entry of res.json as unknown[]) {
      if (!isRecord(entry) || typeof entry.name !== 'string') return 'failed';
      names.add(entry.name);
    }
    if (res.json.length < MAX_PAGE_SIZE) return names;
  }
  return 'failed';
}

/** Replaces the labels of each record's issue. Outcomes have the records' length and order. */
export async function setLabels(ctx: CodeWriteContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const scope: unknown = isRecord(args) ? args.scope : undefined;
  if (!isScope(scope)) return records.map(() => 'failed');
  const base = projectPath(scope);
  let known: ReadonlySet<string> | 'failed' | 'retriable' | undefined;
  return writeEach(
    records,
    (record) => toTarget(record, scope, ctx.direction),
    async (target) => {
      // An empty set names no label, so there is nothing GitLab could create: no list is read for it.
      if (target.labels.length > 0) {
        known ??= await labelNames(ctx, base);
        const names = known;
        if (typeof names === 'string') return names;
        // In both directions: a rollback must not create a label again that was deleted meanwhile.
        if (!target.labels.every((name) => names.has(name))) return 'failed';
      }
      return writeOutcome(await ctx.http.send({ method: 'PUT', path: `${base}/issues/${target.id}`, body: { labels: [...target.labels] } }));
    },
  );
}
