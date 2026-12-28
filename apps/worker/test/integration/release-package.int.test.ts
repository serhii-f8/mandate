// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * The example package `examples/packages/release` as an installation has it, bound to the Gitea and
 * the OpenProject preset, on a real Temporal test server and PostgreSQL (EXT-4, PRC-15): what its two
 * closing steps require is asked again after the approval. The trackers are a map of two records.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigurationDirectory, type LoadedConfiguration } from '@mandate/config';
import { processAuditEvent, type ChangeSetRecord, type ChangeWriter, type ProcessRun, type UpstreamReader } from '@mandate/core';
import { recordApproval } from '@mandate/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { processWorkflow } from '../../src/workflows/process.js';
import { startInfrastructure, startTestWorker, type Infra, type TestWorker } from '../support/harness.js';
import { stepChangeSet, stepsOf } from '../support/processes.js';

const PRESETS = fileURLToPath(new URL('../../../../presets', import.meta.url));
const PACKAGES = fileURLToPath(new URL('../../../../examples/packages', import.meta.url));
const MANAGER = { subject: 'alice', groups: ['release-managers'] };
const INPUT = { code_scope: 'acme/website', code_milestone: '1.0', code_milestone_id: '1', plan_scope: '3', plan_version: '1.0', plan_version_id: '5' };

const CONFIG = `version: 1
presets_require_integrity: false
presets:
  - { id: gitea-issues, package: '@mandate/gitea-issues', version: '^2.0.0' }
  - { id: openproject-work-packages, package: '@mandate/openproject-work-packages', version: '^2.0.0' }
  - { id: release, package: '@mandate-examples/release', version: '^1.0.0', bind: { code: gitea, plan: openproject } }
connections:
  - { id: gitea, adapter: openapi, base_url: 'https://gitea.example.test/api/v1', credential_ref: gitea-token, preset: gitea-issues }
  - { id: openproject, adapter: openapi, base_url: 'https://openproject.example.test', credential_ref: openproject-token, preset: openproject-work-packages, operation_prefix: op }
roles:
  - id: release_manager
    grants:
      - { operation: issues.search, scope: { scope: [acme/website] } }
      - { operation: issues.milestones, scope: { scope: [acme/website] } }
      - { operation: issues.close_milestone, scope: { scope: [acme/website] } }
      - { operation: op.search, scope: { scope: ['3'] } }
      - { operation: op.milestones, scope: { scope: ['3'] } }
      - { operation: op.close_milestone, scope: { scope: ['3'] } }
    approval: { required: always, steps: [{ role: release_approver }] }
    processes: [release.close]
  - { id: release_approver, grants: [] }
role_mapping:
  - { group: release-managers, roles: [release_manager] }
  - { group: release-approvers, roles: [release_approver] }
`;

let infra: Infra;
let configuration: LoadedConfiguration;

beforeAll(async () => {
  infra = await startInfrastructure();
  const dir = await mkdtemp(join(tmpdir(), 'mandate-release-package-'));
  try {
    await writeFile(join(dir, 'config.yaml'), CONFIG);
    const loaded = await loadConfigurationDirectory(dir, { presetDirs: [PRESETS, PACKAGES] });
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    configuration = loaded.configuration;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await infra.close();
});

/** The milestone and the version, neither with an open issue; the writer closes what it is given. */
function trackers() {
  const code = { id: '1', title: '1.0', open: true, scope: 'acme/website' };
  const plan = { id: '5', title: '1.0', open: true, scope: '3' };
  const written: string[] = [];
  const reader: UpstreamReader = {
    read: (operationId, args) => {
      if (operationId.endsWith('.search')) return Promise.resolve({ ok: true, items: [], truncated: false });
      const record = operationId === 'issues.milestones' ? code : plan;
      const matches = (args.ids as string[]).includes(record.id) && (args.open === undefined || args.open === record.open) && Number(args.page ?? 1) === 1;
      return Promise.resolve({ ok: true, items: matches ? [{ ...record }] : [], truncated: false });
    },
  };
  const writer: ChangeWriter = {
    writeBatch: ({ changeset, items }) => {
      written.push(changeset.operation);
      (changeset.operation === 'issues.close_milestone' ? code : plan).open = false;
      return Promise.resolve(items.map((i) => ({ targetId: i.targetId, status: 'written' as const })));
    },
  };
  return { code, plan, written, reader, writer };
}

type Trackers = ReturnType<typeof trackers>;

async function startClose(worker: TestWorker) {
  const definition = configuration.processes.get('release.close');
  if (definition === undefined) throw new Error('release.close not loaded');
  const at = new Date();
  const run: ProcessRun = {
    id: randomUUID(),
    processId: definition.id,
    definition,
    starter: MANAGER,
    input: INPUT,
    configHash: configuration.hash,
    correlationId: `corr-${randomUUID()}`,
    status: 'running',
    cancelRequested: false,
    createdAt: at,
    progressedAt: at,
  };
  await worker.runs.create(run, processAuditEvent({ id: randomUUID(), action: 'process.started', actor: MANAGER.subject, runId: run.id, processId: run.processId, correlationId: run.correlationId, details: {} }));
  await worker.processLinks.startProcess(run.id);
  const positionOf = (step: string) => definition.steps.findIndex((s) => s.id === step);
  return { runId: run.id, positionOf, handle: worker.processLinks.handle<typeof processWorkflow>(run.id) };
}

/** The approver's approval and start of the step's change-set, `between` the two. */
async function approveAndStart(worker: TestWorker, runId: string, position: number, between: () => void = () => undefined): Promise<ChangeSetRecord> {
  const approved = await recordApproval(infra.repository, await stepChangeSet(infra, runId, position, 'pending_approval'), { approver: 'rita' });
  between();
  if (approved.hash === undefined) throw new Error('change-set has no hash');
  const started = await worker.executor.start({ changesetId: approved.id, expectedHash: approved.hash, actor: 'rita', groups: ['release-approvers'], correlationId: 'corr-exec', requester: MANAGER });
  expect(started.ok).toBe(true);
  return approved;
}

describe('PRC-15 PKG-1 the closing steps of the release package repeat what ties a title to its ID', () => {
  it('PRC-15 nothing changed: both are closed, each after its approval', async () => {
    const t = trackers();
    const worker = await startTestWorker(infra, { configuration, reader: t.reader, writer: t.writer });
    try {
      const { runId, handle, positionOf } = await startClose(worker);
      await approveAndStart(worker, runId, positionOf('close_code'));
      await approveAndStart(worker, runId, positionOf('close_plan'));
      await expect(handle.result()).resolves.toEqual({ status: 'completed' });
      expect(t.written).toEqual(['issues.close_milestone', 'op.close_milestone']);
    } finally {
      await worker.stop();
    }
  });

  it.each([
    ['close_code', 'the milestone was renamed', 'code_title_is_not_the_milestone', (t: Trackers): unknown => (t.code.title = '1.0 old')],
    ['close_code', 'the milestone was closed by hand', 'code_milestone_not_open', (t: Trackers): unknown => (t.code.open = false)],
    ['close_code', 'the version was renamed', 'plan_title_is_not_the_version', (t: Trackers): unknown => (t.plan.title = '1.0 old')],
    ['close_code', 'the version was closed by hand', 'plan_version_not_open', (t: Trackers): unknown => (t.plan.open = false)],
    ['close_plan', 'the version was renamed', 'plan_version_renamed', (t: Trackers): unknown => (t.plan.title = '1.0 old')],
    ['close_plan', 'the version was closed by hand', 'plan_version_not_open_anymore', (t: Trackers): unknown => (t.plan.open = false)],
    ['close_plan', 'the milestone was renamed', 'code_milestone_renamed', (t: Trackers): unknown => (t.code.title = '1.0 old')],
  ] as const)('PRC-15 %s: %s while it waited for its approval, so it is refused %s and writes nothing', async (step, _, code, change) => {
    const t = trackers();
    const worker = await startTestWorker(infra, { configuration, reader: t.reader, writer: t.writer });
    try {
      const { runId, handle, positionOf } = await startClose(worker);
      if (step === 'close_plan') await approveAndStart(worker, runId, positionOf('close_code'));
      const before = step === 'close_plan' ? ['issues.close_milestone'] : [];
      const approved = await approveAndStart(worker, runId, positionOf(step), () => change(t));
      await expect(handle.result()).resolves.toEqual({ status: 'stopped', stopCode: 'requirement_failed' });
      expect(await stepChangeSet(infra, runId, positionOf(step), 'failed')).toMatchObject({ id: approved.id, errorCode: 'requirement_failed', stats: { written: 0 } });
      expect((await stepsOf(worker, runId))[positionOf(step)]).toMatchObject({ stepId: step, status: 'stopped', code });
      expect(t.written).toEqual(before);
    } finally {
      await worker.stop();
    }
  });
});
