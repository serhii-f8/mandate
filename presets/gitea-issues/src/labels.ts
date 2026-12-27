// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `set_labels` (OPS-5, OPS-6). Gitea's `PUT …/issues/{n}/labels` drops unknown names
 * and ids with a 200, so a declarative mapping would report a partial write as success. This
 * writer resolves names to ids from the repository's own label list (exact match, repository
 * labels only) and refuses a record with an unknown name without sending anything. A name that two
 * labels of the repository have is refused as well, rather than one of the two being picked
 * (PSET-10): the diff and the rollback know labels by name only. A 2xx PUT has
 * landed, so it is `ok` whatever the answer holds: `failed` means a definite refusal, and core's
 * verify read marks a partial write as drift. Upstream content is data (SEC-5): only label ids and
 * names are read from it, and every path is built from the call's `scope` argument.
 */
import type { CodeArgs, CodeContext, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { isRetriable, scopeOf, targetId, writeEach, writeOutcome } from './batch.js';
import { isRecord, repoPath } from './issue.js';

/** Gitea's `max_response_items`: a shorter page is the last one. */
const PAGE_SIZE = 50;
/** 1000 labels; an upstream that never answers a short page is refused rather than paged forever. */
const MAX_LABEL_PAGES = 20;

interface Target {
  /** The issue number, a decimal string. */
  readonly id: string;
  readonly labels: readonly string[];
}

/** `{ id, name }` pairs of a Label array; undefined when the body is not one. */
function parseLabels(body: unknown): { id: number; name: string }[] | undefined {
  if (!Array.isArray(body)) return undefined;
  const out: { id: number; name: string }[] = [];
  for (const entry of body as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== 'number' || !Number.isSafeInteger(entry.id) || typeof entry.name !== 'string') return undefined;
    out.push({ id: entry.id, name: entry.name });
  }
  return out;
}

/** A label map with the names more than one label has, or the outcome every record gets when the list cannot be read. */
type Resolution =
  | { readonly ok: true; readonly ids: ReadonlyMap<string, number>; readonly ambiguous: ReadonlySet<string> }
  | { readonly ok: false; readonly outcome: RecordOutcome };

/** Pages `GET <repo>/labels` until a short page and maps each exact name to its id. */
async function readLabels(ctx: CodeContext, base: string): Promise<Resolution> {
  const ids = new Map<string, number>();
  const ambiguous = new Set<string>();
  for (let page = 1; page <= MAX_LABEL_PAGES; page += 1) {
    const res = await ctx.http.send({ method: 'GET', path: `${base}/labels`, query: { page, limit: PAGE_SIZE } });
    if (!res.ok) return { ok: false, outcome: isRetriable(res) ? 'retriable' : 'failed' };
    const labels = parseLabels(res.json);
    if (labels === undefined) return { ok: false, outcome: 'failed' };
    for (const { id, name } of labels) {
      // A second label of the name, on this page or an earlier one (the same ID twice is one label).
      if (ids.has(name) && ids.get(name) !== id) ambiguous.add(name);
      else ids.set(name, id);
    }
    if (labels.length < PAGE_SIZE) return { ok: true, ids, ambiguous };
  }
  return { ok: false, outcome: 'failed' };
}

/**
 * Replaces the labels of each record's issue. The repository is the one the call names (`scope`);
 * a record that was read in another one is `failed` and nothing is sent for it (POL-2). The label
 * list is read once, before the first PUT.
 */
export async function setLabels(ctx: CodeContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const repo = scopeOf(args);
  if (repo === undefined) return records.map(() => 'failed');
  const base = repoPath(repo);
  let resolution: Resolution | undefined;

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
    resolution ??= await readLabels(ctx, base);
    if (!resolution.ok) return resolution.outcome;
    const ids: number[] = [];
    for (const name of target.labels) {
      const id = resolution.ids.get(name);
      // An unknown name: Gitea would drop it and answer 200, so nothing is sent. A name two
      // labels have: either could be meant, so neither is attached.
      if (id === undefined || resolution.ambiguous.has(name)) return 'failed';
      ids.push(id);
    }
    // The PUT replaces the whole set, so sending it again changes nothing.
    return writeOutcome(await ctx.http.send({ method: 'PUT', path: `${base}/issues/${target.id}/labels`, body: { labels: ids } }));
  });
}
