// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The installation's own record for reports (RPT-7): the change-sets and the approval decisions of
 * a time window, by time. Each record is built field by field from the closed lists of
 * `ACTIVITY_FIELDS`, so nothing else of a row can reach a report: no argument, no item value, no
 * comment, no display name (SEC-3). Read only; nothing is written and nothing is kept.
 */
import type { ActivityKind, ActivityRecords } from '@mandate/core';
import type { Database } from './client.js';
import { guarded } from './errors.js';

/** Records asked of the database in one statement. */
export const ACTIVITY_PAGE_SIZE = 5000;

type Row = Record<string, unknown>;

const DAY = `'YYYY-MM-DD'`;
/** The ISO week and its year: the first days of January may belong to the last week of the year before. */
const WEEK = `'IYYY-"W"IW'`;
/** The time of a row to the microsecond, as text: the place the next page starts after. */
const cursorOf = (column: string): string => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at`;
const count = (key: string): string => `CASE WHEN jsonb_typeof(c.stats -> '${key}') = 'number' THEN (c.stats ->> '${key}')::float8 END`;

/**
 * A round is decided when a decision ended it: a rejection or a return, or an approval of every
 * step of its plan. A round that is still open, or that ran out, has no decision time, whatever
 * steps were approved before. `d` reads the decisions of the change-set's last round only, so a
 * change-set that was returned and submitted again follows the round it is in. A decision made
 * before the submission the change-set now carries is not a decision of it: a change-set that
 * was returned and then started without approval (POL-6) has a new submission in its old round.
 */
const SUBMITTED = `CASE WHEN c.submission ? 'at' THEN (c.submission ->> 'at')::timestamptz END`;
const DECIDED = `((d.ended OR (d.approved > 0 AND d.approved >= jsonb_array_length(c.approval_plan -> 'steps'))) AND coalesce(d.last >= ${SUBMITTED}, true))`;

const CHANGESETS = (after: boolean): string => `
  SELECT c.id, c.operation, c.connection, c.requester, c.client_id, c.action, c.status, c.error_code,
    ${count('total')} AS items, ${count('written')} AS items_written, ${count('failed')} AS items_failed,
    r.process_id AS process,
    c.created_at, to_char(c.created_at AT TIME ZONE 'UTC', ${DAY}) AS created_day, to_char(c.created_at AT TIME ZONE 'UTC', ${WEEK}) AS created_week,
    ${SUBMITTED} AS submitted_at,
    CASE WHEN ${DECIDED} THEN d.last END AS decided_at,
    CASE WHEN ${DECIDED} THEN round(extract(epoch FROM d.last - ${SUBMITTED})::numeric, 3)::float8 END AS approval_seconds,
    c.execution_started_at, (c.status = 'rolled_back') AS rolled_back,
    ${cursorOf('c.created_at')}
  FROM change_set c
  LEFT JOIN process_run r ON r.id = c.process_run_id
  LEFT JOIN LATERAL (
    SELECT max(a.ts) AS last, count(*) FILTER (WHERE a.decision = 'approved') AS approved, coalesce(bool_or(a.decision <> 'approved'), false) AS ended
    FROM approval a WHERE a.changeset_id = c.id AND a.round = c.approval_round
  ) d ON true
  WHERE c.created_at >= $1 AND c.created_at < $2${after ? ' AND (c.created_at, c.id) > ($4::timestamptz, $5::uuid)' : ''}
  ORDER BY c.created_at, c.id LIMIT $3`;

const APPROVALS = (after: boolean): string => `
  SELECT a.id, a.changeset_id, c.operation, a.round, a.step, a.role, a.approver, a.decision, a.channel, a.item_count AS items,
    a.ts, to_char(a.ts AT TIME ZONE 'UTC', ${DAY}) AS day, to_char(a.ts AT TIME ZONE 'UTC', ${WEEK}) AS week,
    ${cursorOf('a.ts')}
  FROM approval a
  JOIN change_set c ON c.id = a.changeset_id
  WHERE a.ts >= $1 AND a.ts < $2${after ? ' AND (a.ts, a.id) > ($4::timestamptz, $5::uuid)' : ''}
  ORDER BY a.ts, a.id LIMIT $3`;

const instant = (value: unknown): string | null => (value instanceof Date ? value.toISOString() : null);
const orNull = (value: unknown): unknown => value ?? null;

const changesetOf = (row: Row): Readonly<Record<string, unknown>> => ({
  id: row.id,
  operation: row.operation,
  connection: row.connection,
  requester: row.requester,
  client_id: orNull(row.client_id),
  action: orNull(row.action),
  status: row.status,
  error_code: orNull(row.error_code),
  items: orNull(row.items),
  items_written: orNull(row.items_written),
  items_failed: orNull(row.items_failed),
  process: orNull(row.process),
  created_at: instant(row.created_at),
  created_day: row.created_day,
  created_week: row.created_week,
  submitted_at: instant(row.submitted_at),
  decided_at: instant(row.decided_at),
  approval_seconds: orNull(row.approval_seconds),
  execution_started_at: instant(row.execution_started_at),
  rolled_back: row.rolled_back === true,
});

const approvalOf = (row: Row): Readonly<Record<string, unknown>> => ({
  changeset_id: row.changeset_id,
  operation: row.operation,
  round: row.round,
  step: row.step,
  role: row.role,
  approver: row.approver,
  decision: row.decision,
  channel: row.channel,
  items: row.items,
  ts: instant(row.ts),
  day: row.day,
  week: row.week,
});

const KINDS: Readonly<Record<ActivityKind, { readonly sql: (after: boolean) => string; readonly record: (row: Row) => Readonly<Record<string, unknown>> }>> = {
  changesets: { sql: CHANGESETS, record: changesetOf },
  approvals: { sql: APPROVALS, record: approvalOf },
};

/**
 * Reads by key set over (time, ID), the order of the index of migration 0024, one statement per
 * page. One record more than `limit` is asked for, which is how the answer knows there are more.
 */
export function createActivityRecords(database: Database, options: { readonly pageSize?: number } = {}): ActivityRecords {
  const pageSize = options.pageSize ?? ACTIVITY_PAGE_SIZE;
  return {
    read: (kind, window, limit) =>
      guarded('activity records', async () => {
        if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('activity records: limit must be a positive integer');
        const { sql, record } = KINDS[kind];
        const rows: Row[] = [];
        let after: readonly [unknown, unknown] | undefined;
        while (rows.length <= limit) {
          const want = Math.min(pageSize, limit + 1 - rows.length);
          const page = await database.pool.query<Row>(sql(after !== undefined), [window.from, window.to, want, ...(after ?? [])]);
          rows.push(...page.rows);
          const last = page.rows.at(-1);
          if (page.rows.length < want || last === undefined) break;
          after = [last.cursor_at, last.id];
        }
        return { items: rows.slice(0, limit).map(record), complete: rows.length <= limit };
      }),
  };
}
