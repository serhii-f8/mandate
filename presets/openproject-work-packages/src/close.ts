// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `close_milestones` (OPS-5, OPS-6). The profile's `issues.close_milestone` writes the
 * field `open` of a milestone; OpenProject has no such field. A version has a `status` (`open`,
 * `locked` or `closed`) that is changed with `PATCH /api/v3/versions/{id}`, and a mapping
 * translates no value, so `open: false` is turned into `{ "status": "closed" }` here.
 *
 * Per record: read the version, then send one PATCH, or none when the version already is as the
 * record says. Every request is built from the record. Going forward a record holds `open: false`
 * and the version is closed. In a rollback it holds the value read before, which can only be
 * `open: true` (a version that was closed already had no change and gets no record), and the
 * version is set to `open`. A version that was `locked` before is therefore reopened as `open`: the
 * record holds `open`, in which `locked` and `open` are the same, and nothing else of the previous
 * state. A version has no lock version; a PATCH that asks for the status it has changes nothing,
 * and the read before it spares even that. A 2xx has landed and is `ok`; core's verify read decides.
 *
 * The scope (POL-2). The PATCH path names no project, and the list a project is shown also holds
 * versions that other projects define and share with it. So nothing is sent unless three values
 * are the same: the call's `scope` argument, the record's own `scope` (carried from core's read,
 * `write.carry_fields`) and the defining project of the version just read. Only the ID, the status
 * and the link of the defining project are read from OpenProject (SEC-5), and no request path is
 * built from an answer.
 */
import type { CodeArgs, CodeHttpResponse, CodeWriteContext, CodeWriteDirection, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { isDecimal } from './args.js';
import { isRecord, isRetriable, toMilestone } from './hal.js';

interface Target {
  /** The version ID, a decimal string. */
  readonly id: string;
  /** What the version is to be afterwards. */
  readonly open: boolean;
}

/**
 * The record as a write target; undefined when a field core should have built is missing or
 * malformed, when its scope is not the scope of the call, or when it asks for what this direction
 * never writes: going forward only a close, in a rollback only a reopening.
 */
function toTarget(record: WriteRecord, scope: string, direction: CodeWriteDirection): Target | undefined {
  const { id, open } = record;
  if (!isDecimal(id)) return undefined;
  // Strict: the scope is a string in the argument and in the record (`scope_args` compares the same way).
  if (record.scope !== scope) return undefined;
  if (open !== (direction === 'rollback')) return undefined;
  return { id, open };
}

/** The outcome of a record that a failed request stopped. */
function outcomeOf(res: Extract<CodeHttpResponse, { ok: false }>): 'failed' | 'retriable' {
  return isRetriable(res) ? 'retriable' : 'failed';
}

/**
 * Closes each record's version, or reopens it in a rollback. Outcomes have the records' length and
 * order. A retriable answer stops sending: that record and every later sendable record are
 * `retriable`, and the retry reads each version again (OPS-6).
 */
export async function closeMilestones(ctx: CodeWriteContext, records: readonly WriteRecord[], args: CodeArgs): Promise<readonly RecordOutcome[]> {
  // Of the arguments only the scope is used: what to write comes from the records (EXE-8).
  // The input schema requires it; without a valid one nothing is in scope and nothing is sent.
  const scope: unknown = isRecord(args) ? args.scope : undefined;
  if (!isDecimal(scope)) return records.map(() => 'failed');
  const outcomes: RecordOutcome[] = [];
  let stopped = false;

  /** The outcome of one record; `retriable` also stops the batch. */
  const write = async (target: Target): Promise<RecordOutcome> => {
    // The ID is a decimal string checked above, so the path needs no encoding.
    const path = `/api/v3/versions/${target.id}`;
    const read = await ctx.http.send({ method: 'GET', path });
    if (!read.ok) return outcomeOf(read);
    const current = toMilestone(read.json);
    // An answer for another ID is not the version of this record.
    if (current?.id !== target.id) return 'failed';
    // Defined by another project (a shared version, or one moved since it was prepared), or by one
    // OpenProject does not show (no scope): outside the scope of the call.
    if (current.scope !== scope) return 'failed';
    // Already so: closed, or in a rollback open or locked. Nothing to write, and safe to repeat.
    if (current.open === target.open) return 'ok';
    const res = await ctx.http.send({ method: 'PATCH', path, body: { status: target.open ? 'open' : 'closed' } });
    // Landed: never `failed`, whatever the answer holds (also a 2xx the client could not read); core's verify read checks it.
    return res.ok || res.code === 'invalid_response' ? 'ok' : outcomeOf(res);
  };

  for (const record of records) {
    const target = toTarget(record, scope, ctx.direction);
    if (target === undefined) {
      outcomes.push('failed');
      continue;
    }
    if (stopped) {
      outcomes.push('retriable');
      continue;
    }
    const outcome = await write(target);
    if (outcome === 'retriable') stopped = true;
    outcomes.push(outcome);
  }
  return outcomes;
}
