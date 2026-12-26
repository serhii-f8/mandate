// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError, type Client } from '@temporalio/client';
import { TemporalProcessLinks } from './process-links.js';

const RUN = '11111111-1111-4111-8111-111111111111';

function setup(failWith?: Error) {
  const starts: { type: string; options: Record<string, unknown> }[] = [];
  const signals: { workflowId: string; signal: string; args: unknown[] }[] = [];
  const client = {
    workflow: {
      start: (type: string, options: Record<string, unknown>) => {
        starts.push({ type, options });
        return failWith === undefined ? Promise.resolve({}) : Promise.reject(failWith);
      },
      getHandle: (workflowId: string) => ({
        signal: (signal: string, ...args: unknown[]) => {
          signals.push({ workflowId, signal, args });
          return failWith === undefined ? Promise.resolve() : Promise.reject(failWith);
        },
      }),
    },
  } as unknown as Client;
  return { links: new TemporalProcessLinks({ client, taskQueue: 'q' }), starts, signals };
}

describe('PRC-7 the links between a process run and Temporal', () => {
  it('PRC-7 EXE-1 a run starts one workflow whose ID is the run ID and whose input is the ID only', async () => {
    const { links, starts } = setup();
    await links.startProcess(RUN);
    expect(starts).toEqual([{ type: 'processWorkflow', options: { workflowId: RUN, taskQueue: 'q', args: [{ runId: RUN }], workflowIdReusePolicy: 'REJECT_DUPLICATE', workflowIdConflictPolicy: 'FAIL' } }]);
  });

  it('PRC-7 a second start of a run is an error, not a second workflow', async () => {
    const { links } = setup(new WorkflowExecutionAlreadyStartedError('started', RUN, 'processWorkflow'));
    await expect(links.startProcess(RUN)).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
  });

  it('PRC-7 the signal to a run carries no data', async () => {
    const { links, signals } = setup();
    await links.signalRun(RUN);
    expect(signals).toEqual([{ workflowId: RUN, signal: 'stepChanged', args: [] }]);
  });

  it('PRC-7 a run whose workflow is gone is not an error; any other failure is', async () => {
    await expect(setup(new WorkflowNotFoundError('gone', RUN, undefined)).links.signalRun(RUN)).resolves.toBeUndefined();
    await expect(setup(new Error('unreachable')).links.signalRun(RUN)).rejects.toThrow('unreachable');
  });

  it('PRC-6 making sure of a change-set workflow starts it, and one that was started already is not an error; any other failure is', async () => {
    const fresh = setup();
    await fresh.links.ensureChangesetStarted(RUN);
    expect(fresh.starts[0]).toMatchObject({ type: 'changesetWorkflow', options: { workflowId: RUN, args: [{ changesetId: RUN }] } });
    await expect(setup(new WorkflowExecutionAlreadyStartedError('started', RUN, 'changesetWorkflow')).links.ensureChangesetStarted(RUN)).resolves.toBeUndefined();
    await expect(setup(new Error('unreachable')).links.ensureChangesetStarted(RUN)).rejects.toThrow('unreachable');
  });
});
