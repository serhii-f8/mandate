// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The report pages (UI-9, RPT-6, ADR 0082). Denied by default (`@PageAccess`, SEC-1): a viewer is
 * shown the reports a role of theirs lists, and an unlisted, an unknown and a malformed ID get the
 * same 404. Computing a report is a POST with the CSRF check, so its input is never in an address
 * (SEC-3), and it runs by the path of the report tool: the same decision rows, the same per-user
 * endpoint limit, the same answer. Nothing a report reads is stored. A report over the
 * installation's own record (RPT-7) is listed and answered only for a viewer of the audit log.
 */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Body, Controller, Get, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { reportViewCheck, type ConfigurationHolder, type LoadedConfiguration } from '@mandate/config';
import { policyDecisionAuditEvent, rolesOf, type AuditLog, type Caller, type PolicyDecision, type ReportDefinition } from '@mandate/core';
import type { RunReportOutcome } from '@mandate/upstream';
import type { ReportRunner } from '../app.js';
import { pageAnswer } from '../approvals/changeset-pages.controller.js';
import { streamTo } from '../export/export.controller.js';
import { UNAVAILABLE_RETRY_AFTER_SECONDS } from '../http/rate-limit-answer.js';
import { mcpLimitCheck, type EndpointRateLimiter } from '../http/rate-limiter.js';
import { listedReports } from '../mcp/report-tools.js';
import { AUDIT_LOG, CONFIGURATION, PAGE_CHECKS, RATE_LIMITER, REPORT_RUNNER } from '../tokens.js';
import { reportCsvChunks } from './report-csv.js';
import { PageAccess, pageDenial, pageOf, type PageChecks, type PageRequest } from '../web/access.js';
import { pageCorrelation } from '../web/correlation.js';

/** The shape of a report ID (an operation ID): anything else names no report. */
const REPORT_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const input = z.record(z.string().max(128), z.unknown());
const bodySchema = z.strictObject({ input });
/** `block`: the position of a table among the report's blocks, from 0; a report has at most 12. */
const exportSchema = z.strictObject({ input, block: z.number().int().min(0).max(11) });
/** RPT-8: whether the file holds every record of its source; `false` when the source was cut. */
export const REPORT_COMPLETE_HEADER = 'mandate-report-complete';

const described = (definition: ReportDefinition) => ({
  id: definition.id,
  title: definition.title,
  ...(definition.description === undefined ? {} : { description: definition.description }),
  inputSchema: definition.inputSchema,
});

@Controller('api/v1/reports')
export class ReportPagesController {
  constructor(
    @Inject(CONFIGURATION) private readonly configuration: ConfigurationHolder,
    @Inject(REPORT_RUNNER) private readonly reports: ReportRunner,
    @Inject(AUDIT_LOG) private readonly audit: AuditLog,
    @Inject(RATE_LIMITER) private readonly limiter: EndpointRateLimiter,
    @Inject(PAGE_CHECKS) private readonly checks: PageChecks,
  ) {}

  private caller(req: PageRequest): Caller {
    const { session } = pageOf(req);
    return { subject: session.subject, groups: session.groups, clientId: session.clientId };
  }

  /** The report when a role of the caller lists it; undefined for an unlisted, unknown or malformed ID alike. */
  private listed(configuration: LoadedConfiguration, caller: Caller, id: string): ReportDefinition | undefined {
    if (id.length > 128 || !REPORT_ID.test(id)) return undefined;
    return listedReports(configuration, caller, 'page').find((definition) => definition.id === id);
  }

  @Get()
  @PageAccess()
  list(@Req() req: PageRequest, @Res() res: Response): void {
    pageAnswer(req, res);
    res.status(200).json({ reports: listedReports(this.configuration.current, this.caller(req), 'page').map(described) });
  }

  @Get(':id')
  @PageAccess()
  describe(@Req() req: PageRequest, @Res() res: Response, @Param('id') id: string): void {
    pageAnswer(req, res);
    const definition = this.listed(this.configuration.current, this.caller(req), id);
    if (definition === undefined) res.status(404).json({ error: 'not_found' });
    else res.status(200).json(described(definition));
  }

  /**
   * What a view and a download share, in this order: visibility (404) → Origin and CSRF → body and
   * input → the user's endpoint limit → the view decision. Answers and returns undefined when one refuses.
   */
  private async admit<T extends { readonly input: Record<string, unknown> }>(
    req: PageRequest,
    res: Response,
    id: string,
    body: unknown,
    schema: z.ZodType<T>,
    admissible: (definition: ReportDefinition, parsed: T) => string | undefined = () => undefined,
  ): Promise<{ readonly definition: ReportDefinition; readonly caller: Caller; readonly configuration: LoadedConfiguration; readonly correlationId: string; readonly parsed: T } | undefined> {
    pageAnswer(req, res);
    const correlationId = pageCorrelation(req, res);
    const caller = this.caller(req);
    const configuration = this.configuration.current;
    const definition = this.listed(configuration, caller, id);
    if (definition === undefined) {
      res.status(404).json({ error: 'not_found' });
      return undefined;
    }
    const denial = pageDenial(req.headers, pageOf(req).session, { csrf: true }, this.checks);
    if (denial !== undefined) {
      res.status(403).json({ error: denial });
      return undefined;
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_body' });
      return undefined;
    }
    const refused = admissible(definition, parsed.data);
    if (refused !== undefined) {
      res.status(400).json({ error: refused });
      return undefined;
    }
    // A report without a compiled schema validates nothing (fail closed).
    if (configuration.reportValidators.get(definition.id)?.(parsed.data.input).ok !== true) {
      res.status(400).json({ error: 'invalid_input' });
      return undefined;
    }

    // SEC-10: a view on the page spends the budget a call of the report tool spends.
    const limit = await this.limiter.check(mcpLimitCheck(caller.subject, configuration), { actor: caller.subject, ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }), correlationId });
    if (!limit.allowed) {
      const unavailable = 'unavailable' in limit;
      res.setHeader('retry-after', String(unavailable ? UNAVAILABLE_RETRY_AFTER_SECONDS : limit.retryAfterSeconds));
      res.status(unavailable ? 503 : 429).json({ error: unavailable ? 'unavailable' : 'rate_limited' });
      return undefined;
    }

    // RPT-2: the view decision, audited before anything is read (POL-8).
    const roles = rolesOf(caller, configuration.policy);
    const check = reportViewCheck(configuration, caller, definition.id);
    const decision: PolicyDecision =
      check.effect === 'allow'
        ? { effect: 'allow', rule: check.rule, roles }
        : { effect: 'deny', rule: check.reason === 'operation_not_granted' ? `role:${check.role}/report:${definition.id}` : 'default-deny', reason: 'no_grant', roles };
    try {
      await this.audit.append(policyDecisionAuditEvent({ id: randomUUID(), caller, tool: definition.id, decision, correlationId }));
    } catch {
      // What cannot be audited does not run (SEC-1).
      this.unavailable(res);
      return undefined;
    }
    if (decision.effect === 'deny') {
      res.status(403).json({ error: 'policy_denied' });
      return undefined;
    }
    return { definition, caller, configuration, correlationId, parsed: parsed.data };
  }

  private unavailable(res: Response): void {
    res.setHeader('retry-after', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
    res.status(503).json({ error: 'unavailable' });
  }

  /** A report that was not computed: a code and, where one is to blame, the source. Never part of a report or of a file. */
  private refuse(res: Response, outcome: Extract<RunReportOutcome, { readonly ok: false }>): void {
    switch (outcome.code) {
      case 'policy_denied':
        res.status(403).json({ error: outcome.code, source: outcome.source, detail: outcome.reason });
        return;
      case 'read_failed':
        res.status(502).json({ error: outcome.code, source: outcome.source, detail: outcome.reason });
        return;
      case 'invalid_arguments':
        res.status(400).json({ error: 'invalid_input', ...(outcome.source === undefined ? {} : { source: outcome.source }) });
        return;
      case 'rate_limited':
        res.setHeader('retry-after', String(Math.max(1, Math.ceil(outcome.retryAfterMs / 1000))));
        res.status(429).json({ error: outcome.code });
        return;
      case 'unavailable':
        this.unavailable(res);
    }
  }

  @Post(':id/result')
  @PageAccess()
  async result(@Req() req: PageRequest, @Res() res: Response, @Param('id') id: string, @Body() body: unknown): Promise<void> {
    const admitted = await this.admit(req, res, id, body, bodySchema);
    if (admitted === undefined) return;
    const { definition, caller, configuration, correlationId, parsed } = admitted;
    const outcome = await this.reports.run({ definition, caller, input: parsed.input, correlationId, configuration });
    if (outcome.ok) res.status(200).json({ report: outcome.result });
    else this.refuse(res, outcome);
  }

  /**
   * RPT-8: one table of a report as a CSV file, with every row its source read. Computed by the
   * path of a view, so it shows nothing a view would not, and audited as `report.exported`.
   * Nothing is sent before the report is computed: a refusal is a code, never the start of a file.
   */
  @Post(':id/export')
  @PageAccess()
  async export(@Req() req: PageRequest, @Res() res: Response, @Param('id') id: string, @Body() body: unknown): Promise<void> {
    const admitted = await this.admit(req, res, id, body, exportSchema, (definition, parsed) => (definition.blocks[parsed.block]?.kind === 'table' ? undefined : 'invalid_block'));
    if (admitted === undefined) return;
    const { definition, caller, configuration, correlationId, parsed } = admitted;
    const outcome = await this.reports.run({ definition, caller, input: parsed.input, correlationId, configuration, table: parsed.block });
    if (!outcome.ok) {
      this.refuse(res, outcome);
      return;
    }
    // A run that was asked for a table and answers none is not a file.
    if (outcome.table === undefined) {
      this.unavailable(res);
      return;
    }
    res.status(200);
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    // The ID has the shape of an operation ID: letters, digits, `_` and `.`.
    res.setHeader('content-disposition', `attachment; filename="${definition.id}-${String(parsed.block + 1)}.csv"`);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader(REPORT_COMPLETE_HEADER, String(outcome.table.complete));
    await streamTo(res, Readable.from(reportCsvChunks(outcome.table)));
  }
}
