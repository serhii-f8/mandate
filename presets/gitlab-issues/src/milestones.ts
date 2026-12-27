// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `close_milestones` (OPS-5, OPS-6). The profile closes a milestone by writing
 * `open: false`; GitLab has no such field: a milestone's `state` is `active` or `closed` and is
 * changed with `state_event: close | activate` on
 * `PUT /api/v4/projects/{scope}/milestones/{milestone_id}`. That path takes GitLab's
 * installation-wide ID of the milestone, not the number (`iid`) a person sees and the profile
 * uses as `id`, so every record carries it as `global_id` from core's read
 * (`write.carry_fields`). Under the project of the call GitLab answers 404 for an ID of another
 * project's milestone (recorded: `observed/milestone-id-of-another-project`), so the carried ID
 * cannot reach outside the scope. A record also carries `project`, the project as GitLab answered
 * it in core's read, and is not written when that is not the scope of the call (POL-2).
 *
 * One PUT per record, built from the record. Going forward only `open: false` is written. In a
 * rollback the record holds the `open` read before: `true` activates the milestone again, `false`
 * (it was closed already) asks to close a closed milestone, which changes nothing. Closing a
 * closed milestone and activating an active one are answered 200 without a change, so a repeated
 * record is safe. Nothing is read from GitLab's answer (SEC-5).
 */
import type { CodeArgs, CodeWriteContext, CodeWriteDirection, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { isScope } from './args.js';
import { idOf, isRecord, ofProject, projectPath, writeEach, writeOutcome } from './gitlab.js';

interface Target {
  readonly globalId: number;
  readonly event: 'close' | 'activate';
}

/** The record as a write target; undefined when it is malformed, of another project than the call, or asks to open going forward. */
function toTarget(record: WriteRecord, scope: string, direction: CodeWriteDirection): Target | undefined {
  if (idOf(record.id) === undefined || !ofProject(record, scope)) return undefined;
  const globalId = idOf(record.global_id);
  const { open } = record;
  if (globalId === undefined || typeof open !== 'boolean') return undefined;
  // The operation closes; only a rollback opens again.
  if (open && direction !== 'rollback') return undefined;
  return { globalId, event: open ? 'activate' : 'close' };
}

/** Closes each record's milestone, or in a rollback restores its state. Outcomes have the records' length and order. */
export async function closeMilestones(ctx: CodeWriteContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const scope: unknown = isRecord(args) ? args.scope : undefined;
  if (!isScope(scope)) return records.map(() => 'failed');
  const base = projectPath(scope);
  return writeEach(
    records,
    (record) => toTarget(record, scope, ctx.direction),
    // The ID is an integer checked above, so the path needs no encoding.
    async (target) => writeOutcome(await ctx.http.send({ method: 'PUT', path: `${base}/milestones/${String(target.globalId)}`, body: { state_event: target.event } })),
  );
}
