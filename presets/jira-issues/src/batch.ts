// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * What the three code writers share (OPS-6): which record is a target of the call, which failed
 * answer is worth another attempt, and the walk over a batch that stops sending at the first
 * retriable answer.
 */
import type { CodeHttpResponse, RecordOutcome, WriteRecord } from '@mandate/connector-sdk';
import type { FailedResponse, Lookup } from './lookup.js';

const RETRIABLE_CODES: ReadonlySet<string> = new Set(['timeout', 'network', 'busy']);

/** A conflict with another update (409), a 429, server errors and transport trouble are worth another attempt; anything else is not (F3). */
function isRetriable(res: FailedResponse): boolean {
  if (res.status !== undefined && (res.status === 409 || res.status === 429 || res.status >= 500)) return true;
  return RETRIABLE_CODES.has(res.code);
}

/**
 * The outcome of a request that writes. A 2xx has landed, also one the client could not read, and
 * is `ok` whatever the answer holds: core's verify read decides (OPS-6).
 */
export function writeOutcome(res: CodeHttpResponse): RecordOutcome {
  if (res.ok || res.code === 'invalid_response') return 'ok';
  return isRetriable(res) ? 'retriable' : 'failed';
}

/** The outcome of a record that needed something which could not be read: nothing was sent for it. */
export function lookupOutcome({ why }: Extract<Lookup<unknown>, { ok: false }>): RecordOutcome {
  return why !== 'invalid' && isRetriable(why) ? 'retriable' : 'failed';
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
