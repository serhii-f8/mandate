// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import type { LoadedConfiguration } from '@mandate/config';
import type { Caller } from '@mandate/core';
import type { RunView } from '../processes/process-runs.js';
import type { AuditDetails } from './audited-tool.js';
import type { RunListPage, RunListQuery } from '../processes/run-list.js';
import { encodeRunCursor } from '../processes/run-list.js';
import { cancelProcessRunTool, CANCEL_PROCESS_RUN_TOOL, getProcessRunTool, GET_PROCESS_RUN_TOOL, listProcessRunsTool, LIST_PROCESS_RUNS_TOOL, runAnswer, startFailedAnswer } from './process-tools.js';
import { isTaskAnswer, type ToolAnswer } from './tasks/task-result.js';
import type { BuiltinContext } from './tool-catalog.js';

const RUN = '11111111-1111-4111-8111-111111111111';
const CS = '22222222-2222-4222-8222-222222222222';
const PUBLIC = new URL('https://mandate.example.test');
const PAGE = `https://mandate.example.test/app/processes/${RUN}`;
const alice: Caller = { subject: 'alice-id', groups: ['release'] };
const VIEW: RunView = { runId: RUN, processId: 'release.close', status: 'running', steps: [{ id: 'found', status: 'read_done' }, { id: 'rename', status: 'waiting', changesetId: CS }] };

function plain(answer: ToolAnswer): CallToolResult {
  if (isTaskAnswer(answer)) throw new Error('unexpected task answer');
  return answer;
}

function context(): { ctx: BuiltinContext; reported: AuditDetails[] } {
  const reported: AuditDetails[] = [];
  // The run tools read nothing from the snapshot.
  const ctx = { caller: alice, correlationId: 'corr-1', tasks: false, report: (d: AuditDetails) => reported.push(d) } as unknown as BuiltinContext;
  return { ctx, reported };
}

const text = (result: CallToolResult): string => result.content.map((c) => (c as { text?: string }).text ?? '').join('');

describe('PRC-7 the answer that shows a run', () => {
  it('PRC-7 one line of text and the run as structured content', () => {
    const answer = runAnswer(VIEW, PUBLIC);
    expect(text(answer)).toBe(`Process run ${RUN} of release.close is running: step 2 of 2 (rename) waits on change-set ${CS}. Open: ${PAGE}`);
    expect(answer.structuredContent).toEqual({ run_id: RUN, process: 'release.close', status: 'running', steps: [{ id: 'found', status: 'read_done' }, { id: 'rename', status: 'waiting', changeset_id: CS }], pageUrl: PAGE });
    expect(answer.isError).toBeUndefined();
  });

  it('PRC-7 a stopped run names its stop code and the step', () => {
    const answer = runAnswer({ runId: RUN, processId: 'release.close', status: 'stopped', stopCode: 'requirement_failed', steps: [{ id: 'found', status: 'stopped', code: 'issues_still_open' }] }, PUBLIC);
    expect(text(answer)).toBe(`Process run ${RUN} of release.close is stopped (requirement_failed) at step found: issues_still_open. Open: ${PAGE}`);
    expect(answer.structuredContent).toMatchObject({ status: 'stopped', stop_code: 'requirement_failed', steps: [{ id: 'found', status: 'stopped', code: 'issues_still_open' }] });
  });

  it('TRG-2 a run a trigger started names the trigger; a run a caller started has no such key', () => {
    const triggered = runAnswer({ runId: RUN, processId: 'release.close', status: 'running', trigger: 'nightly', steps: [{ id: 'found', status: 'pending' }] }, PUBLIC);
    expect(triggered.structuredContent).toMatchObject({ trigger: 'nightly' });
    const called = runAnswer({ runId: RUN, processId: 'release.close', status: 'running', steps: [{ id: 'found', status: 'pending' }] }, PUBLIC);
    expect(called.structuredContent).not.toHaveProperty('trigger');
  });

  it('PRC-7 a completed run says so', () => {
    expect(text(runAnswer({ ...VIEW, status: 'completed', steps: [{ id: 'found', status: 'read_done' }] }, PUBLIC))).toBe(`Process run ${RUN} of release.close is completed. Open: ${PAGE}`);
  });
});

describe('PRC-14 a waiting step says what it waits for and until when', () => {
  it('PRC-14 a step that waits for a time or a condition carries the kind, the deadline and, for a condition, the seconds between looks; the run says when it last moved', () => {
    const answer = runAnswer(
      {
        runId: RUN,
        processId: 'release.close',
        status: 'running',
        progressedAt: '2026-12-26T10:00:30.000Z',
        steps: [
          { id: 'settle', status: 'completed', wait: 'time' },
          { id: 'green', status: 'waiting', wait: 'condition', until: '2026-12-26T10:20:00.000Z', every: 120 },
        ],
      },
      PUBLIC,
    );
    expect(answer.structuredContent).toEqual({
      run_id: RUN,
      process: 'release.close',
      status: 'running',
      progressed_at: '2026-12-26T10:00:30.000Z',
      steps: [
        { id: 'settle', status: 'completed', wait: 'time' },
        { id: 'green', status: 'waiting', wait: 'condition', until: '2026-12-26T10:20:00.000Z', every_seconds: 120 },
      ],
      pageUrl: PAGE,
    });
    expect(text(answer)).toBe(`Process run ${RUN} of release.close is running: step 2 of 2 (green) waits until 2026-12-26T10:20:00.000Z. Open: ${PAGE}`);
  });
});

describe('PRC-13 list_process_runs', () => {
  const ROW = { id: RUN, processId: 'release.close', title: 'Close a release', status: 'stopped', stopCode: 'read_failed', startedAt: '2026-12-26T10:00:00.000Z', progressedAt: '2026-12-26T10:01:00.000Z', trigger: 'nightly', mine: false } as const;
  const asked: RunListQuery[] = [];
  const tool = listProcessRunsTool(
    {
      list: (query): Promise<RunListPage> => {
        asked.push(query);
        return Promise.resolve(query.status === 'completed' ? { runs: [] } : { runs: [ROW], nextCursor: 'next' });
      },
    },
    PUBLIC,
  );

  it('PRC-13 is a read-only built-in, listed like the other run tools, that takes a status, a limit of 1 to 50 and a cursor', () => {
    expect(tool.name).toBe(LIST_PROCESS_RUNS_TOOL);
    expect(tool.hints.readOnlyHint).toBe(true);
    expect(tool.visibleTo?.({ subject: 'bob-id', groups: [] }, { processes: new Map(), reports: new Map(), processGrants: new Map(), policy: { roles: [], operations: [], roleMapping: [], serviceAccounts: [] } } as unknown as LoadedConfiguration)).toBe(false);
    const cursor = encodeRunCursor({ createdAt: new Date('2026-12-26T10:00:00.000Z'), id: RUN });
    for (const good of [{}, { status: 'running' }, { limit: 1 }, { limit: 50 }, { status: 'stopped', limit: 5, cursor }]) expect(tool.validate(good).ok, JSON.stringify(good)).toBe(true);
    for (const bad of [{ status: 'expired' }, { limit: 0 }, { limit: 51 }, { limit: 2.5 }, { limit: '5' }, { cursor: 'x' }, { cursor: 7 }, { process: 'release.close' }, { extra: 1 }]) expect(tool.validate(bad).ok, JSON.stringify(bad)).toBe(false);
  });

  it('NFR-18 a configuration whose operation, process or report already has the name keeps it: the built-in tool is not offered', () => {
    const base = { processes: new Map([['release.close', { id: 'release.close', title: 'Close', inputSchema: {}, steps: [] }]]), reports: new Map(), processGrants: new Map([['releaser', new Set(['release.close'])]]), policy: { roles: [], operations: [], roleMapping: [{ group: 'release', roles: ['releaser'] }], serviceAccounts: [] } };
    const as = (configuration: unknown): boolean | undefined => tool.visibleTo?.(alice, configuration as LoadedConfiguration);
    expect(as(base)).toBe(true);
    expect(as({ ...base, policy: { ...base.policy, operations: [{ id: 'runs.list', toolName: LIST_PROCESS_RUNS_TOOL }] } })).toBe(false);
    expect(as({ ...base, processes: new Map<string, unknown>([...base.processes, [LIST_PROCESS_RUNS_TOOL, {}]]) })).toBe(false);
    expect(as({ ...base, reports: new Map([[LIST_PROCESS_RUNS_TOOL, {}]]) })).toBe(false);
  });

  it('PRC-13 answers the runs with the address of each page and where the next page starts; 20 runs unless asked otherwise', async () => {
    const answer = plain(await tool.handler({ status: 'stopped' }, context().ctx));
    expect(asked.at(-1)).toEqual({ status: 'stopped', limit: 20 });
    expect(answer.structuredContent).toEqual({
      runs: [{ run_id: RUN, process: 'release.close', title: 'Close a release', status: 'stopped', stop_code: 'read_failed', started_at: '2026-12-26T10:00:00.000Z', progressed_at: '2026-12-26T10:01:00.000Z', trigger: 'nightly', mine: false, pageUrl: PAGE }],
      next_cursor: 'next',
    });
    expect(text(answer)).toBe('1 process run; more follow (next_cursor).');
    expect(answer.isError).toBeUndefined();
  });

  it('PRC-13 no run is an answer, not an error', async () => {
    const answer = plain(await tool.handler({ status: 'completed', limit: 5 }, context().ctx));
    expect(asked.at(-1)).toEqual({ status: 'completed', limit: 5 });
    expect(answer.structuredContent).toEqual({ runs: [] });
    expect(text(answer)).toBe('No process run.');
  });
});

describe('PRC-7 UI-8 a run can be found from a tool answer', () => {
  it('PRC-7 UI-8 a run stopped before any write step still names its page: nothing else links to it', () => {
    const answer = runAnswer({ runId: RUN, processId: 'release.close', status: 'stopped', stopCode: 'requirement_failed', steps: [{ id: 'found', status: 'stopped', code: 'issues_still_open' }] }, PUBLIC);
    expect(answer.structuredContent).toMatchObject({ pageUrl: PAGE });
    expect(text(answer).endsWith(` Open: ${PAGE}`)).toBe(true);
  });

  it('PRC-7 UI-8 a start that could not reach the executor names the page of the run it stopped', () => {
    const answer = startFailedAnswer(RUN, PUBLIC, 'corr-1');
    expect(answer.structuredContent).toEqual({ reason: 'executor_unavailable', run_id: RUN, pageUrl: PAGE, code: 'executor_unavailable' });
    expect(text(answer).endsWith(` Open: ${PAGE} Give the correlation ID corr-1 to the operator.`)).toBe(true);
  });

  it('TRG-2 the run tools say who may see a run: its starter, or for a triggered run a role that lists the process', () => {
    const runs = { view: () => Promise.resolve(undefined), cancel: () => Promise.resolve('not_found' as const) };
    expect(getProcessRunTool(runs, PUBLIC).description).toBe('Show a process run: one you started, or a triggered run of a process one of your roles lists. Its status, each step and the change-set a step waits on.');
    expect(cancelProcessRunTool(runs).description).toBe('Cancel a process run you may see: one you started, or a triggered run of a process one of your roles lists. It stops before its next step; a change-set it already prepared is cancelled separately.');
  });
});

describe('PRC-7 get_process_run', () => {
  const tool = getProcessRunTool({ view: (id) => Promise.resolve(id === RUN ? VIEW : undefined) }, PUBLIC);

  it('PRC-7 is a read-only built-in that takes one run ID', () => {
    expect(tool.name).toBe(GET_PROCESS_RUN_TOOL);
    expect(tool.hints.readOnlyHint).toBe(true);
    expect(tool.validate({ run_id: RUN }).ok).toBe(true);
    expect(tool.validate({}).ok).toBe(false);
    expect(tool.validate({ run_id: RUN, extra: 1 }).ok).toBe(false);
    expect(tool.validate({ run_id: 'x'.repeat(65) }).ok).toBe(false);
  });

  it('MCP-2 the run tools are listed only to callers a role of whom lists a process', () => {
    const configuration = {
      processes: new Map([['release.close', { id: 'release.close', title: 'Close', inputSchema: {}, steps: [] }]]),
      processGrants: new Map([['releaser', new Set(['release.close'])]]),
      policy: { roles: [], operations: [], roleMapping: [{ group: 'release', roles: ['releaser'] }], serviceAccounts: [] },
    } as unknown as LoadedConfiguration;
    expect(tool.visibleTo?.(alice, configuration)).toBe(true);
    expect(tool.visibleTo?.({ subject: 'bob-id', groups: ['support'] }, configuration)).toBe(false);
    expect(cancelProcessRunTool({ cancel: () => Promise.resolve('requested'), view: () => Promise.resolve(undefined) }).visibleTo?.({ subject: 'bob-id', groups: [] }, configuration)).toBe(false);
  });

  it('PRC-7 answers the run and audits its ID', async () => {
    const { ctx, reported } = context();
    const answer = plain(await tool.handler({ run_id: RUN }, ctx));
    expect(answer.structuredContent).toMatchObject({ run_id: RUN, status: 'running' });
    expect(reported).toEqual([{ runId: RUN }]);
  });

  it('SEC-1 PRC-7 get_process_run hides another caller\'s run: the same answer as for an unknown or malformed ID, and nothing audited from the argument', async () => {
    const { ctx, reported } = context();
    const unknown = plain(await tool.handler({ run_id: '99999999-9999-4999-8999-999999999999' }, ctx));
    const malformed = plain(await tool.handler({ run_id: 'not-a-uuid' }, ctx));
    expect(unknown).toEqual({ isError: true, content: [{ type: 'text', text: 'Process run not found. Call it again with other arguments.' }], structuredContent: { reason: 'not_found', code: 'not_found' } });
    expect(malformed).toEqual(unknown);
    expect(reported).toEqual([]);
  });
});

describe('PRC-7 cancel_process_run', () => {
  const tool = (outcome: 'requested' | 'not_running' | 'not_found') => cancelProcessRunTool({ cancel: () => Promise.resolve(outcome), view: (id) => Promise.resolve(id === RUN ? VIEW : undefined) });

  it('PRC-7 changes state, so it is not announced read-only', () => {
    expect(tool('requested').name).toBe(CANCEL_PROCESS_RUN_TOOL);
    expect(tool('requested').hints.readOnlyHint).toBe(false);
  });

  it('PRC-7 a requested cancel says what happens next', async () => {
    const { ctx, reported } = context();
    const answer = plain(await tool('requested').handler({ run_id: RUN }, ctx));
    expect(text(answer)).toBe(`Cancel requested for process run ${RUN}: it stops before its next step. A change-set that is already prepared or waiting for approval stays as it is; cancel it with cancel_changeset.`);
    expect(answer.structuredContent).toEqual({ run_id: RUN, cancel: 'requested' });
    expect(reported).toEqual([{ runId: RUN }]);
  });

  it('PRC-7 cancel on an ended run says so', async () => {
    const { ctx } = context();
    const answer = plain(await tool('not_running').handler({ run_id: RUN }, ctx));
    expect(answer).toEqual({ isError: true, content: [{ type: 'text', text: `Process run ${RUN} has already ended. Call it again with other arguments.` }], structuredContent: { reason: 'not_running', code: 'not_running' } });
  });

  it('SEC-1 PRC-7 a run the caller did not start is not found', async () => {
    const { ctx, reported } = context();
    const answer = plain(await tool('not_found').handler({ run_id: RUN }, ctx));
    expect(answer).toEqual({ isError: true, content: [{ type: 'text', text: 'Process run not found. Call it again with other arguments.' }], structuredContent: { reason: 'not_found', code: 'not_found' } });
    expect(reported).toEqual([]);
  });
});
