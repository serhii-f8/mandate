// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Runs a report as its viewer (RPT-5). Every source is a call of a read operation, authorized by
 * the path of a tool call with the viewer's identity, so a report shows nothing its viewer could
 * not read with the tool. All sources are authorized before anything is read, and any refusal or
 * failed read answers the whole report: a report is never shown in part. Nothing read is stored.
 *
 * A source over the installation's own record (RPT-7) is no operation call: it is read through
 * `ActivityRecords`, for a viewer who may view the audit log and for nobody else.
 */
import { isCursorPaging, type LoadedConfiguration } from '@mandate/config';
import { computeReport, reportTableRows, reportWhereInputs, resolveArgs, resolveWindow, rolesOf, type ActivityRecords, type ReportCallSource, type ReportRecordsSource, type AuditLog, type Caller, type RateCounter, type ReportDefinition, type ReportResult, type ReportTableRows, type ReportSourceData, type UpstreamReader } from '@mandate/core';
import { repeatedPage } from '../repeated-page.js';
import { authorizeOperationCall } from '../call/authorize.js';
import { minuteWindow } from '../call/rate-window.js';
import { snapshotOf } from '../call/snapshot.js';

export interface RunReportDeps {
  readonly audit: AuditLog;
  readonly rateCounter: RateCounter;
  readonly readerFor: (configuration: LoadedConfiguration, correlationId: string) => UpstreamReader;
  /** RPT-7: reads change-sets and approval decisions. Without it a report over them is `unavailable`. */
  readonly activity?: ActivityRecords;
  readonly newId: () => string;
  readonly now: () => Date;
}

export interface RunReportInput {
  readonly definition: ReportDefinition;
  readonly caller: Caller;
  /** Validated against the report's input schema by the caller of this function. */
  readonly input: Readonly<Record<string, unknown>>;
  readonly correlationId: string;
  readonly configuration: LoadedConfiguration;
  /**
   * RPT-8: the position of a table block whose every row is wanted for a file. The report is
   * computed by the same path and audited as `report.exported` instead of `report.viewed`.
   */
  readonly table?: number;
}

export type RunReportOutcome =
  /** `table`: with `RunReportInput.table`, every row of that block. */
  | { readonly ok: true; readonly result: ReportResult; readonly table?: ReportTableRows }
  /** `source` is the source that was refused or failed; `reason` a code, never upstream text. */
  | { readonly ok: false; readonly code: 'policy_denied' | 'read_failed'; readonly source: string; readonly reason: string }
  /** Without `source`: an input that a `where` compares with was not given. */
  | { readonly ok: false; readonly code: 'invalid_arguments'; readonly source?: string }
  /** Without `source`: the caller's own report limit (`rate_limits.reports_user_per_minute`). */
  | { readonly ok: false; readonly code: 'rate_limited'; readonly source?: string; readonly retryAfterMs: number }
  | { readonly ok: false; readonly code: 'unavailable' };

type Failure = Extract<RunReportOutcome, { readonly ok: false }>;

/** No source is read for more pages than this in one view, whatever its page size and record limit. */
export const MAX_REPORT_SOURCE_PAGES = 100;

/**
 * Reads one source: every page up to its record limit. Complete only when nothing says there is
 * more: no cut answer, no total above what was read, and a walk that reached an empty page.
 */
async function readSource(
  reader: UpstreamReader,
  source: ReportCallSource,
  args: Readonly<Record<string, unknown>>,
  paging: ReturnType<LoadedConfiguration['paging']['get']>,
): Promise<ReportSourceData | { readonly failed: string }> {
  const items: Readonly<Record<string, unknown>>[] = [];
  const cut = (): ReportSourceData => ({ items: items.slice(0, source.maxRecords), complete: false });
  if (paging === undefined || paging === 'none') {
    const read = await reader.read(source.call, args);
    if (!read.ok) return { failed: read.code };
    items.push(...read.items);
    // Without a paging declaration the answer may be one page of more.
    const more = read.truncated || paging === undefined || (read.total !== undefined && read.total > items.length);
    return items.length > source.maxRecords || more ? cut() : { items, complete: true };
  }
  // RPT-4: no walk by cursor yet; increment 15 task 5 replaces this stop with it.
  if (isCursorPaging(paging)) return { failed: 'paging_undeclared' };
  const lastPage = Math.min(Math.ceil(source.maxRecords / paging.pageSize) + 1, MAX_REPORT_SOURCE_PAGES);
  let previous: readonly Record<string, unknown>[] | undefined;
  let total: number | undefined;
  for (let page = 1; page <= lastPage; page += 1) {
    const read = await reader.read(source.call, { ...args, [paging.pageArg]: page, [paging.pageSizeArg]: paging.pageSize });
    if (!read.ok) return { failed: read.code };
    // An upstream that ignores the page argument answers the same page again: counting it twice
    // would show a number that is too high, so the report fails instead.
    if (repeatedPage(read.items, previous)) return { failed: 'paging_ignored' };
    previous = read.items;
    if (read.total !== undefined) total = Math.max(total ?? 0, read.total);
    items.push(...read.items);
    if (read.truncated || items.length > source.maxRecords) return cut();
    // Only an empty page ends the walk: an upstream may cap its pages below the declared size.
    // An upstream that named a larger total stopped serving before its end.
    if (read.items.length === 0) return total !== undefined && total > items.length ? cut() : { items, complete: true };
  }
  return cut();
}

/**
 * AUD-1: every view leaves one `report.viewed` row, a failed one with its code; a view for a file
 * (RPT-8) leaves `report.exported` instead, with the block. The one exception
 * is the viewer's own report limit, which would turn a flood of views into a flood of rows. A
 * throw from the reader, the authorization or the computation is answered `unavailable`: the row
 * names the error's class and nothing of its text (SEC-3).
 */
export async function runReport(deps: RunReportDeps, input: RunReportInput): Promise<RunReportOutcome> {
  let outcome: RunReportOutcome;
  let error: string | undefined;
  try {
    outcome = await attempt(deps, input);
  } catch (thrown) {
    outcome = { ok: false, code: 'unavailable' };
    error = thrown instanceof Error ? thrown.name : 'unknown';
  }
  if (outcome.ok || (outcome.code === 'rate_limited' && outcome.source === undefined)) return outcome;
  const { caller, definition, correlationId } = input;
  try {
    await deps.audit.append({
      id: deps.newId(),
      actor: caller.subject,
      ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }),
      action: input.table === undefined ? 'report.viewed' : 'report.exported',
      subject: definition.id,
      outcome: 'error',
      correlationId,
      details: {
        code: outcome.code,
        ...('source' in outcome ? { source: outcome.source } : {}),
        ...('reason' in outcome ? { reason: outcome.reason } : {}),
        ...(error === undefined ? {} : { error }),
        ...(input.table === undefined ? {} : { block: input.table }),
      },
    });
  } catch {
    // Best effort: the answer is a refusal either way, and the decision rows of its sources are already written.
  }
  return outcome;
}

async function attempt(deps: RunReportDeps, input: RunReportInput): Promise<RunReportOutcome> {
  const { definition, caller, correlationId, configuration } = input;
  const snapshot = snapshotOf(configuration);

  // 0. SEC-10: the caller's report views of this minute, whichever way they come (tool or page).
  try {
    const views = await deps.rateCounter.hit(`reports|${caller.subject}`, minuteWindow(deps.now()));
    if (views > configuration.rateLimits.reportsUserPerMinute) {
      return { ok: false, code: 'rate_limited', retryAfterMs: minuteWindow(deps.now()).getTime() + 60_000 - deps.now().getTime() };
    }
  } catch {
    // Fail closed: a limit that cannot be counted is not passed.
    return { ok: false, code: 'unavailable' };
  }

  // RPT-8: a file is of a table and of nothing else.
  if (input.table !== undefined && (!Number.isInteger(input.table) || definition.blocks[input.table]?.kind !== 'table')) return { ok: false, code: 'invalid_arguments' };

  // RPT-5 (after the limit, so refused views are counted too): a comparison with an input that was not given holds for no record, and a zero would look like an answer.
  if (reportWhereInputs(definition).some((name) => input.input[name] === undefined)) return { ok: false, code: 'invalid_arguments' };

  // RPT-7: who did what is for those who may view the audit log. Callers answer such a report as
  // unknown before they come here; this is the same rule where the record is read.
  const record = definition.sources.find((source): source is ReportRecordsSource => 'records' in source);
  if (record !== undefined) {
    const viewer = rolesOf(caller, configuration.policy).some((role) => configuration.auditViewers.has(role));
    if (!viewer) return { ok: false, code: 'policy_denied', source: record.id, reason: 'audit_view_required' };
    if (deps.activity === undefined) return { ok: false, code: 'unavailable' };
  }
  // RPT-7: a window that is no window is refused before any decision is written or any call is spent.
  const windows = new Map<string, { readonly from: Date; readonly to: Date }>();
  for (const source of definition.sources) {
    if (!('records' in source)) continue;
    const window = resolveWindow(source.window, input.input);
    if (!window.ok) return { ok: false, code: 'invalid_arguments', source: source.id };
    windows.set(source.id, { from: window.from, to: window.to });
  }

  // 1. Every source is authorized before anything is read.
  type Planned =
    | { readonly source: ReportCallSource; readonly args: Readonly<Record<string, unknown>> }
    | { readonly source: ReportRecordsSource; readonly window: { readonly from: Date; readonly to: Date } };
  const calls: Planned[] = [];
  for (const source of definition.sources) {
    const failure = (rest: Record<string, unknown>): Failure => ({ ok: false, source: source.id, ...rest }) as Failure;
    if ('records' in source) {
      // No operation is called, so no decision is written and no call is counted (POL-4).
      const window = windows.get(source.id);
      if (window === undefined) return failure({ code: 'unavailable' });
      calls.push({ source, window });
      continue;
    }
    const operation = configuration.policy.operations.find((o) => o.id === source.call);
    if (operation?.risk !== 'read') return failure({ code: 'read_failed', reason: 'operation_missing' });
    const resolved = resolveArgs(source.args, { input: input.input, results: new Map() });
    if (!resolved.ok) return failure({ code: 'invalid_arguments' });
    const authorization = await authorizeOperationCall(
      { audit: deps.audit, rateCounter: deps.rateCounter, newId: deps.newId, wallClock: deps.now },
      { caller, correlationId, snapshot, operation, tool: operation.toolName, rawArgs: resolved.args },
    );
    switch (authorization.kind) {
      case 'invalid_arguments':
        return failure({ code: 'invalid_arguments' });
      case 'denied': {
        if (authorization.decision.reason === 'limit_exceeded' && authorization.decision.detail === 'calls_per_minute') {
          const now = deps.now().getTime();
          return failure({ code: 'rate_limited', retryAfterMs: minuteWindow(deps.now()).getTime() + 60_000 - now });
        }
        return failure({ code: 'policy_denied', reason: authorization.decision.reason ?? 'denied' });
      }
      case 'rate_limit_unavailable':
      case 'audit_unavailable':
        return { ok: false, code: 'unavailable' };
      case 'allowed':
        break;
    }
    // An operation whose pinned tool could not be checked is not called (CONN-4).
    if (authorization.derivedFrom !== undefined && authorization.derivedFrom.state !== 'ok') return failure({ code: 'read_failed', reason: 'upstream_unavailable' });
    calls.push({ source, args: authorization.args });
  }

  // 2. Read.
  const reader = deps.readerFor(configuration, correlationId);
  const data = new Map<string, ReportSourceData>();
  for (const planned of calls) {
    if ('window' in planned) {
      // Present: checked above, before anything was decided.
      if (deps.activity === undefined) return { ok: false, code: 'unavailable' };
      data.set(planned.source.id, await deps.activity.read(planned.source.records, planned.window, planned.source.maxRecords));
      continue;
    }
    const { source, args } = planned;
    const read = await readSource(reader, source, args, configuration.paging.get(source.call));
    if ('failed' in read) return { ok: false, code: 'read_failed', source: source.id, reason: read.failed };
    data.set(source.id, read);
  }
  const result = computeReport(definition, data, input.input);
  const table = input.table === undefined ? undefined : reportTableRows(definition, data, input.input, input.table);
  // Checked above; a table that is gone here is a failure nobody foresaw.
  if (input.table !== undefined && table === undefined) throw new Error('the table block was not computed');

  // 3. AUD-1: that the report was seen, and by whom; never what was in it or asked of it (SEC-3).
  try {
    await deps.audit.append({
      id: deps.newId(),
      actor: caller.subject,
      ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }),
      action: table === undefined ? 'report.viewed' : 'report.exported',
      subject: definition.id,
      outcome: 'ok',
      correlationId,
      details: { sources: definition.sources.length, complete: result.complete, ...(table === undefined ? {} : { block: input.table, rows: table.rows.length }) },
    });
  } catch {
    // What cannot be audited is not shown.
    return { ok: false, code: 'unavailable' };
  }
  return { ok: true, result, ...(table === undefined ? {} : { table }) };
}
