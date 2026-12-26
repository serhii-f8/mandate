// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Code writer `set_state` (OPS-5, OPS-6). GitLab reports an issue's state as `opened` or `closed`
 * but changes it with another field and other words: `PUT …/issues/{iid}` with
 * `{ "state_event": "close" | "reopen" }`. A mapping can rename neither the field nor the value, so
 * this writer translates the state the change-set holds into the event. One PUT per record, built
 * from the record alone, so a rollback (records carry the state read before) sends the opposite
 * event. A 2xx has landed and is `ok` whatever the answer holds; core's verify read decides.
 * Nothing is read from the answer (SEC-5).
 */
import type { CodeArgs, CodeContext, CodeHttpResponse, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';

const EVENTS: Readonly<Record<string, 'close' | 'reopen'>> = { closed: 'close', opened: 'reopen' };
/** An identifier as core passes target IDs: a decimal string. */
const DECIMAL = /^[1-9][0-9]{0,15}$/;
const RETRIABLE_CODES: ReadonlySet<string> = new Set(['timeout', 'network', 'busy']);

/** Rate limits, server errors and transport trouble are worth another attempt; anything else is not. */
function isRetriable(res: Extract<CodeHttpResponse, { ok: false }>): boolean {
  if (res.status !== undefined && (res.status === 429 || res.status >= 500)) return true;
  return RETRIABLE_CODES.has(res.code);
}

/** A positive integer, given as a number or as a decimal string; undefined for anything else. */
function positiveInteger(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
  if (typeof value === 'string' && DECIMAL.test(value)) return Number(value);
  return undefined;
}

interface Target {
  readonly project: number;
  readonly iid: number;
  readonly event: 'close' | 'reopen';
}

/** The record as a write target; undefined when a field core should have built is missing or malformed. */
function toTarget(record: WriteRecord): Target | undefined {
  const project = positiveInteger(record.project_id);
  const iid = positiveInteger(record.iid);
  const { state } = record;
  const event = typeof state === 'string' && Object.hasOwn(EVENTS, state) ? EVENTS[state] : undefined;
  if (project === undefined || iid === undefined || event === undefined) return undefined;
  return { project, iid, event };
}

/**
 * Closes or reopens each record's issue. Outcomes have the records' length and order. A retriable
 * answer stops sending: that record and every later sendable record are `retriable`, so
 * read-before-write decides on the retry what is already applied (OPS-6). Closing a closed issue
 * or reopening an open one asks for the state the issue already has, so a repeated record changes
 * nothing more.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the CodeWriteOperation shape; the project comes from the carried field
export async function setState(ctx: CodeContext, records: readonly WriteRecord[], _args: CodeArgs): Promise<readonly RecordOutcome[]> {
  const outcomes: RecordOutcome[] = [];
  let stopped = false;
  for (const record of records) {
    const target = toTarget(record);
    if (target === undefined) {
      outcomes.push('failed');
      continue;
    }
    if (stopped) {
      outcomes.push('retriable');
      continue;
    }
    // Both segments are integers checked above, so the path needs no encoding.
    const res = await ctx.http.send({
      method: 'PUT',
      path: `/api/v4/projects/${String(target.project)}/issues/${String(target.iid)}`,
      body: { state_event: target.event },
    });
    if (res.ok) {
      outcomes.push('ok');
      continue;
    }
    const retriable = isRetriable(res);
    if (retriable) stopped = true;
    outcomes.push(retriable ? 'retriable' : 'failed');
  }
  return outcomes;
}
