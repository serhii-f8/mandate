// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { loadConfigurationDirectory, type LoadedConfiguration } from '../../packages/config/src/load.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

async function loadDemo(): Promise<{ configuration: LoadedConfiguration; warnings: readonly unknown[] }> {
  const result = await loadConfigurationDirectory(join(root, 'deploy/demo/config'), { presetDirs: [join(root, 'presets')] });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result;
}

const realm = JSON.parse(read('deploy/keycloak/realm-mandate.json')) as {
  groups: { name: string }[];
  users: { username: string; groups?: string[] }[];
};

/** The roles a realm user gets from the demo's role mapping. */
function rolesOf(configuration: LoadedConfiguration, username: string): string[] {
  const groups = (realm.users.find((user) => user.username === username)?.groups ?? []).map((path) => path.replace(/^\//, ''));
  const roles = configuration.policy.roleMapping.filter((entry) => groups.includes(entry.group)).flatMap((entry) => entry.roles);
  return [...new Set(roles)].sort();
}

describe('NFR-21 the demo configuration', () => {
  it('NFR-21 the demo configuration loads with the shipped presets and without a warning', async () => {
    const { configuration, warnings } = await loadDemo();
    expect(warnings).toEqual([]);
    expect(configuration.connections.map((connection) => connection.id)).toEqual(['demo']);
    expect(configuration.presetChecksSkipped).toBe(false);
  });

  it("NFR-21 the demo's process and report are the examples, document for document", () => {
    expect(parse(read('deploy/demo/config/process.yaml'))).toEqual(parse(read('examples/processes/defer-triage.yaml')));
    expect(parse(read('deploy/demo/config/report.yaml'))).toEqual(parse(read('examples/reports/open-issues.yaml')));
  });

  it('NFR-21 every group the demo maps exists in the realm, and alice, dave and carol hold requester, approver and integration_admin', async () => {
    const { configuration } = await loadDemo();
    const groups = realm.groups.map((group) => group.name);
    for (const entry of configuration.policy.roleMapping) expect(groups).toContain(entry.group);
    // The realm puts alice in content-leads too, so she also holds approver; APR-2 keeps her from her own change-sets.
    expect(rolesOf(configuration, 'alice')).toEqual(['approver', 'requester']);
    expect(rolesOf(configuration, 'dave')).toEqual(['approver']);
    expect(rolesOf(configuration, 'carol')).toEqual(['integration_admin']);
    expect(rolesOf(configuration, 'bob')).toEqual([]);
  });

  it("NFR-21 APR-2 the requester's rule always asks for a step by another role", async () => {
    const { configuration } = await loadDemo();
    const rule = configuration.approval.get('requester');
    expect(rule?.required).toBe('always');
    expect(rule?.steps).toEqual(['approver']);
    // The decision is made on the page, not in the client of the person who asked.
    expect(rule?.allowWidget).toBe(false);
    // No grant replaces the rule (POL-5), and no other role may ask for anything.
    expect(configuration.grantApproval.size).toBe(0);
    expect(configuration.policy.roles.filter((role) => role.grants.length > 0).map((role) => role.id)).toEqual(['requester']);
  });
});
