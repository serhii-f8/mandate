// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The whole tool list an installation can serve, against what the client directories ask of it
 * (MCP-12, MCP-13): `examples/config` with every shipped preset bound, the example packages and
 * one role that grants everything (`fixtures/all-presets`), listed over HTTP. Only PostgreSQL and
 * the test issuer run; no upstream is reached.
 */
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Tool } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfigurationDirectory, packageIntegrity, type LoadedConfiguration } from '@mandate/config';
import { usesActivity } from '@mandate/core';
import { startTestIssuer, type StartedPostgres, type TestIssuer } from '@mandate/testing';
import { configurationLoadOptions } from '@mandate/upstream';
import { connectClient, startApi, startDatabase, testAdapters, tokenFor, type RunningApi } from './helpers.js';

const root = (path: string): string => fileURLToPath(new URL(`../../../../${path}`, import.meta.url));
const OVERLAY = fileURLToPath(new URL('./fixtures/all-presets', import.meta.url));
const PRESET_DIR = root('presets');

/** The built-in tools, then the operations, the processes and the reports, each as configured. */
const BUILT_INS = [
  'ping',
  'list_my_operations',
  'get_changeset',
  'cancel_changeset',
  'submit_for_approval',
  'exclude_changeset_items',
  'rollback_changeset',
  'create_plan',
  'decide_changeset',
  'review_changeset',
  'list_staged_files',
  'get_process_run',
  'cancel_process_run',
  'list_process_runs',
];
const named = (namespace: string, names: readonly string[]): string[] => names.map((name) => `${namespace}.${name}`);
/** The seven operations of the tracker profile, as gitea-issues, github-issues and jira-issues offer them. */
const TRACKER = ['search', 'get_many', 'update_fields', 'set_labels', 'comment', 'milestones', 'close_milestone'];
// `docs.search` is granted and not listed: its upstream MCP tool is never reached here (CONN-4).
// Configuration order: the `operations` documents, then each preset as the connections bind it.
const OPERATIONS = [
  'media.upload_image',
  ...named('catalog', ['search_products', 'get_product', 'get_products_by_sku', 'update_content']),
  ...named('issues', TRACKER),
  ...named('gitea_mirror_of_the_public_code', TRACKER),
  ...named('gitlab', [...TRACKER, 'create']),
  ...named('planning', ['search', 'get_many', 'milestones', 'update_fields', 'close_milestone', 'comment']),
  ...named('github', TRACKER),
  ...named('jira', TRACKER),
];
const PROCESSES = ['triage.defer', 'release.check', 'release.close'];
// `activity.overview` is listed to the role and is never a tool (RPT-7).
const REPORTS = ['issues.overview', 'release.status'];

let postgres: StartedPostgres;
let issuer: TestIssuer;
let api: RunningApi;
let work: string;
let configDir: string;
let presetDirs: string[];
let tools: Tool[];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'mandate-tool-surface-e2e-'));
  configDir = join(work, 'config');
  const packages = join(work, 'packages');
  await mkdir(packages);
  await cp(root('examples/config'), configDir, { recursive: true });
  await cp(OVERLAY, configDir, { recursive: true });
  await cp(root('examples/reports/activity.yaml'), join(configDir, 'activity.yaml'));
  const overlay = join(configDir, 'surface.yaml');
  let text = await readFile(overlay, 'utf8');
  for (const [name, placeholder] of [
    ['issue-triage', '__TRIAGE_INTEGRITY__'],
    ['release', '__RELEASE_INTEGRITY__'],
  ] as const) {
    const dir = join(packages, name);
    await cp(root(`examples/packages/${name}`), dir, { recursive: true });
    const pinned = await packageIntegrity(dir, await readFile(join(dir, 'package.json'), 'utf8'));
    if (!pinned.ok) throw new Error(pinned.message);
    text = text.replace(placeholder, pinned.integrity);
  }
  await writeFile(overlay, text);
  presetDirs = [PRESET_DIR, packages];

  let databaseUrl: string;
  ({ postgres, databaseUrl } = await startDatabase());
  issuer = await startTestIssuer();
  api = await startApi(databaseUrl, { issuer, configDir, presetDirs });
  const token = await tokenFor(issuer, api, 'everything-id', ['everything']);
  const client = await connectClient({ era: 'modern', baseUrls: [api.url], token });
  try {
    tools = (await client.listTools()).tools;
  } finally {
    await client.close();
  }
});

afterAll(async () => {
  await api.close();
  await issuer.close();
  await postgres.stop();
  await rm(work, { recursive: true, force: true });
});

async function load(): Promise<{ configuration: LoadedConfiguration; warnings: unknown }> {
  const result = await loadConfigurationDirectory(configDir, configurationLoadOptions(testAdapters(), { presetDirs }));
  if (!result.ok) throw new Error(`the configuration has issues: ${JSON.stringify(result.issues)}`);
  return result;
}

describe('MCP-12 MCP-13 the tool list of an installation with every shipped preset', () => {
  it('CFG-2 the configuration loads without a warning, with every shipped preset bound', async () => {
    const { configuration, warnings } = await load();
    expect(warnings).toEqual([]);
    const shipped = await Promise.all(
      (await readdir(PRESET_DIR, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map(async (entry) => (JSON.parse(await readFile(join(PRESET_DIR, entry.name, 'package.json'), 'utf8')) as { name: string }).name),
    );
    const loaded = [...configuration.loadedPresets.values()].map((preset) => preset.package);
    expect(loaded).toEqual(expect.arrayContaining(shipped));
  });

  it('MCP-12 MCP-13 every tool the example configuration serves with every preset bound has a non-empty title, three boolean hints, a name of at most 64 characters and a description of at most 2000', () => {
    const lacking = tools.flatMap((tool) => {
      const hints = tool.annotations ?? {};
      return [
        ...((tool.title ?? '').trim() === '' ? [`${tool.name}: title`] : []),
        ...(['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const).filter((hint) => typeof hints[hint] !== 'boolean').map((hint) => `${tool.name}: ${hint}`),
        ...(tool.name.length > 64 ? [`${tool.name}: name of ${String(tool.name.length)}`] : []),
        ...((tool.description ?? '').length > 2000 ? [`${tool.name}: description of ${String(tool.description?.length)}`] : []),
      ];
    });
    expect(lacking).toEqual([]);
    expect(tools.length).toBeGreaterThan(0);
  });

  it('MCP-13 the list is in the stated order', async () => {
    expect(tools.map((tool) => tool.name)).toEqual([...BUILT_INS, ...OPERATIONS, ...PROCESSES, ...REPORTS]);
    // No configured operation is left out of the check above for want of a grant.
    const { configuration } = await load();
    expect(configuration.policy.operations.filter((op) => configuration.bindings.get(op.id)?.kind !== 'mcp').map((op) => op.toolName)).toEqual(OPERATIONS);
    expect([...configuration.processes.keys()]).toEqual(PROCESSES);
    expect([...configuration.reports.values()].filter((report) => !usesActivity(report)).map((report) => report.id)).toEqual(REPORTS);
  });
});
