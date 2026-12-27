// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigurationDirectory, packageIntegrity } from '@mandate/config';
import { afterEach, describe, expect, it } from 'vitest';

const EXAMPLE_DIR = fileURLToPath(new URL('../../../../examples/config', import.meta.url));
const PRESET_DIR = fileURLToPath(new URL('../../../../presets', import.meta.url));

describe('CFG-1 CFG-2 the example configuration loads with the shipped presets', () => {
  it('CFG-1 CFG-2 loads without issues and enables the documented operations, roles and limits', async () => {
    const result = await loadConfigurationDirectory(EXAMPLE_DIR, { presetDirs: [PRESET_DIR] });
    if (!result.ok) throw new Error(`example configuration has issues: ${JSON.stringify(result.issues)}`);
    const { configuration } = result;

    const operations = new Map(configuration.policy.operations.map((o) => [o.id, o]));
    expect(operations.has('catalog.update_content')).toBe(true);
    expect(operations.has('issues.set_labels')).toBe(true);
    expect(operations.has('docs.search')).toBe(true);
    expect(configuration.bindings.get('docs.search')?.kind).toBe('mcp');

    const roles = configuration.policy.roles.map((r) => r.id);
    expect(roles).toEqual(expect.arrayContaining(['content_manager', 'content_lead', 'integration_admin', 'auditor']));

    expect(configuration.rateLimits).toEqual({ mcpUserPerMinute: 200, mcpServiceAccountPerMinute: 500, unauthenticatedPerMinute: 30, reportsUserPerMinute: 30 });

    expect(configuration.serviceAccounts.size).toBe(1);
    expect([...configuration.serviceAccounts.values()][0]?.rateLimitPerMinute).toBe(1000);
  });
});

describe('EXT-2 EXT-4 the example package installs beside a tracker preset', () => {
  const PACKAGE = fileURLToPath(new URL('../../../../examples/packages/issue-triage', import.meta.url));
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  /** A configuration that pins the package and binds its slot `tracker` to a Gitea connection. */
  async function install(change: (dir: string) => Promise<void> = () => Promise.resolve()) {
    const root = await mkdtemp(join(tmpdir(), 'mandate-example-package-'));
    dirs.push(root);
    const packages = join(root, 'packages');
    await cp(PACKAGE, join(packages, 'issue-triage'), { recursive: true });
    const pinned = await packageIntegrity(join(packages, 'issue-triage'), await readFile(join(packages, 'issue-triage', 'package.json'), 'utf8'));
    if (!pinned.ok) throw new Error(pinned.message);
    await change(join(packages, 'issue-triage'));
    const config = join(root, 'config');
    await mkdir(config);
    await writeFile(
      join(config, 'config.yaml'),
      `version: 1
presets_require_integrity: false
presets:
  - { id: gitea-issues, package: '@mandate/gitea-issues', version: '^2.0.0' }
  - { id: triage, package: '@mandate-examples/issue-triage', version: '^1.0.0', integrity: '${pinned.integrity}', bind: { tracker: gitea } }
connections:
  - { id: gitea, adapter: openapi, base_url: https://gitea.example.test/api/v1, credential_ref: gitea-token, preset: gitea-issues }
roles:
  - id: issue_manager
    grants:
      - { operation: issues.search, scope: { scope: [acme/website] } }
      - { operation: issues.get_many, scope: { scope: [acme/website] } }
      - { operation: issues.set_labels, scope: { scope: [acme/website] } }
    approval: { required: always, steps: [{ role: content_lead }] }
    processes: [triage.defer]
    reports: [issues.overview]
  - { id: content_lead, grants: [] }
role_mapping:
  - { group: content, roles: [issue_manager] }
  - { group: content-leads, roles: [content_lead] }
`,
    );
    return loadConfigurationDirectory(config, { presetDirs: [PRESET_DIR, packages] });
  }

  it('EXT-4 the packaged process and report load over the bound connection, and the package is pinned and holds no code', async () => {
    const result = await install();
    if (!result.ok) throw new Error(`the example package has issues: ${JSON.stringify(result.issues)}`);
    const { configuration } = result;
    expect(configuration.processes.get('triage.defer')?.steps.map((s) => s.call)).toEqual(['issues.search', 'issues.search', 'issues.set_labels']);
    expect(configuration.reports.get('issues.overview')?.sources.map((s) => ('call' in s ? s.call : s.records))).toEqual(['issues.search', 'issues.search']);
    expect(configuration.loadedPresets.get('triage')).toMatchObject({ package: '@mandate-examples/issue-triage', pinned: true, code: false });
  });

  it('EXT-2 one changed byte in the installed package is refused with preset_integrity_mismatch', async () => {
    const result = await install(async (dir) => {
      const file = join(dir, 'reports.yaml');
      await writeFile(file, (await readFile(file, 'utf8')).replace('max_records: 500', 'max_records: 501'));
    });
    expect(result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message.split(':')[0] ?? ''}`)).toEqual(['presets[1].integrity: preset_integrity_mismatch']);
  });
});
