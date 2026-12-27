// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
/**
 * Contract test of the preset. The package is loaded the way the server loads it, against its
 * vendored spec; recordings pin the request each operation must send and the response it must map.
 * Adapt the cases when you change the operations.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contractRead, contractWrite, loadPreset, recordingsFreeOf, replayRecordings, startFakeUpstream, type FakeUpstream, type KitPreset } from '@mandate/extension-kit';

const PRESET_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RECORDINGS = join(PRESET_DIR, 'test', 'recordings');

const READ_CASES = [
  { name: 'search-by-ids', args: { ids: ['n1', 'n2'], fields: ['id', 'title'] }, ids: ['n1', 'n2'] },
  { name: 'search-by-title', args: { q: 'Kick', fields: ['id', 'title'] }, ids: ['n1'] },
];

describe('the preset contract', () => {
  let upstream: FakeUpstream;
  let preset: KitPreset;

  beforeAll(async () => {
    upstream = await startFakeUpstream();
    const loaded = await loadPreset({ presetDir: PRESET_DIR, baseUrl: upstream.url, connectionId: 'notes' });
    if (!loaded.ok) throw new Error(`the preset did not load: ${JSON.stringify(loaded.issues)}`);
    preset = loaded.preset;
  });
  afterAll(async () => {
    await upstream.close();
  });

  it('loads against its vendored spec with the operations and risks it declares', () => {
    expect(preset.operations.map((o) => `${o.id} ${o.risk}`)).toEqual([
      'notes.attach write_opaque',
      'notes.create write',
      'notes.delete destructive',
      'notes.search read',
      'notes.update_title write',
    ]);
    expect(preset.settings.auth).toEqual({ scheme: 'bearer' });
    expect(preset.connectionTest?.operation).toBe('notes.search');
    expect(preset.operations.find((o) => o.id === 'notes.update_title')?.manifest).toMatchObject({
      idField: 'id',
      idsArg: 'ids',
      valuesArg: 'changes',
      readBefore: { operation: 'notes.search', idsArg: 'ids' },
      rollback: { strategy: 'replay_previous_state' },
    });
  });

  it('input schemas refuse unknown fields and fields outside the enum', () => {
    expect(preset.validate('notes.search', { fields: ['id'] })).toBe(true);
    expect(preset.validate('notes.search', { fields: ['secret'] })).toBe(false);
    expect(preset.validate('notes.search', { fields: ['id'], extra: 1 })).toBe(false);
    expect(preset.validate('notes.update_title', { ids: ['n1'], changes: { title: 'x' } })).toBe(true);
    expect(preset.validate('notes.update_title', { ids: ['n1'], changes: { body: 'x' } })).toBe(false);
    for (const c of READ_CASES) expect(preset.validate('notes.search', c.args), c.name).toBe(true);
  });

  describe('replay through the adapter', () => {
    let reads: Awaited<ReturnType<typeof replayRecordings>>;
    let writes: Awaited<ReturnType<typeof replayRecordings>>;

    beforeAll(async () => {
      reads = await replayRecordings(upstream, RECORDINGS);
      writes = await replayRecordings(upstream, join(RECORDINGS, 'write'));
    });
    afterAll(() => {
      reads.assertAllUsed();
      writes.assertAllUsed();
    });

    it.each(READ_CASES)('$name: the adapter sends the recorded request and maps the recorded response', async (c) => {
      const outcome = await contractRead({ adapter: preset.adapter, connection: preset.settings, binding: preset.binding('notes.search'), args: c.args });
      expect(reads.unexpected).toEqual([]);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const items = outcome.items ?? [];
      expect(items.map((item) => item.id)).toEqual(c.ids);
      // Only the requested fields come back.
      for (const item of items) expect(Object.keys(item).sort()).toEqual(['id', 'title']);
    });

    it('notes.update_title sends one PATCH per record with the record minus its id', async () => {
      const outcomes = await contractWrite({ adapter: preset.adapter, connection: preset.settings, binding: preset.binding('notes.update_title'), records: [{ id: 'n1', title: 'Kickoff v2' }], args: {} });
      expect(writes.unexpected).toEqual([]);
      expect(outcomes).toEqual(['ok']);
    });

    it('notes.create sends one POST per record and notes.delete one DELETE per record', async () => {
      const created = await contractWrite({ adapter: preset.adapter, connection: preset.settings, binding: preset.binding('notes.create'), records: [{ id: 'n3', title: 'Retro', body: 'Notes of the retro' }], args: {} });
      const deleted = await contractWrite({ adapter: preset.adapter, connection: preset.settings, binding: preset.binding('notes.delete'), records: [{ id: 'n1' }], args: {} });
      expect(writes.unexpected).toEqual([]);
      expect([created, deleted]).toEqual([['ok'], ['ok']]);
    });
  });

  it('no recording and no spec contains a token', async () => {
    await recordingsFreeOf(RECORDINGS, ['eyJ', '"authorization"']);
    await recordingsFreeOf(join(PRESET_DIR, 'spec'), ['eyJ']);
  });
});
