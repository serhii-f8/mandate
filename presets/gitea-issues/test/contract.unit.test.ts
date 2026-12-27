// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Contract tests of the Gitea issues preset (NFR-17, CONN-8; design phase-9-mcp-upstream-gitea).
 * The preset is loaded the way the api loads it: `@mandate/config` with the OpenAPI adapter's
 * resolver over the vendored spec and the built code module (`mandate.code`, dist/index.js). The
 * sandbox recordings are replayed on a fake upstream under `/api/v1` and the loaded bindings run
 * through the real adapter. The loaded operations and one record per read, as the loaded binding
 * answered it for a recording, go through the tracker profile's suite (PSET-14, ADR 0087). With
 * GITEA_SANDBOX_URL and GITEA_SANDBOX_TOKEN set, the read cases also run against the sandbox; the
 * recorded answers show milestone 1.0 closed, so close it there first (scripts/record.mjs does).
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpenApiAdapter } from '@mandate/adapters';
import { loadConfigurationSources, type LoadedConfiguration, type OperationBinding } from '@mandate/config';
import type { ConnectionSettings, CredentialSource } from '@mandate/connector-sdk';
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

interface ReadCase {
  readonly name: string;
  readonly operation: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly exchanges: readonly RecordedExchange['request'][];
  readonly expect: {
    readonly ids?: readonly string[];
    readonly titles?: readonly string[];
    readonly labels?: Readonly<Record<string, readonly string[]>>;
    /** The `open` of every record. */
    readonly open?: boolean;
    /** The `milestone` of every record. */
    readonly milestone?: string;
  };
}

const BASE_PATH = '/api/v1';
const RECORDINGS = join(PRESET_DIR, 'test', 'recordings');
const WRITE_RECORDINGS = join(RECORDINGS, 'write');
const FAKE_TOKEN = 'contract-test-only-token';
const RISKS = {
  'issues.search': 'read',
  'issues.get_many': 'read',
  'issues.milestones': 'read',
  'issues.update_fields': 'write',
  'issues.set_labels': 'write',
  'issues.comment': 'write_opaque',
  'issues.close_milestone': 'write',
};
const OPERATIONS = Object.keys(RISKS).sort();
const SCOPE = 'acme/website';

const readCases = (JSON.parse(await readFile(join(PRESET_DIR, 'test', 'cases.json'), 'utf8')) as ReadCase[]).filter((c) => c.operation.startsWith('issues.'));

async function writeRecording(name: string): Promise<RecordedExchange[]> {
  return (JSON.parse(await readFile(join(WRITE_RECORDINGS, `${name}.json`), 'utf8')) as { exchanges: RecordedExchange[] }).exchanges;
}

/** The preset bound to connection `gitea` (CONN-8); `extra` is appended to the configuration. */
async function loadPreset(baseUrl: string, extra?: string): Promise<LoadedConfiguration> {
  const yaml = presetConnectionYaml({
    presetId: 'gitea-issues',
    package: '@mandate/gitea-issues',
    version: '^2.0.0',
    connectionId: 'gitea',
    baseUrl,
    credentialRef: 'gitea-token',
    ...(extra === undefined ? {} : { extra }),
  });
  const result = await loadConfigurationSources([{ file: 'config.yaml', text: yaml }], {
    resolver: createOpenApiAdapter().resolver,
    presetDirs: [resolve(PRESET_DIR, '..')],
  });
  if (!result.ok) throw new Error(`preset did not load: ${JSON.stringify(result.issues)}`);
  return result.configuration;
}

function bindingOf(config: LoadedConfiguration, operation: string): OperationBinding {
  const binding = config.bindings.get(operation);
  if (binding === undefined) throw new Error(`no binding for ${operation}`);
  return binding;
}

function codeBindingOf(config: LoadedConfiguration, operation: string): Extract<OperationBinding, { kind: 'code' }> {
  const binding = bindingOf(config, operation);
  if (binding.kind !== 'code') throw new Error(`${operation} is not a code binding`);
  return binding;
}

function settingsOf(config: LoadedConfiguration): ConnectionSettings {
  const settings = config.connectionSettings.get('gitea');
  if (settings === undefined) throw new Error('no settings for connection gitea');
  return settings;
}

const bearer = (token: string): CredentialSource => ({ ref: 'gitea-token', scheme: 'bearer', open: () => Promise.resolve({ token }) });

/** Runs one read case through the loaded code read. */
async function runRead(config: LoadedConfiguration, c: ReadCase, token: string): Promise<readonly Record<string, unknown>[]> {
  const binding = codeBindingOf(config, c.operation);
  const outcome = await contractRead({
    adapter: createOpenApiAdapter(),
    connection: settingsOf(config),
    binding,
    codeOperation: config.codeOperations.get(c.operation),
    args: c.args,
    credential: bearer(token),
  });
  expect(outcome.ok, outcome.ok ? '' : `${outcome.code} ${outcome.message}`).toBe(true);
  return outcome.ok ? (outcome.items ?? []) : [];
}

function expectCase(c: ReadCase, items: readonly Record<string, unknown>[]): void {
  // `id` is a string in every record (the profile), so it compares with the strings of the case as it is.
  expect(items.map((i) => i.id)).toEqual(c.expect.ids);
  const fields = c.args.fields as string[];
  // Projection keeps exactly the requested fields (POL-3).
  for (const item of items) expect(Object.keys(item).sort()).toEqual([...fields].sort());
  for (const [id, labels] of Object.entries(c.expect.labels ?? {})) {
    expect(items.find((i) => i.id === id)?.labels).toEqual(labels);
  }
  if (c.expect.titles !== undefined) expect(items.map((i) => i.title)).toEqual(c.expect.titles);
  if (c.expect.open !== undefined) for (const item of items) expect(item.open, `${c.name} #${String(item.id)}`).toBe(c.expect.open);
  if (c.expect.milestone !== undefined) for (const item of items) expect(item.milestone, `${c.name} #${String(item.id)}`).toBe(c.expect.milestone);
}

function caseNamed(name: string): ReadCase {
  const found = readCases.find((c) => c.name === name);
  if (found === undefined) throw new Error(`no read case ${name}`);
  return found;
}

describe('NFR-17 CONN-8 Gitea preset contract', () => {
  let config: LoadedConfiguration;

  beforeAll(async () => {
    config = await loadPreset(`http://gitea-sandbox.invalid${BASE_PATH}`);
  });

  it('CONN-8 PRC-5 loads 2.0.0 from package.json mandate with SDK ^1.5.0, registers seven code operations and declares how every read pages', async () => {
    const pkg = JSON.parse(await readFile(join(PRESET_DIR, 'package.json'), 'utf8')) as { mandate: Record<string, string> };
    expect(pkg.mandate).toEqual({ preset: 'preset.yaml', sdk: '^1.5.0', code: 'dist/index.js' });
    expect(config.loadedPresets.get('gitea-issues')).toMatchObject({ package: '@mandate/gitea-issues', version: '2.0.0', adapter: 'openapi' });
    expect(config.loadedPresets.get('gitea-issues')?.codeDigest).toMatch(/^[0-9a-f]{64}$/);
    // The page is Gitea's own cap (`max_response_items`) and what one answer may hold.
    const page = { pageArg: 'page', pageSizeArg: 'page_size', pageSize: 50 };
    expect(config.paging.get('issues.search')).toEqual(page);
    expect(config.paging.get('issues.milestones')).toEqual(page);
    // It answers exactly the ids asked for: there is no second page.
    expect(config.paging.get('issues.get_many')).toBe('none');
    const risks = Object.fromEntries(config.policy.operations.map((o) => [o.id, o.risk]));
    expect(Object.keys(risks).sort()).toEqual(OPERATIONS);
    expect(risks).toEqual(RISKS);
    for (const op of config.policy.operations) expect(op.source).toBe('preset:gitea-issues');
    expect(settingsOf(config).auth).toEqual({ scheme: 'bearer' });
    expect(config.connectionTests.has('gitea')).toBe(false);
    const code = {
      'issues.search': ['search_issues', 'read'],
      'issues.get_many': ['get_issues', 'read'],
      'issues.milestones': ['list_milestones', 'read'],
      'issues.update_fields': ['update_fields', 'write'],
      'issues.set_labels': ['set_labels', 'write'],
      'issues.comment': ['comment', 'call'],
      'issues.close_milestone': ['close_milestones', 'write'],
    };
    for (const [id, [name, kind]] of Object.entries(code)) {
      expect(bindingOf(config, id), id).toMatchObject({ kind: 'code', name });
      expect(config.codeOperations.get(id)?.kind, id).toBe(kind);
    }
    for (const id of ['issues.search', 'issues.get_many', 'issues.milestones']) expect(codeBindingOf(config, id).response.maxItems, id).toBe(50);
  });

  it('CONN-7 the README connection test loads: a code read with scope and fields', async () => {
    const withTest = await loadPreset(
      `http://gitea-sandbox.invalid${BASE_PATH}`,
      '    test: { operation: issues.search, args: { scope: acme/website, fields: [id], page_size: 1 } }',
    );
    expect(withTest.connectionTests.get('gitea')).toEqual({
      operation: 'issues.search',
      args: { scope: 'acme/website', fields: ['id'], page_size: 1 },
    });
  });

  it('NFR-17 input schemas take scope as owner/repo and the profile names, refuse the 1.x names, and refuse commas and control characters in names', () => {
    const search = config.validators.get('issues.search');
    const base = { scope: SCOPE };
    expect(search?.({ ...base, fields: ['id'], labels: ['bug'], milestone: '1.1', open: true, state: 'open', q: 'x', page: 2, page_size: 50 }).ok).toBe(true);
    expect(search?.({ ...base, fields: ['id', 'title', 'state', 'open', 'labels', 'milestone', 'assignees', 'updated_at', 'url', 'scope'] }).ok).toBe(true);
    expect(search?.({ ...base, fields: ['id'], labels: ['bug,docs'] }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['id'], labels: ['bu\ng'] }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['id'], milestone: '1.0,1.1' }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['id'], milestone: '1.\u00070' }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['id'], open: 'true' }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['id'], q: 'crash on save' }).ok).toBe(true);
    expect(search?.({ ...base, fields: ['id'], q: 'a\u0000b' }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['id'], q: 'a\nb' }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['body'] }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['number'] }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['id'], page_size: 51 }).ok).toBe(false);
    expect(search?.({ ...base, fields: ['id'], limit: 10 }).ok).toBe(false);
    expect(search?.({ owner: 'acme', repo: 'website', fields: ['id'] }).ok).toBe(false);
    expect(search?.({ fields: ['id'] }).ok).toBe(false);
    // Exactly one slash, and neither part a way out of the repository's path.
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
      expect(config.validators.get(id)?.({ scope: SCOPE, ...valid[id] }).ok, id).toBe(true);
      // The scope is required everywhere: every path of Gitea's API names the repository.
      expect(config.validators.get(id)?.({ ...valid[id] }).ok, `${id} without scope`).toBe(false);
      for (const scope of ['acme', 'acme/website/x', 'acme//website', '/website', 'acme/', '../website', 'acme/..', './website', 'acme/.', 'acme/web site', 'acme/web%2Fsite']) {
        expect(config.validators.get(id)?.({ scope, ...valid[id] }).ok, `${id} ${scope}`).toBe(false);
      }
    }

    const getMany = config.validators.get('issues.get_many');
    expect(getMany?.({ ...base, ids: ['1'], fields: ['id', 'body'] }).ok).toBe(true);
    expect(getMany?.({ ...base, ids: [1], fields: ['id'] }).ok).toBe(false);
    expect(getMany?.({ ...base, ids: ['01'], fields: ['id'] }).ok).toBe(false);
    expect(getMany?.({ ...base, numbers: ['1'], fields: ['id'] }).ok).toBe(false);
    expect(getMany?.({ ...base, ids: Array.from({ length: 51 }, (_, i) => String(i + 1)), fields: ['id'] }).ok).toBe(false);

    const milestones = config.validators.get('issues.milestones');
    expect(milestones?.({ ...base, fields: ['id', 'title', 'state', 'open', 'due_on', 'scope'], state: 'closed', open: false, ids: ['1'], page: 1, page_size: 50 }).ok).toBe(true);
    expect(milestones?.({ ...base, fields: ['id'], ids: ['1.0'] }).ok).toBe(false);
    expect(milestones?.({ ...base, fields: ['id'], ids: [1] }).ok).toBe(false);
    expect(milestones?.({ ...base, fields: ['description'] }).ok).toBe(false);
    expect(milestones?.({ ...base, fields: ['id'], page_size: 51 }).ok).toBe(false);
    expect(milestones?.({ ...base, fields: ['id'], name: '1.0' }).ok).toBe(false);

    // A write selects by ids only: the 1.x selector with_labels is gone, and ids is required.
    const labels = config.validators.get('issues.set_labels');
    expect(labels?.({ ...base, ids: ['30'], changes: { labels: ['bug'] } }).ok).toBe(true);
    expect(labels?.({ ...base, ids: ['30'], changes: { labels: ['a,b'] } }).ok).toBe(false);
    expect(labels?.({ ...base, ids: ['30'], changes: { labels: ['a\u0007'] } }).ok).toBe(false);
    expect(labels?.({ ...base, ids: ['30'], changes: {} }).ok).toBe(false);
    expect(labels?.({ ...base, ids: ['30'], changes: { labels: [], title: 'x' } }).ok).toBe(false);
    expect(labels?.({ ...base, ids: ['30'] }).ok).toBe(false);
    expect(labels?.({ ...base, changes: { labels: [] } }).ok).toBe(false);
    expect(labels?.({ ...base, with_labels: ['triage'], changes: { labels: [] } }).ok).toBe(false);
    expect(labels?.({ ...base, numbers: ['30'], changes: { labels: [] } }).ok).toBe(false);

    const update = config.validators.get('issues.update_fields');
    expect(update?.({ ...base, ids: ['30'], changes: { state: 'closed' } }).ok).toBe(true);
    expect(update?.({ ...base, ids: ['30'], changes: {} }).ok).toBe(false);
    expect(update?.({ ...base, ids: ['30'], changes: { body: 'x' } }).ok).toBe(false);
    expect(update?.({ ...base, with_labels: ['bug'], changes: { state: 'closed' } }).ok).toBe(false);
    expect(update?.({ ...base, numbers: ['30'], changes: { title: 'x' } }).ok).toBe(false);

    const comment = config.validators.get('issues.comment');
    expect(comment?.({ ...base, id: 30, body: 'hi' }).ok).toBe(false);
    expect(comment?.({ ...base, id: '0', body: 'hi' }).ok).toBe(false);
    expect(comment?.({ ...base, id: '30', body: '' }).ok).toBe(false);
    expect(comment?.({ ...base, id: '30', comment: { body: 'hi' } }).ok).toBe(false);
    expect(comment?.({ ...base, number: 30, body: 'hi' }).ok).toBe(false);

    // Closing is all the operation does: `open` can only be false, for 1 to 20 milestones.
    const close = config.validators.get('issues.close_milestone');
    expect(close?.({ ...base, ids: Array.from({ length: 20 }, (_, i) => String(i + 1)), changes: { open: false } }).ok).toBe(true);
    expect(close?.({ ...base, ids: Array.from({ length: 21 }, (_, i) => String(i + 1)), changes: { open: false } }).ok).toBe(false);
    expect(close?.({ ...base, ids: [], changes: { open: false } }).ok).toBe(false);
    expect(close?.({ ...base, ids: ['1'], changes: { open: true } }).ok).toBe(false);
    expect(close?.({ ...base, ids: ['1'], changes: {} }).ok).toBe(false);
    expect(close?.({ ...base, ids: ['1'], changes: { open: false, state: 'closed' } }).ok).toBe(false);
    expect(close?.({ ...base, ids: ['1'], changes: { open: false, title: 'x' } }).ok).toBe(false);
    expect(close?.({ ...base, ids: ['1'] }).ok).toBe(false);
    expect(close?.({ ...base, ids: ['1.0'], changes: { open: false } }).ok).toBe(false);
    expect(close?.({ ...base, ids: [1], changes: { open: false } }).ok).toBe(false);
    // No combinator at the root (ADR 0026).
    for (const op of config.policy.operations) {
      for (const k of ['anyOf', 'oneOf', 'allOf', 'not']) expect(op.inputSchema).not.toHaveProperty(k);
    }
  });

  it('OPS-2 OPS-3 the three manifests load with replay_previous_state, read before by ids, the scope check on scope, and no selector', () => {
    const common = {
      idField: 'id',
      idsArg: 'ids',
      valuesArg: 'changes',
      // Fails closed: a record is in scope only when its own `scope` equals the argument (POL-2).
      scopeArgs: { scope: 'scope' },
      write: { carryFields: ['scope'] },
      rollback: { strategy: 'replay_previous_state' },
    };
    const issues = { ...common, batchSize: 50, maxTargets: 500, readBefore: { operation: 'issues.get_many', idsArg: 'ids', args: { scope: { arg: 'scope' } } } };
    const manifestOf = (id: string): unknown => config.policy.operations.find((o) => o.id === id)?.manifest;
    expect(manifestOf('issues.update_fields')).toMatchObject({ ...issues, fields: ['title', 'state'] });
    expect(manifestOf('issues.set_labels')).toMatchObject({ ...issues, fields: ['labels'] });
    // The diff of a milestone is its `open`, before and after; the rollback writes the value before.
    expect(manifestOf('issues.close_milestone')).toMatchObject({
      ...common,
      batchSize: 20,
      maxTargets: 20,
      fields: ['open'],
      readBefore: { operation: 'issues.milestones', idsArg: 'ids', args: { scope: { arg: 'scope' } } },
    });
    for (const id of ['issues.update_fields', 'issues.set_labels', 'issues.close_milestone']) {
      expect(manifestOf(id), id).not.toHaveProperty('selector');
      const required = (config.policy.operations.find((o) => o.id === id)?.inputSchema as { required: string[] }).required;
      expect([...required].sort(), id).toEqual(['changes', 'ids', 'scope']);
    }
    expect(manifestOf('issues.comment')).toBeUndefined();
  });

  it('POL-2 a grant scope on scope is accepted for all seven operations', async () => {
    const grants = OPERATIONS.map((op) => `      - { operation: ${op}, scope: { scope: [acme/website] } }`).join('\n');
    const scoped = await loadPreset(`http://gitea-sandbox.invalid${BASE_PATH}`, `roles:\n  - id: triager\n    grants:\n${grants}\n    approval: { steps: [{ role: triager }] }`);
    expect(scoped.policy.operations.map((o) => o.id).sort()).toEqual(OPERATIONS);
  });

  it('NFR-17 PSET-7 no recording or spec file holds a credential, an address of the machine or an email address', async () => {
    await recordingsFreeOf(RECORDINGS, ['"authorization"', 'bearer ', FAKE_TOKEN, '127.0.0.1', 'localhost', '@']);
    await recordingsFreeOf(join(PRESET_DIR, 'spec'), ['bearer ', FAKE_TOKEN, '127.0.0.1', 'localhost']);
  });

  describe('NFR-17 replay through the loaded preset (fake upstream)', () => {
    let reads: FakeUpstream;
    let writes: FakeUpstream;
    let readConfig: LoadedConfiguration;
    let writeConfig: LoadedConfiguration;
    let readReplay: Awaited<ReturnType<typeof replayRecordings>>;
    /** The exchanges the write upstream still expects, in order, and what it was sent since `expectExchanges`. */
    let queue: RecordedExchange[] = [];
    let sent: { method: string; path: string; body: unknown }[] = [];
    let tokens: (string | undefined)[] = [];

    beforeAll(async () => {
      reads = await startFakeUpstream();
      writes = await startFakeUpstream();
      readConfig = await loadPreset(`${reads.url}${BASE_PATH}`);
      writeConfig = await loadPreset(`${writes.url}${BASE_PATH}`);
      readReplay = await replayRecordings(reads, RECORDINGS, { basePath: BASE_PATH });
      // Two write recordings may hold the same request with another answer (a milestone closed
      // before, and after), so the write upstream serves one recording at a time, in its order.
      for (const method of ['GET', 'PUT', 'PATCH', 'POST']) {
        writes.routeMatch(method, /.*/, (req) => {
          const body: unknown = req.body === '' ? undefined : JSON.parse(req.body);
          sent.push({ method: req.method, path: req.path, body });
          tokens.push(req.headers.authorization);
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
      await reads.close();
      await writes.close();
    });

    function expectExchanges(exchanges: readonly RecordedExchange[]): void {
      queue = [...exchanges];
      sent = [];
      tokens = [];
    }

    /** Every expected exchange was asked for, and every request carried the bearer token. */
    function expectAllSent(): void {
      expect(queue, 'every recorded exchange was asked for').toEqual([]);
      for (const token of tokens) expect(token).toBe(`Bearer ${FAKE_TOKEN}`);
    }

    /**
     * Runs a code write of the loaded preset against the exchanges of one write recording, which
     * must be asked for in their order; answers the outcomes with what was sent.
     */
    async function write(
      operation: string,
      exchanges: readonly RecordedExchange[],
      records: readonly Record<string, unknown>[],
      args: Readonly<Record<string, unknown>>,
      direction: 'forward' | 'rollback' = 'forward',
    ): Promise<{ outcomes: unknown; sent: { method: string; path: string; body: unknown }[] }> {
      expectExchanges(exchanges);
      const code = writeConfig.codeOperations.get(operation);
      if (code?.kind !== 'write') throw new Error(`${operation} is not a code write`);
      const done = await createOpenApiAdapter().codeWrite({
        connection: settingsOf(writeConfig),
        name: codeBindingOf(writeConfig, operation).name,
        operation: code,
        records,
        args,
        direction,
        credential: bearer(FAKE_TOKEN),
      });
      expectAllSent();
      return { outcomes: done.ok ? done.outcomes : done, sent };
    }

    it.each(readCases)('NFR-17 the reads replay their recordings through the code module: $name', async (c) => {
      const before = reads.requests.length;
      const items = await runRead(readConfig, c, FAKE_TOKEN);
      const sent = reads.requests.slice(before);
      expect(readReplay.unexpected).toEqual([]);
      expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual(c.exchanges.map((e) => `${e.method} ${BASE_PATH}${e.path}`));
      for (const r of sent) expect(r.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
      expectCase(c, items);
    });

    it('PSET-14 the loaded operations and a recorded record of each read pass the tracker profile', async () => {
      const recordOf = async (name: string): Promise<Record<string, unknown>> => {
        const [first] = await runRead(readConfig, caseNamed(name), FAKE_TOKEN);
        if (first === undefined) throw new Error(`${name} answered no record`);
        return first;
      };
      const input = {
        operations: profileOperationsOf(readConfig, 'gitea'),
        records: {
          'issues.search': await recordOf('search-website-bug-open'),
          'issues.get_many': await recordOf('get-many-website'),
          'issues.milestones': await recordOf('milestones-website'),
        },
      };
      // Every operation of the preset is one of the profile's, so the suite looks at all seven.
      expect(input.operations.map((o) => o.id).sort()).toEqual(OPERATIONS);
      expect(trackerProfileFindings(input)).toEqual([]);
      trackerProfileContract(input);
    });

    it('NFR-19 open is true for an open issue or milestone and false for a closed one, beside the state of Gitea', async () => {
      const issues = await runRead(readConfig, caseNamed('get-many-website'), FAKE_TOKEN);
      expect(issues.map((i) => [i.id, i.state, i.open])).toEqual([
        ['1', 'open', true],
        ['3', 'open', true],
        ['24', 'closed', false],
      ]);
      const milestones = await runRead(readConfig, caseNamed('milestones-website'), FAKE_TOKEN);
      expect(milestones.map((m) => [m.id, m.title, m.state, m.open])).toEqual([
        ['1', '1.0', 'closed', false],
        ['2', '1.1', 'open', true],
      ]);
    });

    it('NFR-19 the open argument filters both ways, for issues and for milestones', async () => {
      const answered = async (name: string): Promise<string[]> => (await runRead(readConfig, caseNamed(name), FAKE_TOKEN)).map((i) => `${String(i.id)}:${String(i.open)}`);
      expect(caseNamed('search-website-bug-open').args.open).toBe(true);
      expect(new Set((await answered('search-website-bug-open')).map((x) => x.split(':')[1]))).toEqual(new Set(['true']));
      expect(caseNamed('search-website-closed').args.open).toBe(false);
      expect(await answered('search-website-closed')).toEqual(['25:false', '24:false', '23:false', '22:false', '21:false']);
      expect(caseNamed('milestones-website-open').args.open).toBe(true);
      expect(await answered('milestones-website-open')).toEqual(['2:true']);
      expect(caseNamed('milestones-website-closed').args.open).toBe(false);
      expect(await answered('milestones-website-closed')).toEqual(['1:false']);
    });

    it('NFR-19 a state that contradicts open is refused and nothing is sent', async () => {
      const before = reads.requests.length;
      for (const [operation, args] of [
        ['issues.search', { scope: SCOPE, fields: ['id'], state: 'closed', open: true }],
        ['issues.search', { scope: SCOPE, fields: ['id'], state: 'all', open: false }],
        ['issues.milestones', { scope: SCOPE, fields: ['id'], state: 'open', open: false }],
      ] as const) {
        expect(readConfig.validators.get(operation)?.(args).ok, operation).toBe(true);
        const outcome = await contractRead({
          adapter: createOpenApiAdapter(),
          connection: settingsOf(readConfig),
          binding: codeBindingOf(readConfig, operation),
          codeOperation: readConfig.codeOperations.get(operation),
          args,
          credential: bearer(FAKE_TOKEN),
        });
        expect(outcome.ok, operation).toBe(false);
      }
      expect(reads.requests.length).toBe(before);
    });

    it('NFR-19 milestone filters by title: a title finds its issues, and what is only an ID or nothing at all finds none', async () => {
      const found = await runRead(readConfig, caseNamed('search-website-milestone'), FAKE_TOKEN);
      expect(found.map((i) => [i.id, i.milestone])).toEqual([
        ['24', '1.1'],
        ['12', '1.1'],
        ['11', '1.1'],
      ]);
      // "1.1" is a title of issues.milestones.
      expect((await runRead(readConfig, caseNamed('milestones-website'), FAKE_TOKEN)).map((m) => m.title)).toContain('1.1');
      // Gitea answered three issues for "2" (the milestone with that ID) and five for a name nobody has.
      expect(await runRead(readConfig, caseNamed('search-website-milestone-is-an-id'), FAKE_TOKEN)).toEqual([]);
      expect(await runRead(readConfig, caseNamed('search-website-milestone-unknown'), FAKE_TOKEN)).toEqual([]);
    });

    it('NFR-19 labels finds the issues that have all the names, and a name the repository does not have finds none', async () => {
      const ids = async (name: string): Promise<unknown[]> => (await runRead(readConfig, caseNamed(name), FAKE_TOKEN)).map((i) => i.id);
      expect(await ids('search-website-bug-open')).toHaveLength(10);
      expect(await ids('search-website-bug-and-triage')).toEqual(['28', '18', '13', '8', '3']);
      // Gitea answered five issues to each of these: it dropped the unknown name.
      expect(await ids('search-website-label-unknown')).toEqual([]);
      expect(await ids('search-website-label-known-and-unknown')).toEqual([]);
    });

    it('PRC-5 the id values of issues.search go unchanged into ids of issues.get_many and of both issue writes', async () => {
      const ids = (await runRead(readConfig, caseNamed('search-website-milestone'), FAKE_TOKEN)).map((i) => i.id);
      expect(ids).toEqual(['24', '12', '11']);
      for (const [operation, rest] of [
        ['issues.get_many', { fields: ['id'] }],
        ['issues.set_labels', { changes: { labels: ['bug'] } }],
        ['issues.update_fields', { changes: { state: 'closed' } }],
      ] as const) {
        expect(readConfig.validators.get(operation)?.({ scope: SCOPE, ids, ...rest }).ok, operation).toBe(true);
      }
      const again = caseNamed('get-many-website-from-search');
      const read = await runRead(readConfig, { ...again, args: { ...again.args, ids } }, FAKE_TOKEN);
      expect(read.map((i) => i.id)).toEqual(ids);
    });

    it('OPS-6 update_fields sends the recorded PATCH for a record of the scope, and nothing for a record of another repository', async () => {
      const recorded = await writeRecording('update-fields-30');
      const args = { scope: SCOPE, ids: ['30'], changes: { title: 'Website issue 30 (recorded)' } };
      const done = await write('issues.update_fields', recorded, [{ id: '30', scope: SCOPE, title: 'Website issue 30 (recorded)' }], args);
      expect(done.outcomes).toEqual(['ok']);
      expect(done.sent).toEqual([{ method: 'PATCH', path: `${BASE_PATH}/repos/acme/website/issues/30`, body: { title: 'Website issue 30 (recorded)' } }]);
      // POL-2: the issue was read in another repository than the call names.
      const other = await write('issues.update_fields', [], [{ id: '30', scope: 'acme/internal', title: 'Website issue 30 (recorded)' }], args);
      expect(other).toEqual({ outcomes: ['failed'], sent: [] });
    });

    it('OPS-5 set_labels replays set-labels-30 for an id a search answered, refuses an unknown label name without a PUT, and sends nothing for another repository', async () => {
      // The target comes from a read, as in a process step: its `id` is the record's `id` and the call's `ids`.
      const [found] = await runRead(readConfig, caseNamed('search-website-docs-newest'), FAKE_TOKEN);
      const id = found?.id;
      expect(id).toBe('30');
      const run = (recording: readonly RecordedExchange[], labels: string[], scope = SCOPE): ReturnType<typeof write> => {
        const args = { scope: SCOPE, ids: [id], changes: { labels } };
        expect(writeConfig.validators.get('issues.set_labels')?.(args).ok).toBe(true);
        return write('issues.set_labels', recording, [{ id, scope, labels }], args);
      };
      const recorded = await writeRecording('set-labels-30');
      const done = await run(recorded, ['bug', 'docs']);
      expect(done.outcomes).toEqual(['ok']);
      expect(done.sent.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/v1/repos/acme/website/labels', 'PUT /api/v1/repos/acme/website/issues/30/labels']);
      expect(done.sent[1]?.body).toEqual(recorded[1]?.request.body);
      // An unknown name is refused after the label listing, with no PUT.
      const unknown = await run(await writeRecording('set-labels-unknown-name'), ['feature', 'no-such-label']);
      expect(unknown.outcomes).toEqual(['failed']);
      expect(unknown.sent.map((r) => r.method)).toEqual(['GET']);
      // POL-2: a record of another repository sends nothing, not even the label listing.
      expect(await run([], ['bug'], 'acme/internal')).toEqual({ outcomes: ['failed'], sent: [] });
      // PSET-10: recorded with two labels named `bug` in the repository; naming it is refused, with no PUT.
      const ambiguous = await run(await writeRecording('set-labels-duplicate-name'), ['bug', 'docs']);
      expect(ambiguous.outcomes).toEqual(['failed']);
      expect(ambiguous.sent.map((r) => r.method)).toEqual(['GET']);
    });

    it('NFR-17 issues.comment sends the recorded POST once, with body as the text', async () => {
      const [recorded] = await writeRecording('comment-30');
      const operation = writeConfig.codeOperations.get('issues.comment');
      if (operation?.kind !== 'call') throw new Error('issues.comment is not a call');
      const args = { scope: SCOPE, id: '30', body: 'Recorded comment' };
      expect(writeConfig.validators.get('issues.comment')?.(args).ok).toBe(true);
      expectExchanges(await writeRecording('comment-30'));
      const outcome = await createOpenApiAdapter().codeCall({ connection: settingsOf(writeConfig), name: 'comment', operation, args, credential: bearer(FAKE_TOKEN) });
      expect(outcome).toMatchObject({ ok: true });
      expectAllSent();
      expect(sent).toEqual([{ method: 'POST', path: `${BASE_PATH}/repos/acme/website/issues/30/comments`, body: { body: 'Recorded comment' } }]);
      expect(recorded?.request.body).toEqual({ body: 'Recorded comment' });
      expect(recorded?.response.status).toBe(201);
    });

    describe('OPS-3 EXE-8 issues.close_milestone', () => {
      const args = { scope: SCOPE, ids: ['2'], changes: { open: false } };
      const stateOf = (exchange: RecordedExchange | undefined): unknown => (exchange?.response.body as { state?: unknown } | undefined)?.state;

      it('NFR-17 closes an open milestone with the recorded requests: the milestone read by its ID, then state closed', async () => {
        const recorded = await writeRecording('close-milestone');
        expect(recorded.map(stateOf)).toEqual(['open', 'closed']);
        expect(writeConfig.validators.get('issues.close_milestone')?.(args).ok).toBe(true);
        const done = await write('issues.close_milestone', recorded, [{ id: '2', scope: SCOPE, open: false }], args);
        expect(done.outcomes).toEqual(['ok']);
        expect(done.sent).toEqual([
          { method: 'GET', path: `${BASE_PATH}/repos/acme/website/milestones/2`, body: undefined },
          { method: 'PATCH', path: `${BASE_PATH}/repos/acme/website/milestones/2`, body: { state: 'closed' } },
        ]);
      });

      it('EXE-8 a rollback reopens a milestone that was open before', async () => {
        const recorded = await writeRecording('rollback-milestone-open-before');
        expect(recorded.map(stateOf)).toEqual(['closed', 'open']);
        // The record of a rollback holds the value read before the change; the arguments still say `open: false`.
        const done = await write('issues.close_milestone', recorded, [{ id: '2', scope: SCOPE, open: true }], args, 'rollback');
        expect(done.outcomes).toEqual(['ok']);
        expect(done.sent[1]).toEqual({ method: 'PATCH', path: `${BASE_PATH}/repos/acme/website/milestones/2`, body: { state: 'open' } });
      });

      it('EXE-8 a rollback leaves closed a milestone that was closed beforehand', async () => {
        // Recorded against a milestone that was closed before the change: Gitea answers it closed before and after.
        const recorded = await writeRecording('rollback-milestone-closed-before');
        expect(recorded.map(stateOf)).toEqual(['closed', 'closed']);
        // Its value before was `open: false`, so that is all a rollback record can hold for it.
        const done = await write('issues.close_milestone', recorded, [{ id: '1', scope: SCOPE, open: false }], { ...args, ids: ['1'] }, 'rollback');
        expect(done.outcomes).toEqual(['ok']);
        expect(done.sent[1]).toEqual({ method: 'PATCH', path: `${BASE_PATH}/repos/acme/website/milestones/1`, body: { state: 'closed' } });
        // No request of the writer names the open state when the record does not.
        expect(JSON.stringify(done.sent)).not.toContain('"open"');
        // The read before, as the manifest declares it, shows the two milestones apart: only one has a change to undo.
        const before = await runRead(readConfig, caseNamed('milestones-website'), FAKE_TOKEN);
        expect(before.map((m) => [m.id, m.open, m.scope])).toEqual([
          ['1', false, SCOPE],
          ['2', true, SCOPE],
        ]);
      });

      it('POL-2 the ID of a milestone of another repository is read, not found, and no PATCH is sent', async () => {
        // Milestone 3 belongs to acme/internal; the call names acme/website. Recorded: Gitea answers 404.
        const recorded = await writeRecording('close-milestone-other-repository');
        expect(recorded.map((e) => e.response.status)).toEqual([404]);
        const other = { ...args, ids: ['3'] };
        expect(writeConfig.validators.get('issues.close_milestone')?.(other).ok).toBe(true);
        const done = await write('issues.close_milestone', recorded, [{ id: '3', scope: SCOPE, open: false }], other);
        expect(done.outcomes).toEqual(['failed']);
        expect(done.sent).toEqual([{ method: 'GET', path: `${BASE_PATH}/repos/acme/website/milestones/3`, body: undefined }]);
        // And the read before, as the manifest declares it, finds no such milestone to put in a change-set.
        expect(await runRead(readConfig, caseNamed('milestones-website-other-repository'), FAKE_TOKEN)).toEqual([]);
      });

      it('POL-2 a record of another repository than the call names sends nothing', async () => {
        expect(await write('issues.close_milestone', [], [{ id: '2', scope: 'acme/internal', open: false }], args)).toEqual({ outcomes: ['failed'], sent: [] });
      });
    });
  });

  const liveUrl = process.env.GITEA_SANDBOX_URL;
  const liveToken = process.env.GITEA_SANDBOX_TOKEN;
  describe.runIf(liveUrl !== undefined && liveUrl !== '' && liveToken !== undefined && liveToken !== '')(
    'NFR-17 live against the Gitea sandbox (GITEA_SANDBOX_URL, GITEA_SANDBOX_TOKEN)',
    () => {
      let live: LoadedConfiguration;
      beforeAll(async () => {
        live = await loadPreset(`${(liveUrl ?? '').replace(/\/+$/, '')}${BASE_PATH}`);
      });

      it.each(readCases)('NFR-17 live $name', async (c) => {
        expectCase(c, await runRead(live, c, liveToken ?? ''));
      });
    },
  );
});
