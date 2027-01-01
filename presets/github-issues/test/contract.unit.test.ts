// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Contract tests of the GitHub issues preset (NFR-17, CONN-1, CONN-8). The preset is loaded the way
 * the api loads it: `@mandate/config` with the OpenAPI adapter's resolver over the vendored spec and
 * the built code module (`mandate.code`, dist/index.js). The recordings, which were written from
 * GitHub's OpenAPI description and not recorded, are replayed on a fake upstream and the loaded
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
import { recording, SENT_HEADERS } from './replay.js';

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
    /** The `open` of every record. */
    readonly open?: boolean;
    /** The `milestone` of every record. */
    readonly milestone?: string;
  };
}

const BASE_PATH = '/api/v3';
const RECORDINGS = join(PRESET_DIR, 'test', 'recordings');
const FAKE_TOKEN = 'contract-test-only-token';
const NOWHERE = `http://github.example.test${BASE_PATH}`;
const SCOPE = 'acme/website';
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

/** The preset bound to connection `github` (CONN-8); `extra` is appended to the configuration. */
async function loadPreset(baseUrl: string, extra?: string): Promise<LoadedConfiguration> {
  const yaml = presetConnectionYaml({ presetId: 'github-issues', package: '@mandate/github-issues', version: '^1.0.0', connectionId: 'github', baseUrl, credentialRef: 'github-token', ...(extra === undefined ? {} : { extra }) });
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
  const settings = config.connectionSettings.get('github');
  if (settings === undefined) throw new Error('no settings for connection github');
  return settings;
}

const credential: CredentialSource = { ref: 'github-token', scheme: 'bearer', open: () => Promise.resolve({ token: FAKE_TOKEN }) };

/** Runs a read through the loaded code read. */
function readOutcome(config: LoadedConfiguration, operation: string, args: Readonly<Record<string, unknown>>): Promise<ReadOutcome> {
  return contractRead({ adapter: createOpenApiAdapter(), connection: settingsOf(config), binding: codeBindingOf(config, operation), codeOperation: config.codeOperations.get(operation), args, credential });
}

function caseNamed(name: string): ReadCase {
  const found = readCases.find((c) => c.name === name);
  if (found === undefined) throw new Error(`no read case ${name}`);
  return found;
}

describe('NFR-17 CONN-8 GitHub preset contract', () => {
  let config: LoadedConfiguration;
  const accepts = (operation: string, args: Record<string, unknown>): boolean | undefined => config.validators.get(operation)?.({ scope: SCOPE, ...args }).ok;

  beforeAll(async () => {
    config = await loadPreset(NOWHERE);
  });

  it('CONN-8 loads 1.0.0 from package.json mandate with SDK ^1.6.0 and registers seven code operations with their risks', async () => {
    const pkg = JSON.parse(await readFile(join(PRESET_DIR, 'package.json'), 'utf8')) as { version: string; mandate: Record<string, string> };
    expect(pkg.mandate).toEqual({ preset: 'preset.yaml', sdk: '^1.6.0', code: 'dist/index.js' });
    expect(config.loadedPresets.get('github-issues')).toMatchObject({ package: '@mandate/github-issues', version: '1.0.0', adapter: 'openapi' });
    expect(pkg.version).toBe('1.0.0');
    expect(config.policy.operations.map((o) => o.id).sort()).toEqual(OPERATIONS);
    for (const [id, [name, kind, risk]] of Object.entries(CODE)) {
      expect(config.bindings.get(id), id).toMatchObject({ kind: 'code', name });
      expect(config.codeOperations.get(id)?.kind, id).toBe(kind);
      expect(config.policy.operations.find((o) => o.id === id)?.risk, id).toBe(risk);
    }
    expect(settingsOf(config).auth).toEqual({ scheme: 'bearer' });
    expect(config.connectionTests.has('github')).toBe(false);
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
    const test = { operation: 'issues.search', args: { scope: SCOPE, fields: ['id'], page_size: 1 } };
    const withTest = await loadPreset(NOWHERE, '    test: { operation: issues.search, args: { scope: acme/website, fields: [id], page_size: 1 } }');
    expect(withTest.connectionTests.get('github')).toEqual(test);
    expect(await readFile(join(PRESET_DIR, 'README.md'), 'utf8')).toContain('test: { operation: issues.search, args: { scope: acme/website, fields: [id], page_size: 1 } }');
  });

  it('PSET-4 scope is exactly owner/repo on every operation and required', () => {
    const valid: Record<string, Record<string, unknown>> = {
      'issues.search': { fields: ['id'] },
      'issues.get_many': { ids: ['1'], fields: ['id'] },
      'issues.milestones': { fields: ['id'] },
      'issues.update_fields': { ids: ['1'], changes: { title: 'x' } },
      'issues.set_labels': { ids: ['1'], changes: { labels: [] } },
      'issues.comment': { id: '1', body: 'x' },
      'issues.close_milestone': { ids: ['1'], changes: { open: false } },
    };
    for (const id of OPERATIONS) {
      expect(accepts(id, { ...valid[id] }), id).toBe(true);
      expect(config.validators.get(id)?.({ ...valid[id] }).ok, `${id} without scope`).toBe(false);
      for (const scope of ['acme', 'acme/website/x', 'acme//website', '/website', 'acme/', '../website', 'acme/..', './website', 'acme/.', 'acme/web site', 'acme/web%2Fsite']) {
        expect(accepts(id, { ...valid[id], scope }), `${id} ${scope}`).toBe(false);
      }
      for (const key of ['anyOf', 'oneOf', 'allOf', 'not']) expect(config.policy.operations.find((o) => o.id === id)?.inputSchema).not.toHaveProperty(key);
    }
  });

  it('PSET-4 the schemas take the profile arguments and refuse what GitHub or the code could not take', () => {
    const fields = ['id'];
    expect(accepts('issues.search', { fields: ['id', 'title', 'state', 'open', 'labels', 'milestone', 'assignees', 'updated_at', 'url', 'scope'], labels: ['bug'], milestone: '1.0, late', open: true, state: 'open', cursor: '2', page_size: 100 })).toBe(true);
    for (const bad of [{ page: 2 }, { q: 'x' }, { cursor: 2 }, { cursor: '0' }, { cursor: 'x' }, { page_size: 101 }, { labels: ['a,b'] }, { labels: ['a\nb'] }, { milestone: 'a\u0007' }, { fields: ['body'] }, { fields: ['number'] }, { ids: ['1'] }]) {
      expect(accepts('issues.search', { fields, ...bad }), JSON.stringify(bad)).toBe(false);
    }
    expect(accepts('issues.get_many', { ids: ['1'], fields: ['id', 'body'] })).toBe(true);
    for (const ids of [[1], ['01'], [], Array.from({ length: 51 }, (_, i) => String(i + 1))]) expect(accepts('issues.get_many', { ids, fields })).toBe(false);
    expect(accepts('issues.milestones', { fields: ['id', 'title', 'state', 'open', 'due_on', 'scope'], state: 'closed', open: false, ids: ['1'], cursor: '1', page_size: 100 })).toBe(true);
    for (const bad of [{ ids: ['1.0'] }, { page: 1 }, { fields: ['number'] }]) expect(accepts('issues.milestones', { fields, ...bad }), JSON.stringify(bad)).toBe(false);

    const ids = ['4'];
    for (const changes of [{ title: 'x' }, { state: 'closed' }, { milestone: '1.1' }, { milestone: null }]) expect(accepts('issues.update_fields', { ids, changes }), JSON.stringify(changes)).toBe(true);
    for (const changes of [{}, { body: 'x' }, { state: 'all' }, { milestone: 2 }, { milestone: '' }, { title: '' }]) expect(accepts('issues.update_fields', { ids, changes }), JSON.stringify(changes)).toBe(false);
    // The names go out as a list, so a comma splits nothing here.
    expect(accepts('issues.set_labels', { ids, changes: { labels: ['a, b', 'bug'] } })).toBe(true);
    for (const changes of [{}, { labels: ['a\u0007'] }, { labels: ['a', 'a'] }, { labels: [], title: 'x' }]) expect(accepts('issues.set_labels', { ids, changes }), JSON.stringify(changes)).toBe(false);
    for (const bad of [{ id: 4, body: 'x' }, { id: '0', body: 'x' }, { id: '4', body: '' }]) expect(accepts('issues.comment', bad), JSON.stringify(bad)).toBe(false);
    const twenty = Array.from({ length: 20 }, (_, i) => String(i + 1));
    expect(accepts('issues.close_milestone', { ids: twenty, changes: { open: false } })).toBe(true);
    expect(accepts('issues.close_milestone', { ids: [...twenty, '21'], changes: { open: false } })).toBe(false);
    for (const changes of [{ open: true }, {}, { open: false, state: 'closed' }]) expect(accepts('issues.close_milestone', { ids, changes }), JSON.stringify(changes)).toBe(false);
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
    const grants = OPERATIONS.map((op) => `      - { operation: ${op}, scope: { scope: [acme/website] } }`).join('\n');
    const scoped = await loadPreset(NOWHERE, `roles:\n  - id: triager\n    grants:\n${grants}\n    approval: { steps: [{ role: triager }] }`);
    expect(scoped.policy.operations.map((o) => o.id).sort()).toEqual(OPERATIONS);
  });

  it('NFR-17 PSET-7 no recording or spec file holds a credential, an address of the machine or the real host', async () => {
    const forbidden = ['"authorization"', 'bearer ', FAKE_TOKEN, '127.0.0.1', 'localhost', 'github.com', 'githubusercontent'];
    await recordingsFreeOf(RECORDINGS, [...forbidden, '@']);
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

    const expectHeaders = (headers: Readonly<Record<string, unknown>>): void => {
      expect(headers).toMatchObject({ ...SENT_HEADERS, authorization: `Bearer ${FAKE_TOKEN}` });
    };

    beforeAll(async () => {
      reads = await startFakeUpstream();
      writes = await startFakeUpstream();
      readConfig = await loadPreset(`${reads.url}${BASE_PATH}`);
      writeConfig = await loadPreset(`${writes.url}${BASE_PATH}`);
      readReplay = await replayRecordings(reads, RECORDINGS, { basePath: BASE_PATH });
      for (const method of ['GET', 'PUT', 'PATCH', 'POST']) {
        writes.routeMatch(method, /.*/, (req) => {
          const body: unknown = req.body === '' ? undefined : JSON.parse(req.body);
          sent.push({ method: req.method, path: req.path, body });
          const next = queue.shift();
          const same =
            next?.request.method === req.method &&
            `${BASE_PATH}${next.request.path}` === req.path &&
            isDeepStrictEqual(Object.fromEntries(req.query), next.request.query ?? {}) &&
            isDeepStrictEqual(body, next.request.body);
          return same ? { status: next.response.status, body: next.response.body } : { status: 418, body: { error: 'not the recorded request' } };
        });
      }
    });
    afterAll(async () => {
      expect(readReplay.unexpected).toEqual([]);
      for (const r of [...reads.requests, ...writes.requests]) expectHeaders(r.headers);
      await reads.close();
      await writes.close();
    });

    async function read(c: ReadCase): Promise<{ items: readonly Record<string, unknown>[]; nextCursor: string | undefined }> {
      const outcome = await readOutcome(readConfig, c.operation, c.args);
      if (!outcome.ok) throw new Error(`${c.name}: ${outcome.code} ${outcome.message}`);
      return { items: outcome.items ?? [], nextCursor: outcome.nextCursor };
    }

    /** Runs a code write of the loaded preset against one write recording, which must be asked for in its order. */
    async function write(operation: string, name: string | undefined, record: Record<string, unknown>, args: Record<string, unknown>, direction: 'forward' | 'rollback' = 'forward'): Promise<{ outcomes: unknown; sent: typeof sent }> {
      queue = name === undefined ? [] : await recording(`write/${name}`);
      sent = [];
      expect(writeConfig.validators.get(operation)?.(args).ok).toBe(true);
      const code = writeConfig.codeOperations.get(operation);
      if (code?.kind !== 'write') throw new Error(`${operation} is not a code write`);
      const done = await createOpenApiAdapter().codeWrite({ connection: settingsOf(writeConfig), name: codeBindingOf(writeConfig, operation).name, operation: code, records: [record], args, direction, credential });
      expect(queue, 'every recorded exchange was asked for').toEqual([]);
      return { outcomes: done.ok ? done.outcomes : done, sent };
    }

    it.each(readCases)('NFR-17 PRC-5 $operation replays $name', async (c) => {
      expect(readConfig.validators.get(c.operation)?.(c.args).ok).toBe(true);
      const from = reads.requests.length;
      const { items, nextCursor } = await read(c);
      expect(reads.requests.slice(from).map((r) => [r.method, r.path, Object.fromEntries(r.query)])).toEqual(c.exchanges.map((e) => [e.method, `${BASE_PATH}${e.path}`, e.query ?? {}]));
      expect(items.map((i) => i.id)).toEqual(c.expect.ids);
      expect(nextCursor).toBe(c.expect.next_cursor);
      // Projection keeps exactly the requested fields (POL-3).
      for (const item of items) expect(Object.keys(item).sort()).toEqual([...(c.args.fields as string[])].sort());
      for (const [id, labels] of Object.entries(c.expect.labels ?? {})) expect(items.find((i) => i.id === id)?.labels).toEqual(labels);
      if (c.expect.titles !== undefined) expect(items.map((i) => i.title)).toEqual(c.expect.titles);
      for (const item of items) {
        if (c.expect.open !== undefined) expect(item.open).toBe(c.expect.open);
        if (c.expect.milestone !== undefined) expect(item.milestone).toBe(c.expect.milestone);
        if ('open' in item) expect(item.open).toBe(item.state === 'open');
      }
    });

    it('PRC-5 a walk from cursor to cursor answers every issue once, no pull request, and ends', async () => {
      const first = caseNamed('walk-website-page-1');
      const ids: unknown[] = [];
      const cursors: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await read({ ...first, args: { ...first.args, ...(cursor === undefined ? {} : { cursor }) } });
        ids.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
        if (cursor !== undefined) cursors.push(cursor);
      } while (cursor !== undefined && cursors.length < 10);
      expect(ids).toEqual(['9', '8', '5', '4', '2']);
      expect(cursors).toEqual(['2', '4', '5']);
    });

    it('PSET-14 the loaded operations and a recorded record of each read pass the tracker profile', async () => {
      const recordOf = async (name: string): Promise<Record<string, unknown>> => {
        const [first] = (await read(caseNamed(name))).items;
        if (first === undefined) throw new Error(`${name} answered no record`);
        return first;
      };
      const input = {
        operations: profileOperationsOf(readConfig, 'github'),
        records: {
          'issues.search': await recordOf('search-website-all-fields'),
          'issues.get_many': await recordOf('get-many-website'),
          'issues.milestones': await recordOf('milestones-website'),
        },
      };
      expect(input.operations.map((o) => o.id).sort()).toEqual(OPERATIONS);
      expect(trackerProfileFindings(input)).toEqual([]);
      trackerProfileContract(input);
    });

    it('OPS-6 issues.update_fields resolves the milestone and sends one PATCH; an unknown title sends none', async () => {
      const values = { title: 'Website issue 4 (changed)', state: 'open', milestone: '1.1' };
      const args = { scope: SCOPE, ids: ['4'], changes: values };
      const done = await write('issues.update_fields', 'update-fields-4', { id: '4', scope: SCOPE, ...values }, args);
      expect(done.outcomes).toEqual(['ok']);
      expect(done.sent[2]).toEqual({ method: 'PATCH', path: `${BASE_PATH}/repos/acme/website/issues/4`, body: { ...values, milestone: 2 } });
      const unknown = { milestone: 'no-such-milestone' };
      const refused = await write('issues.update_fields', 'update-fields-unknown-milestone', { id: '4', scope: SCOPE, ...unknown }, { ...args, changes: unknown });
      expect([refused.outcomes, refused.sent.map((r) => r.method)]).toEqual([['failed'], ['GET', 'GET']]);
    });

    it('OPS-6 issues.set_labels puts the complete set; an unknown label is refused unsent', async () => {
      const args = (labels: string[]): Record<string, unknown> => ({ scope: SCOPE, ids: ['4'], changes: { labels } });
      const done = await write('issues.set_labels', 'set-labels-4', { id: '4', scope: SCOPE, labels: ['bug', 'docs'] }, args(['bug', 'docs']));
      expect(done.outcomes).toEqual(['ok']);
      expect(done.sent[2]).toEqual({ method: 'PUT', path: `${BASE_PATH}/repos/acme/website/issues/4/labels`, body: { labels: ['bug', 'docs'] } });
      const names = ['feature', 'no-such-label'];
      const refused = await write('issues.set_labels', 'set-labels-unknown-name', { id: '4', scope: SCOPE, labels: names }, args(names));
      expect([refused.outcomes, refused.sent.map((r) => r.method)]).toEqual([['failed'], ['GET', 'GET']]);
    });

    it('EXE-8 issues.close_milestone closes by number; a rollback reopens what was open and leaves closed what was closed', async () => {
      const args = { scope: SCOPE, ids: ['2'], changes: { open: false } };
      const patch = (n: number, state: string): unknown => [{ method: 'PATCH', path: `${BASE_PATH}/repos/acme/website/milestones/${String(n)}`, body: { state } }];
      expect(await write('issues.close_milestone', 'close-milestone', { id: '2', scope: SCOPE, open: false }, args)).toEqual({ outcomes: ['ok'], sent: patch(2, 'closed') });
      expect(await write('issues.close_milestone', 'rollback-milestone-open-before', { id: '2', scope: SCOPE, open: true }, args, 'rollback')).toEqual({ outcomes: ['ok'], sent: patch(2, 'open') });
      expect(await write('issues.close_milestone', 'rollback-milestone-closed-before', { id: '1', scope: SCOPE, open: false }, { ...args, ids: ['1'] }, 'rollback')).toEqual({ outcomes: ['ok'], sent: patch(1, 'closed') });
      expect(await write('issues.close_milestone', 'close-milestone-unknown', { id: '77', scope: SCOPE, open: false }, { ...args, ids: ['77'] })).toEqual({ outcomes: ['failed'], sent: patch(77, 'closed') });
    });

    it('POL-2 a record of another repository than the call names sends nothing', async () => {
      const values: Record<string, Record<string, unknown>> = { 'issues.update_fields': { title: 'x' }, 'issues.set_labels': { labels: ['bug'] }, 'issues.close_milestone': { open: false } };
      for (const operation of WRITES) {
        const changes = values[operation] ?? {};
        expect(await write(operation, undefined, { id: '4', scope: 'acme/internal', ...changes }, { scope: SCOPE, ids: ['4'], changes }), operation).toEqual({ outcomes: ['failed'], sent: [] });
      }
    });

    it('EXE-4 issues.comment sends the recorded POST once; a 2xx that cannot be read is an unknown outcome', async () => {
      const operation = writeConfig.codeOperations.get('issues.comment');
      if (operation?.kind !== 'call') throw new Error('issues.comment is not a call');
      const call = async (): Promise<unknown> => {
        sent = [];
        return createOpenApiAdapter().codeCall({ connection: settingsOf(writeConfig), name: 'comment', operation, args: { scope: SCOPE, id: '4', body: 'Recorded comment' }, credential });
      };
      queue = await recording('write/comment-4');
      expect(await call()).toMatchObject({ ok: true });
      expect(sent).toEqual([{ method: 'POST', path: `${BASE_PATH}/repos/acme/website/issues/4/comments`, body: { body: 'Recorded comment' } }]);
      // A 201 with a page instead of JSON: the POST was sent, and nothing says whether the comment is there.
      queue = (await recording('write/comment-4')).map((e) => ({ ...e, response: { status: 201, body: '<html></html>' } }));
      expect(await call()).toMatchObject({ ok: false, definite: false });
      expect(sent).toHaveLength(1);
    });
  });
});
