// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { packageIntegrity } from './preset-integrity.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A package with `files: [dist, preset.yaml]`, a file outside `files`, and node_modules. */
async function pkg(files: unknown = ['dist', 'preset.yaml'], withFiles = true): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mandate-integrity-'));
  dirs.push(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@acme/p', version: '1.0.0', ...(withFiles ? { files } : {}) }));
  await writeFile(join(dir, 'preset.yaml'), 'version: 1\n');
  await mkdir(join(dir, 'dist', 'lib'), { recursive: true });
  await writeFile(join(dir, 'dist', 'index.js'), 'export default {};\n');
  await writeFile(join(dir, 'dist', 'lib', 'a.js'), 'export const a = 1;\n');
  await writeFile(join(dir, 'notes.txt'), 'not shipped\n');
  await mkdir(join(dir, 'node_modules', 'x'), { recursive: true });
  await writeFile(join(dir, 'node_modules', 'x', 'index.js'), '1\n');
  return dir;
}
async function hash(dir: string): Promise<string> {
  const result = await packageIntegrity(dir, await readFile(join(dir, 'package.json'), 'utf8'));
  if (!result.ok) throw new Error(result.message);
  return result.integrity;
}
async function refusal(dir: string): Promise<string> {
  const result = await packageIntegrity(dir, await readFile(join(dir, 'package.json'), 'utf8'));
  return result.ok ? '' : result.message;
}

describe('EXT-2 the content hash of a package', () => {
  it('EXT-2 is sha256 in base64, the same for the same shipped files, and counts them', async () => {
    const [a, b] = [await pkg(), await pkg()];
    expect(await hash(a)).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);
    expect(await hash(a)).toBe(await hash(b));
    expect(await packageIntegrity(a, await readFile(join(a, 'package.json'), 'utf8'))).toMatchObject({ ok: true, files: 4 });
  });

  it('EXT-2 changes with one byte of a shipped file, with a file added, removed or renamed, and with package.json', async () => {
    const base = await hash(await pkg());
    const changed = await pkg();
    await writeFile(join(changed, 'dist', 'lib', 'a.js'), 'export const a = 2;\n');
    const added = await pkg();
    await writeFile(join(added, 'dist', 'b.js'), '');
    const removed = await pkg();
    await rm(join(removed, 'dist', 'lib', 'a.js'));
    const renamed = await pkg();
    await rm(join(renamed, 'dist', 'lib', 'a.js'));
    await writeFile(join(renamed, 'dist', 'lib', 'b.js'), 'export const a = 1;\n');
    const manifest = await pkg();
    await writeFile(join(manifest, 'package.json'), JSON.stringify({ name: '@acme/p', version: '1.0.1', files: ['dist', 'preset.yaml'] }));
    const hashes = [base, await hash(changed), await hash(added), await hash(removed), await hash(renamed), await hash(manifest)];
    expect(new Set(hashes).size).toBe(6);
  });

  it('EXT-2 a file the package does not ship does not change it; node_modules never counts', async () => {
    const base = await hash(await pkg());
    const other = await pkg();
    await writeFile(join(other, 'notes.txt'), 'changed\n');
    await writeFile(join(other, 'node_modules', 'x', 'index.js'), '2\n');
    expect(await hash(other)).toBe(base);
    // Without `files` everything but node_modules and dot-directories ships.
    const all = await pkg(undefined, false);
    const allChanged = await pkg(undefined, false);
    await writeFile(join(allChanged, 'notes.txt'), 'changed\n');
    await mkdir(join(allChanged, '.git'));
    await writeFile(join(allChanged, '.git', 'HEAD'), 'x');
    await writeFile(join(allChanged, 'node_modules', 'x', 'index.js'), '2\n');
    expect(await hash(all)).not.toBe(await hash(allChanged));
    await writeFile(join(allChanged, 'notes.txt'), 'not shipped\n');
    expect(await hash(all)).toBe(await hash(allChanged));
  });

  it('EXT-2 a shipped symbolic link, a path outside the package and a pattern are refused', async () => {
    const linked = await pkg();
    await symlink('/etc/hostname', join(linked, 'dist', 'link.js'));
    expect(await refusal(linked)).toBe('dist/link.js is a symbolic link');
    expect(await refusal(await pkg(['../outside']))).toBe('files: "../outside" is not a path inside the package');
    expect(await refusal(await pkg(['/etc']))).toBe('files: "/etc" is not a path inside the package');
    expect(await refusal(await pkg(['dist/*.js']))).toBe('files: "dist/*.js" is a pattern; a pinned package lists plain paths');
    expect(await refusal(await pkg('dist'))).toBe('files: must be a list of paths');
  });

  it('EXT-2 an entry of files that does not exist is skipped, as a package manager does', async () => {
    expect(await hash(await pkg(['dist', 'preset.yaml', 'README.md']))).not.toBe('');
  });

  it('EXT-2 an entry of files reached through a linked directory is refused: nothing outside the package is read or hashed', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'mandate-integrity-outside-'));
    dirs.push(outside);
    await writeFile(join(outside, 'file.txt'), 'host file\n');
    const dir = await pkg(['preset.yaml', 'link/file.txt']);
    await symlink(outside, join(dir, 'link'));
    expect(await refusal(dir)).toBe('link/file.txt is reached through a symbolic link');
    const inside = await pkg(['preset.yaml', 'alias/index.js']);
    await symlink(join(inside, 'dist'), join(inside, 'alias'));
    expect(await refusal(inside)).toBe('alias/index.js is reached through a symbolic link');
  });

  it('EXT-2 names the files it covers and whether the package holds node_modules', async () => {
    const dir = await pkg();
    const result = await packageIntegrity(dir, await readFile(join(dir, 'package.json'), 'utf8'));
    if (!result.ok) throw new Error(result.message);
    expect([...result.paths].sort()).toEqual(['dist/index.js', 'dist/lib/a.js', 'package.json', 'preset.yaml']);
    expect(result.nodeModules).toBe(true);
    await rm(join(dir, 'node_modules'), { recursive: true });
    const clean = await packageIntegrity(dir, await readFile(join(dir, 'package.json'), 'utf8'));
    expect(clean.ok && clean.nodeModules).toBe(false);
  });
});
