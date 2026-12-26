// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { ApplicationFailure } from '@temporalio/common';
import { describe, expect, it } from 'vitest';
import type { ChangeSetStatus } from '@mandate/core';
import { InMemoryAuditLog, InMemoryChangeSetRepository, InMemoryProcessRunRepository, InMemoryRateCounter } from '@mandate/testing';
import { createProcessActivities, withRunNotification, type ProcessActivityDeps } from './process.js';

describe('PRC-7 the advanceStep activity', () => {
  it('PRC-7 an unknown run fails the activity for good: a non-retryable failure, so the workflow fails instead of retrying for ever', async () => {
    const audit = new InMemoryAuditLog();
    const runs = new InMemoryProcessRunRepository(audit);
    const deps = {
      runs,
      repository: new InMemoryChangeSetRepository(audit, undefined, { runs }),
      audit,
      rateCounter: new InMemoryRateCounter(),
      // Nothing else is reached before the run is looked up.
    } as unknown as ProcessActivityDeps;
    const failure: unknown = await createProcessActivities(deps)
      .advanceStep('99999999-9999-4999-8999-999999999999', 0, '22222222-2222-4222-8222-222222222222')
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect(failure).toMatchObject({ message: 'process_run_not_found', nonRetryable: true });
  });
});

describe('PRC-7 the change-set activities that tell a run', () => {
  const base = () => {
    const calls: string[] = [];
    return {
      calls,
      activities: {
        inspect: (id: string) => {
          calls.push(`inspect ${id}`);
          const status: ChangeSetStatus = id === 'ended' ? 'rejected' : 'pending_approval';
          return Promise.resolve({ status });
        },
        prepare: (id: string) => (calls.push(`prepare ${id}`), Promise.resolve({ status: 'prepared' as const })),
        expire: (id: string) => (calls.push(`expire ${id}`), Promise.resolve()),
        other: (id: string) => (calls.push(`other ${id}`), Promise.resolve(7)),
      },
    };
  };

  it('PRC-7 after a preparation or an expiry the run is told; every other activity is untouched', async () => {
    const { calls, activities } = base();
    const wrapped = withRunNotification(activities, (id: string) => (calls.push(`notify ${id}`), Promise.resolve()), () => undefined);
    expect(await wrapped.prepare('a')).toEqual({ status: 'prepared' });
    await wrapped.expire('b');
    expect(await wrapped.other('c')).toBe(7);
    expect(calls).toEqual(['prepare a', 'notify a', 'expire b', 'notify b', 'other c']);
  });

  it('PRC-7 a look at a change-set that ended without executing tells the run: a rejection and a cancel only wake its workflow', async () => {
    const { calls, activities } = base();
    const wrapped = withRunNotification(activities, (id: string) => (calls.push(`notify ${id}`), Promise.resolve()), () => undefined);
    expect(await wrapped.inspect('waiting')).toEqual({ status: 'pending_approval' });
    expect(await wrapped.inspect('ended')).toEqual({ status: 'rejected' });
    expect(calls).toEqual(['inspect waiting', 'inspect ended', 'notify ended']);
  });

  it('PRC-7 a notification that fails does not fail the activity: the run looks by itself later', async () => {
    const { activities } = base();
    const errors: unknown[] = [];
    const wrapped = withRunNotification(activities, () => Promise.reject(new Error('temporal unreachable')), (e: unknown) => errors.push(e));
    expect(await wrapped.prepare('a')).toEqual({ status: 'prepared' });
    expect(errors).toHaveLength(1);
  });

  it('PRC-7 an activity that fails tells nobody', async () => {
    const calls: string[] = [];
    const failing: Parameters<typeof withRunNotification>[0] = { inspect: () => Promise.resolve({ status: 'preparing' }), prepare: () => Promise.reject(new Error('config_not_current')), expire: () => Promise.resolve() };
    const wrapped = withRunNotification(failing, (id: string) => (calls.push(id), Promise.resolve()), () => undefined);
    await expect(wrapped.prepare('a')).rejects.toThrow('config_not_current');
    expect(calls).toEqual([]);
  });
});
