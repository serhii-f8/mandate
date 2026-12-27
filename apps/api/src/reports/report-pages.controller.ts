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
import { Body, Controller, Get, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { reportViewCheck, type ConfigurationHolder, type LoadedConfiguration } from '@mandate/config';
import { policyDecisionAuditEvent, rolesOf, type AuditLog, type Caller, type PolicyDecision, type ReportDefinition } from '@mandate/core';
import type { ReportRunner } from '../app.js';
import { pageAnswer } from '../approvals/changeset-pages.controller.js';
import { UNAVAILABLE_RETRY_AFTER_SECONDS } from '../http/rate-limit-answer.js';
import { mcpLimitCheck, type EndpointRateLimiter } from '../http/rate-limiter.js';
import { listedReports } from '../mcp/report-tools.js';
import { AUDIT_LOG, CONFIGURATION, PAGE_CHECKS, RATE_LIMITER, REPORT_RUNNER } from '../tokens.js';
import { PageAccess, pageDenial, pageOf, type PageChecks, type PageRequest } from '../web/access.js';
import { pageCorrelation } from '../web/correlation.js';

/** The shape of a report ID (an operation ID): anything else names no report. */
const REPORT_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const bodySchema = z.strictObject({ input: z.record(z.string().max(128), z.unknown()) });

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

  /** Order: visibility (404) → Origin and CSRF → body and input → the user's endpoint limit → the view decision → the run. */
  @Post(':id/result')
  @PageAccess()
  async result(@Req() req: PageRequest, @Res() res: Response, @Param('id') id: string, @Body() body: unknown): Promise<void> {
    pageAnswer(req, res);
    const correlationId = pageCorrelation(req, res);
    const caller = this.caller(req);
    const configuration = this.configuration.current;
    const definition = this.listed(configuration, caller, id);
    if (definition === undefined) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const denial = pageDenial(req.headers, pageOf(req).session, { csrf: true }, this.checks);
    if (denial !== undefined) {
      res.status(403).json({ error: denial });
      return;
    }
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_body' });
      return;
    }
    // A report without a compiled schema validates nothing (fail closed).
    if (configuration.reportValidators.get(definition.id)?.(parsed.data.input).ok !== true) {
      res.status(400).json({ error: 'invalid_input' });
      return;
    }

    // SEC-10: a view on the page spends the budget a call of the report tool spends.
    const limit = await this.limiter.check(mcpLimitCheck(caller.subject, configuration), { actor: caller.subject, ...(caller.clientId === undefined ? {} : { clientId: caller.clientId }), correlationId });
    if (!limit.allowed) {
      const unavailable = 'unavailable' in limit;
      res.setHeader('retry-after', String(unavailable ? UNAVAILABLE_RETRY_AFTER_SECONDS : limit.retryAfterSeconds));
      res.status(unavailable ? 503 : 429).json({ error: unavailable ? 'unavailable' : 'rate_limited' });
      return;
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
      res.setHeader('retry-after', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
      res.status(503).json({ error: 'unavailable' });
      return;
    }
    if (decision.effect === 'deny') {
      res.status(403).json({ error: 'policy_denied' });
      return;
    }

    const outcome = await this.reports.run({ definition, caller, input: parsed.data.input, correlationId, configuration });
    if (outcome.ok) {
      res.status(200).json({ report: outcome.result });
      return;
    }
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
        res.setHeader('retry-after', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
        res.status(503).json({ error: outcome.code });
    }
  }
}
