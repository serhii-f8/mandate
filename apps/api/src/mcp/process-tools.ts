// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Processes as tools (PRC-3, PRC-4, PRC-7, ADR 0080). A process a role of the caller lists is a
 * tool named by its ID; calling it starts a run (the pipeline authorizes the start). Two
 * built-ins show a run and take a cancel request. They authorize by the rule of the run page: the
 * starter, or for a run a trigger started (TRG-2) a caller one of whose roles lists the process.
 * A run the caller may not see answers exactly as an unknown one (SEC-1).
 * Answers and audit details carry identifiers, statuses and codes only (SEC-3).
 */
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ArgumentCheck, LoadedConfiguration } from '@mandate/config';
import { rolesOf, type Caller, type ProcessDefinition } from '@mandate/core';
import { runPageLink } from '../changesets/links.js';
import type { ProcessRuns, RunView } from '../processes/process-runs.js';
import type { BuiltinTool } from './tool-catalog.js';

export const GET_PROCESS_RUN_TOOL = 'get_process_run';
export const CANCEL_PROCESS_RUN_TOOL = 'cancel_process_run';

/** The processes a role of the caller lists (PRC-3); what `tools/list` shows and a call may name (MCP-2). */
export function listedProcesses(configuration: Pick<LoadedConfiguration, 'processes' | 'processGrants' | 'policy'>, caller: Pick<Caller, 'subject' | 'groups'>): ProcessDefinition[] {
  const listed = new Set<string>();
  for (const role of rolesOf(caller, configuration.policy)) {
    for (const id of configuration.processGrants.get(role) ?? []) listed.add(id);
  }
  return [...configuration.processes.values()].filter((definition) => listed.has(definition.id));
}

/** A process as a tool: its ID is its name. Starting a run changes state, so it is never announced read-only. */
export function processTool(definition: ProcessDefinition): Tool {
  return {
    name: definition.id,
    title: definition.title,
    description: definition.description === undefined ? definition.title : `${definition.title}. ${definition.description}`,
    inputSchema: definition.inputSchema as Tool['inputSchema'],
    annotations: { readOnlyHint: false },
  };
}

function summary(view: RunView): string {
  const head = `Process run ${view.runId} of ${view.processId} is ${view.status}`;
  if (view.status === 'stopped') {
    const at = view.steps.find((step) => step.status === 'stopped');
    const code = view.stopCode === undefined ? '' : ` (${view.stopCode})`;
    return at === undefined ? `${head}${code}.` : `${head}${code} at step ${at.id}${at.code === undefined ? '' : `: ${at.code}`}.`;
  }
  if (view.status === 'running') {
    const index = view.steps.findIndex((step) => step.status === 'pending' || step.status === 'waiting');
    const current = view.steps[index];
    if (current !== undefined) {
      const where = `step ${String(index + 1)} of ${String(view.steps.length)} (${current.id})`;
      return current.changesetId === undefined ? `${head}: ${where} is next.` : `${head}: ${where} waits on change-set ${current.changesetId}.`;
    }
  }
  return `${head}.`;
}

/**
 * One line of text and the run as structured content, with the address of its page (PRC-7, UI-8): a run
 * that stopped before a write step has no change-set, so nothing else would lead to it.
 */
export function runAnswer(view: RunView, publicUrl: URL): CallToolResult {
  const pageUrl = runPageLink(publicUrl, view.runId);
  return {
    content: [{ type: 'text', text: `${summary(view)} Open: ${pageUrl}` }],
    structuredContent: {
      run_id: view.runId,
      process: view.processId,
      status: view.status,
      ...(view.stopCode === undefined ? {} : { stop_code: view.stopCode }),
      ...(view.trigger === undefined ? {} : { trigger: view.trigger }),
      steps: view.steps.map((step) => ({
        id: step.id,
        status: step.status,
        ...(step.code === undefined ? {} : { code: step.code }),
        ...(step.changesetId === undefined ? {} : { changeset_id: step.changesetId }),
      })),
      pageUrl,
    },
  };
}

/** The workflow of a new run could not be started; the run was ended. */
export function startFailedAnswer(runId: string, publicUrl: URL): CallToolResult {
  const pageUrl = runPageLink(publicUrl, runId);
  return {
    isError: true,
    content: [{ type: 'text', text: `The process could not be started: the executor is unavailable. Run ${runId} was stopped; try again later. Open: ${pageUrl}` }],
    structuredContent: { reason: 'executor_unavailable', run_id: runId, pageUrl },
  };
}

const NOT_FOUND: CallToolResult = { isError: true, content: [{ type: 'text', text: 'Process run not found.' }], structuredContent: { reason: 'not_found' } };

/** Any string up to the length of an identifier: a malformed ID is answered as an unknown run, not as a schema error. */
const RUN_ARGS = z.strictObject({ run_id: z.string().min(1).max(64) });
const RUN_SCHEMA: Readonly<Record<string, unknown>> = z.toJSONSchema(RUN_ARGS);

function validate(args: unknown): ArgumentCheck {
  const parsed = RUN_ARGS.safeParse(args);
  return parsed.success ? { ok: true } : { ok: false, message: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ') };
}

/** Only a caller who may be shown a process sees the run tools (MCP-2): new tools are denied by default. */
const listsAProcess = (caller: Caller, configuration: LoadedConfiguration): boolean => listedProcesses(configuration, caller).length > 0;

const runIdOf = (args: Readonly<Record<string, unknown>>): string => RUN_ARGS.parse(args).run_id;

export function getProcessRunTool(runs: Pick<ProcessRuns, 'view'>, publicUrl: URL): BuiltinTool {
  return {
    name: GET_PROCESS_RUN_TOOL,
    description: 'Show a process run: one you started, or a triggered run of a process one of your roles lists. Its status, each step and the change-set a step waits on.',
    inputSchema: RUN_SCHEMA,
    visibleTo: listsAProcess,
    validate,
    async handler(args, ctx) {
      const view = await runs.view(runIdOf(args), ctx.caller);
      if (view === undefined) return NOT_FOUND;
      // Only an ID that names a run of the caller is an identifier worth auditing.
      ctx.report({ runId: view.runId });
      return runAnswer(view, publicUrl);
    },
  };
}

export function cancelProcessRunTool(runs: Pick<ProcessRuns, 'cancel' | 'view'>): BuiltinTool {
  return {
    name: CANCEL_PROCESS_RUN_TOOL,
    description: 'Cancel a process run you may see: one you started, or a triggered run of a process one of your roles lists. It stops before its next step; a change-set it already prepared is cancelled separately.',
    inputSchema: RUN_SCHEMA,
    readOnlyHint: false,
    visibleTo: listsAProcess,
    validate,
    async handler(args, ctx) {
      const runId = runIdOf(args);
      const outcome = await runs.cancel(runId, ctx.caller);
      if (outcome === 'not_found') return NOT_FOUND;
      ctx.report({ runId });
      if (outcome === 'not_running') {
        return { isError: true, content: [{ type: 'text', text: `Process run ${runId} has already ended.` }], structuredContent: { reason: 'not_running' } };
      }
      return {
        content: [
          {
            type: 'text',
            text: `Cancel requested for process run ${runId}: it stops before its next step. A change-set that is already prepared or waiting for approval stays as it is; cancel it with cancel_changeset.`,
          },
        ],
        structuredContent: { run_id: runId, cancel: 'requested' },
      };
    },
  };
}
