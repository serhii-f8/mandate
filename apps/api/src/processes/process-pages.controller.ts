// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The page of a process run (UI-8, ADR 0080): read-only. Denied by default (`@PageAccess`, SEC-1);
 * a run is shown to its starter, to roles with `view_audit` and, when a trigger started it, to
 * roles that list its process (TRG-2); anyone else, an unknown ID and a malformed ID get the
 * same 404. The page has no action, so there is no CSRF surface.
 */
import { Controller, Get, Inject, Param, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { ConfigurationHolder } from '@mandate/config';
import type { ChangeSetRepository, ProcessRunRepository } from '@mandate/core';
import { pageAnswer, pageViewer } from '../approvals/changeset-pages.controller.js';
import { refuse } from '../approvals/refusals.js';
import { mayViewAudit } from '../audit/access.js';
import { CHANGESET_REPOSITORY, CONFIGURATION, PAGE_CHECKS, PROCESS_RUN_REPOSITORY } from '../tokens.js';
import { PageAccess, type PageChecks, type PageRequest } from '../web/access.js';
import { runPage } from './run-view.js';

@Controller('api/v1/process-runs')
export class ProcessPagesController {
  constructor(
    @Inject(PROCESS_RUN_REPOSITORY) private readonly runs: Pick<ProcessRunRepository, 'get' | 'steps'>,
    @Inject(CHANGESET_REPOSITORY) private readonly repository: Pick<ChangeSetRepository, 'ofProcessStep' | 'approvals'>,
    @Inject(CONFIGURATION) private readonly configuration: ConfigurationHolder,
    @Inject(PAGE_CHECKS) private readonly checks: PageChecks,
  ) {}

  @Get(':id')
  @PageAccess()
  async detail(@Req() req: PageRequest, @Res() res: Response, @Param('id') id: string): Promise<void> {
    pageAnswer(req, res);
    const viewer = pageViewer(req, this.checks);
    const configuration = this.configuration.current;
    const view = await runPage({ runs: this.runs, repository: this.repository, mayViewAudit: (roles) => mayViewAudit(configuration, roles), listsProcess: (roles, processId) => roles.some((role) => configuration.processGrants.get(role)?.has(processId) === true) }, id, viewer);
    if (view === undefined) {
      await refuse(res, 'not_found');
      return;
    }
    res.status(200).json(view);
  }
}
