// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Contract test of the GitLab issues preset (NFR-17, CONN-8). The preset is loaded the way the api
 * loads it: `@mandate/config` with the OpenAPI adapter's resolver over the vendored spec and the
 * built code module (`mandate.code`, dist/index.js). The recordings, written by hand from the spec,
 * pin the request each operation must send and the response it must map.
 */
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpenApiAdapter } from '@mandate/adapters';
import { loadConfigurationSources, type LoadedConfiguration, type OperationBinding } from '@mandate/config';
import type { ConnectionSettings, CredentialSource } from '@mandate/connector-sdk';
import { contractRead, contractWrite, presetConnectionYaml, recordingsFreeOf, replayRecordings, startFakeUpstream, type FakeUpstream } from '@mandate/testing';

const PRESET_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RECORDINGS = join(PRESET_DIR, 'test', 'recordings');
const WRITE_RECORDINGS = join(RECORDINGS, 'write');
const FAKE_TOKEN = 'contract-test-only-token';
const OPERATIONS = ['issues.comment', 'issues.create', 'issues.get', 'issues.list', 'issues.set_state'];
const UNBOUND = 'https://gitlab.example.test';

/** GitLab's scheme: the token alone in the `PRIVATE-TOKEN` header (`api_key`, secret field `key`). */
const credential: CredentialSource = { ref: 'gitlab-token', scheme: 'api_key', open: () => Promise.resolve({ key: FAKE_TOKEN }) };

interface ListCase {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly iids: readonly number[];
}
const LIST_CASES: readonly ListCase[] = [
  { name: 'list-opened-bug', args: { project: 42, state: 'opened', labels: ['bug'], fields: ['iid', 'title', 'state'] }, iids: [12, 7] },
  // The shape of the manifest's read_before: ids as strings, a full page, every state.
  { name: 'list-by-iids', args: { project: 42, iids: ['7', '9'], per_page: 100, fields: ['iid', 'project_id', 'state'] }, iids: [9, 7] },
];

/** The preset bound to connection `gitlab` (CONN-8); `extra` is appended to the configuration. */
async function loadPreset(baseUrl: string, extra?: string): Promise<LoadedConfiguration> {
  const yaml = presetConnectionYaml({
    presetId: 'gitlab-issues',
    package: '@mandate/gitlab-issues',
    version: '1.0.0',
    connectionId: 'gitlab',
    baseUrl,
    credentialRef: 'gitlab-token',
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

function httpBindingOf(config: LoadedConfiguration, operation: string): Extract<OperationBinding, { kind: 'http' }> {
  const binding = bindingOf(config, operation);
  if (binding.kind !== 'http') throw new Error(`${operation} is not an HTTP binding`);
  return binding;
}

function codeBindingOf(config: LoadedConfiguration, operation: string): Extract<OperationBinding, { kind: 'code' }> {
  const binding = bindingOf(config, operation);
  if (binding.kind !== 'code') throw new Error(`${operation} is not a code binding`);
  return binding;
}

function settingsOf(config: LoadedConfiguration): ConnectionSettings {
  const settings = config.connectionSettings.get('gitlab');
  if (settings === undefined) throw new Error('no settings for connection gitlab');
  return settings;
}

/** Every file below `dir`. */
async function filesBelow(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesBelow(path)));
    else out.push(path);
  }
  return out;
}

describe('NFR-17 CONN-8 GitLab issues preset contract', () => {
  let config: LoadedConfiguration;

  beforeAll(async () => {
    config = await loadPreset(UNBOUND);
  });

  it('NFR-17 CONN-8 the preset loads against its vendored spec: two reads, a manifest write and two opaque writes, PRIVATE-TOKEN auth', async () => {
    const pkg = JSON.parse(await readFile(join(PRESET_DIR, 'package.json'), 'utf8')) as { mandate: Record<string, string> };
    expect(pkg.mandate).toEqual({ preset: 'preset.yaml', sdk: '^1.0.0', code: 'dist/index.js' });
    expect(config.loadedPresets.get('gitlab-issues')).toMatchObject({ package: '@mandate/gitlab-issues', version: '1.0.0', adapter: 'openapi' });
    const risks = Object.fromEntries(config.policy.operations.map((o) => [o.id, o.risk]));
    expect(Object.keys(risks).sort()).toEqual(OPERATIONS);
    expect(risks).toEqual({
      'issues.list': 'read',
      'issues.get': 'read',
      'issues.create': 'write_opaque',
      'issues.set_state': 'write',
      'issues.comment': 'write_opaque',
    });
    expect(settingsOf(config).auth).toEqual({ scheme: 'api_key', header: 'PRIVATE-TOKEN' });
    // A preset cannot know a project, so the connection names its own test.
    expect(config.connectionTests.has('gitlab')).toBe(false);
    expect(bindingOf(config, 'issues.list')).toMatchObject({ kind: 'http', mapping: { method: 'GET', path: '/api/v4/projects/{id}/issues' } });
    expect(bindingOf(config, 'issues.get')).toMatchObject({ kind: 'http', mapping: { method: 'GET', path: '/api/v4/projects/{id}/issues/{issue_iid}' } });
    expect(bindingOf(config, 'issues.create')).toMatchObject({ kind: 'http', mapping: { method: 'POST', path: '/api/v4/projects/{id}/issues' } });
    expect(bindingOf(config, 'issues.comment')).toMatchObject({
      kind: 'http',
      mapping: { method: 'POST', path: '/api/v4/projects/{id}/issues/{noteable_id}/notes' },
    });
    expect(bindingOf(config, 'issues.set_state')).toMatchObject({ kind: 'code', name: 'set_state' });
    expect(config.codeOperations.get('issues.set_state')?.kind).toBe('write');
  });

  it('NFR-17 OPS-2 OPS-3 issues.set_state has a manifest: read_before issues.list, project scope, replay_previous_state', () => {
    const manifest = config.policy.operations.find((o) => o.id === 'issues.set_state')?.manifest;
    expect(manifest).toMatchObject({
      idField: 'iid',
      idsArg: 'iids',
      valuesArg: 'changes',
      fields: ['state'],
      scopeArgs: { project: 'project_id' },
      write: { carryFields: ['project_id'] },
      readBefore: { operation: 'issues.list', idsArg: 'iids', args: { project: { arg: 'project' }, per_page: 100 } },
      batchSize: 100,
      maxTargets: 500,
      rollback: { strategy: 'replay_previous_state' },
    });
    for (const id of ['issues.create', 'issues.comment']) {
      expect(config.policy.operations.find((o) => o.id === id)?.manifest).toBeUndefined();
    }
  });

  it('NFR-17 CONN-7 the connection test of the README loads', async () => {
    const withTest = await loadPreset(UNBOUND, '    test: { operation: issues.list, args: { project: 42, fields: [iid], per_page: 1 } }');
    expect(withTest.connectionTests.get('gitlab')).toEqual({ operation: 'issues.list', args: { project: 42, fields: ['iid'], per_page: 1 } });
  });

  it('NFR-17 POL-2 the sample grant of the README loads: the roles block as the README shows it, a project scope on all five operations', async () => {
    const readme = await readFile(join(PRESET_DIR, 'README.md'), 'utf8');
    // The fenced YAML block that starts with `roles:`, character for character.
    const blocks = [...readme.matchAll(/^```yaml\n(roles:\n[\s\S]*?)^```$/gm)].map((m) => m[1]);
    expect(blocks).toHaveLength(1);
    const scoped = await loadPreset(UNBOUND, blocks[0]);
    expect(scoped.policy.operations.map((o) => o.id).sort()).toEqual(OPERATIONS);
    const scope = { project: [42] };
    expect(scoped.policy.roles).toMatchObject([
      {
        id: 'triager',
        grants: [
          { operation: 'issues.list', scope },
          { operation: 'issues.get', scope },
          { operation: 'issues.create', scope },
          { operation: 'issues.set_state', scope },
          { operation: 'issues.comment', scope },
        ],
      },
      { id: 'triage_lead', grants: [] },
    ]);
    expect(scoped.approval.get('triager')).toMatchObject({ required: 'always', steps: ['triage_lead'] });
    expect(scoped.approval.has('triage_lead')).toBe(false);
  });

  it('PSET-4 every string that only a pattern bounded has a maxLength: the items of iids and issue.due_date', () => {
    const schemaOf = (id: string): unknown => config.policy.operations.find((o) => o.id === id)?.inputSchema;
    expect(schemaOf('issues.list')).toMatchObject({ properties: { iids: { items: { type: 'string', maxLength: 10 } } } });
    expect(schemaOf('issues.set_state')).toMatchObject({ properties: { iids: { items: { type: 'string', maxLength: 10 } } } });
    expect(schemaOf('issues.create')).toMatchObject({ properties: { issue: { properties: { due_date: { type: 'string', maxLength: 10 } } } } });
    // The bounds admit every value the patterns admit.
    expect(config.validators.get('issues.list')?.({ project: 42, fields: ['iid'], iids: ['1234567890'] }).ok).toBe(true);
    expect(config.validators.get('issues.list')?.({ project: 42, fields: ['iid'], iids: ['12345678901'] }).ok).toBe(false);
    expect(config.validators.get('issues.create')?.({ project: 42, issue: { title: 'T', due_date: '2026-12-31' } }).ok).toBe(true);
  });

  it('PSET-2 PSET-8 the vendored spec holds no description text of the upstream document: each one is short and written here', async () => {
    const spec: unknown = JSON.parse(await readFile(join(PRESET_DIR, 'spec', 'gitlab.openapi.json'), 'utf8'));
    const found: { path: string; text: string }[] = [];
    const walk = (value: unknown, path: string): void => {
      if (Array.isArray(value)) {
        for (const [i, v] of value.entries()) walk(v, `${path}/${String(i)}`);
      } else if (typeof value === 'object' && value !== null) {
        for (const [key, v] of Object.entries(value)) {
          // A string is description text; an object is a schema property that happens to be named `description`.
          if (key === 'description' && typeof v === 'string') found.push({ path: `${path}/${key}`, text: v });
          walk(v, `${path}/${key}`);
        }
      }
    };
    walk(spec, '');
    // OpenAPI 3 requires a description on every response, so some remain.
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((d) => d.text.length > 80 || /gitlab/i.test(d.text)).map((d) => d.path)).toEqual([]);
  });

  it('NFR-17 the read input schemas are closed: fields from the enum, bounded pages, numeric project and issue ids', () => {
    const list = config.validators.get('issues.list');
    expect(list?.({ project: 42, fields: ['iid'] }).ok).toBe(true);
    expect(list?.({ project: 42, fields: ['iid'], state: 'opened', labels: ['bug'], search: 'footer', page: 2, per_page: 100 }).ok).toBe(true);
    expect(list?.({ fields: ['iid'] }).ok).toBe(false);
    expect(list?.({ project: 42 }).ok).toBe(false);
    expect(list?.({ project: 'acme/website', fields: ['iid'] }).ok).toBe(false);
    expect(list?.({ project: 0, fields: ['iid'] }).ok).toBe(false);
    expect(list?.({ project: 42, fields: ['author'] }).ok).toBe(false);
    expect(list?.({ project: 42, fields: ['iid'], extra: 1 }).ok).toBe(false);
    expect(list?.({ project: 42, fields: ['iid'], state: 'open' }).ok).toBe(false);
    expect(list?.({ project: 42, fields: ['iid'], per_page: 101 }).ok).toBe(false);
    expect(list?.({ project: 42, fields: ['iid'], labels: ['a,b'] }).ok).toBe(false);
    expect(list?.({ project: 42, fields: ['iid'], iids: ['7'] }).ok).toBe(true);
    expect(list?.({ project: 42, fields: ['iid'], iids: [7] }).ok).toBe(false);
    expect(list?.({ project: 42, fields: ['iid'], iids: ['07'] }).ok).toBe(false);
    expect(list?.({ project: 42, fields: ['iid'], iids: ['7,8'] }).ok).toBe(false);

    const get = config.validators.get('issues.get');
    expect(get?.({ project: 42, iid: 7, fields: ['iid', 'description'] }).ok).toBe(true);
    expect(get?.({ project: 42, iid: 0, fields: ['iid'] }).ok).toBe(false);
    expect(get?.({ project: 42, iid: '7', fields: ['iid'] }).ok).toBe(false);
    expect(get?.({ project: 42, fields: ['iid'] }).ok).toBe(false);
    expect(get?.({ project: 42, iid: 7 }).ok).toBe(false);
    expect(get?.({ project: 42, iid: 7, fields: ['iid'], extra: 1 }).ok).toBe(false);
  });

  it('NFR-17 the write input schemas are closed and bounded', () => {
    const create = config.validators.get('issues.create');
    expect(create?.({ project: 42, issue: { title: 'Add a sitemap' } }).ok).toBe(true);
    expect(create?.({ project: 42, issue: { title: 'T', description: 'D', labels: ['seo'], confidential: true, due_date: '2026-03-01' } }).ok).toBe(true);
    expect(create?.({ project: 42, issue: {} }).ok).toBe(false);
    expect(create?.({ project: 42, issue: { title: '' } }).ok).toBe(false);
    expect(create?.({ project: 42, issue: { title: 'x'.repeat(256) } }).ok).toBe(false);
    expect(create?.({ project: 42, issue: { title: 'two\nlines' } }).ok).toBe(false);
    expect(create?.({ project: 42, issue: { title: 'T', iid: 5 } }).ok).toBe(false);
    expect(create?.({ project: 42, issue: { title: 'T', assignee_ids: [1] } }).ok).toBe(false);
    expect(create?.({ project: 42, issue: { title: 'T', labels: ['a,b'] } }).ok).toBe(false);
    expect(create?.({ project: 42, issue: { title: 'T', due_date: 'tomorrow' } }).ok).toBe(false);
    expect(create?.({ project: 42, issue: { title: 'T' }, extra: 1 }).ok).toBe(false);
    expect(create?.({ issue: { title: 'T' } }).ok).toBe(false);

    const state = config.validators.get('issues.set_state');
    expect(state?.({ project: 42, iids: ['7'], changes: { state: 'closed' } }).ok).toBe(true);
    expect(state?.({ project: 42, iids: ['9'], changes: { state: 'opened' } }).ok).toBe(true);
    expect(state?.({ project: 42, iids: ['7'], changes: {} }).ok).toBe(false);
    expect(state?.({ project: 42, iids: ['7'], changes: { state: 'close' } }).ok).toBe(false);
    expect(state?.({ project: 42, iids: ['7'], changes: { state: 'closed', title: 'x' } }).ok).toBe(false);
    expect(state?.({ project: 42, iids: [], changes: { state: 'closed' } }).ok).toBe(false);
    expect(state?.({ project: 42, iids: [7], changes: { state: 'closed' } }).ok).toBe(false);
    expect(state?.({ project: 42, changes: { state: 'closed' } }).ok).toBe(false);
    expect(state?.({ project: 42, iids: Array.from({ length: 501 }, (_, i) => String(i + 1)), changes: { state: 'closed' } }).ok).toBe(false);

    const comment = config.validators.get('issues.comment');
    expect(comment?.({ project: 42, iid: 7, note: { body: 'Reproduced.' } }).ok).toBe(true);
    expect(comment?.({ project: 42, iid: 7, note: { body: '' } }).ok).toBe(false);
    expect(comment?.({ project: 42, iid: 7, note: { body: 'x', internal: true } }).ok).toBe(false);
    expect(comment?.({ project: 42, iid: 0, note: { body: 'x' } }).ok).toBe(false);
    expect(comment?.({ project: 42, note: { body: 'x' } }).ok).toBe(false);
    expect(comment?.({ project: 42, iid: 7, note: { body: 'x'.repeat(65536) } }).ok).toBe(false);
    // No combinator at the root (ADR 0026).
    for (const op of config.policy.operations) {
      for (const k of ['anyOf', 'oneOf', 'allOf', 'not']) expect(op.inputSchema).not.toHaveProperty(k);
    }
  });

  it('NFR-17 SEC-5 text GitLab would run as a quick action is refused: no line of a comment or a description starts with a slash', () => {
    const comment = config.validators.get('issues.comment');
    const create = config.validators.get('issues.create');
    const refused = ['/close', 'Done.\n/close', 'Done.\r\n/assign @someone', 'Done.\r/label ~bug', 'Done.\n  /reopen', '\t/promote', 'a\n\n/spend 1h\nb'];
    for (const body of refused) {
      expect(comment?.({ project: 42, iid: 7, note: { body } }).ok, JSON.stringify(body)).toBe(false);
      expect(create?.({ project: 42, issue: { title: 'T', description: body } }).ok, JSON.stringify(body)).toBe(false);
    }
    const allowed = ['See docs/guide.md and src/index.ts', 'either/or\nand/or', 'Path: /etc/hosts', 'line one\n\nline three', '- /not at the start'];
    for (const body of allowed) {
      expect(comment?.({ project: 42, iid: 7, note: { body } }).ok, JSON.stringify(body)).toBe(true);
      expect(create?.({ project: 42, issue: { title: 'T', description: body } }).ok, JSON.stringify(body)).toBe(true);
    }
    // The longest texts are decided without the pattern running away.
    const long = `${'word '.repeat(13_000)}\n${' '.repeat(500)}end`;
    expect(long.length).toBeLessThanOrEqual(65_535);
    const started = Date.now();
    expect(comment?.({ project: 42, iid: 7, note: { body: long } }).ok).toBe(true);
    expect(comment?.({ project: 42, iid: 7, note: { body: `${' '.repeat(65_000)}/close` } }).ok).toBe(false);
    expect(comment?.({ project: 42, iid: 7, note: { body: `${'\n'.repeat(65_000)}/close` } }).ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  describe('NFR-17 replay through the adapter (fake upstream)', () => {
    let reads: FakeUpstream;
    let writes: FakeUpstream;
    let readConfig: LoadedConfiguration;
    let writeConfig: LoadedConfiguration;
    let readReplay: Awaited<ReturnType<typeof replayRecordings>>;
    let writeReplay: Awaited<ReturnType<typeof replayRecordings>>;

    beforeAll(async () => {
      reads = await startFakeUpstream();
      writes = await startFakeUpstream();
      readConfig = await loadPreset(reads.url);
      writeConfig = await loadPreset(writes.url);
      readReplay = await replayRecordings(reads, RECORDINGS);
      writeReplay = await replayRecordings(writes, WRITE_RECORDINGS);
    });
    afterAll(async () => {
      readReplay.assertAllUsed();
      writeReplay.assertAllUsed();
      await reads.close();
      await writes.close();
    });

    /** The requests sent since `before`, each checked for the PRIVATE-TOKEN header and no bearer header. */
    function sentSince(upstream: FakeUpstream, before: number): FakeUpstream['requests'] {
      const sent = upstream.requests.slice(before);
      for (const r of sent) {
        expect(r.headers['private-token']).toBe(FAKE_TOKEN);
        expect(r.headers.authorization).toBeUndefined();
      }
      return sent;
    }

    it.each(LIST_CASES)('NFR-17 issues.list $name: sends the recorded request and maps the root array', async (c) => {
      expect(readConfig.validators.get('issues.list')?.(c.args).ok).toBe(true);
      const before = reads.requests.length;
      const outcome = await contractRead({
        adapter: createOpenApiAdapter(),
        connection: settingsOf(readConfig),
        binding: httpBindingOf(readConfig, 'issues.list'),
        args: c.args,
        credential,
      });
      expect(readReplay.unexpected).toEqual([]);
      expect(sentSince(reads, before)).toHaveLength(1);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const items = outcome.items ?? [];
      expect(items.map((i) => i.iid)).toEqual(c.iids);
      // Projection keeps exactly the requested fields (POL-3): the author and the description are not returned.
      for (const item of items) expect(Object.keys(item).sort()).toEqual([...(c.args.fields as string[])].sort());
    });

    it('NFR-17 issues.get sends GET /api/v4/projects/{id}/issues/{iid} and returns the requested fields of the one issue', async () => {
      const args = { project: 42, iid: 7, fields: ['iid', 'title', 'state', 'labels', 'web_url'] };
      expect(readConfig.validators.get('issues.get')?.(args).ok).toBe(true);
      const before = reads.requests.length;
      const outcome = await contractRead({
        adapter: createOpenApiAdapter(),
        connection: settingsOf(readConfig),
        binding: httpBindingOf(readConfig, 'issues.get'),
        args,
        credential,
      });
      expect(readReplay.unexpected).toEqual([]);
      const sent = sentSince(reads, before);
      expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/v4/projects/42/issues/7']);
      expect(outcome).toMatchObject({
        ok: true,
        value: {
          iid: 7,
          title: 'Checkout button overlaps the footer',
          state: 'opened',
          labels: ['bug', 'frontend'],
          web_url: 'https://gitlab.example.test/acme/website/-/issues/7',
        },
      });
      if (outcome.ok) expect(Object.keys(outcome.value as Record<string, unknown>).sort()).toEqual([...args.fields].sort());
    });

    it('NFR-17 OPS-5 issues.set_state closes one issue and reopens another through the code writer, one PUT per record', async () => {
      const before = writes.requests.length;
      const outcomes = await contractWrite({
        adapter: createOpenApiAdapter(),
        connection: settingsOf(writeConfig),
        binding: codeBindingOf(writeConfig, 'issues.set_state'),
        codeOperation: writeConfig.codeOperations.get('issues.set_state'),
        // The records as core builds them: the id and the carried project from the read, then the new state.
        records: [
          { iid: 7, project_id: 42, state: 'closed' },
          { iid: 9, project_id: 42, state: 'opened' },
        ],
        args: { project: 42, iids: ['7', '9'], changes: { state: 'closed' } },
        credential,
      });
      expect(writeReplay.unexpected).toEqual([]);
      expect(outcomes).toEqual(['ok', 'ok']);
      const sent = sentSince(writes, before);
      expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual(['PUT /api/v4/projects/42/issues/7', 'PUT /api/v4/projects/42/issues/9']);
      expect(sent.map((r) => JSON.parse(r.body) as unknown)).toEqual([{ state_event: 'close' }, { state_event: 'reopen' }]);
    });

    it('NFR-17 issues.create sends the issue object as the body of POST /api/v4/projects/{id}/issues, once', async () => {
      const args = { project: 42, issue: { title: 'Add a sitemap', description: 'Search engines ask for one.\nSee the audit of January.', labels: ['seo'] } };
      expect(writeConfig.validators.get('issues.create')?.(args).ok).toBe(true);
      const before = writes.requests.length;
      const outcome = await createOpenApiAdapter().callOnce({
        connection: settingsOf(writeConfig),
        target: { kind: 'http', mapping: httpBindingOf(writeConfig, 'issues.create').mapping },
        args,
        credential,
        beforeSend: () => Promise.resolve(),
      });
      expect(writeReplay.unexpected).toEqual([]);
      expect(outcome).toMatchObject({ result: 'accepted', status: 201 });
      const sent = sentSince(writes, before);
      expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/v4/projects/42/issues']);
      expect(JSON.parse(sent[0]?.body ?? 'null')).toEqual(args.issue);
    });

    it('NFR-17 issues.comment sends the note as the body of POST /api/v4/projects/{id}/issues/{iid}/notes, once', async () => {
      const args = { project: 42, iid: 7, note: { body: 'Reproduced on the staging shop.' } };
      expect(writeConfig.validators.get('issues.comment')?.(args).ok).toBe(true);
      const before = writes.requests.length;
      const outcome = await createOpenApiAdapter().callOnce({
        connection: settingsOf(writeConfig),
        target: { kind: 'http', mapping: httpBindingOf(writeConfig, 'issues.comment').mapping },
        args,
        credential,
        beforeSend: () => Promise.resolve(),
      });
      expect(writeReplay.unexpected).toEqual([]);
      expect(outcome).toMatchObject({ result: 'accepted', status: 201 });
      const sent = sentSince(writes, before);
      expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/v4/projects/42/issues/7/notes']);
      expect(JSON.parse(sent[0]?.body ?? 'null')).toEqual(args.note);
    });
  });

  it('NFR-17 SEC-3 no recording and no spec holds a token, and every host in the package is an example host', async () => {
    await recordingsFreeOf(RECORDINGS, ['glpat-', 'eyJ', '"authorization"', '"private-token"', FAKE_TOKEN]);
    await recordingsFreeOf(join(PRESET_DIR, 'spec'), ['glpat-', 'eyJ', FAKE_TOKEN]);
    const files = [...(await filesBelow(RECORDINGS)), ...(await filesBelow(join(PRESET_DIR, 'spec'))), join(PRESET_DIR, 'preset.yaml'), join(PRESET_DIR, 'README.md')];
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      for (const [, host] of text.matchAll(/https?:\/\/([^/\s"'`)]+)/g)) expect(host, file).toMatch(/\.example\.test$/);
    }
  });
});
