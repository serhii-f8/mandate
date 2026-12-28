// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { createSchemaCompiler } from '@mandate/config';
import type { AuditLog, ChangeSetExecutor, ChangeSetRepository, FileStore, ProcessRunRepository, TaskRepository, WorkflowStarter } from '@mandate/core';
import type { UpstreamToolView } from '@mandate/upstream';
import type { ApprovalService } from '../approvals/approval-service.js';
import { createChangesetTools } from './changeset-tools.js';
import { decideChangesetTool } from './decide-tool.js';
import { excludeChangesetItemsTool } from './exclude-tool.js';
import { createListStagedFilesTool } from './files-tool.js';
import { createListMyOperationsTool } from './operations-tool.js';
import { createPlanTool } from './plan-tool.js';
import { reviewChangesetTool } from './review-tool.js';
import { rollbackChangesetTool } from './rollback-tool.js';
import { submitForApprovalTool } from './submit-tool.js';
import type { ProcessRuns } from '../processes/process-runs.js';
import { cancelProcessRunTool, getProcessRunTool, listProcessRunsTool } from './process-tools.js';
import type { BuiltinTool } from './tool-catalog.js';
import { READS_OWN_RECORD } from './tool-hints.js';

const PING_SCHEMA = {
  type: 'object',
  properties: { message: { type: 'string', maxLength: 200 } },
  additionalProperties: false,
} as const;

const validatePing = createSchemaCompiler()(PING_SCHEMA);

/** Checks that Mandate is reachable (Phase 1, kept as a built-in; ADR 0016). */
export const pingTool: BuiltinTool = {
  name: 'ping',
  title: 'Check the connection',
  hints: READS_OWN_RECORD,
  description: 'Check that Mandate is reachable.',
  inputSchema: PING_SCHEMA,
  validate: validatePing,
  handler(args) {
    const message = typeof args.message === 'string' ? args.message : undefined;
    return Promise.resolve({
      content: [{ type: 'text', text: message === undefined ? 'pong' : `pong: ${message}` }],
      structuredContent: { pong: true, message: message ?? null, serverTime: new Date().toISOString() },
    });
  },
};

export interface BuiltinToolDeps {
  readonly repository: ChangeSetRepository;
  readonly newId: () => string;
  readonly now: () => Date;
  /** Starts execution (EXE-11); `submit_for_approval` only. */
  readonly executor: ChangeSetExecutor;
  /** Where `submit_for_approval` commits its execute tasks (MCP-7). */
  readonly tasks: TaskRepository;
  /** For the policy re-check's decision row (POL-6, POL-8). */
  readonly audit: AuditLog;
  /** Records decisions (`decide_changeset`) and starts approved change-sets with the requester's submitted identity (POL-6, SEC-9). */
  readonly approvals: ApprovalService;
  /** `MANDATE_PUBLIC_URL`: base of the approval page link in the submit answer (APR-7). */
  readonly publicUrl: URL;
  /** Pin states for `list_my_operations` (CONN-4). */
  readonly upstreamTools?: UpstreamToolView;
  /** The caller's staged files for `list_staged_files` (MCP-11, CS-10). */
  readonly files: Pick<FileStore, 'ownedBy' | 'ofChangeSet'>;
  /** Process runs for `get_process_run` and `cancel_process_run` (PRC-7); without it the two tools do not exist. */
  readonly processRuns?: Pick<ProcessRuns, 'view' | 'cancel' | 'list'>;
  /** For the run block of a change-set that is a step of a process run (APR-5); without it no block is shown. */
  readonly runs?: Pick<ProcessRunRepository, 'get' | 'steps'>;
}

/** What `exclude_changeset_items` needs besides the shared deps: the derived change-set's workflow start (EXE-1). */
export interface ExclusionWiring {
  readonly starter: WorkflowStarter;
  readonly onStartFailure: (changesetId: string, error: unknown) => void;
}

/** Every built-in tool (MCP-8, MCP-10, MCP-11); their names are reserved. */
export function createBuiltinTools(deps: BuiltinToolDeps, exclusion: ExclusionWiring): readonly BuiltinTool[] {
  return [
    pingTool,
    createListMyOperationsTool(deps.upstreamTools),
    ...createChangesetTools(deps),
    submitForApprovalTool(deps),
    excludeChangesetItemsTool({ repository: deps.repository, newId: deps.newId, now: deps.now, ...exclusion }),
    rollbackChangesetTool({ repository: deps.repository, now: deps.now, publicUrl: deps.publicUrl }),
    createPlanTool({ repository: deps.repository, newId: deps.newId, now: deps.now }),
    decideChangesetTool(deps),
    reviewChangesetTool(deps),
    createListStagedFilesTool({ files: deps.files, publicUrl: deps.publicUrl }),
    ...(deps.processRuns === undefined ? [] : [getProcessRunTool(deps.processRuns, deps.publicUrl), cancelProcessRunTool(deps.processRuns), listProcessRunsTool(deps.processRuns, deps.publicUrl)]),
  ];
}
