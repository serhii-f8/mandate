// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Runs a report as its viewer (RPT-5). Every source is a call of a read operation, authorized by
 * the path of a tool call with the viewer's identity, so a report shows nothing its viewer could
 * not read with the tool. All sources are authorized before anything is read, and any refusal or
 * failed read answers the whole report: a report is never shown in part. Nothing read is stored.
 */
import type { LoadedConfiguration } from '@mandate/config';
import { computeReport, resolveArgs, type AuditLog, type Caller, type RateCounter, type ReportDefinition, type ReportResult, type ReportSource, type ReportSourceData, type UpstreamReader } from '@mandate/core';
import { authorizeOperationCall } from '../call/authorize.js';
import { minuteWindow } from '../call/rate-window.js';
import { snapshotOf } from '../call/snapshot.js';

export interface RunReportDeps {
  readonly audit: AuditLog;
  readonly rateCounter: RateCounter;
  readonly readerFor: (configuration: LoadedConfiguration, correlationId: string) => UpstreamReader;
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
}

export type RunReportOutcome =
  | { readonly ok: true; readonly result: ReportResult }
  /** `source` is the source that was refused or failed; `reason` a code, never upstream text. */
  | { readonly ok: false; readonly code: 'policy_denied' | 'read_failed'; readonly source: string; readonly reason: string }
  | { readonly ok: false; readonly code: 'invalid_arguments'; readonly source: string }
  | { readonly ok: false; readonly code: 'rate_limited'; readonly source: string; readonly retryAfterMs: number }
  | { readonly ok: false; readonly code: 'unavailable' };

type Failure = Extract<RunReportOutcome, { readonly ok: false }>;

/** Reads one source: every page up to its record limit. Never more pages than the limit needs. */
async function readSource(
  reader: UpstreamReader,
  source: ReportSource,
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
    return items.length > source.maxRecords || read.truncated || paging === undefined ? cut() : { items, complete: true };
  }
  // An upstream that ignores the page argument answers the same page for ever: one page past what the limit needs is the end.
  const lastPage = Math.ceil(source.maxRecords / paging.pageSize) + 1;
  for (let page = 1; page <= lastPage; page += 1) {
    const read = await reader.read(source.call, { ...args, [paging.pageArg]: page, [paging.pageSizeArg]: paging.pageSize });
    if (!read.ok) return { failed: read.code };
    items.push(...read.items);
    if (read.truncated || items.length > source.maxRecords) return cut();
    // Only an empty page ends the walk: an upstream may cap its pages below the declared size.
    if (read.items.length === 0) return { items, complete: true };
  }
  return cut();
}

export async function runReport(deps: RunReportDeps, input: RunReportInput): Promise<RunReportOutcome> {
  const { definition, caller, correlationId, configuration } = input;
  const snapshot = snapshotOf(configuration);

  // 1. Every source is authorized before anything is read.
  const calls: { readonly source: ReportSource; readonly args: Readonly<Record<string, unknown>> }[] = [];
  for (const source of definition.sources) {
    const failure = (rest: Record<string, unknown>): Failure => ({ ok: false, source: source.id, ...rest }) as Failure;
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
  for (const { source, args } of calls) {
    const read = await readSource(reader, source, args, configuration.paging.get(source.call));
    if ('failed' in read) return { ok: false, code: 'read_failed', source: source.id, reason: read.failed };
    data.set(source.id, read);
  }
  const result = computeReport(definition, data, input.input);

  // 3. AUD-1: that the report was seen, and by whom; never what was in it or asked of it (SEC-3).
  try {
    await deps.audit.append({
      id: deps.newId(),
      actor: caller.subject,
      ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }),
      action: 'report.viewed',
      subject: definition.id,
      outcome: 'ok',
      correlationId,
      details: { sources: definition.sources.length, complete: result.complete },
    });
  } catch {
    // What cannot be audited is not shown.
    return { ok: false, code: 'unavailable' };
  }
  return { ok: true, result };
}
