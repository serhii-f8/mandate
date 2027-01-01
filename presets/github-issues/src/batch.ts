// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What the three code writers share (OPS-6): which record is a target of the call, which failed
 * answer is worth another attempt, and the walk over a batch that stops sending at the first
 * retriable answer.
 */
import type { CodeArgs, CodeHttpResponse, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import { isDecimal, type RepoScope, toRepoScope } from './args.js';
import type { WholeList } from './request.js';

const RETRIABLE_CODES: ReadonlySet<string> = new Set(['timeout', 'network', 'busy']);

/**
 * A 429, server errors and transport trouble are worth another attempt; anything else is not (F3).
 * A 403 is a refusal: GitHub answers it for a missing permission and may answer it for a rate limit,
 * and the status alone does not say which.
 */
export function isRetriable(res: Extract<CodeHttpResponse, { ok: false }>): boolean {
  if (res.status !== undefined && (res.status === 429 || res.status >= 500)) return true;
  return RETRIABLE_CODES.has(res.code);
}

/**
 * The outcome of the request that writes a record. A 2xx has landed, also one the client could
 * not read, and is `ok` whatever the answer holds: core's verify read decides (OPS-6).
 */
export function writeOutcome(res: CodeHttpResponse): RecordOutcome {
  if (res.ok || res.code === 'invalid_response') return 'ok';
  return isRetriable(res) ? 'retriable' : 'failed';
}

/** The outcome of a record that needed a list which could not be read: nothing was sent for it. */
export function listOutcome(list: Extract<WholeList, { ok: false }>): RecordOutcome {
  return typeof list.why === 'object' && isRetriable(list.why) ? 'retriable' : 'failed';
}

/**
 * The repository the call names (POL-2). Of the arguments a writer reads only this: the values to
 * write come from the records. Undefined when the argument is missing or is not `owner/repo`;
 * then nothing is in scope and nothing is sent.
 */
export function scopeOf(args: CodeArgs): RepoScope | undefined {
  return toRepoScope(args.scope);
}

/**
 * The `id` of a record that belongs to the call's repository; undefined for any other record. The
 * record's `scope` is what core's read answered for it (`write.carry_fields`); the comparison is
 * strict, as `scope_args` compares.
 */
export function targetId(record: WriteRecord, repo: RepoScope): string | undefined {
  return isDecimal(record.id) && record.scope === repo.scope ? record.id : undefined;
}

/**
 * One outcome per record, in record order. A record that is no target (`toTarget` answers
 * undefined) is `failed` and nothing is sent for it. A retriable outcome stops sending: every
 * later target is `retriable` too, so read-before-write decides on the retry what is applied.
 */
export async function writeEach<T>(
  records: readonly WriteRecord[],
  toTarget: (record: WriteRecord) => T | undefined,
  write: (target: T) => Promise<RecordOutcome>,
): Promise<RecordOutcome[]> {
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
    const outcome = await write(target);
    if (outcome === 'retriable') stopped = true;
    outcomes.push(outcome);
  }
  return outcomes;
}
