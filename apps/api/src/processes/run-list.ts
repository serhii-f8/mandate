// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The list of process runs (PRC-13, UI-11), one query for the page and for the tool
 * `list_process_runs`. Who sees a run is `runVisibleTo` of core, which the repository filters by:
 * the list never holds a run the single-run answer of the same surface refuses. A row holds
 * identifiers, the process title, the status and times; never an input or anything a step read.
 */
import type { ProcessRun, ProcessRunRepository, RunListFilter, RunStatus, RunVisibility, StopCode } from '@mandate/core';

export interface RunRow {
  readonly id: string;
  readonly processId: string;
  readonly title: string;
  readonly status: RunStatus;
  readonly stopCode?: StopCode;
  readonly startedAt: string;
  /** When the run last moved: a step changed, or it ended. */
  readonly progressedAt: string;
  /** TRG-2: the trigger that started the run. */
  readonly trigger?: string;
  /** The caller started it. */
  readonly mine: boolean;
  /** The starter's subject, for a viewer of the audit log only: the log shows it to them already. */
  readonly starter?: string;
}

export interface RunListPage {
  readonly runs: readonly RunRow[];
  /** Present when there are more runs: the `cursor` of the next page. */
  readonly nextCursor?: string;
}

export type RunListQuery = Pick<RunListFilter, 'status' | 'processId' | 'before' | 'limit'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PROCESS_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const STATUSES: readonly RunStatus[] = ['running', 'completed', 'stopped', 'cancelled'];
const MAX_CURSOR = 200;

/** Opaque to the caller: the creation time and ID of the last run of a page. */
export function encodeRunCursor(last: { readonly createdAt: Date; readonly id: string }): string {
  return Buffer.from(`${last.createdAt.toISOString()}|${last.id}`, 'utf8').toString('base64url');
}

/** The position a cursor names; undefined for anything `encodeRunCursor` did not write. */
export function decodeRunCursor(cursor: string): { readonly createdAt: Date; readonly id: string } | undefined {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR || !/^[A-Za-z0-9_-]+$/.test(cursor)) return undefined;
  const [instant, id, ...rest] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (instant === undefined || id === undefined || rest.length > 0 || !INSTANT.test(instant) || !UUID.test(id)) return undefined;
  const createdAt = new Date(instant);
  // A date the calendar does not have (month 13) parses to no time. One before 1970 is of no run,
  // and PostgreSQL has no year 0000: it would answer an error where a refusal is due.
  const time = createdAt.getTime();
  return Number.isNaN(time) || time < 0 || createdAt.toISOString() !== instant ? undefined : { createdAt, id };
}

/**
 * The query of a list call, from values as a URL or a tool call carries them. Every value is
 * checked here: a malformed one refuses the whole query (a 400), it is never passed on.
 */
export function parseRunListQuery(
  raw: Readonly<Record<string, unknown>>,
  limits: { readonly max: number; readonly fallback: number },
): { readonly ok: true; readonly query: RunListQuery } | { readonly ok: false } {
  const { status, process, cursor, limit } = raw;
  const bad = { ok: false } as const;
  if (status !== undefined && !(typeof status === 'string' && (STATUSES as readonly string[]).includes(status))) return bad;
  if (process !== undefined && !(typeof process === 'string' && process.length <= 128 && PROCESS_ID.test(process))) return bad;
  const before = cursor === undefined ? undefined : typeof cursor === 'string' ? decodeRunCursor(cursor) : undefined;
  if (cursor !== undefined && before === undefined) return bad;
  let size = limits.fallback;
  if (limit !== undefined) {
    // Digits only, as a URL or a tool gives a whole number: no sign, no exponent, no spaces.
    const text = typeof limit === 'number' && Number.isSafeInteger(limit) ? String(limit) : limit;
    if (typeof text !== 'string' || !/^[1-9][0-9]{0,3}$/.test(text) || Number(text) > limits.max) return bad;
    size = Number(text);
  }
  return {
    ok: true,
    query: {
      ...(status === undefined ? {} : { status: status as RunStatus }),
      ...(process === undefined ? {} : { processId: process }),
      ...(before === undefined ? {} : { before }),
      limit: size,
    },
  };
}

function rowOf(run: ProcessRun, visibleTo: RunVisibility, show: { readonly starter: boolean }): RunRow {
  return {
    id: run.id,
    processId: run.processId,
    title: run.definition.title,
    status: run.status,
    ...(run.stopCode === undefined ? {} : { stopCode: run.stopCode }),
    startedAt: run.createdAt.toISOString(),
    progressedAt: run.progressedAt.toISOString(),
    ...(run.trigger === undefined ? {} : { trigger: run.trigger }),
    mine: run.starter.subject === visibleTo.subject,
    ...(show.starter ? { starter: run.starter.subject } : {}),
  };
}

/** One page of the runs `visibleTo` may see. One run more than the page is read, to know whether there is a next page. */
export async function listRuns(runs: Pick<ProcessRunRepository, 'list'>, visibleTo: RunVisibility, query: RunListQuery, show: { readonly starter: boolean }): Promise<RunListPage> {
  const found = await runs.list({ ...query, visibleTo, limit: query.limit + 1 });
  const page = found.slice(0, query.limit);
  const last = page.at(-1);
  return {
    runs: page.map((run) => rowOf(run, visibleTo, show)),
    ...(found.length > query.limit && last !== undefined ? { nextCursor: encodeRunCursor(last) } : {}),
  };
}
