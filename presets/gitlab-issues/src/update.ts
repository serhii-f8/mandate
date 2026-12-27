// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `update_fields` (OPS-5, OPS-6). GitLab changes an issue with
 * `PUT /api/v4/projects/{scope}/issues/{iid}`, and no mapping can build that body: the state is
 * read as `state: opened | closed` but written as `state_event: reopen | close`, and the milestone
 * is read as a title but written as `milestone_id`, which has to be looked up.
 *
 * One PUT per record with exactly the fields the record holds, built from the record, so a
 * rollback (records carry the values read before) restores them. A repeated record asks for the
 * values the issue already has: GitLab answers 200 and changes nothing. A 2xx has landed and is
 * `ok` whatever the answer holds; core's verify read decides. Of GitLab's answers only the titles
 * and IDs of the milestone lookup are read (SEC-5).
 *
 * The scope (POL-2). The request path names the project and is built from the call's `scope`
 * argument alone; no path comes from an answer. Every record carries `project` from core's read
 * (`write.carry_fields`): the project as GitLab answered it there, its `project_id` under an ID
 * scope and its `path_with_namespace` under a path scope. A record whose `project` is not the
 * scope of the call is not written. What binds a write to the project in the first place is that
 * read: core reads every target through `issues.get_many` before each batch, in both directions,
 * and that read fails on an issue of another project.
 *
 * The milestone. GitLab ignores a `milestone_id` it does not know, or one of another project, with
 * a 200, so the title is resolved here: among the milestones of the project and of its groups,
 * exactly one must have it. None or several fail the record; a name is never guessed (PSET-10).
 */
import type { CodeArgs, CodeWriteContext, CodeWriteDirection, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { MAX_PAGE_SIZE, isDecimal, isLine, isScope, isTitle } from './args.js';
import { isRecord, ofProject, outcomeOf, projectPath, writeEach, writeOutcome } from './gitlab.js';

const EVENTS: Readonly<Record<string, 'close' | 'reopen'>> = { closed: 'close', opened: 'reopen' };

interface Target {
  readonly id: string;
  readonly title?: string;
  readonly event?: 'close' | 'reopen';
  /** A milestone title, or null for none. */
  readonly milestone?: string | null;
}

/**
 * The record as a write target; undefined when a field core should have built is missing or
 * malformed, when its project is not the scope of the call, or when nothing is to be written.
 *
 * Going forward the title and the milestone are the caller's and are held to the input schema
 * once more: one line of at most 255 characters, the title without a space at either end (GitLab
 * strips it, and the change-set would then name a title the issue does not have). In a rollback they are what the read returned
 * before the change, and GitLab stores more than the schema lets a caller write, so any string is
 * restored: it goes into the JSON body or a query value, never into a path.
 */
function toTarget(record: WriteRecord, scope: string, direction: CodeWriteDirection): Target | undefined {
  const raw = record.id;
  const id = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 ? String(raw) : isDecimal(raw) ? raw : undefined;
  if (id === undefined) return undefined;
  if (!ofProject(record, scope)) return undefined;
  const restored = (value: unknown): value is string => typeof value === 'string' && value !== '';
  // Going forward the schema's rules once more; in a rollback whatever the read returned.
  const titleOk = direction === 'rollback' ? restored : isTitle;
  const lineOk = direction === 'rollback' ? restored : isLine;
  const { title, state, milestone } = record;
  if (title !== undefined && !titleOk(title)) return undefined;
  const event = typeof state === 'string' && Object.hasOwn(EVENTS, state) ? EVENTS[state] : undefined;
  if (state !== undefined && event === undefined) return undefined;
  if (milestone !== undefined && milestone !== null && !lineOk(milestone)) return undefined;
  if (title === undefined && event === undefined && milestone === undefined) return undefined;
  return { id, ...(title === undefined ? {} : { title }), ...(event === undefined ? {} : { event }), ...(milestone === undefined ? {} : { milestone }) };
}

/**
 * Writes each record's title, state and milestone. Outcomes have the records' length and order.
 * A retriable answer stops sending (`writeEach`).
 */
export async function updateFields(ctx: CodeWriteContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  // Of the arguments only the scope is used: the values to write come from the records (EXE-8).
  // The input schema requires it; without a valid one nothing is in scope and nothing is sent.
  const scope: unknown = isRecord(args) ? args.scope : undefined;
  if (!isScope(scope)) return records.map(() => 'failed');
  const base = projectPath(scope);
  /** Per title: the ID of the only milestone that has it, or `failed` when none or several do. */
  const milestones = new Map<string, number | 'failed'>();

  /** The milestone ID for a title, or the outcome of the record when it cannot be had. */
  const milestoneId = async (title: string): Promise<number | 'failed' | 'retriable'> => {
    const known = milestones.get(title);
    if (known !== undefined) return known;
    // `title` is GitLab's exact, case-sensitive filter; the answer is compared once more.
    const res = await ctx.http.send({ method: 'GET', path: `${base}/milestones`, query: { title, include_ancestors: true, per_page: MAX_PAGE_SIZE } });
    if (!res.ok) return outcomeOf(res);
    const ids: number[] = [];
    if (Array.isArray(res.json)) {
      for (const entry of res.json as unknown[]) {
        if (isRecord(entry) && entry.title === title && typeof entry.id === 'number' && Number.isSafeInteger(entry.id) && entry.id >= 1) ids.push(entry.id);
      }
    }
    const [only] = ids;
    const resolved = ids.length === 1 && only !== undefined ? only : 'failed';
    milestones.set(title, resolved);
    return resolved;
  };

  return writeEach(
    records,
    (record) => toTarget(record, scope, ctx.direction),
    async (target) => {
      let milestone: { milestone_id: number | null } | undefined;
      if (target.milestone === null) milestone = { milestone_id: null };
      else if (target.milestone !== undefined) {
        const id = await milestoneId(target.milestone);
        if (typeof id !== 'number') return id;
        milestone = { milestone_id: id };
      }
      const body = {
        ...(target.title === undefined ? {} : { title: target.title }),
        ...(target.event === undefined ? {} : { state_event: target.event }),
        ...milestone,
      };
      // The ID is a decimal string checked above, so the path needs no encoding.
      return writeOutcome(await ctx.http.send({ method: 'PUT', path: `${base}/issues/${target.id}`, body }));
    },
  );
}
