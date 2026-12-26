// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import type { ChangeSetRecord, PolicyDecision } from '@mandate/core';
import { submissionPlan } from './submission.js';

async function config(approval: string): Promise<LoadedConfiguration> {
  const text = `version: 1
connections:
  - { id: magento, adapter: openapi, base_url: https://shop.example.test/rest, credential_ref: magento-integration, auth: { scheme: bearer } }
operations:
  - id: notes.create
    connection: magento
    risk: write_opaque
    description: Create a note.
    upstream: { method: POST, path: /V1/notes }
    input_schema: { type: object, properties: { text: { type: string } }, required: [text] }
roles:
  - id: content_manager
    grants:
      - { operation: notes.create }
    limits: { records_per_operation: 50, records_per_day: 500, concurrent_executions: 2 }
${approval}
  - id: other_role
    grants:
      - { operation: notes.create }
    approval: { required: never }
`;
  const loaded = await loadConfigurationSources([{ file: 'config.yaml', text }]);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
  return loaded.configuration;
}

const ALLOW: PolicyDecision = { effect: 'allow', rule: 'role:content_manager/grant:0', roles: ['content_manager'] };
type Stats = ChangeSetRecord['stats'];
const record = (operation: string): Pick<ChangeSetRecord, 'operation' | 'args' | 'stats'> => ({ operation, args: { text: 'x' }, stats: { included: 1 } as Stats });

describe('submissionPlan: what a submission needs, the same for the starter and a process step (ADR 0079)', () => {
  it('POL-5 a rule that always requires approval gives the plan of the allowing role, with its steps', async () => {
    const plan = submissionPlan(await config('    approval: { required: always, steps: [{ role: other_role }] }'), ALLOW, record('notes.create'));
    expect(plan).toMatchObject({ kind: 'approval', role: 'content_manager', plan: { reason: 'role_always', steps: ['other_role'], included: 1 } });
    if (plan.kind !== 'approval') throw new Error('not an approval');
    expect(plan.plan).not.toHaveProperty('required');
    expect(plan.plan).not.toHaveProperty('unroutable');
  });

  it("POL-4 no approval gives the role's execution limits", async () => {
    const plan = submissionPlan(await config('    approval: { required: never, steps: [{ role: other_role }] }'), ALLOW, record('notes.create'));
    expect(plan).toEqual({ kind: 'direct', role: 'content_manager', limits: { role: 'content_manager', recordsPerOperation: 50, recordsPerDay: 500, concurrentExecutions: 2 } });
  });

  it('POL-5 a required approval nobody can give is unroutable: a rule of a role the configuration no longer has', async () => {
    const gone: PolicyDecision = { effect: 'allow', rule: 'role:removed_role/grant:0', roles: ['removed_role'] };
    expect(submissionPlan(await config('    approval: { required: never }'), gone, record('notes.create'))).toEqual({ kind: 'unroutable' });
  });

  it('POL-5 an operation missing from the configuration is treated as destructive and opaque: approval even under never', async () => {
    const plan = submissionPlan(await config('    approval: { required: never, steps: [{ role: other_role }] }'), ALLOW, record('gone.operation'));
    expect(plan).toMatchObject({ kind: 'approval', plan: { reason: 'risk_destructive' } });
  });

  it('POL-5 a decision without an allowing role is unroutable', async () => {
    const plan = submissionPlan(await config('    approval: { required: never, steps: [{ role: other_role }] }'), { effect: 'allow', rule: 'builtin', roles: [] }, record('notes.create'));
    expect(plan).toEqual({ kind: 'unroutable' });
  });
});
