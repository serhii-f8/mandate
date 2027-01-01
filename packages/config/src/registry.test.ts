// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeResolver, fakeCatalogEntry } from '@mandate/testing';
import { formatIssue, type ConfigIssue } from './issues.js';
import type { CatalogEntry } from '@mandate/connector-sdk';
import type { HttpOperationBinding } from './registry.js';
import { loadConfigurationDirectory, loadConfigurationSources, type LoadedConfiguration, type LoadOptions, type LoadResult } from './load.js';
import { FIXTURE_CONFIG, FIXTURE_PRESET_FILE, loadCodeFixture, presetWithoutUpdate } from '../test/code-fixture.js';

const FIXTURES = fileURLToPath(new URL('../test/fixtures', import.meta.url));
const PRESET_DIRS = [join(FIXTURES, 'preset-dir')];

function shopCatalog() {
  return [
    fakeCatalogEntry('shop', { operationId: 'listItems', method: 'GET', path: '/items', query: ['brand'], summary: 'List items' }),
    fakeCatalogEntry('shop', { operationId: 'getItem', method: 'GET', path: '/items/{sku}' }),
    fakeCatalogEntry('shop', { operationId: 'deleteItem', method: 'DELETE', path: '/items/{sku}' }),
  ];
}

const resolver = (): FakeResolver => new FakeResolver({ shop: shopCatalog() });

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** Copies a fixture directory to a temporary one, then writes (or with `null` deletes) files. */
async function fixture(name: string, files: Record<string, string | null> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mandate-registry-'));
  dirs.push(dir);
  await cp(join(FIXTURES, name), dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    if (text === null) await rm(join(dir, file));
    else await writeFile(join(dir, file), text);
  }
  return dir;
}

/** A copy of the preset directory, so a test can change the preset. */
async function presetDir(files: Record<string, string | null> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mandate-presets-'));
  dirs.push(dir);
  await cp(join(FIXTURES, 'preset-dir'), dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    if (text === null) await rm(join(dir, 'fake-preset', file));
    else await writeFile(join(dir, 'fake-preset', file), text);
  }
  return dir;
}

function ok(result: LoadResult): LoadedConfiguration {
  if (!result.ok) throw new Error(result.issues.map(formatIssue).join('\n'));
  return result.configuration;
}

/** The HTTP binding of an operation; throws for an MCP binding or none. */
function httpBinding(config: LoadedConfiguration, id: string): HttpOperationBinding {
  const binding = config.bindings.get(id);
  if (binding?.kind !== 'http') throw new Error(`${id} has no HTTP binding`);
  return binding;
}

function issues(result: LoadResult): readonly ConfigIssue[] {
  if (result.ok) throw new Error('expected issues');
  return result.issues;
}

const BASE = `version: 1
connections:
  - id: shop
    adapter: openapi
    base_url: https://shop.example.test/api
    credential_ref: shop-token
    auth: { scheme: bearer }
`;
const SEARCH = `version: 1
operations:
  - id: shop.search
    connection: shop
    risk: read
    description: Search.
    upstream:
      method: GET
      path: /items
      query: { q: { arg: q }, "searchCriteria[pageSize]": { arg: page_size, default: 20 }, fixed: literal }
      response: { items: items, total: total_count, fields_from_arg: fields }
    input_schema:
      type: object
      properties: { q: { type: string }, page_size: { type: integer }, fields: { type: array, items: { type: string } } }
      required: [fields]
    fields_arg: fields
`;

function sources(files: Record<string, string>, options: LoadOptions = {}): Promise<LoadResult> {
  return loadConfigurationSources(
    Object.entries({ 'base.yaml': BASE, 'search.yaml': SEARCH, ...files }).map(([file, text]) => ({ file, text })),
    options,
  );
}

describe('OPS-1 operations are enabled only by configuration or an applied preset', () => {
  it('enables the operations of a preset bound to a connection, with the preset as source', async () => {
    const config = ok(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(config.policy.operations.map((o) => [o.id, o.source, o.connection, o.toolName])).toEqual([
      ['fake.search_items', 'preset:fake', 'shop', 'fake.search_items'],
      ['fake.get_item', 'preset:fake', 'shop', 'fake.get_item'],
    ]);
    expect(config.bindings.get('fake.get_item')).toEqual({
      kind: 'http',
      connection: 'shop',
      mapping: { operation: 'getItem', method: 'GET', path: '/items/{sku}', pathParams: { sku: { arg: 'sku' } }, query: {}, headers: {}, response: { maxItems: 100 } },
    });
    expect(httpBinding(config, 'fake.search_items').mapping).toMatchObject({
      method: 'GET',
      path: '/items',
      query: { brand: { arg: 'brand' } },
      response: { items: 'items', total: 'total', fieldsFromArg: 'fields', maxItems: 100 },
    });
    expect(config.specChecksSkipped).toBe(false);
  });

  it('registers catalog entries that no operation references as disabled, never as operations', async () => {
    const config = ok(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(config.disabled).toEqual([{ key: 'shop:deleteItem', connection: 'shop', method: 'DELETE', path: '/items/{sku}', operationId: 'deleteItem' }]);
    expect(config.policy.operations.map((o) => o.id)).not.toContain('shop:deleteItem');
  });

  it('skips preset loading without preset directories, without reporting preset operations as undefined', async () => {
    const config = ok(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver() }));
    expect(config.presetChecksSkipped).toBe(true);
    expect(config.policy.operations).toEqual([]);
    expect(config.credentialRefs.has('shop-token')).toBe(false);
    const full = ok(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(full.presetChecksSkipped).toBe(false);
  });

  it('does not enable the operations of a preset that no connection binds', async () => {
    const dir = await fixture('with-preset', {
      'config.yaml': `version: 1
presets:
  - { id: fake, package: "@mandate/fake-preset" }
connections:
  - { id: shop, adapter: openapi, base_url: https://shop.example.test/api }
`,
    });
    const config = ok(await loadConfigurationDirectory(dir, { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(config.policy.operations).toEqual([]);
  });

  it('removes an operation disabled by an override and lists it as disabled', async () => {
    const dir = await fixture('with-preset', { 'overrides.yaml': 'version: 1\noverrides:\n  - { operation: fake.get_item, enabled: false }\n' });
    const config = ok(await loadConfigurationDirectory(dir, { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(config.policy.operations.map((o) => o.id)).toEqual(['fake.search_items']);
    expect(config.bindings.has('fake.get_item')).toBe(false);
    expect(config.disabled).toEqual([
      { key: 'fake.get_item', connection: 'shop', method: 'GET', path: '/items/{sku}', operationId: 'getItem' },
      { key: 'shop:deleteItem', connection: 'shop', method: 'DELETE', path: '/items/{sku}', operationId: 'deleteItem' },
    ]);
  });

  it('lists an operation disabled while its spec is unresolved with an unknown method and path', async () => {
    const dir = await fixture('derived', { 'overrides.yaml': 'version: 1\noverrides:\n  - { operation: shop.get_item, enabled: false }\n' });
    const config = ok(await loadConfigurationDirectory(dir));
    expect(config.disabled).toEqual([{ key: 'shop.get_item', connection: 'shop', method: 'unknown', path: 'unknown' }]);
  });
});

describe('MCP-9 tool names and descriptions can be overridden', () => {
  it('applies tool name, title and description; grants keep the operation ID', async () => {
    const dir = await fixture('with-preset', {
      'overrides.yaml': `version: 1
overrides:
  - operation: fake.search_items
    tool_name: catalog.find_items
    title: Find items
    description: Find items of your brand.
`,
    });
    const config = ok(await loadConfigurationDirectory(dir, { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(config.policy.operations[0]).toMatchObject({
      id: 'fake.search_items',
      toolName: 'catalog.find_items',
      title: 'Find items',
      description: 'Find items of your brand.',
    });
    expect(config.policy.roles[0]?.grants[0]?.operation).toBe('fake.search_items');
  });

  it('rejects a tool name another enabled operation already has', async () => {
    const dir = await fixture('with-preset', { 'overrides.yaml': 'version: 1\noverrides:\n  - { operation: fake.get_item, tool_name: fake.search_items }\n' });
    const found = issues(await loadConfigurationDirectory(dir, { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(found).toEqual([expect.objectContaining({ file: 'overrides.yaml', path: 'overrides[0].tool_name', line: 3 })]);
    expect(found[0]?.message).toMatch(/duplicate tool name/);
  });

  it('rejects a tool name reserved for a built-in tool', async () => {
    const dir = await fixture('with-preset', { 'overrides.yaml': 'version: 1\noverrides:\n  - { operation: fake.get_item, tool_name: ping }\n' });
    const found = issues(await loadConfigurationDirectory(dir, { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(found).toEqual([expect.objectContaining({ path: 'overrides[0].tool_name', message: 'is reserved for a built-in tool' })]);
  });

  it('rejects an override of an unknown operation, a duplicate override and an invalid tool name', async () => {
    const found = issues(
      await sources({
        'overrides.yaml': `version: 1
overrides:
  - { operation: shop.nope, title: Nope }
  - { operation: shop.search, title: One }
  - { operation: shop.search, title: Two }
`,
      }),
    );
    expect(found.map((i) => i.path)).toEqual(['overrides[0].operation', 'overrides[2].operation']);
    const invalid = issues(await sources({ 'overrides.yaml': 'version: 1\noverrides:\n  - { operation: shop.search, tool_name: Not A Name }\n' }));
    expect(invalid).toEqual([expect.objectContaining({ path: 'overrides[0].tool_name', message: 'has an invalid format' })]);
  });
});

describe('CONN-2 derived input schema from the spec', () => {
  it('gives an operation without input_schema the derived schema, a compiled validator and the default mapping', async () => {
    const fake = resolver();
    const dir = join(FIXTURES, 'derived');
    const config = ok(await loadConfigurationDirectory(dir, { resolver: fake }));
    const get = config.policy.operations.find((o) => o.id === 'shop.get_item');
    expect(get?.inputSchema).toEqual(shopCatalog()[1]?.inputSchema);
    const validate = config.validators.get('shop.get_item');
    expect(validate?.({ sku: 'A-1' })).toEqual({ ok: true });
    expect(validate?.({})).toMatchObject({ ok: false });
    expect(httpBinding(config, 'shop.get_item').mapping).toEqual({ ...shopCatalog()[1]?.defaultMapping, operation: 'getItem' });
    expect(httpBinding(config, 'shop.list_items').mapping.response).toEqual({ items: 'items', maxItems: 100 });
    expect(config.disabled.map((d) => d.key)).toEqual(['shop:deleteItem']);

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.spec).toEqual({ file: join(dir, 'specs', 'shop.json') });
    expect(fake.calls[0]?.include).toEqual(['listItems', 'getItem', 'deleteItem']);
    expect(config.connectionSettings.get('shop')).toEqual({
      id: 'shop',
      kind: 'openapi',
      baseUrl: 'https://shop.example.test/api',
      timeoutMs: 10_000,
      retry: { maxAttempts: 3, initialBackoffMs: 200 },
      maxConcurrency: 4,
      allowPrivateNetwork: false,
      extraHosts: [],
    });
  });

  it('CONN-6 converts rate.requests_per_second to minIntervalMs and omits the key without rate', async () => {
    const yaml = (rate: string) => `version: 1
connections:
  - id: shop
    adapter: openapi
    base_url: https://shop.example.test/api
    openapi: { spec: https://specs.example.test/shop.json }${rate}
`;
    const paced = ok(await sources({ 'base.yaml': yaml('\n    rate: { requests_per_second: 2 }') }));
    expect(paced.connectionSettings.get('shop')?.minIntervalMs).toBe(500);
    const plain = ok(await sources({ 'base.yaml': yaml('') }));
    expect(plain.connectionSettings.get('shop')).not.toHaveProperty('minIntervalMs');
  });

  it('keeps a placeholder schema and reports skipped spec checks without a resolver', async () => {
    const config = ok(await loadConfigurationDirectory(join(FIXTURES, 'derived')));
    expect(config.specChecksSkipped).toBe(true);
    expect(config.policy.operations.find((o) => o.id === 'shop.get_item')?.inputSchema).toEqual({ type: 'object', additionalProperties: false });
    expect(config.bindings.has('shop.get_item')).toBe(false);
  });

  it('binds method and path mappings without a resolver and converts connection settings', async () => {
    const config = ok(
      await sources({
        'base.yaml': `version: 1
connections:
  - id: shop
    adapter: openapi
    base_url: https://shop.example.test/api
    credential_ref: shop-oauth
    auth: { scheme: oauth_client_credentials, token_url: https://idp.example.test/token, scopes: [read] }
    openapi: { spec: https://specs.example.test/shop.json }
    timeout_ms: 5000
    retry: { max_attempts: 2, initial_backoff_ms: 50 }
    max_concurrency: 8
    allow_private_network: true
`,
      }),
    );
    expect(config.specChecksSkipped).toBe(true);
    expect(config.bindings.get('shop.search')).toEqual({
      kind: 'http',
      connection: 'shop',
      mapping: {
        method: 'GET',
        path: '/items',
        pathParams: {},
        query: { q: { arg: 'q' }, 'searchCriteria[pageSize]': { arg: 'page_size', default: 20 }, fixed: 'literal' },
        headers: {},
        response: { items: 'items', total: 'total_count', fieldsFromArg: 'fields', maxItems: 100 },
      },
    });
    expect(config.connectionSettings.get('shop')).toEqual({
      id: 'shop',
      kind: 'openapi',
      baseUrl: 'https://shop.example.test/api',
      auth: { scheme: 'oauth_client_credentials', tokenUrl: 'https://idp.example.test/token', scopes: ['read'] },
      credentialRef: 'shop-oauth',
      timeoutMs: 5000,
      retry: { maxAttempts: 2, initialBackoffMs: 50 },
      maxConcurrency: 8,
      allowPrivateNetwork: true,
      extraHosts: ['specs.example.test'],
    });
    expect(config.credentialRefs.get('shop-oauth')).toEqual({ scheme: 'oauth_client_credentials', connections: ['shop'], notifications: [] });
  });

  it('covers spec files in the hash', async () => {
    const dir = await fixture('derived');
    const before = ok(await loadConfigurationDirectory(dir, { resolver: resolver() })).hash;
    expect(ok(await loadConfigurationDirectory(join(FIXTURES, 'derived'), { resolver: resolver() })).hash).toBe(before);
    await writeFile(join(dir, 'specs', 'shop.json'), '{"openapi":"3.0.3","info":{"title":"x","version":"2"},"paths":{}}');
    const after = ok(await loadConfigurationDirectory(dir, { resolver: resolver() })).hash;
    expect(after).not.toBe(before);
  });

  it('covers preset files in the hash', async () => {
    const presets = await presetDir();
    const before = ok(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: [presets] })).hash;
    await writeFile(join(presets, 'fake-preset', 'spec.json'), '{}');
    const after = ok(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: [presets] })).hash;
    expect(after).not.toBe(before);
  });
});

describe('CFG-2 upstream and preset issues are located', () => {
  it('reports an upstream.operation the spec does not have', async () => {
    const dir = await fixture('derived', {
      'config.yaml': (await readFile(join(FIXTURES, 'derived', 'config.yaml'), 'utf8')).replace(
        'operation: getItem',
        'operation: getNothing',
      ),
    });
    const found = issues(await loadConfigurationDirectory(dir, { resolver: resolver() }));
    expect(found).toEqual([expect.objectContaining({ file: 'config.yaml', path: 'operations[1].upstream.operation', line: 17 })]);
    expect(found[0]?.message).toBe("is not an operation of the connection's spec");
  });

  it('reports a template argument that is not in input_schema', async () => {
    const found = issues(await sources({ 'search.yaml': SEARCH.replace('q: { arg: q }', 'q: { arg: query }') }));
    expect(found).toEqual([expect.objectContaining({ file: 'search.yaml', path: 'operations[0].upstream.query.q', message: 'names an argument that is not in input_schema' })]);
  });

  it('reports a path placeholder without a path_params entry, and a path_params entry without a placeholder', async () => {
    const found = issues(await sources({ 'search.yaml': SEARCH.replace('path: /items', 'path: /items/{sku}\n      path_params: { id: { arg: q } }') }));
    expect(found.map((i) => [i.path, i.message])).toEqual([
      ['operations[0].upstream.path', 'placeholder {sku} has no path_params entry'],
      ['operations[0].upstream.path_params.id', 'is not a placeholder in path'],
    ]);
  });

  it('reports a fields_from_arg that is not an argument', async () => {
    const found = issues(await sources({ 'search.yaml': SEARCH.replace('fields_from_arg: fields', 'fields_from_arg: columns') }));
    expect(found).toContainEqual(
      expect.objectContaining({ path: 'operations[0].upstream.response.fields_from_arg', message: 'names an argument that is not in input_schema' }),
    );
  });

  it('requires input_schema for method and path, and for explicit templates', async () => {
    const noSchema = SEARCH.replace(/ {4}input_schema:[\s\S]*$/, '');
    const found = issues(await sources({ 'search.yaml': noSchema }));
    expect(found.map((i) => [i.path, i.message])).toContainEqual(['operations[0].input_schema', 'is required for an operation with method and path']);

    const dir = await fixture('derived', {
      'config.yaml': `version: 1
connections:
  - { id: shop, adapter: openapi, base_url: https://shop.example.test/api, openapi: { spec: specs/shop.json } }
operations:
  - { id: shop.get_item, connection: shop, risk: read, description: Get., upstream: { operation: getItem, path_params: { sku: { arg: sku } } } }
`,
    });
    const derived = issues(await loadConfigurationDirectory(dir, { resolver: resolver() }));
    expect(derived).toEqual([expect.objectContaining({ path: 'operations[0].input_schema', message: 'is required when upstream declares templates' })]);
  });

  it('requires exactly one of operation or method and path, and refuses the host header', async () => {
    const both = issues(await sources({ 'search.yaml': SEARCH.replace('method: GET', 'operation: listItems\n      method: GET') }));
    expect(both).toContainEqual(expect.objectContaining({ path: 'operations[0].upstream.operation', message: 'give either operation or method and path, not both' }));
    const neither = issues(await sources({ 'search.yaml': SEARCH.replace('      method: GET\n      path: /items\n', '') }));
    expect(neither).toContainEqual(expect.objectContaining({ path: 'operations[0].upstream.method' }));
    const host = issues(await sources({ 'search.yaml': SEARCH.replace('      path: /items\n', '      path: /items\n      headers: { Host: evil.example.test }\n') }));
    expect(host).toEqual([expect.objectContaining({ path: 'operations[0].upstream.headers.Host', message: 'is set by the platform' })]);
  });

  it('reports upstream.operation on a connection without a spec', async () => {
    const found = issues(await sources({ 'search.yaml': SEARCH.replace('      method: GET\n      path: /items\n', '      operation: listItems\n') }));
    expect(found).toEqual([expect.objectContaining({ path: 'operations[0].upstream.operation', message: 'the connection has no OpenAPI spec' })]);
  });

  it('reports a missing spec file at the connection', async () => {
    const dir = await fixture('derived', { 'specs/shop.json': null });
    const found = issues(await loadConfigurationDirectory(dir, { resolver: resolver() }));
    expect(found).toEqual([{ file: 'config.yaml', path: 'connections[0].openapi.spec', line: 6, column: 16, message: 'spec file cannot be read' }]);
  });

  it('locates resolver issues at the connection that declares the spec', async () => {
    const failing = new FakeResolver({}, { shop: [{ path: ['openapi', 'spec', 'paths', '/items', 'get'], message: 'is not a valid operation' }] });
    const found = issues(await loadConfigurationDirectory(join(FIXTURES, 'derived'), { resolver: failing }));
    expect(found).toEqual([expect.objectContaining({ file: 'config.yaml', path: 'connections[0].openapi.spec.paths./items.get', line: 6, message: 'is not a valid operation' })]);
    const include = issues(await loadConfigurationDirectory(join(FIXTURES, 'derived'), { resolver: new FakeResolver({ shop: shopCatalog().slice(0, 2) }) }));
    expect(include).toEqual([expect.objectContaining({ path: 'connections[0].openapi.include[2]', message: 'matches no operation in the spec' })]);
  });

  it('reports a preset file issue with the package name as file', async () => {
    const text = (await readFile(join(FIXTURES, 'preset-dir', 'fake-preset', 'preset.yaml'), 'utf8')).replace('version: 1', 'version: 2');
    const presets = await presetDir({ 'preset.yaml': text });
    const found = issues(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: [presets] }));
    expect(found).toEqual([expect.objectContaining({ file: '@mandate/fake-preset/preset.yaml', path: 'version', line: 1, column: 1 })]);
  });

  it('reports a package version mismatch, a missing package and a missing preset spec', async () => {
    const mismatch = await fixture('with-preset');
    await writeFile(
      join(mismatch, 'config.yaml'),
      (await readFile(join(mismatch, 'config.yaml'), 'utf8')).replace('version: "0.1.0"', 'version: "0.2.0"'),
    );
    expect(issues(await loadConfigurationDirectory(mismatch, { resolver: resolver(), presetDirs: PRESET_DIRS }))).toEqual([
      expect.objectContaining({ file: 'config.yaml', path: 'presets[0].version', message: 'does not match the installed package version' }),
    ]);
    expect(issues(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: [] }))).toEqual([
      expect.objectContaining({ file: 'config.yaml', path: 'presets[0].package', message: 'is not installed in the preset directories' }),
    ]);
    const noSpec = await presetDir({ 'spec.json': null });
    expect(issues(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: [noSpec] }))).toEqual([
      expect.objectContaining({ file: '@mandate/fake-preset/preset.yaml', path: 'spec', line: 2, message: 'spec file cannot be read' }),
    ]);
  });

  it('refuses a preset spec path outside the preset directory', async () => {
    const text = (await readFile(join(FIXTURES, 'preset-dir', 'fake-preset', 'preset.yaml'), 'utf8')).replace('spec: spec.json', 'spec: ../../etc/passwd.json');
    const presets = await presetDir({ 'preset.yaml': text });
    const found = issues(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: [presets] }));
    expect(found).toEqual([expect.objectContaining({ file: '@mandate/fake-preset/preset.yaml', path: 'spec', message: 'must be a path inside the preset' })]);
  });

  it('CONN-8 refuses an openapi preset bound to a connection that is not openapi', async () => {
    const dir = await fixture('with-preset', {
      'config.yaml': `version: 1
presets:
  - { id: fake, package: "@mandate/fake-preset" }
connections:
  - { id: shop, adapter: mcp, mcp_url: https://shop.example.test/mcp, preset: fake }
`,
    });
    const found = issues(await loadConfigurationDirectory(dir, { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(found).toEqual([expect.objectContaining({ path: 'connections[0].preset', message: 'the preset is for openapi connections' })]);
  });

  it('refuses a preset spec that is a symbolic link out of the preset directory', async () => {
    const presets = await presetDir({ 'spec.json': null });
    await symlink(join(FIXTURES, 'derived', 'specs', 'shop.json'), join(presets, 'fake-preset', 'spec.json'));
    const found = issues(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: [presets] }));
    expect(found).toEqual([expect.objectContaining({ file: '@mandate/fake-preset/preset.yaml', path: 'spec', message: 'must be a path inside the preset' })]);
  });

  it('accepts a preset spec whose name starts with two dots', async () => {
    const text = (await readFile(join(FIXTURES, 'preset-dir', 'fake-preset', 'preset.yaml'), 'utf8')).replace('spec: spec.json', 'spec: ..spec.json');
    const presets = await presetDir({ 'preset.yaml': text, '..spec.json': await readFile(join(FIXTURES, 'preset-dir', 'fake-preset', 'spec.json'), 'utf8') });
    ok(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: [presets] }));
  });

  it('CONN-8 refuses a preset bound to two connections without distinct prefixes', async () => {
    const dir = await fixture('with-preset', {
      'second.yaml': 'version: 1\nconnections:\n  - { id: shop2, adapter: openapi, base_url: https://shop.example.test/api, credential_ref: shop-token, preset: fake }\n',
    });
    const found = issues(await loadConfigurationDirectory(dir, { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(found).toContainEqual(expect.objectContaining({ file: 'second.yaml', path: 'connections[0].preset', message: 'the preset is already bound to connection shop with the same operation prefix' }));
  });

  it('checks the connection test operation', async () => {
    const withTest = (test: string, extraOps = ''): Record<string, string> => ({
      'base.yaml': `${BASE}    test: ${test}\n`,
      'other.yaml': `version: 1
connections:
  - { id: other, adapter: openapi, base_url: https://other.example.test }
operations:
  - { id: other.read, connection: other, risk: read, description: R., upstream: { method: GET, path: /x }, input_schema: { type: object } }
  - { id: shop.write, connection: shop, risk: write_opaque, description: W., upstream: { method: POST, path: /x }, input_schema: { type: object } }
${extraOps}`,
    });
    const okConfig = ok(await sources(withTest('{ operation: shop.search, args: { fields: [sku] } }')));
    expect(okConfig.connectionTests.get('shop')).toEqual({ operation: 'shop.search', args: { fields: ['sku'] } });
    const cases: [string, string][] = [
      ['{ operation: shop.nope }', 'names an operation that is not defined'],
      ['{ operation: shop.write }', 'must be a read operation'],
      ['{ operation: other.read }', 'must be an operation of this connection'],
      ['{ operation: shop.search, args: { fields: 3 } }', "args do not match the operation's input_schema"],
    ];
    for (const [test, message] of cases) {
      const found = issues(await sources(withTest(test)));
      expect(found).toEqual([expect.objectContaining({ file: 'base.yaml', message })]);
      expect(found[0]?.path).toMatch(/^connections\[0\]\.test\./);
    }
  });

  it('uses the preset test when the connection has none', async () => {
    const config = ok(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(config.connectionTests.get('shop')).toEqual({ operation: 'fake.search_items', args: { brand: 'acme', fields: ['sku'] } });
  });

  it('checks auth and credential references', async () => {
    const noAuth = issues(await sources({ 'base.yaml': BASE.replace('    auth: { scheme: bearer }\n', '') }));
    expect(noAuth).toEqual([expect.objectContaining({ path: 'connections[0].credential_ref', message: 'credential_ref requires auth' })]);
    const noRef = issues(await sources({ 'base.yaml': BASE.replace('    credential_ref: shop-token\n', '') }));
    expect(noRef).toEqual([expect.objectContaining({ path: 'connections[0].credential_ref', message: 'is required when auth is set' })]);
    const twoSchemes = issues(
      await sources({
        'more.yaml': 'version: 1\nconnections:\n  - { id: shop2, adapter: openapi, base_url: https://x.example.test, credential_ref: shop-token, auth: { scheme: basic } }\n',
      }),
    );
    expect(twoSchemes).toEqual([
      expect.objectContaining({ file: 'more.yaml', path: 'connections[0].credential_ref', message: 'is used with another auth scheme by connection shop' }),
    ]);
    const shared = ok(
      await sources({
        'more.yaml': 'version: 1\nconnections:\n  - { id: shop2, adapter: openapi, base_url: https://x.example.test, credential_ref: shop-token, auth: { scheme: bearer } }\n',
      }),
    );
    expect(shared.credentialRefs.get('shop-token')).toEqual({ scheme: 'bearer', connections: ['shop', 'shop2'], notifications: [] });
  });

  it('takes the credential scheme from the preset auth default', async () => {
    const config = ok(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: PRESET_DIRS }));
    expect(config.credentialRefs.get('shop-token')).toEqual({ scheme: 'bearer', connections: ['shop'], notifications: [] });
    expect(config.connectionSettings.get('shop')?.auth).toEqual({ scheme: 'bearer' });
  });
});

describe('POL-3 field rules and projection use the same argument', () => {
  it('POL-3 reports fields_arg when response.fields_from_arg names another argument', async () => {
    const text = SEARCH.replace('fields_from_arg: fields', 'fields_from_arg: q');
    const found = issues(await sources({ 'search.yaml': text }));
    expect(found).toContainEqual(
      expect.objectContaining({ path: 'operations[0].fields_arg', message: 'must equal upstream.response.fields_from_arg, so the response is projected by the same argument' }),
    );
  });

  it('POL-3 reports fields_arg when the mapping projects nothing', async () => {
    const found = issues(await sources({ 'search.yaml': SEARCH.replace(', fields_from_arg: fields', '') }));
    expect(found).toEqual([
      expect.objectContaining({ path: 'operations[0].fields_arg', message: 'must equal upstream.response.fields_from_arg, so the response is projected by the same argument' }),
    ]);
  });

  it('POL-3 reports fields_from_arg without fields_arg', async () => {
    const found = issues(await sources({ 'search.yaml': SEARCH.replace('    fields_arg: fields\n', '') }));
    expect(found).toEqual([
      expect.objectContaining({ path: 'operations[0].upstream.response.fields_from_arg', message: 'requires fields_arg naming the same argument' }),
    ]);
  });

  it('POL-3 reports fields_arg on a derived operation with the default mapping', async () => {
    const dir = await fixture('derived', {
      'config.yaml': (await readFile(join(FIXTURES, 'derived', 'config.yaml'), 'utf8')).replace(
        '    upstream: { operation: getItem }',
        '    upstream: { operation: getItem }\n    fields_arg: sku',
      ),
    });
    const found = issues(await loadConfigurationDirectory(dir, { resolver: resolver() }));
    expect(found).toEqual([
      expect.objectContaining({ path: 'operations[1].fields_arg', message: 'must equal upstream.response.fields_from_arg, so the response is projected by the same argument' }),
    ]);
  });
});

describe('OPS-1 EXE-4 bindings of opaque operations', () => {
  const opaque = (risk: string, upstream: string): string => `version: 1
operations:
  - id: shop.send
    connection: shop
    risk: ${risk}
    description: Send.
    upstream:
${upstream}
    input_schema: { type: object, properties: { skus: { type: array, items: { type: string } } } }
`;
  const POST = '      method: POST\n      path: /send';
  const BULK = `      bulk:
        body: { wrap: item }
        batch_id: bulk_uuid
        status: { method: GET, path: '/bulk/{batch_id}/status', items: ops, index: id, state: status, states: { ok: [1], retriable: [2], failed: [3], open: [4] } }`;
  const GET_MESSAGE = 'must not be GET for a write without a manifest';

  it('OPS-1 a write_opaque OpenAPI binding must not be GET', async () => {
    const byMethod = issues(await sources({ 'send.yaml': opaque('write_opaque', '      method: GET\n      path: /send') }));
    expect(byMethod).toEqual([expect.objectContaining({ path: 'operations[0].upstream.method', message: GET_MESSAGE })]);
    const destructive = issues(await sources({ 'send.yaml': opaque('destructive', '      method: GET\n      path: /send') }));
    expect(destructive).toEqual([expect.objectContaining({ path: 'operations[0].upstream.method', message: GET_MESSAGE })]);
    const loaded = await sources({ 'send.yaml': opaque('write_opaque', POST) });
    expect(loaded.ok, JSON.stringify(loaded.ok ? [] : loaded.issues)).toBe(true);
  });

  it('OPS-1 a write_opaque binding derived from a GET spec operation is refused at upstream.operation', async () => {
    const dir = await fixture('derived', {
      'config.yaml': (await readFile(join(FIXTURES, 'derived', 'config.yaml'), 'utf8')).replace('risk: read', 'risk: write_opaque'),
    });
    const found = issues(await loadConfigurationDirectory(dir, { resolver: resolver() }));
    expect(found).toEqual([expect.objectContaining({ path: 'operations[0].upstream.operation', message: GET_MESSAGE })]);
  });

  it('OPS-1 a destructive operation without a manifest cannot have bulk', async () => {
    const found = issues(await sources({ 'send.yaml': opaque('destructive', `${POST}\n${BULK}`) }));
    expect(found).toEqual([expect.objectContaining({ path: 'operations[0].upstream.bulk', message: 'requires a manifest' })]);
  });

  it('EXE-4 SEC-2 idempotency cannot take the connection api_key header', async () => {
    const apiKey = BASE.replace('auth: { scheme: bearer }', 'auth: { scheme: api_key, header: X-Api-Key }');
    const found = issues(await sources({ 'base.yaml': apiKey, 'send.yaml': opaque('write_opaque', `${POST}\n      idempotency: { header: x-api-key }`) }));
    expect(found).toEqual([expect.objectContaining({ file: 'send.yaml', path: 'operations[0].upstream.idempotency.header', message: 'is set by the platform' })]);
    ok(await sources({ 'base.yaml': apiKey, 'send.yaml': opaque('write_opaque', `${POST}\n      idempotency: { header: Idempotency-Key }`) }));
  });

  it('EXE-4 idempotency cannot name a header parameter derived from the spec', async () => {
    const withHeader = (entry: CatalogEntry): CatalogEntry =>
      entry.operationId === 'deleteItem' ? { ...entry, defaultMapping: { ...entry.defaultMapping, headers: { 'Idempotency-Key': { arg: 'key' } } } } : entry;
    const headed = new FakeResolver({ shop: shopCatalog().map(withHeader) });
    const derivedText = await readFile(join(FIXTURES, 'derived', 'config.yaml'), 'utf8');
    const config = (header: string): Promise<string> =>
      fixture('derived', {
        'config.yaml': derivedText.replace('risk: read\n    description: Get one item.', 'risk: write_opaque\n    description: Delete one item.').replace(
          'upstream: { operation: getItem }',
          `upstream: { operation: deleteItem, idempotency: { header: ${header} } }`,
        ),
      });
    const found = issues(await loadConfigurationDirectory(await config('idempotency-key'), { resolver: headed }));
    expect(found).toEqual([expect.objectContaining({ path: 'operations[1].upstream.idempotency.header', message: 'is already declared in headers' })]);
    ok(await loadConfigurationDirectory(await config('X-Request-Key'), { resolver: headed }));
  });

  it('EXE-4 idempotency is allowed only on opaque operations', async () => {
    const IDEMPOTENT = `${POST}\n      idempotency: { header: Idempotency-Key }`;
    for (const risk of ['write_opaque', 'destructive']) {
      const config = ok(await sources({ 'send.yaml': opaque(risk, IDEMPOTENT) }));
      expect(httpBinding(config, 'shop.send').mapping.idempotency).toEqual({ header: 'Idempotency-Key' });
    }
    const dir = await fixture('derived', {
      'config.yaml': (await readFile(join(FIXTURES, 'derived', 'config.yaml'), 'utf8'))
        .replace('risk: read\n    description: Get one item.', 'risk: write_opaque\n    description: Delete one item.')
        .replace('upstream: { operation: getItem }', 'upstream: { operation: deleteItem, idempotency: { header: Idempotency-Key } }'),
    });
    const derived = ok(await loadConfigurationDirectory(dir, { resolver: resolver() }));
    expect(httpBinding(derived, 'shop.get_item').mapping).toMatchObject({ method: 'DELETE', idempotency: { header: 'Idempotency-Key' } });
    const read = SEARCH.replace('      path: /items\n', '      path: /items\n      idempotency: { header: Idempotency-Key }\n');
    const found = issues(await sources({ 'search.yaml': read }));
    expect(found).toEqual([
      expect.objectContaining({ path: 'operations[0].upstream.idempotency', message: 'is allowed only on write_opaque operations and destructive operations without a manifest' }),
    ]);
  });
});

describe('MCP-4 read operations use GET; writes need change-sets', () => {
  const MESSAGE = 'read operations must use GET; writes need change-sets';

  it('MCP-4 reports a configured read operation with another method', async () => {
    const found = issues(await sources({ 'search.yaml': SEARCH.replace('method: GET', 'method: POST') }));
    expect(found).toEqual([expect.objectContaining({ path: 'operations[0].risk', message: MESSAGE })]);
  });

  it('MCP-4 reports a derived read operation whose spec method is not GET', async () => {
    const dir = await fixture('derived', {
      'config.yaml': (await readFile(join(FIXTURES, 'derived', 'config.yaml'), 'utf8')).replace('operation: getItem', 'operation: deleteItem'),
    });
    const found = issues(await loadConfigurationDirectory(dir, { resolver: resolver() }));
    expect(found).toEqual([expect.objectContaining({ path: 'operations[1].risk', message: MESSAGE })]);
  });

  it('MCP-4 reports a preset read operation whose spec method is not GET', async () => {
    const text = (await readFile(join(FIXTURES, 'preset-dir', 'fake-preset', 'preset.yaml'), 'utf8')).replace('operation: getItem', 'operation: deleteItem');
    const presets = await presetDir({ 'preset.yaml': text });
    const found = issues(await loadConfigurationDirectory(join(FIXTURES, 'with-preset'), { resolver: resolver(), presetDirs: [presets] }));
    expect(found).toEqual([expect.objectContaining({ file: '@mandate/fake-preset/preset.yaml', path: 'operations[1].risk', message: MESSAGE })]);
  });
});

describe('POL-2 scope arguments are sent upstream', () => {
  const ROLE = `version: 1
roles:
  - id: viewer
    grants:
      - { operation: shop.search, scope: { page_size: [10] } }
`;

  it('POL-2 accepts a scope on an argument a template sends', async () => {
    ok(await sources({ 'roles.yaml': ROLE }));
  });

  it('POL-2 reports a scope argument no template of the mapping references', async () => {
    const text = SEARCH.replace('page_size: { type: integer }', 'page_size: { type: integer }, region: { type: string }');
    const found = issues(await sources({ 'search.yaml': text, 'roles.yaml': ROLE.replace('page_size: [10]', 'region: [eu]') }));
    expect(found).toEqual([
      expect.objectContaining({ file: 'roles.yaml', path: 'roles[0].grants[0].scope.region', message: 'scope argument region is not sent upstream by operation shop.search' }),
    ]);
  });

  it('POL-2 accepts any scope argument of a derived operation (the default mapping sends every parameter)', async () => {
    const dir = await fixture('derived', {
      'config.yaml': (await readFile(join(FIXTURES, 'derived', 'config.yaml'), 'utf8')) + 'roles:\n  - { id: viewer, grants: [{ operation: shop.get_item, scope: { sku: [A-1] } }] }\n',
    });
    ok(await loadConfigurationDirectory(dir, { resolver: resolver() }));
  });
});

describe('CFG-5 credentials stay out of configuration', () => {
  it('rejects secret material in auth and never echoes it', async () => {
    const found = issues(await sources({ 'base.yaml': BASE.replace('auth: { scheme: bearer }', 'auth: { scheme: bearer, token: hunter2-value }') }));
    expect(found).toContainEqual(expect.objectContaining({ path: 'connections[0].auth.token', message: 'secrets never appear in configuration; reference a credential by name' }));
    expect(found).toContainEqual(expect.objectContaining({ path: 'connections[0].auth', message: 'unknown key: token' }));
    expect(found.map(formatIssue).join('\n')).not.toContain('hunter2-value');
  });

  it('accepts token_url and manage_credentials, which name no secret', async () => {
    const result = await sources({
      'base.yaml': BASE.replace('auth: { scheme: bearer }', 'auth: { scheme: oauth_client_credentials, token_url: https://idp.example.test/token }'),
      'roles.yaml': 'version: 1\nroles:\n  - { id: admin, grants: [], manage_credentials: [shop-token] }\n',
    });
    expect(result.ok).toBe(true);
  });

  it('scans connection test argument values, not argument names', async () => {
    const op = SEARCH.replace('properties: { q: { type: string }', 'properties: { page_token: { type: string }, q: { type: string }');
    const accepted = await sources({ 'base.yaml': `${BASE}    test: { operation: shop.search, args: { page_token: abc, fields: [sku] } }\n`, 'search.yaml': op });
    expect(accepted.ok).toBe(true);
    const nested = issues(await sources({ 'base.yaml': `${BASE}    test: { operation: shop.search, args: { q: { password: hunter2-value }, fields: [sku] } }\n`, 'search.yaml': op }));
    expect(nested).toContainEqual(expect.objectContaining({ path: 'connections[0].test.args.q.password' }));
  });

  it('rejects a token URL with credentials in it', async () => {
    const found = issues(await sources({ 'base.yaml': BASE.replace('auth: { scheme: bearer }', 'auth: { scheme: oauth_client_credentials, token_url: "https://u:hunter2-value@idp.example.test/token" }') }));
    expect(found).toEqual([expect.objectContaining({ path: 'connections[0].auth.token_url' })]);
    expect(found.map(formatIssue).join('\n')).not.toContain('hunter2-value');
  });
});

describe('SEC-1 manage_credentials names only known credential references', () => {
  it('maps roles to the references they manage', async () => {
    const config = ok(
      await sources({
        'roles.yaml': `version: 1
roles:
  - { id: admin, grants: [], manage_credentials: [shop-token] }
  - { id: root, grants: [], manage_credentials: ["*"] }
  - { id: viewer, grants: [] }
`,
      }),
    );
    expect([...config.credentialManagers]).toEqual([
      ['admin', ['shop-token']],
      ['root', ['*']],
    ]);
  });

  it('UI-5 rejects a reference no connection or notification uses', async () => {
    const found = issues(await sources({ 'roles.yaml': 'version: 1\nroles:\n  - { id: admin, grants: [], manage_credentials: [shop-token, ghost] }\n' }));
    expect(found).toEqual([
      expect.objectContaining({ file: 'roles.yaml', path: 'roles[0].manage_credentials[1]', message: 'names a credential that no connection or notification uses' }),
    ]);
  });

  it('UI-5 accepts a webhook notification credential and rejects an undeclared one', async () => {
    const config = ok(
      await sources({
        'roles.yaml': `version: 1
roles:
  - { id: admin, grants: [], manage_credentials: [chat-hook] }
notifications:
  - { id: chat, kind: webhook, url_credential_ref: chat-hook, allowed_hosts: [hooks.example.test] }
`,
      }),
    );
    expect(config.credentialManagers.get('admin')).toEqual(['chat-hook']);
    const found = issues(await sources({ 'roles.yaml': 'version: 1\nroles:\n  - { id: admin, grants: [], manage_credentials: [chat-hook] }\n' }));
    expect(found).toEqual([
      expect.objectContaining({ file: 'roles.yaml', path: 'roles[0].manage_credentials[0]', message: 'names a credential that no connection or notification uses' }),
    ]);
  });
});

describe('OPS-5 code-bound operations', () => {
  /** Issues at `path` of the fixture preset file. */
  const presetIssuesAt = (result: LoadResult, path: string): string[] =>
    issues(result)
      .filter((i) => i.file === FIXTURE_PRESET_FILE && i.path === path)
      .map((i) => i.message);

  it('OPS-5 a preset operation with upstream.code binds to the module operation and is listed in codeOperations', async () => {
    const config = ok(await loadCodeFixture(dirs, { preset: await presetWithoutUpdate() }));
    const binding = config.bindings.get('fixture.get_many');
    expect(binding).toEqual({ kind: 'code', connection: 'items', preset: 'fixture', name: 'get_many', response: { fieldsFromArg: 'fields', maxItems: 100 } });
    // The binding carries no function, so `config diff` and `canonicalJson` stay valid.
    expect(JSON.parse(JSON.stringify(binding))).toEqual(binding);
    expect(config.bindings.get('fixture.ping')).toEqual({ kind: 'code', connection: 'items', preset: 'fixture', name: 'ping', response: { maxItems: 100 } });
    expect([...config.codeOperations.keys()].sort()).toEqual(['fixture.boom', 'fixture.get_many', 'fixture.ping', 'fixture.set_tags']);
    expect(Object.fromEntries([...config.codeOperations].map(([id, op]) => [id, op.kind]))).toEqual({
      'fixture.get_many': 'read',
      'fixture.set_tags': 'write',
      'fixture.ping': 'call',
      'fixture.boom': 'read',
    });
    const ping = config.codeOperations.get('fixture.ping');
    expect(ping?.kind === 'call' && typeof ping.call).toBe('function');
    // The HTTP read keeps its HTTP binding and is not a code operation.
    expect(config.bindings.get('fixture.search')?.kind).toBe('http');
  });

  it('OPS-5 a disabled code operation has no binding and is not in codeOperations', async () => {
    const config = ok(
      await loadCodeFixture(dirs, {
        preset: await presetWithoutUpdate(),
        config: { 'overrides.yaml': 'version: 1\noverrides:\n  - { operation: fixture.ping, enabled: false }\n' },
      }),
    );
    expect(config.bindings.has('fixture.ping')).toBe(false);
    expect(config.codeOperations.has('fixture.ping')).toBe(false);
    expect(config.disabled).toContainEqual({ key: 'fixture.ping', connection: 'items', method: 'CODE', path: 'ping' });
  });

  it('PRC-5 OPS-5 the binding of a code read that pages by cursor names the next cursor of its result', async () => {
    const preset = (await presetWithoutUpdate()).replace(
      '        fields: *fields\n      required: [ids, fields]\n      additionalProperties: false\n',
      '        fields: *fields\n        cursor: { type: string }\n        limit: { type: integer }\n      required: [ids, fields]\n      additionalProperties: false\n    paging: { cursor_arg: cursor, page_size_arg: limit }\n',
    );
    const config = ok(await loadCodeFixture(dirs, { preset }));
    expect(config.bindings.get('fixture.get_many')).toMatchObject({ kind: 'code', response: { fieldsFromArg: 'fields', nextCursor: 'nextCursor', maxItems: 100 } });
  });

  it('OPS-5 upstream.code in a configuration operation is refused', async () => {
    const result = await loadCodeFixture(dirs, {
      preset: await presetWithoutUpdate(),
      config: {
        'ops.yaml': `version: 1
operations:
  - id: own.ping
    connection: items
    risk: write_opaque
    description: Ping.
    input_schema: { type: object, properties: { message: { type: string } } }
    upstream: { code: ping }
`,
      },
    });
    expect(issues(result)).toEqual([expect.objectContaining({ file: 'ops.yaml', path: 'operations[0].upstream.code', message: 'code operations are allowed in preset operations only' })]);
  });

  it('OPS-5 upstream.code without a code module, or naming an unknown operation, is refused', async () => {
    const noModule = await loadCodeFixture(dirs, {
      preset: await presetWithoutUpdate(),
      packageJson: (json) => ({ ...json, mandate: { preset: 'preset.yaml', sdk: '^1.0.0' } }),
    });
    for (const index of [1, 2, 3, 4]) {
      expect(presetIssuesAt(noModule, `operations[${index}].upstream.code`)).toEqual(['the preset has no code module (package.json mandate.code)']);
    }

    const base = await presetWithoutUpdate();
    for (const name of ['nope', 'constructor', 'to_string']) {
      const unknown = await loadCodeFixture(dirs, { preset: base.replace('code: boom', `code: ${name}`) });
      expect(issues(unknown)).toEqual([
        expect.objectContaining({ file: FIXTURE_PRESET_FILE, path: 'operations[4].upstream.code', message: 'is not an operation of the preset code module' }),
      ]);
    }

    // The schema refuses a name outside ^[a-z][a-z0-9_]{0,62}$, and keys other than code and response.
    const badName = await loadCodeFixture(dirs, { preset: base.replace('code: boom', 'code: Boom') });
    expect(presetIssuesAt(badName, 'operations[4].upstream.code')).toHaveLength(1);
    const extra = await loadCodeFixture(dirs, { preset: base.replace('upstream: { code: boom }', 'upstream: { code: boom, method: GET }') });
    expect(issues(extra).some((i) => i.path.startsWith('operations[4].upstream'))).toBe(true);
  });

  it('OPS-5 the code kind must match the risk', async () => {
    const base = await presetWithoutUpdate();
    const cases: { name: string; edit: (text: string) => string; index: number; message?: string }[] = [
      // read needs read
      { name: 'read with a call', edit: (t) => t.replace('code: boom', 'code: ping'), index: 4, message: 'is a call code operation; risk read needs a read code operation' },
      // write needs write
      { name: 'write with a read', edit: (t) => t.replace('code: set_tags', 'code: get_many'), index: 2, message: 'is a read code operation; risk write needs a write code operation' },
      // destructive with a manifest needs write
      {
        name: 'destructive with a manifest and a call',
        edit: (t) => t.replace('upstream: { code: set_tags }', 'upstream: { code: ping }').replace(/(id: fixture\.set_tags\n {4})risk: write/, '$1risk: destructive'),
        index: 2,
        message: 'is a call code operation; risk destructive needs a write code operation',
      },
      { name: 'destructive with a manifest and a write', edit: (t) => t.replace(/(id: fixture\.set_tags\n {4})risk: write/, '$1risk: destructive'), index: 2 },
      // write_opaque needs call
      {
        name: 'write_opaque with a write',
        edit: (t) => t.replace('upstream: { code: ping }', 'upstream: { code: set_tags }'),
        index: 3,
        message: 'is a write code operation; risk write_opaque needs a call code operation',
      },
      // destructive without a manifest needs call
      {
        name: 'destructive without a manifest and a write',
        edit: (t) => t.replace('risk: write_opaque', 'risk: destructive').replace('upstream: { code: ping }', 'upstream: { code: set_tags }'),
        index: 3,
        message: 'is a write code operation; risk destructive needs a call code operation',
      },
      { name: 'destructive without a manifest and a call', edit: (t) => t.replace('risk: write_opaque', 'risk: destructive'), index: 3 },
    ];
    for (const c of cases) {
      const text = c.edit(base);
      expect(text, c.name).not.toBe(base);
      const result = await loadCodeFixture(dirs, { preset: text });
      if (c.message === undefined) {
        expect(result.ok, `${c.name}: ${result.ok ? '' : result.issues.map(formatIssue).join('\n')}`).toBe(true);
      } else {
        expect(issues(result), c.name).toEqual([expect.objectContaining({ file: FIXTURE_PRESET_FILE, path: `operations[${c.index}].risk`, message: c.message })]);
      }
    }
  });

  it('OPS-5 a code operation requires input_schema; fields_arg must equal response.fields_from_arg', async () => {
    const base = await presetWithoutUpdate();
    const ping = base.indexOf('  - id: fixture.ping\n');
    const pingSchemaStart = base.indexOf('    input_schema:\n', ping);
    const pingSchemaEnd = base.indexOf('    upstream: { code: ping }', ping);
    const noSchema = await loadCodeFixture(dirs, { preset: base.slice(0, pingSchemaStart) + base.slice(pingSchemaEnd) });
    expect(issues(noSchema)).toEqual([expect.objectContaining({ file: FIXTURE_PRESET_FILE, path: 'operations[3].input_schema', message: 'is required for a code operation' })]);

    const notProjected = await loadCodeFixture(dirs, { preset: base.replace('      code: get_many\n      response: { fields_from_arg: fields }\n', '      code: get_many\n') });
    expect(presetIssuesAt(notProjected, 'operations[1].fields_arg')).toEqual(['must equal upstream.response.fields_from_arg, so the response is projected by the same argument']);

    const otherArg = await loadCodeFixture(dirs, { preset: base.replace('response: { fields_from_arg: fields }\n', 'response: { fields_from_arg: ids }\n') });
    expect(presetIssuesAt(otherArg, 'operations[1].fields_arg')).toEqual(['must equal upstream.response.fields_from_arg, so the response is projected by the same argument']);

    const unknownArg = await loadCodeFixture(dirs, { preset: base.replace('response: { fields_from_arg: fields }\n', 'response: { fields_from_arg: nope }\n') });
    expect(presetIssuesAt(unknownArg, 'operations[1].upstream.response.fields_from_arg')).toEqual(['names an argument that is not in input_schema']);

    const noFieldsArg = await loadCodeFixture(dirs, { preset: base.replace('fields_arg: fields\n    upstream:\n      code: get_many', 'upstream:\n      code: get_many') });
    expect(presetIssuesAt(noFieldsArg, 'operations[1].upstream.response.fields_from_arg')).toEqual(['requires fields_arg naming the same argument']);
  });

  it('POL-2 sentArguments of a code operation is every argument', async () => {
    // A scope on an argument that no template sends would be refused for an HTTP operation.
    const config = ok(
      await loadCodeFixture(dirs, {
        preset: await presetWithoutUpdate(),
        config: {
          'config.yaml': FIXTURE_CONFIG.replace(
            '      - { operation: fixture.search }\n',
            '      - { operation: fixture.search }\n      - { operation: fixture.ping, scope: { message: [hello] } }\n    approval: { steps: [{ role: integration_admin }] }\n',
          ),
        },
      }),
    );
    expect(config.codeOperations.has('fixture.ping')).toBe(true);
  });

  it('OPS-5 CONN-1 upstream.code on an mcp connection is refused with the mcp-connection message', async () => {
    const result = await sources({
      'mcp.yaml': `version: 1
connections:
  - { id: tools, adapter: mcp, mcp_url: https://tools.example.test/mcp }
operations:
  - id: tools.ping
    connection: tools
    risk: write_opaque
    description: Ping.
    input_schema: { type: object, properties: { message: { type: string } } }
    upstream: { code: ping }
`,
    });
    expect(issues(result).filter((i) => i.file === 'mcp.yaml')).toEqual([
      expect.objectContaining({ path: 'operations[0].upstream', message: 'an operation of an mcp connection needs upstream: { tool, pin }' }),
    ]);
  });
});

describe('OPS-6 per-record write bindings', () => {
  const READS = `version: 1
operations:
  - id: shop.search
    connection: shop
    risk: read
    description: Search.
    upstream: { method: GET, path: /items, query: { page: { arg: page }, size: { arg: size }, fields: { arg: fields, join: ',' } }, response: { items: items, fields_from_arg: fields } }
    input_schema:
      type: object
      properties:
        page: { type: integer }
        size: { type: integer }
        fields: { type: array, items: { type: string } }
      required: [fields]
    fields_arg: fields
  - id: shop.get_items
    connection: shop
    risk: read
    description: Items by SKU.
    upstream: { method: GET, path: /items, query: { skus: { arg: skus, join: ',' }, fields: { arg: fields, join: ',' } }, response: { items: items, fields_from_arg: fields } }
    input_schema:
      type: object
      properties:
        skus: { type: array, items: { type: string } }
        fields: { type: array, items: { type: string } }
      required: [skus, fields]
    fields_arg: fields
`;
  const UPSTREAM = `{ method: PUT, path: '/items/{sku}', path_params: { sku: { record: sku } }, query: { store: { arg: store }, v: { record: version } }, headers: { X-Name: { record: name } }, body: { record: name } }`;
  const write = (options: { risk?: string; upstream?: string; manifest?: boolean } = {}): string => `version: 1
operations:
  - id: shop.update
    connection: shop
    risk: ${options.risk ?? 'write'}
    description: Update.
    upstream: ${options.upstream ?? UPSTREAM}
    input_schema:
      type: object
      properties:
        store: { type: string }
        skus: { type: array, items: { type: string } }
        changes: { type: object, properties: { name: { type: string }, price: { type: number } }, additionalProperties: false }
      required: [changes]
${
  options.manifest === false
    ? ''
    : `    manifest:
      id_field: sku
      ids_arg: skus
      values_arg: changes
      fields: [name, price]
      write: { carry_fields: [version] }
      read_before: { operation: shop.get_items, ids_arg: skus, args: {} }
      selector: { operation: shop.search, args: {}, page_arg: page, page_size_arg: size }
      rollback: { strategy: replay_previous_state }
`
}`;
  const load = (text: string): Promise<LoadResult> => sources({ 'search.yaml': READS, 'write.yaml': text });
  const ONLY = 'is allowed only in a per-record write binding';
  const BULK = `bulk: { batch_id: id, status: { path: '/b/{batch_id}', items: ops, key: sku, state: s, states: { ok: [1], open: [2] } } }`;

  it('OPS-6 a write operation with a manifest and an HTTP binding without bulk is accepted with record templates in path_params, query, headers and body', async () => {
    const config = ok(await load(write()));
    expect(httpBinding(config, 'shop.update').mapping).toMatchObject({
      method: 'PUT',
      path: '/items/{sku}',
      pathParams: { sku: { record: 'sku' } },
      query: { store: { arg: 'store' }, v: { record: 'version' } },
      headers: { 'X-Name': { record: 'name' } },
      body: { record: 'name' },
    });
    // Destructive with a manifest is per-record too.
    ok(await load(write({ risk: 'destructive' })));
  });

  it('OPS-6 a record template on a read, a bulk binding or a write without manifest is refused', async () => {
    const onRead = issues(await sources({ 'search.yaml': READS.replace("page: { arg: page }", 'page: { record: page }') }));
    expect(onRead).toEqual([expect.objectContaining({ file: 'search.yaml', path: 'operations[0].upstream.query.page', message: ONLY })]);

    const bulk = issues(await load(write({ upstream: `{ method: POST, path: /bulk, query: { v: { record: version } }, ${BULK} }` })));
    expect(bulk).toEqual([expect.objectContaining({ file: 'write.yaml', path: 'operations[0].upstream.query.v', message: ONLY })]);
    // The key-mapped bulk binding alone loads.
    ok(await load(write({ upstream: `{ method: POST, path: /bulk, ${BULK} }` })));

    const opaque = issues(await load(write({ risk: 'write_opaque', manifest: false, upstream: "{ method: POST, path: /send, body: { record: name } }" })));
    expect(opaque).toEqual([expect.objectContaining({ file: 'write.yaml', path: 'operations[0].upstream.body', message: ONLY })]);
  });

  it('OPS-6 a record template naming a field outside id_field, fields and carry_fields is refused', async () => {
    const outside = issues(await load(write({ upstream: "{ method: PUT, path: '/items/{sku}', path_params: { sku: { record: sku } }, headers: { X-Other: { record: other } } }" })));
    expect(outside).toEqual([
      expect.objectContaining({ path: 'operations[0].upstream.headers.X-Other', message: 'names a field that is not in the written record (id_field, fields or write.carry_fields)' }),
    ]);
    // F20: a path parameter takes only fields every written record has.
    const touched = issues(await load(write({ upstream: "{ method: PUT, path: '/items/{name}', path_params: { name: { record: name } } }" })));
    expect(touched).toEqual([
      expect.objectContaining({ path: 'operations[0].upstream.path_params.name', message: 'names a field that is not always in the written record (id_field or write.carry_fields)' }),
    ]);
    ok(await load(write({ upstream: "{ method: PUT, path: '/items/{sku}/{version}', path_params: { sku: { record: sku }, version: { record: version } } }" })));
  });

  it('OPS-6 a per-record write binding on GET is refused', async () => {
    const found = issues(await load(write({ upstream: "{ method: GET, path: '/items/{sku}', path_params: { sku: { record: sku } } }" })));
    expect(found).toEqual([expect.objectContaining({ path: 'operations[0].upstream.method', message: 'must not be GET for a per-record write binding' })]);
  });

  it('OPS-6 MCP-4 a record template is not an argument: it needs no input_schema property', async () => {
    // `sku`, `version` and `name` are not properties of input_schema; only `store` is.
    const config = ok(await load(write()));
    expect(config.policy.operations.find((o) => o.id === 'shop.update')?.inputSchema).not.toHaveProperty('properties.sku');
    const missingArg = issues(await load(write({ upstream: "{ method: PUT, path: '/items/{sku}', path_params: { sku: { record: sku } }, query: { s: { arg: shop } } }" })));
    expect(missingArg).toEqual([expect.objectContaining({ path: 'operations[0].upstream.query.s', message: 'names an argument that is not in input_schema' })]);
  });
});
