// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { CONNECTOR_SDK_VERSION } from '@mandate/connector-sdk';
import { configDocumentSchema, presetOperationSchema } from './schema.js';
import { CONFIG_SCHEMA_VERSION } from './schema-version.js';

const step = (over: Record<string, unknown> = {}) => ({ id: 'open', call: 'gt.search', ...over });
const process = (over: Record<string, unknown> = {}) => ({
  id: 'release.close_milestone',
  title: 'Close a release milestone',
  input_schema: { type: 'object', properties: { milestone: { type: 'string' } } },
  steps: [step()],
  ...over,
});
const parse = (doc: Record<string, unknown>) => configDocumentSchema.safeParse({ version: 1, ...doc });
const operation = (over: Record<string, unknown>) => ({ id: 'x.list', risk: 'read', description: 'List.', upstream: { method: 'GET', path: '/x' }, ...over });

describe('PRC-1 the processes key', () => {
  it('a minimal process parses, with args {}, no requirements and submit manual by default', () => {
    const parsed = parse({ processes: [process()] });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.processes?.[0]?.steps[0]).toEqual({ id: 'open', call: 'gt.search', args: {}, require: [], submit: 'manual' });
  });

  it('a step takes a tree of literals and references, requirements with the four predicates, and submit auto', () => {
    const parsed = parse({
      processes: [
        process({
          description: 'Labels the closed issues.',
          steps: [
            step(),
            step({
              id: 'label',
              call: 'gt.set_labels',
              submit: 'auto',
              args: { ids: { from: 'open', items: 'id' }, labels: ['released', { input: 'milestone' }], deep: { n: 1, on: true, none: null } },
              require: [
                {
                  code: 'issues_still_open',
                  require: [
                    { equals: [{ from: 'open', count: true }, { value: 0 }] },
                    { present: { input: 'milestone' } },
                    { absent: { from: 'open', value: 'owner' } },
                    { in: { input: 'milestone' }, values: ['1.0'] },
                    { equals: [{ from: 'label', targets: 'written' }, { from: 'open', items: 'id' }] },
                  ],
                },
              ],
            }),
          ],
        }),
      ],
    });
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });

  it.each([
    ['21 steps', process({ steps: Array.from({ length: 21 }, (_, i) => step({ id: `s${String(i)}` })) })],
    ['no steps', process({ steps: [] })],
    ['an unknown process key', process({ trigger: 'cron' })],
    ['an unknown step key', process({ steps: [step({ when: 'x' })] })],
    ['submit: sometimes', process({ steps: [step({ submit: 'sometimes' })] })],
    ['a step ID that is not an identifier', process({ steps: [step({ id: 'Has Space' })] })],
    ['no title', process({ title: undefined })],
    ['no input_schema', process({ input_schema: undefined })],
    ['a requirement without predicates', process({ steps: [step({ require: [{ code: 'c', require: [] }] })] })],
    ['a predicate outside the closed set', process({ steps: [step({ require: [{ code: 'c', require: [{ matches: { input: 'm' } }] }] })] })],
    ['a predicate operand that is not a reference', process({ steps: [step({ require: [{ code: 'c', require: [{ present: { arg: 'm' } }] }] })] })],
    ['found, which belongs to manifest checks only', process({ steps: [step({ require: [{ code: 'c', require: [{ found: 'x' }] }] })] })],
  ])('refuses %s', (_name, bad) => {
    expect(parse({ processes: [bad] }).success).toBe(false);
  });

  it('process_runs.expire_after_hours is a whole number of hours from 1 to 8760', () => {
    expect(parse({ process_runs: { expire_after_hours: 48 } }).success).toBe(true);
    expect(parse({ process_runs: {} }).success).toBe(true);
    for (const bad of [0, 8761, 1.5, '48']) expect(parse({ process_runs: { expire_after_hours: bad } }).success, String(bad)).toBe(false);
    expect(parse({ process_runs: { keep_days: 1 } }).success).toBe(false);
  });
});

describe('PRC-3 the role key processes', () => {
  it('a role lists the processes it may start; absent means none', () => {
    const parsed = parse({ roles: [{ id: 'release_manager', grants: [], processes: ['release.close_milestone'] }, { id: 'viewer', grants: [] }] });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.roles?.[0]?.processes).toEqual(['release.close_milestone']);
    expect(parsed.data?.roles?.[1]?.processes).toBeUndefined();
  });

  it('refuses a process ID that is not an identifier', () => {
    expect(parse({ roles: [{ id: 'r', grants: [], processes: ['Not An Id'] }] }).success).toBe(false);
  });
});

describe('PRC-5 the operation key paging', () => {
  it('none, or page arguments with a page size from 1 to 1000 that defaults to 100; in a configuration and in a preset', () => {
    expect(parse({ operations: [operation({ connection: 'c', paging: 'none' })] }).success).toBe(true);
    const paged = presetOperationSchema.safeParse(operation({ paging: { page_arg: 'page', page_size_arg: 'limit' } }));
    expect(paged.success).toBe(true);
    expect(paged.data?.paging).toEqual({ page_arg: 'page', page_size_arg: 'limit', page_size: 100 });
    expect(presetOperationSchema.safeParse(operation({ paging: { page_arg: 'page', page_size_arg: 'limit', page_size: 1000 } })).success).toBe(true);
  });

  it.each([['a zero page size', { page_arg: 'p', page_size_arg: 's', page_size: 0 }], ['a page size over 1000', { page_arg: 'p', page_size_arg: 's', page_size: 1001 }], ['a missing page_size_arg', { page_arg: 'p' }], ['an unknown key', { page_arg: 'p', page_size_arg: 's', cursor_arg: 'c' }], ['another word', 'cursor']])('refuses %s', (_name, paging) => {
    expect(presetOperationSchema.safeParse(operation({ paging })).success).toBe(false);
  });

  it('PRC-5 paging by cursor: a cursor argument with the page size of the page form, in a configuration and in a preset', () => {
    expect(parse({ operations: [operation({ connection: 'c', paging: { cursor_arg: 'after', page_size_arg: 'limit', page_size: 50 } })] }).success).toBe(true);
    const paged = presetOperationSchema.safeParse(operation({ paging: { cursor_arg: 'after', page_size_arg: 'limit' } }));
    expect(paged.data?.paging).toEqual({ cursor_arg: 'after', page_size_arg: 'limit', page_size: 100 });
  });

  it.each([
    ['both page_arg and cursor_arg', { page_arg: 'p', cursor_arg: 'c', page_size_arg: 's' }],
    ['a cursor without page_size_arg', { cursor_arg: 'c' }],
    ['an empty cursor_arg', { cursor_arg: '', page_size_arg: 's' }],
    ['a page size over 1000', { cursor_arg: 'c', page_size_arg: 's', page_size: 1001 }],
  ])('PRC-5 paging by cursor refuses %s', (_name, paging) => {
    expect(presetOperationSchema.safeParse(operation({ paging })).success).toBe(false);
  });

  it('PRC-5 paging by cursor: response.next_cursor is a path of an HTTP mapping; a code operation returns its cursor and has no such key', () => {
    const http = { method: 'GET', path: '/x', response: { items: 'data', next_cursor: 'meta.next' } };
    expect(presetOperationSchema.safeParse(operation({ upstream: http })).success).toBe(true);
    expect(presetOperationSchema.safeParse(operation({ upstream: { ...http, response: { next_cursor: '' } } })).success).toBe(false);
    expect(presetOperationSchema.safeParse(operation({ upstream: { code: 'search', response: { max_items: 50 } } })).success).toBe(true);
    expect(presetOperationSchema.safeParse(operation({ upstream: { code: 'search', response: { next_cursor: 'meta.next' } } })).success).toBe(false);
  });
});

describe('NFR-18 versions of the additive keys', () => {
  it('the configuration schema is 1.7.0 and the connector SDK 1.6.0 (paging by cursor, PRC-5)', () => {
    expect(CONFIG_SCHEMA_VERSION).toBe('1.7.0');
    expect(CONNECTOR_SDK_VERSION).toBe('1.6.0');
  });
});

describe('PRC-11 PRC-12 wait steps', () => {
  const steps = (parsed: ReturnType<typeof parse>) => parsed.data?.processes?.[0]?.steps;

  it('PRC-11 a wait step takes a number of seconds and nothing else', () => {
    const parsed = parse({ processes: [process({ steps: [{ id: 'settle', wait: { seconds: 600 } }] })] });
    expect(parsed.success).toBe(true);
    expect(steps(parsed)).toEqual([{ id: 'settle', wait: { seconds: 600 } }]);
  });

  it.each([0, 2_592_001, 1.5, '600'])('PRC-11 refuses a wait of %s seconds', (seconds) => {
    expect(parse({ processes: [process({ steps: [{ id: 'settle', wait: { seconds } }] })] }).success).toBe(false);
  });

  it('PRC-12 a wait_until step takes a call, a condition over the record it reads, an interval and a timeout', () => {
    const wait = { call: 'ci.builds.get', args: { ref: { input: 'tag' } }, require: [{ equals: [{ record: 'status' }, { value: 'success' }] }], timeout_seconds: 7200 };
    const parsed = parse({ processes: [process({ steps: [{ id: 'green', wait_until: wait }] })] });
    expect(parsed.success).toBe(true);
    expect(steps(parsed)).toEqual([{ id: 'green', wait_until: { ...wait, every_seconds: 300 } }]);
  });

  it.each([
    ['no condition', { call: 'ci.get', require: [], timeout_seconds: 600 }],
    ['no timeout', { call: 'ci.get', require: [{ present: { record: 'status' } }] }],
    ['an interval under a minute', { call: 'ci.get', require: [{ present: { record: 'status' } }], every_seconds: 59, timeout_seconds: 600 }],
    ['a timeout over thirty days', { call: 'ci.get', require: [{ present: { record: 'status' } }], timeout_seconds: 2_592_001 }],
    ['an unknown key', { call: 'ci.get', require: [{ present: { record: 'status' } }], timeout_seconds: 600, submit: 'auto' }],
  ])('PRC-12 refuses a wait_until with %s', (_name, wait) => {
    expect(parse({ processes: [process({ steps: [{ id: 'green', wait_until: wait }] })] }).success).toBe(false);
  });

  it.each([
    ['call and wait', { id: 'a', call: 'gt.search', wait: { seconds: 60 } }],
    ['wait and wait_until', { id: 'a', wait: { seconds: 60 }, wait_until: { call: 'ci.get', require: [{ present: { record: 'status' } }], timeout_seconds: 600 } }],
    ['none of them', { id: 'a' }],
    ['a wait with arguments', { id: 'a', wait: { seconds: 60 }, args: {} }],
  ])('PRC-11 PRC-12 refuses a step with %s', (_name, bad) => {
    expect(parse({ processes: [process({ steps: [bad] })] }).success).toBe(false);
  });
});

describe('TRG-1 the triggers of a process', () => {
  const trigger = (over: Record<string, unknown> = {}) => ({ id: 'nightly', schedule: { cron: '0 2 * * *' }, as: 'release-bot', ...over });

  it('TRG-1 a schedule trigger parses with UTC and an empty input by default', () => {
    const parsed = parse({ processes: [process({ triggers: [trigger()] })] });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.processes?.[0]?.triggers).toEqual([{ id: 'nightly', schedule: { cron: '0 2 * * *', timezone: 'UTC' }, as: 'release-bot', input: {} }]);
  });

  it.each([
    ['no schedule', { schedule: undefined }],
    ['no service account', { as: undefined }],
    ['an event trigger, which this version does not have', { schedule: undefined, event: { verify: 'hmac_sha256' } }],
    ['an input that is not literals', { input: { milestone: { nested: true } } }],
    ['an unknown key', { catch_up: true }],
  ])('TRG-1 refuses a trigger with %s', (_name, over) => {
    expect(parse({ processes: [process({ triggers: [trigger(over)] })] }).success).toBe(false);
  });

  it('TRG-1 a process takes at most ten triggers', () => {
    const many = Array.from({ length: 11 }, (_, i) => trigger({ id: `t${String(i)}` }));
    expect(parse({ processes: [process({ triggers: many })] }).success).toBe(false);
  });
});
