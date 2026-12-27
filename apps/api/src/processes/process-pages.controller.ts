// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The page of a process run (UI-8, ADR 0080): read-only. Denied by default (`@PageAccess`, SEC-1);
 * a run is shown to its starter, to roles with `view_audit` and, when a trigger started it, to
 * roles that list its process (TRG-2); anyone else, an unknown ID and a malformed ID get the
 * same 404. The list (UI-11) holds the runs that rule lets the session see, and `processes` the
 * ones it may start. The pages have no action, so there is no CSRF surface: a run is started by
 * a tool call or a trigger, never here.
 */
import { Controller, Get, Inject, Param, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { processStartCheck, type ConfigurationHolder, type LoadedConfiguration } from '@mandate/config';
import type { ChangeSetRepository, ProcessRunRepository } from '@mandate/core';
import { pageAnswer, pageViewer } from '../approvals/changeset-pages.controller.js';
import { refuse } from '../approvals/refusals.js';
import { mayViewAudit } from '../audit/access.js';
import { CHANGESET_REPOSITORY, CONFIGURATION, PAGE_CHECKS, PROCESS_RUN_REPOSITORY } from '../tokens.js';
import { PageAccess, pageOf, type PageChecks, type PageRequest } from '../web/access.js';
import { listedProcesses } from '../mcp/process-tools.js';
import { listRuns, parseRunListQuery } from './run-list.js';
import { runPage } from './run-view.js';

const LIST_LIMITS = { max: 100, fallback: 50 } as const;

/** The processes one of the roles lists, under this configuration. */
export function processIdsOfRoles(configuration: Pick<LoadedConfiguration, 'processGrants'>, roles: readonly string[]): string[] {
  return [...new Set(roles.flatMap((role) => [...(configuration.processGrants.get(role) ?? [])]))];
}

@Controller('api/v1/process-runs')
export class ProcessPagesController {
  constructor(
    @Inject(PROCESS_RUN_REPOSITORY) private readonly runs: Pick<ProcessRunRepository, 'get' | 'steps' | 'list'>,
    @Inject(CHANGESET_REPOSITORY) private readonly repository: Pick<ChangeSetRepository, 'ofProcessStep' | 'approvals'>,
    @Inject(CONFIGURATION) private readonly configuration: ConfigurationHolder,
    @Inject(PAGE_CHECKS) private readonly checks: PageChecks,
  ) {}

  /**
   * UI-11: the runs the session may see, newest first. `starter` is in a row only for a viewer of
   * the audit log, who sees every run. A malformed filter, cursor or limit is a 400.
   */
  @Get()
  @PageAccess()
  async list(@Req() req: PageRequest, @Res() res: Response, @Query() raw: Record<string, unknown>): Promise<void> {
    pageAnswer(req, res);
    const parsed = parseRunListQuery(raw, LIST_LIMITS);
    if (!parsed.ok || Object.keys(raw).some((key) => !['status', 'process', 'cursor', 'limit'].includes(key))) {
      res.status(400).json({ error: 'bad_query' });
      return;
    }
    const viewer = pageViewer(req, this.checks);
    const configuration = this.configuration.current;
    const all = mayViewAudit(configuration, viewer.roles);
    const visibleTo = { subject: viewer.subject, triggerProcessIds: processIdsOfRoles(configuration, viewer.roles), all };
    res.status(200).json(await listRuns(this.runs, visibleTo, parsed.query, { starter: all }));
  }

  @Get(':id')
  @PageAccess()
  async detail(@Req() req: PageRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    pageAnswer(req, res);
    const viewer = pageViewer(req, this.checks);
    const configuration = this.configuration.current;
    const view = await runPage({ runs: this.runs, repository: this.repository, mayViewAudit: (roles) => mayViewAudit(configuration, roles), listsProcess: (roles, processId) => processIdsOfRoles(configuration, roles).includes(processId) }, id, viewer);
    if (view === undefined) {
      await refuse(res, 'not_found');
      return;
    }
    res.status(200).json(view);
  }
}

/**
 * UI-11: the processes the session may start, with what each needs and when a schedule starts it.
 * Read-only: the page says how a run is started, it does not start one.
 */
@Controller('api/v1/processes')
export class ProcessCatalogController {
  constructor(@Inject(CONFIGURATION) private readonly configuration: ConfigurationHolder) {}

  @Get()
  @PageAccess()
  list(@Req() req: PageRequest, @Res() res: Response): void {
    pageAnswer(req, res);
    const { session } = pageOf(req);
    const caller = { subject: session.subject, groups: session.groups };
    const configuration = this.configuration.current;
    const processes = listedProcesses(configuration, caller)
      // Listed is not enough: a role that lacks an operation of a step is refused at the start (PRC-3).
      .filter((definition) => processStartCheck(configuration, caller, definition.id).effect === 'allow')
      .map((definition) => ({
        id: definition.id,
        title: definition.title,
        ...(definition.description === undefined ? {} : { description: definition.description }),
        inputSchema: definition.inputSchema,
        // The schedule only: who a trigger runs as and its input are the operator's.
        triggers: [...configuration.triggers.values()]
          .filter((trigger) => trigger.processId === definition.id)
          .map((trigger) => ({ id: trigger.id, schedule: trigger.schedule.cron, timeZone: trigger.schedule.timezone })),
      }));
    res.status(200).json({ processes });
  }
}
