// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfigurationDirectory, type LoadResult } from './load.js';
import { processStartCheck } from './process-grant.js';
import { reportViewCheck } from './report-grant.js';
import { resolvePreset } from './presets.js';

const FAKE = fileURLToPath(new URL('../test/fixtures/preset-dir/fake-preset', import.meta.url));

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const PROCESSES = `version: 1
processes:
  - id: items.review
    title: Review items
    input_schema: { type: object, additionalProperties: false, required: [brand], properties: { brand: { type: string } } }
    steps:
      - id: found
        call: { slot: shop, operation: fake.search_items }
        args: { brand: { input: brand }, fields: [sku] }
`;
const REPORTS = `version: 1
reports:
  - id: items.overview
    title: Items of a brand
    input_schema: { type: object, additionalProperties: false, required: [brand], properties: { brand: { type: string } } }
    sources:
      - { id: items, call: { slot: shop, operation: fake.search_items }, args: { brand: { input: brand }, fields: [sku] } }
    blocks:
      - stat: { title: Items, source: items, count: true }
`;

interface Kit {
  readonly mandate?: Record<string, unknown>;
  readonly processes?: string;
  readonly reports?: string;
  readonly extraFiles?: Readonly<Record<string, string>>;
}

/** A preset directory with the fake preset and a content package `@acme/kit`; returns the directory and the package's. */
async function presetDir(kit: Kit = {}): Promise<{ root: string; pkg: string }> {
  const root = await mkdtemp(join(tmpdir(), 'mandate-package-content-'));
  dirs.push(root);
  await cp(FAKE, join(root, 'fake-preset'), { recursive: true });
  const pkg = join(root, 'kit');
  await mkdir(pkg);
  await writeFile(
    join(pkg, 'package.json'),
    JSON.stringify({ name: '@acme/kit', version: '1.0.0', mandate: kit.mandate ?? { sdk: '^1.5.0', processes: 'processes.yaml', reports: 'reports.yaml' } }),
  );
  await writeFile(join(pkg, 'processes.yaml'), kit.processes ?? PROCESSES);
  await writeFile(join(pkg, 'reports.yaml'), kit.reports ?? REPORTS);
  for (const [name, text] of Object.entries(kit.extraFiles ?? {})) await writeFile(join(pkg, name), text);
  return { root, pkg };
}

const config = (kitEntry = ', bind: { shop: shop }', extra = '', prefix = '', connection = '') => `version: 1
presets:
  - { id: fake, package: "@mandate/fake-preset" }
  - { id: kit, package: "@acme/kit"${kitEntry} }
connections:
  - { id: shop, adapter: openapi, base_url: https://shop.example.test/api, credential_ref: shop-token, preset: fake${prefix} }
${connection}roles:
  - id: viewer
    grants:
      - { operation: ${prefix === '' ? 'fake' : 'store'}.search_items }
    processes: [items.review]
    reports: [items.overview]
  - id: reader
    grants:
      - { operation: ${prefix === '' ? 'fake' : 'store'}.search_items }
role_mapping:
  - { group: viewers, roles: [viewer] }
  - { group: readers, roles: [reader] }
${extra}`;

async function load(text: string, kit: Kit = {}): Promise<LoadResult> {
  const { root } = await presetDir(kit);
  const dir = await mkdtemp(join(tmpdir(), 'mandate-package-config-'));
  dirs.push(dir);
  await writeFile(join(dir, 'config.yaml'), text);
  return loadConfigurationDirectory(dir, { presetDirs: [root] });
}
async function messages(text: string, kit: Kit = {}): Promise<string[]> {
  const result = await load(text, kit);
  return result.ok ? [] : result.issues.map((i) => `${i.file} ${i.path}: ${i.message}`);
}

describe('EXT-4 processes and reports in a package', () => {
  it('EXT-4 a packaged process and report load with their slot bound to a connection, and need a role like any other', async () => {
    const result = await load(config());
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const c = result.configuration;
    expect(c.processes.get('items.review')?.steps[0]).toMatchObject({ id: 'found', call: 'fake.search_items' });
    expect(c.reports.get('items.overview')?.sources[0]).toMatchObject({ id: 'items', call: 'fake.search_items' });
    expect(c.loadedPresets.get('kit')).toMatchObject({ package: '@acme/kit', adapter: 'none', code: false });
    // A package grants nothing: the role that lists them may use them, another may not.
    expect(processStartCheck(c, { subject: 'u', groups: ['viewers'] }, 'items.review').effect).toBe('allow');
    expect(processStartCheck(c, { subject: 'u', groups: ['readers'] }, 'items.review').effect).toBe('deny');
    expect(reportViewCheck(c, { subject: 'u', groups: ['viewers'] }, 'items.overview').effect).toBe('allow');
    expect(reportViewCheck(c, { subject: 'u', groups: ['readers'] }, 'items.overview').effect).toBe('deny');
  });

  it('EXT-4 CFG-2 a package of processes and reports that declares code loads with a warning: the code is not loaded', async () => {
    const result = await load(config(), { mandate: { sdk: '^1.5.0', processes: 'processes.yaml', reports: 'reports.yaml', code: 'code/index.js' }, extraFiles: {} });
    expect(result.ok ? result.warnings.map((w) => `${w.file} ${w.path}: ${w.message}`) : result.issues).toEqual([
      'config.yaml presets[1].package: the package declares code that is not loaded: it has no preset file',
    ]);
    expect(result.ok ? result.configuration.loadedPresets.get('kit')?.code : undefined).toBe(false);
  });

  it('EXT-4 the slot follows the operation prefix of the connection it is bound to, and id_prefix names what the package contributes', async () => {
    const text = config(', bind: { shop: shop }, id_prefix: acme', '', ', operation_prefix: store').replace('processes: [items.review]', 'processes: [acme.items.review]').replace('reports: [items.overview]', 'reports: [acme.items.overview]');
    const result = await load(text);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.configuration.processes.get('acme.items.review')?.steps[0]).toMatchObject({ call: 'store.search_items' });
    expect(result.configuration.reports.get('acme.items.overview')?.sources[0]).toMatchObject({ call: 'store.search_items' });
    expect(result.configuration.processes.has('items.review')).toBe(false);
  });

  it('EXT-4 a slot that is not bound, bound to an unknown connection, or not used by the package is a load error at the entry', async () => {
    expect(await messages(config(''))).toEqual(['config.yaml presets[1].bind: slot "shop" of @acme/kit is not bound to a connection']);
    expect(await messages(config(', bind: { shop: nowhere }'))).toEqual(['config.yaml presets[1].bind.shop: names a connection that is not defined']);
    expect(await messages(config(', bind: { shop: shop, other: shop }'))).toEqual(['config.yaml presets[1].bind.other: @acme/kit has no slot "other"']);
    expect(await messages(config().replace('{ id: fake, package: "@mandate/fake-preset" }', '{ id: fake, package: "@mandate/fake-preset", bind: { x: shop } }'))).toEqual([
      'config.yaml presets[0].bind.x: @mandate/fake-preset has no slot "x"',
    ]);
  });

  it('CFG-2 MCP-13 a packaged ID that id_prefix takes over 64 characters is refused by the schema, so no warning stands for it', async () => {
    const prefix = 'p'.repeat(31);
    const prefixed = (length: number): Promise<LoadResult> => {
      const id = `items.${'r'.repeat(length - prefix.length - '.items.'.length)}`;
      expect(`${prefix}.${id}`).toHaveLength(length);
      const text = config(`, bind: { shop: shop }, id_prefix: ${prefix}`).replace('processes: [items.review]', 'processes: []').replace('reports: [items.overview]', 'reports: []');
      return load(text, { processes: PROCESSES.replace('items.review', id) });
    };
    const over = await prefixed(65);
    expect(over.ok ? [] : over.issues.map((i) => `${i.path}: ${i.message}`)).toEqual(['processes[0].id: is too long or too large (maximum 64)']);
    expect((await prefixed(64)).ok).toBe(true);
  });

  it('EXT-4 an operation the bound connection does not offer is refused where the package names it', async () => {
    const connection = `  - { id: other, adapter: openapi, base_url: https://other.example.test/api, credential_ref: other-token, auth: { scheme: bearer } }
`;
    const other = `operations:
  - { id: other.list, connection: other, risk: read, title: List, description: List., upstream: { method: GET, path: /list }, input_schema: { type: object, properties: {} } }
`;
    expect(await messages(config(', bind: { shop: other }', other, '', connection))).toEqual([
      '@acme/kit/processes.yaml processes[0].steps[0].call: fake.search_items is not an operation of connection other, which slot "shop" is bound to',
      '@acme/kit/reports.yaml reports[0].sources[0].call: fake.search_items is not an operation of connection other, which slot "shop" is bound to',
    ]);
    expect(await messages(config(), { processes: PROCESSES.replace('fake.search_items', 'fake.nothing') })).toEqual([
      '@acme/kit/processes.yaml processes[0].steps[0].call: names an operation that is not defined',
      // EXT-4: the file is the package's, so the message says which operation the bound connection lacks.
      '@acme/kit/processes.yaml processes[0].steps[0].call: fake.nothing is not an operation of connection shop, which slot "shop" is bound to',
    ]);
  });

  it('EXT-4 a packaged process carries no trigger and names operations through slots only; a packaged file holds nothing else', async () => {
    const triggered = PROCESSES.replace('    steps:', "    triggers: [{ id: nightly, schedule: { cron: '0 2 * * *' }, as: bot }]\n    steps:");
    expect(await messages(config(), { processes: triggered })).toEqual(['@acme/kit/processes.yaml processes[0].triggers: a packaged process carries no trigger; declare it under `triggers` of the `presets` entry']);
    expect(await messages(config(), { processes: PROCESSES.replace('{ slot: shop, operation: fake.search_items }', 'fake.search_items') })).toEqual([
      '@acme/kit/processes.yaml processes[0].steps[0].call: must be { slot, operation }: a package names operations through slots',
    ]);
    expect(await messages(config(), { reports: `${REPORTS}roles:\n  - { id: admin, grants: [] }\n` })).toEqual(['@acme/kit/reports.yaml roles: a packaged reports file holds `version` and `reports` only']);
    expect(await messages(config(), { processes: `${PROCESSES}reports: []\n` })).toEqual(['@acme/kit/processes.yaml reports: a packaged processes file holds `version` and `processes` only']);
    expect(await messages(config(), { reports: 'version: 2\nreports: []\n' })).toEqual(['@acme/kit/reports.yaml version: must be 1']);
  });

  it('EXT-4 a package carries at most 50 processes: one more is refused in its file', async () => {
    const one = (n: number) => `  - id: items.review_${String(n)}
    title: Review ${String(n)}
    input_schema: { type: object, additionalProperties: false, required: [brand], properties: { brand: { type: string } } }
    steps:
      - id: found
        call: { slot: shop, operation: fake.search_items }
        args: { brand: { input: brand }, fields: [sku] }
`;
    const many = (count: number) => `version: 1\nprocesses:\n${Array.from({ length: count }, (_, n) => one(n)).join('')}`;
    const roles = (text: string) => text.replace('    processes: [items.review]\n', '');
    expect(await messages(roles(config()), { processes: many(51) })).toEqual(['@acme/kit/processes.yaml processes: must be a list of at most 50']);
    expect(await messages(roles(config()), { processes: many(50) })).toEqual([]);
  });

  it('EXT-4 a packaged file over 5 MB is refused as unreadable: it is never parsed', async () => {
    const big = `${PROCESSES}# ${'x'.repeat(5 * 1024 * 1024)}\n`;
    expect(await messages(config(), { processes: big })).toEqual(['@acme/kit/processes.yaml : cannot be read']);
  });

  it('SEC-3 EXT-4 a secret-like key in a packaged file refuses the package, as in a configuration file', async () => {
    const leaky = PROCESSES.replace('        args: { brand: { input: brand }, fields: [sku] }', '        args: { brand: { input: brand }, fields: [sku], password: zz-not-a-real-secret }');
    const found = await messages(config(), { processes: leaky });
    expect(found).toEqual(['@acme/kit/processes.yaml processes[0].steps[0].args.password: secrets never appear in configuration; reference a credential by name']);
    expect(JSON.stringify(found)).not.toContain('zz-not-a-real-secret');
  });

  it('EXT-4 an ID the configuration already uses is a duplicate, and a mistake inside a packaged process is reported in its file', async () => {
    const own = `processes:
  - { id: items.review, title: Mine, input_schema: { type: object }, steps: [{ id: a, call: fake.get_item, args: { sku: x } }] }
`;
    const duplicate = await messages(config(undefined, own));
    expect(duplicate).toHaveLength(1);
    expect(duplicate[0]).toMatch(/processes\[0\]\.id: .*duplicate/);
    expect(await messages(config(), { processes: PROCESSES.replace('brand: { input: brand }', 'brand: { input: nothing }') })).toEqual([
      expect.stringMatching(/^@acme\/kit\/processes\.yaml processes\[0\]\.steps\[0\]\.args\.brand\.input: /),
    ]);
  });

  it('EXT-4 a path outside the package and a linked file are refused, and a missing file is named', async () => {
    const bare = config('').replace('    processes: [items.review]\n', '').replace('    reports: [items.overview]\n', '');
    expect(await messages(bare, { mandate: { sdk: '^1.5.0', processes: '../fake-preset/preset.yaml' } })).toEqual(['@acme/kit/package.json mandate.processes: must be a path inside the preset']);
    expect(await messages(bare, { mandate: { sdk: '^1.5.0', reports: 'missing.yaml' } })).toEqual(['@acme/kit/missing.yaml : cannot be read']);
    const { root, pkg } = await presetDir({ mandate: { sdk: '^1.5.0', processes: 'linked.yaml' } });
    await symlink('/etc/hostname', join(pkg, 'linked.yaml'));
    const linked = await resolvePreset({ id: 'kit', package: '@acme/kit' }, [root]);
    expect(linked.ok ? [] : linked.issues.map((i) => `${i.path}: ${i.message}`)).toEqual(['mandate.processes: must be a path inside the preset']);
  });

  it('EXT-4 a package without operations cannot be bound to a connection, and one with operations may carry processes too', async () => {
    const bound = config().replace('preset: fake', 'preset: kit');
    expect(await messages(bound)).toContain('config.yaml connections[0].preset: the preset holds no operations to bind');
    const { root, pkg } = await presetDir();
    await cp(join(FAKE, 'preset.yaml'), join(pkg, 'preset.yaml'));
    await cp(join(FAKE, 'spec.json'), join(pkg, 'spec.json'));
    const both = await resolvePreset({ id: 'kit', package: '@acme/kit' }, [root]);
    expect(both.ok && { adapter: both.preset.adapter, operations: both.preset.operations.length, slots: both.preset.content.slots }).toEqual({ adapter: 'openapi', operations: 2, slots: ['shop'] });
  });

  it('CFG-4 the configuration hash covers the packaged files', async () => {
    const a = await load(config());
    const b = await load(config(), { reports: REPORTS.replace('Items of a brand', 'Items') });
    expect(a.ok && b.ok && a.configuration.hash !== b.configuration.hash).toBe(true);
  });
});

describe('EXT-7 TRG-1 a presets entry schedules the processes its package holds', () => {
  const BOT = 'service_accounts:\n  - { client_id: bot, role: viewer }\n';
  const NIGHTLY = "{ id: nightly, process: items.review, schedule: { cron: '0 2 * * *' }, as: bot, input: { brand: acme } }";
  const entry = (...triggers: string[]): string => `, bind: { shop: shop }, triggers: [${triggers.join(', ')}]`;

  it('EXT-7 a trigger of the entry is a trigger of the packaged process, checked as one the process declared', async () => {
    const result = await load(config(entry(NIGHTLY), BOT));
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect([...result.configuration.triggers.values()]).toEqual([
      { id: 'nightly', processId: 'items.review', schedule: { cron: '0 2 * * *', timezone: 'UTC' }, as: 'bot', input: { brand: 'acme' } },
    ]);
  });

  it('EXT-7 the process is named by the ID the installation gave it: after id_prefix', async () => {
    const prefixed = (process: string): string =>
      config(`${entry(NIGHTLY.replace('items.review', process))}, id_prefix: acme`, BOT).replace('processes: [items.review]', 'processes: [acme.items.review]').replace('reports: [items.overview]', 'reports: [acme.items.overview]');
    const result = await load(prefixed('acme.items.review'));
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.configuration.triggers.get('nightly')?.processId).toBe('acme.items.review');
    expect(await messages(prefixed('items.review'))).toEqual(['config.yaml presets[1].triggers[0].process: @acme/kit holds no process "items.review" here; it holds acme.items.review']);
  });

  it('EXT-7 a trigger names only a process of its own package: an unknown one, and one the configuration declares itself, are refused', async () => {
    const own = `processes:\n  - id: local.check\n    title: Local\n    input_schema: { type: object, additionalProperties: false, properties: {} }\n    steps:\n      - { id: found, call: fake.search_items, args: { brand: x, fields: [sku] } }\n`;
    expect(await messages(config(entry(NIGHTLY.replace('items.review', 'nothing.here')), BOT))).toEqual(['config.yaml presets[1].triggers[0].process: @acme/kit holds no process "nothing.here" here; it holds items.review']);
    expect(await messages(config(entry(NIGHTLY.replace('items.review', 'local.check')), BOT + own))).toEqual(['config.yaml presets[1].triggers[0].process: @acme/kit holds no process "local.check" here; it holds items.review']);
    // A package without a process has nothing to schedule.
    expect(await messages(config(', bind: { shop: shop }', BOT).replace('{ id: fake, package: "@mandate/fake-preset" }', `{ id: fake, package: "@mandate/fake-preset", triggers: [${NIGHTLY}] }`))).toEqual([
      'config.yaml presets[0].triggers[0].process: @mandate/fake-preset holds no process',
    ]);
  });

  it('TRG-1 every check of a trigger applies: the account, its role, the input, the schedule', async () => {
    expect(await messages(config(entry(NIGHTLY)))).toEqual(['config.yaml presets[1].triggers[0].as: names a service account that is not declared']);
    expect(await messages(config(entry(NIGHTLY), BOT.replace('role: viewer', 'role: reader')))).toEqual(['config.yaml presets[1].triggers[0].as: the role reader of this service account may not start the process']);
    expect(await messages(config(entry(NIGHTLY.replace('{ brand: acme }', '{ colour: red }')), BOT))).toEqual(['config.yaml presets[1].triggers[0].input: does not match the input_schema of the process']);
    expect(await messages(config(entry(NIGHTLY.replace("'0 2 * * *'", "'every night'")), BOT))).toEqual([
      'config.yaml presets[1].triggers[0].schedule.cron: must be five fields of numbers, *, lists, ranges and steps (minute hour day-of-month month day-of-week)',
    ]);
    expect(await messages(config(entry(NIGHTLY.replace("{ cron: '0 2 * * *' }", "{ cron: '0 2 * * *', timezone: Mars/Base }")), BOT))).toEqual(['config.yaml presets[1].triggers[0].schedule.timezone: is not a known time zone']);
  });

  it('TRG-1 a trigger ID is one across the configuration: a second use is refused and says where the first is', async () => {
    expect(await messages(config(entry(NIGHTLY, NIGHTLY), BOT))).toEqual(['config.yaml presets[1].triggers[1].id: duplicate trigger ID; first declared in config.yaml at presets[1].triggers[0]']);
    const own = `processes:\n  - id: local.check\n    title: Local\n    input_schema: { type: object, additionalProperties: false, properties: {} }\n    triggers: [{ id: nightly, schedule: { cron: '0 3 * * *' }, as: bot }]\n    steps:\n      - { id: found, call: fake.search_items, args: { brand: x, fields: [sku] } }\n`;
    const text = config(entry(NIGHTLY), BOT + own).replace('processes: [items.review]', 'processes: [items.review, local.check]');
    expect(await messages(text)).toEqual(['config.yaml presets[1].triggers[0].id: duplicate trigger ID; first declared in config.yaml at processes[0].triggers[0]']);
  });

  it('EXT-7 an entry holds at most 10 triggers, and the package itself still carries none: the refusal names the place', async () => {
    const many = Array.from({ length: 11 }, (_, i) => NIGHTLY.replace('nightly', `nightly-${String(i)}`));
    expect(await messages(config(entry(...many), BOT))).toEqual(['config.yaml presets[1].triggers: is too long or too large (maximum 10)']);
    const triggered = PROCESSES.replace('    steps:', "    triggers: [{ id: nightly, schedule: { cron: '0 2 * * *' }, as: bot }]\n    steps:");
    expect(await messages(config(), { processes: triggered })).toEqual(['@acme/kit/processes.yaml processes[0].triggers: a packaged process carries no trigger; declare it under `triggers` of the `presets` entry']);
  });
});
