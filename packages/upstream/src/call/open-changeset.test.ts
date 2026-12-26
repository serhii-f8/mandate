// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { loadConfigurationSources, type LoadedConfiguration } from '@mandate/config';
import { changesetTransitionEvent, type Caller, type OperationDefinition, type WorkflowStarter } from '@mandate/core';
import { InMemoryChangeSetRepository } from '@mandate/testing';
import { openChangeSet } from './open-changeset.js';

const SOURCES = {
  'config.yaml': `version: 1
changesets: { expire_after_hours: 10 }
connections:
  - { id: magento, adapter: openapi, base_url: https://shop.example.test/rest, credential_ref: magento-integration, auth: { scheme: bearer } }
operations:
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
      required: [brand, changes]
    manifest:
      id_field: sku
      ids_arg: skus
      values_arg: changes
      fields: [name]
      scope_args: { brand: brand }
      read_before:
        operation: catalog.get_products
        ids_arg: skus
        args: { brand: { arg: brand } }
      rollback: { strategy: replay_previous_state }
`,
};
const loaded = await loadConfigurationSources(Object.entries(SOURCES).map(([file, text]) => ({ file, text })));
if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
const CONFIG: LoadedConfiguration = loaded.configuration;
const found = CONFIG.policy.operations.find((o) => o.id === 'catalog.update_content');
if (found === undefined) throw new Error('fixture has no write operation');
const WRITE: OperationDefinition = found;
const caller: Caller = { subject: 'alice-id', clientId: 'mandate-mcp', groups: ['content'] };
const NOW = new Date('2026-11-17T10:00:00.000Z');
const ARGS = { brand: 'acme', skus: ['a-1'], changes: { name: 'new' } };
const ID = '00000000-0000-4000-8000-000000000001';

class FakeStarter implements WorkflowStarter {
  readonly started: string[] = [];
  fail = false;
  onStart: ((id: string) => Promise<void>) | undefined;
  async start(changesetId: string): Promise<void> {
    this.started.push(changesetId);
    await this.onStart?.(changesetId);
    if (this.fail) throw new Error('temporal unreachable');
  }
}

function setup() {
  const repository = new InMemoryChangeSetRepository();
  const starter = new FakeStarter();
  let n = 0;
  const newId = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const deps = { repository, starter, newId, now: () => NOW };
  const input = { configuration: CONFIG, operation: WRITE, args: ARGS, caller, correlationId: 'corr-w' };
  return { repository, starter, deps, input, newId };
}

describe('openChangeSet: one way to open a change-set and start its workflow (ADR 0079)', () => {
  it('CS-1 creates the change-set with the configuration hash and expiry and starts its workflow', async () => {
    const { deps, input, repository, starter } = setup();
    const outcome = await openChangeSet(deps, input);
    expect(outcome.ok).toBe(true);
    const stored = await repository.get(ID);
    expect(stored?.status).toBe('preparing');
    expect(stored?.configHash).toBe(CONFIG.hash);
    expect(stored?.expiresAt.toISOString()).toBe('2026-11-17T20:00:00.000Z');
    expect(stored?.requester).toBe('alice-id');
    expect(starter.started).toEqual([ID]);
  });

  it('PRC-6 a change-set opened for a step of a process run has the ID the run drew and carries the run and position', async () => {
    const { deps, input, repository, starter } = setup();
    const drawn = '99999999-9999-4999-8999-999999999999';
    const outcome = await openChangeSet(deps, { ...input, processRun: { id: '77777777-7777-4777-8777-777777777777', position: 2, changesetId: drawn } });
    expect(outcome.ok).toBe(true);
    expect((await repository.get(drawn))?.processRun).toEqual({ id: '77777777-7777-4777-8777-777777777777', position: 2 });
    expect((await repository.ofProcessStep('77777777-7777-4777-8777-777777777777', 2))?.id).toBe(drawn);
    expect(starter.started).toEqual([drawn]);
  });

  it('AUD-1 onCreated runs once the row exists and before the start', async () => {
    const { deps, input, repository, starter } = setup();
    const seen: string[] = [];
    starter.onStart = () => {
      seen.push('start');
      return Promise.resolve();
    };
    await openChangeSet(deps, {
      ...input,
      onCreated: (changeset) => {
        seen.push(`created ${changeset.id}`);
      },
    });
    expect(seen).toEqual([`created ${ID}`, 'start']);
    expect(await repository.get(ID)).toBeDefined();
  });

  it('CS-1 a refused creation returns its code and starts nothing', async () => {
    const { deps, input, starter, repository } = setup();
    const seen: string[] = [];
    const outcome = await openChangeSet(deps, { ...input, args: { brand: 'acme', changes: { name: 'new' } }, onCreated: () => seen.push('created') });
    expect(outcome).toMatchObject({ ok: false, code: 'targets_missing' });
    expect(starter.started).toEqual([]);
    expect(seen).toEqual([]);
    expect(await repository.get(ID)).toBeUndefined();
  });

  it('EXE-1 a start that throws marks the change-set failed/executor_unavailable and returns it, with nothing of the error', async () => {
    const { deps, input, starter, repository } = setup();
    starter.fail = true;
    const outcome = await openChangeSet(deps, input);
    expect(outcome).toMatchObject({ ok: false, code: 'executor_unavailable', changeset: { id: ID } });
    const stored = await repository.get(ID);
    expect(stored?.status).toBe('failed');
    expect(stored?.errorCode).toBe('executor_unavailable');
    expect(JSON.stringify(outcome)).not.toContain('temporal unreachable');
  });

  it('EXE-1 a start that throws after the workflow moved the change-set on is ok', async () => {
    const { deps, input, starter, repository, newId } = setup();
    starter.fail = true;
    starter.onStart = async (id) => {
      const changeset = await repository.get(id);
      if (changeset === undefined) throw new Error('row missing at start');
      await repository.completePreparation(
        id,
        { status: 'failed', errorCode: 'read_failed' },
        changesetTransitionEvent({ id: newId(), actor: 'system', changeset, from: 'preparing', to: 'failed', correlationId: 'corr-w', details: { errorCode: 'read_failed' } }),
      );
    };
    const outcome = await openChangeSet(deps, input);
    expect(outcome).toMatchObject({ ok: true, changeset: { id: ID } });
    expect((await repository.get(ID))?.errorCode).toBe('read_failed');
  });
});
