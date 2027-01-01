// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Contract tests of the Jira Cloud issues preset (NFR-17, CONN-1, CONN-8). The preset is loaded the
 * way the api loads it: `@mandate/config` with the OpenAPI adapter's resolver over the vendored spec
 * and the built code module (`mandate.code`, dist/index.js). The recordings, which were written from
 * Atlassian's OpenAPI document and not recorded, are replayed on a fake upstream and the loaded
 * bindings run through the real adapter. The loaded operations and one record per read go through
 * the tracker profile's suite (PSET-14, ADR 0087).
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpenApiAdapter } from '@mandate/adapters';
import { loadConfigurationSources, type LoadedConfiguration, type OperationBinding } from '@mandate/config';
import type { ConnectionSettings, CredentialSource, ReadOutcome } from '@mandate/connector-sdk';
import {
  contractRead,
  presetConnectionYaml,
  profileOperationsOf,
  recordingsFreeOf,
  replayRecordings,
  startFakeUpstream,
  trackerProfileContract,
  trackerProfileFindings,
  type FakeUpstream,
  type RecordedExchange,
} from '@mandate/testing';
import { PRESET_DIR } from '../src/index.js';
import { recording } from './replay.js';

interface ReadCase {
  readonly name: string;
  readonly operation: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly exchanges: readonly RecordedExchange['request'][];
  readonly expect: {
    readonly ids: readonly string[];
    /** The cursor the read answers; left out when it must answer none. */
    readonly next_cursor?: string;
    readonly titles?: readonly string[];
    readonly labels?: Readonly<Record<string, readonly string[]>>;
    readonly next_states?: Readonly<Record<string, readonly string[]>>;
    /** The `open` of every record. */
    readonly open?: boolean;
    /** The `milestone` of every record. */
    readonly milestone?: string;
  };
}

const RECORDINGS = join(PRESET_DIR, 'test', 'recordings');
const API = '/rest/api/3';
const USER_NAME = 'contract-user';
const FAKE_TOKEN = 'contract-test-only-token';
const NOWHERE = 'http://jira.example.test';
const SCOPE = 'WEB';
const CODE = {
  'issues.search': ['search_issues', 'read', 'read'],
  'issues.get_many': ['get_issues', 'read', 'read'],
  'issues.update_fields': ['update_fields', 'write', 'write'],
  'issues.set_labels': ['set_labels', 'write', 'write'],
  'issues.comment': ['comment', 'call', 'write_opaque'],
  'issues.milestones': ['list_milestones', 'read', 'read'],
  'issues.close_milestone': ['close_milestones', 'write', 'write'],
} as const;
const OPERATIONS = Object.keys(CODE).sort();
const WRITES = ['issues.update_fields', 'issues.set_labels', 'issues.close_milestone'];

const readCases = JSON.parse(await readFile(join(PRESET_DIR, 'test', 'cases.json'), 'utf8')) as ReadCase[];

/** The preset bound to connection `jira` (CONN-8); `extra` is appended to the configuration. */
async function loadPreset(baseUrl: string, extra?: string): Promise<LoadedConfiguration> {
  const yaml = presetConnectionYaml({ presetId: 'jira-issues', package: '@mandate/jira-issues', version: '^1.0.0', connectionId: 'jira', baseUrl, credentialRef: 'jira-token', ...(extra === undefined ? {} : { extra }) });
  const result = await loadConfigurationSources([{ file: 'config.yaml', text: yaml }], { resolver: createOpenApiAdapter().resolver, presetDirs: [resolve(PRESET_DIR, '..')] });
  if (!result.ok) throw new Error(`preset did not load: ${JSON.stringify(result.issues)}`);
  return result.configuration;
}

function codeBindingOf(config: LoadedConfiguration, operation: string): Extract<OperationBinding, { kind: 'code' }> {
  const binding = config.bindings.get(operation);
  if (binding?.kind !== 'code') throw new Error(`${operation} is not a code binding`);
  return binding;
}

function settingsOf(config: LoadedConfiguration): ConnectionSettings {
  const settings = config.connectionSettings.get('jira');
  if (settings === undefined) throw new Error('no settings for connection jira');
  return settings;
}

const credential: CredentialSource = { ref: 'jira-token', scheme: 'basic', open: () => Promise.resolve({ username: USER_NAME, password: FAKE_TOKEN }) };

/** Runs a read through the loaded code read. */
function readOutcome(config: LoadedConfiguration, operation: string, args: Readonly<Record<string, unknown>>): Promise<ReadOutcome> {
  return contractRead({ adapter: createOpenApiAdapter(), connection: settingsOf(config), binding: codeBindingOf(config, operation), codeOperation: config.codeOperations.get(operation), args, credential });
}

function caseNamed(name: string): ReadCase {
  const found = readCases.find((c) => c.name === name);
  if (found === undefined) throw new Error(`no read case ${name}`);
  return found;
}

describe('NFR-17 CONN-8 Jira preset contract', () => {
  let config: LoadedConfiguration;
  const accepts = (operation: string, args: Record<string, unknown>): boolean | undefined => config.validators.get(operation)?.({ scope: SCOPE, ...args }).ok;

  beforeAll(async () => {
    config = await loadPreset(NOWHERE);
  });

  it('CONN-8 loads 1.0.0 from package.json mandate with SDK ^1.6.0 and registers seven code operations with their risks', async () => {
    const pkg = JSON.parse(await readFile(join(PRESET_DIR, 'package.json'), 'utf8')) as { version: string; mandate: Record<string, string> };
    expect(pkg.mandate).toEqual({ preset: 'preset.yaml', sdk: '^1.6.0', code: 'dist/index.js' });
    expect(config.loadedPresets.get('jira-issues')).toMatchObject({ package: '@mandate/jira-issues', version: '1.0.0', adapter: 'openapi' });
    expect(pkg.version).toBe('1.0.0');
    expect(config.policy.operations.map((o) => o.id).sort()).toEqual(OPERATIONS);
    for (const [id, [name, kind, risk]] of Object.entries(CODE)) {
      expect(config.bindings.get(id), id).toMatchObject({ kind: 'code', name });
      expect(config.codeOperations.get(id)?.kind, id).toBe(kind);
      expect(config.policy.operations.find((o) => o.id === id)?.risk, id).toBe(risk);
    }
    expect(settingsOf(config).auth).toEqual({ scheme: 'basic' });
    expect(config.connectionTests.has('jira')).toBe(false);
  });

  it('CONN-8 site_url is a parameter of the connection, empty by default', async () => {
    expect(settingsOf(config).presetParams).toEqual({ site_url: '' });
    const set = await loadPreset(NOWHERE, '    preset_params: { site_url: https://jira.example.test }');
    expect(settingsOf(set).presetParams).toEqual({ site_url: 'https://jira.example.test' });
  });

  it('PRC-5 the two lists page by cursor, in pages one answer can hold', () => {
    const paging = { cursorArg: 'cursor', pageSizeArg: 'page_size', pageSize: 100 };
    for (const id of ['issues.search', 'issues.milestones']) {
      expect(config.paging.get(id), id).toEqual(paging);
      expect(codeBindingOf(config, id).response.maxItems, id).toBe(100);
    }
    expect(config.paging.get('issues.get_many')).toBe('none');
  });

  it('CONN-7 the README connection test loads: a code read with scope and fields', async () => {
    const line = 'test: { operation: issues.search, args: { scope: WEB, fields: [id], page_size: 1 } }';
    const withTest = await loadPreset(NOWHERE, `    ${line}`);
    expect(withTest.connectionTests.get('jira')).toEqual({ operation: 'issues.search', args: { scope: SCOPE, fields: ['id'], page_size: 1 } });
    expect(await readFile(join(PRESET_DIR, 'README.md'), 'utf8')).toContain(line);
  });

  it('PSET-4 scope is a project key on every operation and required', () => {
    const valid: Record<string, Record<string, unknown>> = {
      'issues.search': { fields: ['id'] },
      'issues.get_many': { ids: ['WEB-1'], fields: ['id'] },
      'issues.milestones': { fields: ['id'] },
      'issues.update_fields': { ids: ['WEB-1'], changes: { title: 'x' } },
      'issues.set_labels': { ids: ['WEB-1'], changes: { labels: [] } },
      'issues.comment': { id: 'WEB-1', body: 'x' },
      'issues.close_milestone': { ids: ['1'], changes: { open: false } },
    };
    for (const id of OPERATIONS) {
      expect(accepts(id, { ...valid[id] }), id).toBe(true);
      expect(config.validators.get(id)?.({ ...valid[id] }).ok, `${id} without scope`).toBe(false);
      for (const scope of ['web', 'W', '1WEB', 'WEB-1', 'WEB/..', 'WEB" OR project = "OPS', '10000', '']) expect(accepts(id, { ...valid[id], scope }), `${id} ${scope}`).toBe(false);
      for (const key of ['anyOf', 'oneOf', 'allOf', 'not']) expect(config.policy.operations.find((o) => o.id === id)?.inputSchema).not.toHaveProperty(key);
    }
  });

  it('PSET-4 the schemas take the profile arguments and refuse what Jira or the code could not take', () => {
    const fields = ['id'];
    const all = ['id', 'title', 'state', 'open', 'labels', 'milestone', 'assignees', 'updated_at', 'url', 'scope'];
    expect(accepts('issues.search', { fields: all, q: 'a "b"', labels: ['bug,x'], milestone: '1.0 "late"', open: true, state: 'In Progress', cursor: 'CAEaAggD==', page_size: 100 })).toBe(true);
    for (const bad of [{ page: 2 }, { cursor: 2 }, { cursor: '' }, { cursor: 'a b' }, { cursor: 'x'.repeat(2049) }, { page_size: 101 }, { labels: ['a b'] }, { q: '' }, { q: 'a\nb' }, { milestone: 'a\u0007' }, { fields: ['body'] }, { fields: ['key'] }, { ids: ['WEB-1'] }]) {
      expect(accepts('issues.search', { fields, ...bad }), JSON.stringify(bad).slice(0, 60)).toBe(false);
    }
    expect(accepts('issues.get_many', { ids: ['WEB-1'], fields: [...all, 'body', 'next_states'] })).toBe(true);
    for (const ids of [[1], ['1'], ['web-1'], ['WEB-01'], ['WEB-1/x'], [], Array.from({ length: 51 }, (_, i) => `WEB-${String(i + 1)}`)]) expect(accepts('issues.get_many', { ids, fields })).toBe(false);
    expect(accepts('issues.milestones', { fields: ['id', 'title', 'state', 'open', 'due_on', 'scope'], state: 'archived', open: false, ids: ['10100'], cursor: '3', page_size: 100 })).toBe(true);
    for (const bad of [{ ids: ['1.0'] }, { page: 1 }, { cursor: '0' }, { state: 'open' }, { fields: ['name'] }]) expect(accepts('issues.milestones', { fields, ...bad }), JSON.stringify(bad)).toBe(false);

    const ids = ['WEB-4'];
    for (const changes of [{ title: 'x' }, { state: 'Done' }, { milestone: '1.1' }, { milestone: null }]) expect(accepts('issues.update_fields', { ids, changes }), JSON.stringify(changes)).toBe(true);
    // `open` alone is no change: it does not say which status is meant.
    for (const changes of [{}, { open: false }, { body: 'x' }, { state: '' }, { state: null }, { milestone: 2 }, { title: '' }, { title: ' x' }, { title: 'x ' }, { title: 'a\nb' }]) expect(accepts('issues.update_fields', { ids, changes }), JSON.stringify(changes)).toBe(false);
    for (const changes of [{}, { labels: ['a b'] }, { labels: ['a', 'a'] }, { labels: [], title: 'x' }]) expect(accepts('issues.set_labels', { ids, changes }), JSON.stringify(changes)).toBe(false);
    for (const bad of [{ id: 4, body: 'x' }, { id: '4', body: 'x' }, { id: 'WEB-4', body: '' }, { id: 'WEB-4', body: 'x'.repeat(32_768) }]) expect(accepts('issues.comment', bad), JSON.stringify(bad).slice(0, 60)).toBe(false);
    const twenty = Array.from({ length: 20 }, (_, i) => String(i + 1));
    expect(accepts('issues.close_milestone', { ids: twenty, changes: { open: false } })).toBe(true);
    expect(accepts('issues.close_milestone', { ids: [...twenty, '21'], changes: { open: false } })).toBe(false);
    for (const changes of [{ open: true }, {}, { open: false, state: 'released' }]) expect(accepts('issues.close_milestone', { ids: ['1'], changes }), JSON.stringify(changes)).toBe(false);
  });

  it('OPS-2 OPS-3 PSET-6 the three manifests read before by ids, check the scope and roll back to the values read', () => {
    const common = { idField: 'id', idsArg: 'ids', valuesArg: 'changes', scopeArgs: { scope: 'scope' }, write: { carryFields: ['scope'] }, rollback: { strategy: 'replay_previous_state' } };
    const before = (operation: string): unknown => ({ operation, idsArg: 'ids', args: { scope: { arg: 'scope' } } });
    const manifestOf = (id: string): unknown => config.policy.operations.find((o) => o.id === id)?.manifest;
    const issues = { ...common, batchSize: 50, maxTargets: 500, readBefore: before('issues.get_many') };
    expect(manifestOf('issues.update_fields')).toMatchObject({ ...issues, fields: ['title', 'state', 'milestone'] });
    expect(manifestOf('issues.set_labels')).toMatchObject({ ...issues, fields: ['labels'] });
    expect(manifestOf('issues.close_milestone')).toMatchObject({ ...common, batchSize: 20, maxTargets: 20, fields: ['open'], readBefore: before('issues.milestones') });
    for (const id of WRITES) expect(manifestOf(id), id).not.toHaveProperty('selector');
    expect(manifestOf('issues.comment')).toBeUndefined();
  });

  it('POL-2 a grant scope on scope is accepted for all seven operations', async () => {
    const grants = OPERATIONS.map((op) => `      - { operation: ${op}, scope: { scope: [WEB] } }`).join('\n');
    const scoped = await loadPreset(NOWHERE, `roles:\n  - id: triager\n    grants:\n${grants}\n    approval: { steps: [{ role: triager }] }`);
    expect(scoped.policy.operations.map((o) => o.id).sort()).toEqual(OPERATIONS);
  });

  it('NFR-17 PSET-7 no recording or spec file holds a credential, an address of the machine or a real host', async () => {
    const forbidden = ['"authorization"', 'bearer ', USER_NAME, FAKE_TOKEN, '127.0.0.1', 'localhost', 'atlassian.net', 'atlassian.com', 'atl-paas', '@'];
    await recordingsFreeOf(RECORDINGS, forbidden);
    await recordingsFreeOf(join(PRESET_DIR, 'spec'), forbidden);
  });

  describe('NFR-17 replay through the loaded preset (fake upstream)', () => {
    let reads: FakeUpstream;
    let writes: FakeUpstream;
    let readConfig: LoadedConfiguration;
    let writeConfig: LoadedConfiguration;
    let readReplay: Awaited<ReturnType<typeof replayRecordings>>;
    /** The exchanges the write upstream still expects, in order, and what it was sent. */
    let queue: RecordedExchange[] = [];
    let sent: { method: string; path: string; body: unknown }[] = [];

    beforeAll(async () => {
      reads = await startFakeUpstream();
      writes = await startFakeUpstream();
      readConfig = await loadPreset(reads.url);
      writeConfig = await loadPreset(writes.url);
      readReplay = await replayRecordings(reads, RECORDINGS);
      for (const method of ['GET', 'PUT', 'POST']) {
        writes.routeMatch(method, /.*/, (req) => {
          const body: unknown = req.body === '' ? undefined : JSON.parse(req.body);
          sent.push({ method: req.method, path: req.path, body });
          const next = queue.shift();
          const same = next?.request.method === req.method && next.request.path === req.path && isDeepStrictEqual(Object.fromEntries(req.query), next.request.query ?? {}) && isDeepStrictEqual(body, next.request.body);
          return same ? { status: next.response.status, body: next.response.body } : { status: 418, body: { error: 'not the recorded request' } };
        });
      }
    });
    afterAll(async () => {
      expect(readReplay.unexpected).toEqual([]);
      const basic = `Basic ${Buffer.from(`${USER_NAME}:${FAKE_TOKEN}`).toString('base64')}`;
      for (const r of [...reads.requests, ...writes.requests]) expect(r.headers.authorization).toBe(basic);
      await reads.close();
      await writes.close();
    });

    async function read(c: ReadCase): Promise<{ items: readonly Record<string, unknown>[]; nextCursor: string | undefined }> {
      const outcome = await readOutcome(readConfig, c.operation, c.args);
      if (!outcome.ok) throw new Error(`${c.name}: ${outcome.code} ${outcome.message}`);
      return { items: outcome.items ?? [], nextCursor: outcome.nextCursor };
    }

    /** Runs a code write of the loaded preset against one write recording, which must be asked for in its order. */
    async function write(operation: string, name: string | undefined, record: Record<string, unknown>, args: Record<string, unknown>, direction: 'forward' | 'rollback' = 'forward'): Promise<{ outcomes: unknown; sent: string[] }> {
      queue = name === undefined ? [] : await recording(`write/${name}`);
      sent = [];
      expect(writeConfig.validators.get(operation)?.(args).ok).toBe(true);
      const code = writeConfig.codeOperations.get(operation);
      if (code?.kind !== 'write') throw new Error(`${operation} is not a code write`);
      const done = await createOpenApiAdapter().codeWrite({ connection: settingsOf(writeConfig), name: codeBindingOf(writeConfig, operation).name, operation: code, records: [record], args, direction, credential });
      expect(queue, 'every recorded exchange was asked for').toEqual([]);
      return { outcomes: done.ok ? done.outcomes : done, sent: sent.map((r) => `${r.method} ${r.path}`) };
    }

    it.each(readCases)('NFR-17 PRC-5 $operation replays $name', async (c) => {
      expect(readConfig.validators.get(c.operation)?.(c.args).ok).toBe(true);
      const from = reads.requests.length;
      const { items, nextCursor } = await read(c);
      expect(reads.requests.slice(from).map((r) => [r.method, r.path, Object.fromEntries(r.query)])).toEqual(c.exchanges.map((e) => [e.method, e.path, e.query ?? {}]));
      expect(items.map((i) => i.id)).toEqual(c.expect.ids);
      expect(nextCursor).toBe(c.expect.next_cursor);
      // Projection keeps exactly the requested fields (POL-3).
      for (const item of items) expect(Object.keys(item).sort()).toEqual([...(c.args.fields as string[])].sort());
      for (const [id, labels] of Object.entries(c.expect.labels ?? {})) expect(items.find((i) => i.id === id)?.labels).toEqual(labels);
      for (const [id, states] of Object.entries(c.expect.next_states ?? {})) expect(items.find((i) => i.id === id)?.next_states).toEqual(states);
      if (c.expect.titles !== undefined) expect(items.map((i) => i.title)).toEqual(c.expect.titles);
      for (const item of items) {
        if (c.expect.open !== undefined) expect(item.open).toBe(c.expect.open);
        if (c.expect.milestone !== undefined) expect(item.milestone).toBe(c.expect.milestone);
      }
    });

    it('PRC-5 a walk from cursor to cursor answers every issue once and ends where Jira says it ends', async () => {
      const first = caseNamed('walk-web-page-1');
      const ids: unknown[] = [];
      const cursors: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await read({ ...first, args: { ...first.args, ...(cursor === undefined ? {} : { cursor }) } });
        ids.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
        if (cursor !== undefined) cursors.push(cursor);
      } while (cursor !== undefined && cursors.length < 10);
      expect(ids).toEqual(['WEB-6', 'WEB-5', 'WEB-4', 'WEB-3', 'WEB-2', 'WEB-1']);
      expect(cursors).toEqual(['page-token-2', 'page-token-3']);
    });

    it('CONN-8 url is the browse address under site_url when it is set, and absent when it is not', async () => {
      const c = caseNamed('get-many-web-from-search');
      const args = { ...c.args, fields: ['id', 'url'] };
      const without = await readOutcome(readConfig, c.operation, args);
      expect(without).toMatchObject({ ok: true, items: [{ id: 'WEB-6' }, { id: 'WEB-5' }] });
      expect(JSON.stringify(without)).not.toContain('url');
      const site = await loadPreset(reads.url, '    preset_params: { site_url: https://jira.example.test/ }');
      expect(await readOutcome(site, c.operation, args)).toMatchObject({ ok: true, items: [{ id: 'WEB-6', url: 'https://jira.example.test/browse/WEB-6' }, { id: 'WEB-5', url: 'https://jira.example.test/browse/WEB-5' }] });
    });

    it('PSET-14 the loaded operations and a recorded record of each read pass the tracker profile', async () => {
      const recordOf = async (name: string): Promise<Record<string, unknown>> => {
        const [first] = (await read(caseNamed(name))).items;
        if (first === undefined) throw new Error(`${name} answered no record`);
        return first;
      };
      const input = {
        operations: profileOperationsOf(readConfig, 'jira'),
        records: {
          'issues.search': await recordOf('search-web-all-fields'),
          'issues.get_many': await recordOf('get-many-web'),
          'issues.milestones': await recordOf('milestones-web'),
        },
      };
      expect(input.operations.map((o) => o.id).sort()).toEqual(OPERATIONS);
      expect(trackerProfileFindings(input)).toEqual([]);
      trackerProfileContract(input);
    });

    const ISSUE = `${API}/issue/WEB-4`;
    const updateArgs = (changes: Record<string, unknown>): Record<string, unknown> => ({ scope: SCOPE, ids: ['WEB-4'], changes });
    const update = (name: string, values: Record<string, unknown>, direction: 'forward' | 'rollback' = 'forward'): ReturnType<typeof write> =>
      write('issues.update_fields', name, { id: 'WEB-4', scope: SCOPE, ...values }, updateArgs(direction === 'forward' ? values : { state: 'In Progress' }), direction);

    it('OPS-6 issues.update_fields sends title and version in one PUT; an unknown version sends none', async () => {
      const done = await update('update-title-milestone-4', { title: 'Website issue 4 (changed)', milestone: '1.1' });
      expect(done).toEqual({ outcomes: ['ok'], sent: [`GET ${ISSUE}`, `GET ${API}/project/WEB/versions`, `PUT ${ISSUE}`] });
      expect(await update('update-unknown-milestone', { milestone: 'no-such-version' })).toEqual({ outcomes: ['failed'], sent: [`GET ${ISSUE}`, `GET ${API}/project/WEB/versions`] });
    });

    it('OPS-6 issues.update_fields with state performs the one transition to it; none or two send nothing', async () => {
      const reads2 = [`GET ${ISSUE}`, `GET ${ISSUE}/transitions`];
      expect(await update('update-state-4', { state: 'In Progress' })).toEqual({ outcomes: ['ok'], sent: [...reads2, `POST ${ISSUE}/transitions`] });
      expect(await update('update-state-4-no-transition', { state: 'In Review' })).toEqual({ outcomes: ['failed'], sent: reads2 });
      expect(await update('update-state-4-two-transitions', { state: 'Done' })).toEqual({ outcomes: ['failed'], sent: reads2 });
    });

    it('EXE-8 a rollback of a state takes the one transition back, or fails that record', async () => {
      const reads2 = [`GET ${ISSUE}`, `GET ${ISSUE}/transitions`];
      expect(await update('rollback-state-4', { state: 'To Do' }, 'rollback')).toEqual({ outcomes: ['ok'], sent: [...reads2, `POST ${ISSUE}/transitions`] });
      expect(await update('rollback-state-4-no-way-back', { state: 'To Do' }, 'rollback')).toEqual({ outcomes: ['failed'], sent: reads2 });
    });

    it('OPS-6 issues.set_labels puts the complete set', async () => {
      const labels = ['bug', 'docs'];
      expect(await write('issues.set_labels', 'set-labels-4', { id: 'WEB-4', scope: SCOPE, labels }, updateArgs({ labels }))).toEqual({ outcomes: ['ok'], sent: [`GET ${ISSUE}`, `PUT ${ISSUE}`] });
    });

    it('EXE-8 issues.close_milestone releases by ID; a rollback unreleases', async () => {
      const args = (id: string): Record<string, unknown> => ({ scope: SCOPE, ids: [id], changes: { open: false } });
      const rec = (id: string, open: boolean): Record<string, unknown> => ({ id, scope: SCOPE, open });
      const lookup = (id: string): string[] => [`GET ${API}/project/WEB`, `GET ${API}/version/${id}`];
      expect(await write('issues.close_milestone', 'close-milestone', rec('10101', false), args('10101'))).toEqual({ outcomes: ['ok'], sent: [...lookup('10101'), `PUT ${API}/version/10101`] });
      expect(await write('issues.close_milestone', 'close-milestone-released-before', rec('10100', false), args('10100'))).toEqual({ outcomes: ['ok'], sent: lookup('10100') });
      expect(await write('issues.close_milestone', 'rollback-milestone', rec('10101', true), args('10101'), 'rollback')).toEqual({ outcomes: ['ok'], sent: [...lookup('10101'), `PUT ${API}/version/10101`] });
      expect(await write('issues.close_milestone', 'close-milestone-unknown', rec('999', false), args('999'))).toEqual({ outcomes: ['failed'], sent: lookup('999') });
    });

    it('POL-2 a record of another project than the call names sends nothing', async () => {
      const values: Record<string, Record<string, unknown>> = { 'issues.update_fields': { title: 'x' }, 'issues.set_labels': { labels: ['bug'] }, 'issues.close_milestone': { open: false } };
      for (const operation of WRITES) {
        const changes = values[operation] ?? {};
        const id = operation === 'issues.close_milestone' ? '10101' : 'WEB-4';
        expect(await write(operation, undefined, { id, scope: 'OPS', ...changes }, { scope: SCOPE, ids: [id], changes }), operation).toEqual({ outcomes: ['failed'], sent: [] });
      }
    });

    it('EXE-4 issues.comment sends the recorded POST once; a 2xx that cannot be read is an unknown outcome', async () => {
      const operation = writeConfig.codeOperations.get('issues.comment');
      if (operation?.kind !== 'call') throw new Error('issues.comment is not a call');
      const call = async (): Promise<unknown> => {
        sent = [];
        return createOpenApiAdapter().codeCall({ connection: settingsOf(writeConfig), name: 'comment', operation, args: { scope: SCOPE, id: 'WEB-4', body: 'Recorded comment\non two lines' }, credential });
      };
      queue = await recording('write/comment-4');
      expect(await call()).toMatchObject({ ok: true });
      expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual([`GET ${ISSUE}`, `POST ${ISSUE}/comment`]);
      // A 201 with a page instead of JSON: the POST was sent, and nothing says whether the comment is there.
      queue = (await recording('write/comment-4')).map((e) => (e.request.method === 'POST' ? { ...e, response: { status: 201, body: '<html></html>' } } : e));
      expect(await call()).toMatchObject({ ok: false, definite: false });
      expect(sent).toHaveLength(2);
    });
  });
});
