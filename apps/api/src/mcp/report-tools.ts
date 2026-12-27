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
import { rolesOf, type Caller, type ReportBlockResult, type ReportDefinition, type ReportResult } from '@mandate/core';
import type { RunReportOutcome } from '@mandate/upstream';

/** The reports a role of the caller lists (RPT-2); what `tools/list` shows and a call may name (MCP-2). */
export function listedReports(configuration: Pick<LoadedConfiguration, 'reports' | 'reportGrants' | 'policy'>, caller: Pick<Caller, 'subject' | 'groups'>): ReportDefinition[] {
  const listed = new Set<string>();
  for (const role of rolesOf(caller, configuration.policy)) {
    for (const id of configuration.reportGrants.get(role) ?? []) listed.add(id);
  }
  return [...configuration.reports.values()].filter((definition) => listed.has(definition.id));
}

/** A report as a tool: its ID is its name. It only reads. Linked to the report widget when its bundle is present (MCP-5, MCP-6). */
export function reportTool(definition: ReportDefinition, widgetUri?: string): Tool {
  return {
    ...(widgetUri === undefined ? {} : { _meta: { ui: { resourceUri: widgetUri }, 'ui/resourceUri': widgetUri } }),
    name: definition.id,
    title: definition.title,
    description: definition.description === undefined ? definition.title : `${definition.title}. ${definition.description}`,
    inputSchema: definition.inputSchema as Tool['inputSchema'],
    annotations: { readOnlyHint: true },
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
  if (block.kind === 'stat') return [`${block.title}: ${String(block.value)}${notes(block.skipped === undefined ? undefined : `${String(block.skipped)} without a number left out`)}`];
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
export function reportFailedAnswer(outcome: Extract<RunReportOutcome, { readonly ok: false }>): CallToolResult {
  const answer = (why: string, structuredContent: Record<string, unknown>): CallToolResult => ({
    isError: true,
    content: [{ type: 'text', text: `The report was not computed: ${why}. Nothing is shown.` }],
    structuredContent,
  });
  switch (outcome.code) {
    case 'policy_denied':
      return answer(`reading source ${outcome.source} is denied by policy (${outcome.reason})`, { reason: outcome.code, source: outcome.source, detail: outcome.reason });
    case 'read_failed':
      return answer(`reading source ${outcome.source} failed (${outcome.reason})`, { reason: outcome.code, source: outcome.source, detail: outcome.reason });
    case 'invalid_arguments':
      if (outcome.source === undefined) return answer('an input that a part of the report filters by was not given', { reason: outcome.code });
      return answer(`the input makes invalid arguments for source ${outcome.source}`, { reason: outcome.code, source: outcome.source });
    case 'rate_limited': {
      const seconds = Math.max(1, Math.ceil(outcome.retryAfterMs / 1000));
      return answer(`${outcome.source === undefined ? 'the report rate limit' : 'the call rate limit'} was reached. Try again in ${String(seconds)} seconds`, { reason: outcome.code, retry_after_seconds: seconds });
    }
    case 'unavailable':
      return answer('the service is unavailable. Try again later', { reason: outcome.code });
  }
}
