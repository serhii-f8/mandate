// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Process runs for the integration tests and the history recorder (PRC-4 to PRC-7): a
 * configuration with a paged read and a write, a reader that answers both, and a run started as
 * the api starts one.
 */
import { randomUUID } from 'node:crypto';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import { processAuditEvent, type ChangeSetRecord, type ProcessRun, type ProcessStep, type RateCounter, type ReadPage, type RunStep, type StartRequest, type UpstreamReader } from '@mandate/core';
import type { ProcessWorkflowResult } from '@mandate/temporal';
import type { WorkflowHandle } from '@temporalio/client';
import type { processWorkflow } from '../../src/workflows/process.js';
import type { Infra, TestWorker } from './harness.js';
import { waitFor } from './prepared-by-workflow.js';

/** Starts without approval. */
export const RELEASE_GROUP = 'release';
/** Every write needs the one `reviewer` step. */
export const APPROVING_RELEASE_GROUP = 'approving-release';
/** As `release`, with `calls_per_minute: 1`. */
export const LIMITED_RELEASE_GROUP = 'limited-release';
export const RUN_REVIEWER_GROUP = 'reviewers';
export const STARTER = 'alice';
/** TRG-1: the trigger of `release.close` in the test configuration. */
export const TRIGGER_ID = 'nightly';

/** Where `issues.walk` is read: a fake cursor upstream in the tests that read it. */
const TRACKER_URL = 'https://tracker.example.test';
export const TRACKER_CREDENTIAL = 'tracker-token';
/** RPT-4: the report over `issues.walk`. */
export const WALK_REPORT = 'issues.walked';

const SOURCE = `version: 1
connections:
  - { id: magento, adapter: openapi, base_url: https://shop.example.test/rest, credential_ref: magento-integration, auth: { scheme: bearer } }
  - { id: tracker, adapter: openapi, base_url: ${TRACKER_URL}, credential_ref: ${TRACKER_CREDENTIAL}, auth: { scheme: bearer }, allow_private_network: true }
changesets: { expire_after_hours: 10, failure_threshold: 0.5, items_per_workflow_run: 100 }
operations:
  - id: issues.search
    connection: magento
    risk: read
    description: Search issues.
    upstream: { method: GET, path: /issues, query: { state: { arg: state }, page: { arg: page }, limit: { arg: limit } }, response: { items: $, fields_from_arg: fields } }
    input_schema:
      type: object
      additionalProperties: false
      required: [state, fields]
      properties: { state: { type: string }, fields: { type: array, items: { type: string } }, page: { type: integer }, limit: { type: integer } }
    fields_arg: fields
    paging: { page_arg: page, page_size_arg: limit, page_size: 2 }
  # Pages by cursor (ADR 0099).
  - id: issues.walk
    connection: tracker
    risk: read
    description: Every issue in a state.
    upstream: { method: GET, path: /issues, query: { state: { arg: state }, cursor: { arg: cursor }, limit: { arg: limit } }, response: { items: issues, next_cursor: page.next, fields_from_arg: fields } }
    input_schema:
      type: object
      additionalProperties: false
      required: [state, fields]
      properties: { state: { type: string }, fields: { type: array, items: { type: string } }, cursor: { type: string }, limit: { type: integer } }
    fields_arg: fields
    paging: { cursor_arg: cursor, page_size_arg: limit, page_size: 2 }
  - id: catalog.get_products
    connection: magento
    risk: read
    description: Products by SKU.
    upstream: { method: GET, path: /V1/products, query: { skus: { arg: skus, join: ',' }, brand: { arg: brand } }, response: { items: items, fields_from_arg: fields } }
    input_schema:
      type: object
      properties: { skus: { type: array, items: { type: string } }, brand: { type: string }, fields: { type: array, items: { type: string } } }
      required: [skus, fields]
    fields_arg: fields
  - id: catalog.update_content
    connection: magento
    risk: write
    description: Update content.
    upstream: { method: POST, path: /async/bulk/V1/products }
    input_schema:
      type: object
      properties:
        brand: { type: string }
        skus: { type: array, items: { type: string } }
        changes: { type: object, properties: { name: { type: string } }, additionalProperties: false }
      required: [brand, skus, changes]
    manifest:
      id_field: sku
      ids_arg: skus
      values_arg: changes
      fields: [name]
      scope_args: { brand: brand }
      read_before: { operation: catalog.get_products, ids_arg: skus, args: { brand: { arg: brand } } }
      batch_size: 2
      rollback: { strategy: replay_previous_state }
# A run takes the steps stored with it; the roles only have to list the process (PRC-3).
processes:
  - id: release.close
    title: Close a release
    input_schema: { type: object, additionalProperties: false, required: [state], properties: { state: { type: string } } }
    # TRG-1: fires as the service account below; the schedule itself is made by the test that needs one.
    triggers:
      - { id: nightly, schedule: { cron: '0 2 * * *' }, as: release-bot, input: { state: closed } }
    steps:
      - { id: declared, call: issues.search, args: { state: { input: state }, fields: [id] } }
reports:
  - id: ${WALK_REPORT}
    title: Issues
    input_schema: { type: object, additionalProperties: false, required: [state], properties: { state: { type: string } } }
    sources:
      - { id: issues, call: issues.walk, args: { state: { input: state }, fields: [id] } }
    blocks:
      - stat: { title: Issues, source: issues, count: true }
      - table: { title: List, source: issues, columns: [id] }
service_accounts:
  - { client_id: release-bot, role: releaser }
roles:
  - id: releaser
    processes: [release.close]
    reports: [${WALK_REPORT}]
    grants: &grants
      - { operation: issues.search, scope: { state: [open, closed] } }
      - { operation: issues.walk, scope: { state: [open, closed] } }
      - { operation: catalog.update_content, scope: { brand: [acme] } }
    approval: { required: never }
  - id: approving_releaser
    processes: [release.close]
    grants: *grants
    approval: { required: always, steps: [{ role: reviewer }] }
  - id: limited_releaser
    processes: [release.close]
    limits: { calls_per_minute: 1 }
    grants: *grants
    approval: { required: never }
  - id: reviewer
    grants: []
role_mapping:
  - { group: release, roles: [releaser] }
  - { group: approving-release, roles: [approving_releaser] }
  - { group: limited-release, roles: [limited_releaser] }
  - { group: reviewers, roles: [reviewer] }
`;

export async function processConfiguration(trackerUrl = TRACKER_URL): Promise<LoadedConfiguration> {
  const loaded = await loadConfigurationSources([{ file: 'process.yaml', text: SOURCE.replace(TRACKER_URL, trackerUrl) }]);
  if (!loaded.ok) throw new Error(`process test configuration invalid: ${JSON.stringify(loaded.issues)}`);
  return loaded.configuration;
}

/** `issues.search` answers `open` issues page by page (their IDs are SKUs) and no `closed` one; `catalog.get_products` answers every SKU with brand `acme`. */
export function processReader(open: number): UpstreamReader {
  const issues = Array.from({ length: open }, (_, i) => ({ id: `sku-${String(i + 1)}`, title: `issue ${String(i + 1)}` }));
  return {
    read(operationId, args): Promise<ReadPage> {
      if (operationId === 'issues.search') {
        const all = args.state === 'open' ? issues : [];
        const page = Number(args.page ?? 1);
        const limit = Number(args.limit ?? all.length);
        return Promise.resolve({ ok: true, items: all.slice((page - 1) * limit, page * limit), truncated: false });
      }
      const skus = Array.isArray(args.skus) ? args.skus.filter((s): s is string => typeof s === 'string') : [];
      return Promise.resolve({ ok: true, items: skus.map((sku) => ({ sku, brand: 'acme', name: `old ${sku}` })), truncated: false });
    },
  };
}

/** Answers the given counts in order, then 1: `[1, 2]` under `calls_per_minute: 1` refuses the second call once. */
export function scriptedRateCounter(counts: readonly number[]): RateCounter {
  let call = 0;
  return { hit: () => Promise.resolve(counts[call++] ?? 1) };
}

const read = (id: string, state: string): ProcessStep => ({ id, call: 'issues.search', args: { state, fields: ['id'] }, require: [], submit: 'manual' });

export const FOUND = read('found', 'open');
export const CLOSED = read('closed', 'closed');
export const RENAME: ProcessStep = {
  id: 'rename',
  call: 'catalog.update_content',
  args: { brand: 'acme', skus: { from: 'found', items: 'id' }, changes: { name: 'new' } },
  require: [],
  submit: 'manual',
};
export const RENAME_AUTO: ProcessStep = { ...RENAME, submit: 'auto' };
export const AFTER = read('after', 'open');
/** More read steps than a run of the workflow takes turns, so it continues as new. */
export const manyReads = (count: number): ProcessStep[] => Array.from({ length: count }, (_, i) => read(`read_${String(i + 1)}`, 'closed'));

export interface StartedRun {
  readonly runId: string;
  readonly handle: WorkflowHandle<typeof processWorkflow>;
}

/** Creates a run as the api does and starts its workflow. */
export async function startRun(worker: TestWorker, configuration: LoadedConfiguration, steps: readonly ProcessStep[], groups: readonly string[] = [RELEASE_GROUP]): Promise<StartedRun> {
  const runId = randomUUID();
  const at = new Date();
  const run: ProcessRun = {
    id: runId,
    processId: 'release.close',
    definition: { id: 'release.close', title: 'Close a release', inputSchema: { type: 'object' }, steps },
    starter: { subject: STARTER, groups },
    input: {},
    configHash: configuration.hash,
    correlationId: `corr-${runId}`,
    status: 'running',
    cancelRequested: false,
    createdAt: at,
    progressedAt: at,
  };
  await worker.runs.create(
    run,
    processAuditEvent({ id: randomUUID(), action: 'process.started', actor: STARTER, runId, processId: run.processId, correlationId: run.correlationId, details: { steps: steps.length } }),
  );
  await worker.processLinks.startProcess(runId);
  return { runId, handle: worker.processLinks.handle<typeof processWorkflow>(runId) };
}

export async function stepsOf(worker: TestWorker, runId: string): Promise<readonly RunStep[]> {
  return worker.runs.steps(runId);
}

/** Waits until the step at `position` holds a change-set in `status`, and returns it. */
export async function stepChangeSet(infra: Infra, runId: string, position: number, status: string): Promise<ChangeSetRecord> {
  let found: ChangeSetRecord | undefined;
  await waitFor(`step ${String(position)} of the run in ${status}`, async () => {
    found = await infra.repository.ofProcessStep(runId, position);
    return found?.status === status;
  });
  if (found === undefined) throw new Error('step change-set not found');
  return found;
}

/** The starter's own confirmation of a prepared change-set whose role needs no approval (POL-6). */
export function starterStart(cs: ChangeSetRecord, groups: readonly string[] = [RELEASE_GROUP], role = 'releaser'): StartRequest {
  if (cs.hash === undefined) throw new Error('change-set has no hash');
  const correlationId = 'corr-confirm';
  return {
    changesetId: cs.id,
    expectedHash: cs.hash,
    actor: STARTER,
    groups,
    correlationId,
    submission: { actor: STARTER, groups, correlationId, at: new Date(), role, rule: `role:${role}/operation:catalog.update_content` },
  };
}

/** The reviewer's start of an approved step for the run's starter (POL-6). */
export function reviewerStart(cs: ChangeSetRecord): StartRequest {
  if (cs.hash === undefined) throw new Error('change-set has no hash');
  return { changesetId: cs.id, expectedHash: cs.hash, actor: 'rita', groups: [RUN_REVIEWER_GROUP], correlationId: 'corr-exec', requester: { subject: STARTER, groups: [APPROVING_RELEASE_GROUP] } };
}

export type RunResult = ProcessWorkflowResult;
