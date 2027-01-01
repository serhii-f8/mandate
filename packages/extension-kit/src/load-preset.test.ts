// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { contractRead, loadPreset, replayRecordings, startFakeUpstream } from './index.js';

const TEMPLATE = fileURLToPath(new URL('../../../examples/preset-template', import.meta.url));

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A copy of the template preset in a directory of its own, as an extension's repository has it. */
async function copyOfTemplate(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mandate-kit-load-'));
  dirs.push(root);
  const dir = join(root, 'my-preset');
  await cp(TEMPLATE, dir, { recursive: true, filter: (source) => !source.includes('node_modules') });
  return dir;
}

describe('EXT-5 loadPreset', () => {
  it('EXT-5 loads a preset package from its directory, bound to one connection, as the server loads it', async () => {
    const result = await loadPreset({ presetDir: await copyOfTemplate(), baseUrl: 'https://notes.example.test' });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const preset = result.preset;
    expect(preset.package).toBe('@mandate-examples/preset-template');
    expect(preset.integrity).toMatch(/^sha256-/);
    expect(preset.hasCode).toBe(false);
    expect(preset.operations.map((o) => `${o.id} ${o.risk}`)).toEqual(['notes.attach write_opaque', 'notes.create write', 'notes.delete destructive', 'notes.search read', 'notes.update_title write']);
    expect(preset.operations.find((o) => o.id === 'notes.update_title')?.manifest).toMatchObject({ idField: 'id', idsArg: 'ids' });
    // PSET-14: what the tracker profile check reads of an operation.
    const search = preset.operations.find((o) => o.id === 'notes.search');
    expect(Object.keys((search?.inputSchema?.properties ?? {}))).toContain('fields');
    expect(search?.maxItems).toBe(100);
    expect(search).not.toHaveProperty('paging');
    expect(preset.operations.find((o) => o.id === 'notes.attach')).not.toHaveProperty('maxItems');
    expect(preset.connectionTest?.operation).toBe('notes.search');
    expect(preset.settings.auth).toEqual({ scheme: 'bearer' });
    expect(preset.binding('notes.search').kind).toBe('http');
    expect(() => preset.binding('notes.none')).toThrow('no operation notes.none');
    expect(preset.validate('notes.create', { notes: [{ id: 'n1', title: 'A' }] })).toBe(true);
    expect(preset.validate('notes.create', { notes: [{ id: 'n1' }] })).toBe(false);
    expect(preset.processes).toEqual([]);
    expect(preset.reports).toEqual([]);
  });

  it('EXT-5 PRC-5 an operation that pages by cursor says so in a member of its own', async () => {
    const dir = await copyOfTemplate();
    const yaml = await readFile(join(dir, 'preset.yaml'), 'utf8');
    const cursor = yaml.replace('        page_size:\n', '        cursor: { type: string }\n        page_size:\n').replace('    fields_arg: fields\n', '    fields_arg: fields\n    paging: { cursor_arg: cursor, page_size_arg: page_size }\n').replace('response: {', 'response: { next_cursor: next,');
    await writeFile(join(dir, 'preset.yaml'), cursor);
    const result = await loadPreset({ presetDir: dir, baseUrl: 'https://notes.example.test' });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const search = result.preset.operations.find((o) => o.id === 'notes.search');
    expect(search?.cursorPaging).toEqual({ cursorArg: 'cursor', pageSizeArg: 'page_size', pageSize: 100 });
    expect(search).not.toHaveProperty('paging');
  });

  it('EXT-5 the loaded binding runs against recordings through the adapter the server uses', async () => {
    const dir = await copyOfTemplate();
    const upstream = await startFakeUpstream();
    try {
      const result = await loadPreset({ presetDir: dir, baseUrl: upstream.url });
      if (!result.ok) throw new Error(JSON.stringify(result.issues));
      await replayRecordings(upstream, join(dir, 'test', 'recordings'));
      const read = await contractRead({ adapter: result.preset.adapter, connection: result.preset.settings, binding: result.preset.binding('notes.search'), args: { ids: ['n1', 'n2'], fields: ['id', 'title'] } });
      expect(read.ok && (read.items ?? []).map((item) => item.id)).toEqual(['n1', 'n2']);
    } finally {
      await upstream.close();
    }
  });

  it('EXT-5 an operation prefix renames the operations, and a preset that does not load answers its issues', async () => {
    const dir = await copyOfTemplate();
    const prefixed = await loadPreset({ presetDir: dir, baseUrl: 'https://notes.example.test', operationPrefix: 'kb' });
    expect(prefixed.ok && prefixed.preset.operations.map((o) => o.id)).toContain('kb.search');
    const yaml = await readFile(join(dir, 'preset.yaml'), 'utf8');
    await writeFile(join(dir, 'preset.yaml'), yaml.replace('risk: read', 'risk: sometimes'));
    const broken = await loadPreset({ presetDir: dir, baseUrl: 'https://notes.example.test' });
    expect(broken.ok ? [] : broken.issues.map((i) => i.file)).toContain('@mandate-examples/preset-template/preset.yaml');
    const missing = await loadPreset({ presetDir: join(dir, 'nowhere'), baseUrl: 'https://notes.example.test' });
    expect(missing.ok ? [] : missing.issues.map((i) => i.message)).toEqual(['no readable package.json with a name and a version']);
  });

  it('EXT-5 loads the directory it is given, not a sibling that holds a package of the same name', async () => {
    const dir = await copyOfTemplate();
    const sibling = join(dir, '..', 'a-copy');
    await cp(dir, sibling, { recursive: true });
    await writeFile(join(sibling, 'preset.yaml'), (await readFile(join(sibling, 'preset.yaml'), 'utf8')).replace('risk: read', 'risk: sometimes'));
    const sound = await loadPreset({ presetDir: dir, baseUrl: 'https://notes.example.test' });
    expect(sound.ok ? [] : sound.issues).toEqual([]);
    const broken = await loadPreset({ presetDir: sibling, baseUrl: 'https://notes.example.test' });
    expect(broken.ok).toBe(false);
  });
});
