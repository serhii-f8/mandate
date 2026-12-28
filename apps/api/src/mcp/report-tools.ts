// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Reports as tools (RPT-2, RPT-6, ADR 0082). A report a role of the caller lists is a read-only
 * tool named by its ID; calling it computes the report as the caller (the pipeline authorizes the
 * view, the run authorizes each source). A report that could not be computed answers as an error
 * with a code and shows nothing in part.
 */
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import type { LoadedConfiguration } from '@mandate/config';
import { rolesOf, servedTitle, usesActivity, type Caller, type ReportBlockResult, type ReportDefinition, type ReportResult } from '@mandate/core';
import type { RunReportOutcome } from '@mandate/upstream';
import { refusal } from './refusals.js';
import { reportHints } from './tool-hints.js';

/**
 * The reports a role of the caller lists (RPT-2): what the page or `tools/list` shows and what a
 * view or a call may name (MCP-2). A report over the installation's own record (RPT-7) is shown on
 * the page to a caller who may view the audit log and to nobody else, and is never a tool: who did
 * what does not enter a model's context. Where it is not shown it is as if it were not declared.
 */
export function listedReports(
  configuration: Pick<LoadedConfiguration, 'reports' | 'reportGrants' | 'policy' | 'auditViewers'>,
  caller: Pick<Caller, 'subject' | 'groups'>,
  where: 'page' | 'tool',
): ReportDefinition[] {
  const roles = rolesOf(caller, configuration.policy);
  const listed = new Set<string>();
  for (const role of roles) {
    for (const id of configuration.reportGrants.get(role) ?? []) listed.add(id);
  }
  const record = where === 'page' && roles.some((role) => configuration.auditViewers.has(role));
  return [...configuration.reports.values()].filter((definition) => listed.has(definition.id) && (record || !usesActivity(definition)));
}

/** A report as a tool: its ID is its name. It only reads. Linked to the report widget when its bundle is present (MCP-5, MCP-6). */
export function reportTool(definition: ReportDefinition, widgetUri?: string): Tool {
  const title = servedTitle(definition.title, definition.id);
  return {
    ...(widgetUri === undefined ? {} : { _meta: { ui: { resourceUri: widgetUri }, 'ui/resourceUri': widgetUri } }),
    name: definition.id,
    title,
    description: definition.description === undefined ? title : `${title}. ${definition.description}`,
    inputSchema: definition.inputSchema as Tool['inputSchema'],
    annotations: { ...reportHints(definition) },
  };
}

export function reportPageLink(publicUrl: URL, reportId: string): string {
  return new URL(`/app/reports/${encodeURIComponent(reportId)}`, publicUrl).href;
}

const partial = (block: ReportBlockResult): string => (block.read === undefined ? 'first records only' : `first ${String(block.read)} records only`);

function blockLines(block: ReportBlockResult): string[] {
  const notes = (...more: (string | undefined)[]): string => {
    const all = [block.complete ? undefined : partial(block), ...more].filter((note): note is string => note !== undefined);
    return all.length === 0 ? '' : ` (${all.join('; ')})`;
  };
  if (block.kind === 'stat') {
    const left = block.skipped === undefined ? undefined : `${String(block.skipped)} without a number left out`;
    // RPT-3: an average names the records it is over; over none it is no number.
    if (block.counted !== undefined) return [`${block.title}: ${block.counted === 0 ? 'no number' : String(block.value)}${notes(`average over ${String(block.counted)} records`, left)}`];
    return [`${block.title}: ${String(block.value)}${notes(left)}`];
  }
  if (block.kind === 'bars') {
    const bars = [...block.bars.map((bar) => `${bar.label} ${String(bar.value)}`), ...(block.other === undefined ? [] : [`others ${String(block.other)}`])];
    return [`${block.title}${notes()}: ${bars.length === 0 ? 'none' : bars.join(', ')}`];
  }
  const rows = block.shown === block.total ? undefined : `${String(block.shown)} of ${String(block.total)} rows`;
  return [`${block.title}${notes(rows)}:`, block.columns.join(' | '), ...block.rows.map((row) => row.join(' | '))];
}

/** The report as text, and as structured content for the widget, with the link to its page. */
export function reportAnswer(result: ReportResult, publicUrl: URL): CallToolResult {
  const pageUrl = reportPageLink(publicUrl, result.id);
  const head = result.complete ? result.title : `${result.title} (incomplete: at least one part is over the first records only)`;
  return {
    content: [{ type: 'text', text: [head, ...result.blocks.flatMap(blockLines), `Open: ${pageUrl}`].join('\n') }],
    structuredContent: { report: result, pageUrl },
  };
}

/** A report that was not computed: a code and, where one is to blame, the source. Never part of a report. */
export function reportFailedAnswer(outcome: Extract<RunReportOutcome, { readonly ok: false }>, correlationId: string): CallToolResult {
  const text = (why: string): string => `The report was not computed: ${why}. Nothing is shown.`;
  switch (outcome.code) {
    case 'policy_denied':
      return refusal(outcome.code, text(`reading source ${outcome.source} is denied by policy (${outcome.reason})`), 'ask_administrator', {
        structured: { reason: outcome.code, source: outcome.source, detail: outcome.reason },
      });
    case 'read_failed':
      return refusal(outcome.code, text(`reading source ${outcome.source} failed (${outcome.reason})`), 'tell_operator', {
        correlationId,
        structured: { reason: outcome.code, source: outcome.source, detail: outcome.reason },
      });
    case 'invalid_arguments':
      if (outcome.source === undefined) return refusal(outcome.code, text('an input that a part of the report filters by was not given'), 'other_arguments', { structured: { reason: outcome.code } });
      return refusal(outcome.code, text(`the input makes invalid arguments for source ${outcome.source}`), 'other_arguments', { structured: { reason: outcome.code, source: outcome.source } });
    case 'rate_limited': {
      const seconds = Math.max(1, Math.ceil(outcome.retryAfterMs / 1000));
      return refusal(outcome.code, text(`${outcome.source === undefined ? 'the report rate limit' : 'the call rate limit'} was reached. Try again in ${String(seconds)} seconds`), 'wait', {
        seconds,
        structured: { reason: outcome.code, retry_after_seconds: seconds },
      });
    }
    case 'unavailable':
      return refusal(outcome.code, text('the service is unavailable. Try again later'), 'tell_operator', { correlationId, structured: { reason: outcome.code } });
  }
}
