// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { packageIntegrity } from './preset-integrity.js';
import { resolvePreset } from './presets.js';

const PRESET = fileURLToPath(new URL('../test/fixtures/preset-dir/fake-preset', import.meta.url));

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mandate-preset-lookup-'));
  dirs.push(dir);
  return dir;
}

/** Copies the fake preset to `<root>/<name>` with the given package.json version (and extra package.json fields). */
async function install(root: string, name: string, version = '0.1.0', packageName = '@mandate/fake-preset', extra: Record<string, unknown> = {}): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await cp(PRESET, dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: packageName, version, ...extra }));
  return dir;
}

/** Installs the fake preset with an `mandate` field. */
async function installWithMandate(mandate: unknown): Promise<string> {
  return install(await tempDir(), 'fake', '0.1.0', '@mandate/fake-preset', { mandate });
}

const ENTRY = { id: 'fake', package: '@mandate/fake-preset' };

describe('CONN-8 preset lookup in preset directories', () => {
  it('takes the first directory that has the package, in the given order, on equal versions', async () => {
    const first = await tempDir();
    const second = await tempDir();
    await install(first, 'a-copy', '1.0.0');
    await install(second, 'b-copy', '1.0.0');
    const result = await resolvePreset(ENTRY, [first, second]);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.preset.version).toBe('1.0.0');
    expect(result.preset.dir).toBe(join(first, 'a-copy'));
    const reversed = await resolvePreset(ENTRY, [second, first]);
    expect(reversed.ok && reversed.preset.dir).toBe(join(second, 'b-copy'));
  });

  it('finds packages inside @scope directories', async () => {
    const root = await tempDir();
    await install(root, join('@mandate', 'fake-preset'));
    const result = await resolvePreset(ENTRY, [root]);
    expect(result.ok && result.preset.dir).toBe(join(root, '@mandate', 'fake-preset'));
  });

  it('skips directories with an unparseable or unrelated package.json', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'broken'));
    await writeFile(join(root, 'broken', 'package.json'), '{ not json');
    await install(root, 'other', '0.1.0', '@mandate/other-preset');
    await install(root, 'zz-fake');
    const result = await resolvePreset(ENTRY, [root, '/nonexistent/presets']);
    expect(result.ok && result.preset.dir).toBe(join(root, 'zz-fake'));
  });

  it('reports a missing package and a version mismatch at the entry', async () => {
    const root = await tempDir();
    expect(await resolvePreset(ENTRY, [root])).toEqual({ ok: false, issues: [{ file: '.', path: 'presets.fake.package', message: 'is not installed in the preset directories' }] });
    await install(root, 'fake');
    expect(await resolvePreset({ ...ENTRY, version: '9.9.9' }, [root])).toEqual({
      ok: false,
      issues: [{ file: '.', path: 'presets.fake.version', message: 'does not match the installed package version' }],
    });
  });

  it('names the preset files in its hash inputs by package name', async () => {
    const root = await tempDir();
    await install(root, 'fake');
    const result = await resolvePreset(ENTRY, [root]);
    expect(result.ok && result.preset.files.map((f) => f.file)).toEqual([
      '@mandate/fake-preset/package.json',
      '@mandate/fake-preset/preset.yaml',
      '@mandate/fake-preset/spec.json',
    ]);
  });

  it('CONN-8 NFR-18 a preset whose sdk range the platform does not satisfy is refused with preset_sdk_incompatible', async () => {
    const root = await installWithMandate({ sdk: '^2.0.0' });
    expect(await resolvePreset(ENTRY, [join(root, '..')])).toEqual({
      ok: false,
      issues: [
        {
          file: '@mandate/fake-preset/package.json',
          path: 'mandate.sdk',
          message: 'preset_sdk_incompatible: the preset requires connector SDK ^2.0.0; this platform provides 1.5.0',
        },
      ],
    });
    const compatible = await resolvePreset(ENTRY, [join(await installWithMandate({ sdk: '^1.0.0' }), '..')]);
    expect(compatible.ok && compatible.preset.sdk).toBe('^1.0.0');
  });

  it('EXT-1 a package that needs a newer SDK is refused for the SDK, whatever else its manifest holds', async () => {
    const root = await installWithMandate({ sdk: '^9.0.0', future_key: true, preset: 7 });
    expect(await resolvePreset(ENTRY, [join(root, '..')])).toEqual({
      ok: false,
      issues: [
        {
          file: '@mandate/fake-preset/package.json',
          path: 'mandate.sdk',
          message: 'preset_sdk_incompatible: the preset requires connector SDK ^9.0.0; this platform provides 1.5.0',
        },
      ],
    });
  });

  it('EXT-1 an unknown manifest key of a compatible package is still refused', async () => {
    const root = await installWithMandate({ sdk: '^1.0.0', future_key: true });
    const result = await resolvePreset(ENTRY, [join(root, '..')]);
    expect(result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message}`)).toEqual([expect.stringMatching(/^mandate: .*future_key/)]);
  });

  it('CONN-8 an invalid sdk range and an invalid version range are issues', async () => {
    const root = join(await installWithMandate({ sdk: 'newest' }), '..');
    expect(await resolvePreset(ENTRY, [root])).toEqual({
      ok: false,
      issues: [{ file: '@mandate/fake-preset/package.json', path: 'mandate.sdk', message: 'must be a semver range' }],
    });
    expect(await resolvePreset({ ...ENTRY, version: 'latest please' }, [root])).toEqual({
      ok: false,
      issues: [{ file: '.', path: 'presets.fake.version', message: 'must be a semver version or range' }],
    });
    const plain = await tempDir();
    await install(plain, 'fake', '0.1.5');
    const ranged = await resolvePreset({ ...ENTRY, version: '^0.1.0' }, [plain]);
    expect(ranged.ok && ranged.preset.version).toBe('0.1.5');
  });

  it('CONN-8 mandate.preset names another preset file inside the package; a path outside is refused', async () => {
    const dir = await installWithMandate({ preset: 'alt/main.yaml', sdk: '^1.0.0' });
    await mkdir(join(dir, 'alt'));
    await writeFile(join(dir, 'alt', 'main.yaml'), await readFile(join(dir, 'preset.yaml'), 'utf8'));
    await rm(join(dir, 'preset.yaml'));
    const result = await resolvePreset(ENTRY, [join(dir, '..')]);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.preset.source.file).toBe('@mandate/fake-preset/alt/main.yaml');
    expect(result.preset.files.map((f) => f.file)).toEqual(['@mandate/fake-preset/package.json', '@mandate/fake-preset/alt/main.yaml', '@mandate/fake-preset/spec.json']);

    const outsideIssue = { file: '@mandate/fake-preset/package.json', path: 'mandate.preset', message: 'must be a path inside the preset' };
    const outside = await installWithMandate({ preset: '../preset.yaml', sdk: '^1.0.0' });
    await writeFile(join(outside, '..', 'preset.yaml'), await readFile(join(outside, 'preset.yaml'), 'utf8'));
    expect(await resolvePreset(ENTRY, [join(outside, '..')])).toEqual({ ok: false, issues: [outsideIssue] });
    const absolute = await installWithMandate({ preset: join(outside, 'preset.yaml'), sdk: '^1.0.0' });
    expect(await resolvePreset(ENTRY, [join(absolute, '..')])).toEqual({ ok: false, issues: [outsideIssue] });
    const linked = await installWithMandate({ preset: 'linked.yaml', sdk: '^1.0.0' });
    await symlink(join(outside, 'preset.yaml'), join(linked, 'linked.yaml'));
    expect(await resolvePreset(ENTRY, [join(linked, '..')])).toEqual({ ok: false, issues: [outsideIssue] });
  });

  it('CONN-8 an mcp preset has no spec; an openapi preset requires one', async () => {
    const root = await tempDir();
    const dir = await install(root, 'fake');
    await writeFile(join(dir, 'preset.yaml'), 'version: 1\nadapter: mcp\nauth: { scheme: bearer }\n');
    const mcp = await resolvePreset(ENTRY, [root]);
    if (!mcp.ok) throw new Error(JSON.stringify(mcp.issues));
    expect(mcp.preset.adapter).toBe('mcp');
    expect(mcp.preset.specFile).toBeUndefined();
    expect(mcp.preset.files.map((f) => f.file)).toEqual(['@mandate/fake-preset/package.json', '@mandate/fake-preset/preset.yaml']);

    await writeFile(join(dir, 'preset.yaml'), 'version: 1\nadapter: mcp\nspec: spec.json\n');
    expect(await resolvePreset(ENTRY, [root])).toEqual({
      ok: false,
      issues: [{ file: '@mandate/fake-preset/preset.yaml', path: 'spec', line: 3, column: 1, message: 'is not allowed for an mcp preset' }],
    });
    await writeFile(join(dir, 'preset.yaml'), 'version: 1\nadapter: openapi\n');
    expect(await resolvePreset(ENTRY, [root])).toEqual({
      ok: false,
      issues: [{ file: '@mandate/fake-preset/preset.yaml', path: 'spec', line: 1, column: 1, message: 'is required for an openapi preset' }],
    });
  });

  it('CONN-8 a package without mandate loads with the Phase 3 defaults', async () => {
    const result = await resolvePreset(ENTRY, [join(PRESET, '..')]);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.preset).toMatchObject({ adapter: 'openapi', version: '0.1.0', specFile: join(PRESET, 'spec.json') });
    expect(result.preset.sdk).toBeUndefined();
    expect(result.preset.source.file).toBe('@mandate/fake-preset/preset.yaml');
  });

  it('EXT-2 a preset pinned to the hash of the installed package loads; another hash refuses it', async () => {
    const root = join(await installWithMandate({ sdk: '^1.0.0' }), '..');
    const unpinned = await resolvePreset(ENTRY, [root]);
    if (!unpinned.ok) throw new Error(JSON.stringify(unpinned.issues));
    expect(unpinned.preset.integrity).toMatch(/^sha256-/);
    expect(unpinned.preset.hasCode).toBe(false);
    const pinned = await resolvePreset({ ...ENTRY, integrity: unpinned.preset.integrity ?? '' }, [root]);
    expect(pinned.ok).toBe(true);
    const other = `sha256-${'A'.repeat(43)}=`;
    expect(await resolvePreset({ ...ENTRY, integrity: other }, [root])).toEqual({
      ok: false,
      issues: [{ file: '.', path: 'presets.fake.integrity', message: `preset_integrity_mismatch: expected ${other}; the installed package @mandate/fake-preset 0.1.0 is ${unpinned.preset.integrity ?? ''}` }],
    });
  });

  it('EXT-2 a pinned package changed by one byte in a file the loader does not read is refused', async () => {
    const dir = await installWithMandate({ sdk: '^1.0.0' });
    await writeFile(join(dir, 'README.md'), 'one\n');
    const before = await resolvePreset(ENTRY, [join(dir, '..')]);
    if (!before.ok) throw new Error('fixture');
    await writeFile(join(dir, 'README.md'), 'two\n');
    const after = await resolvePreset({ ...ENTRY, integrity: before.preset.integrity ?? '' }, [join(dir, '..')]);
    expect(after.ok ? '' : after.issues[0]?.message).toMatch(/^preset_integrity_mismatch: /);
  });

  it('EXT-2 a package whose hash cannot be computed loads unpinned and is refused when pinned', async () => {
    const dir = await installWithMandate({ sdk: '^1.0.0' });
    await symlink('/etc/hostname', join(dir, 'link'));
    const unpinned = await resolvePreset(ENTRY, [join(dir, '..')]);
    expect(unpinned.ok && unpinned.preset.integrity).toBeUndefined();
    const pinned = await resolvePreset({ ...ENTRY, integrity: `sha256-${'A'.repeat(43)}=` }, [join(dir, '..')]);
    expect(pinned.ok ? [] : pinned.issues.map((i) => `${i.path}: ${i.message}`)).toEqual([
      'presets.fake.integrity: preset_integrity_mismatch: the package cannot be pinned: link is a symbolic link',
    ]);
  });
});

describe('EXT-2 a pin covers everything the platform reads and runs', () => {
  /** The fake preset with a code module that writes a marker file when it is imported. */
  async function withCode(extra: Record<string, unknown> = {}): Promise<{ dir: string; marker: string }> {
    const dir = await install(await tempDir(), 'fake', '0.1.0', '@mandate/fake-preset', { mandate: { sdk: '^1.0.0', code: 'code/index.js' }, ...extra });
    const marker = join(await tempDir(), 'ran');
    await mkdir(join(dir, 'code'));
    await writeFile(join(dir, 'code', 'index.js'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nexport default { operations: {} };\n`);
    return { dir, marker };
  }
  const ran = async (marker: string): Promise<boolean> => readFile(marker, 'utf8').then(() => true, () => false);
  /** Pinned to the hash the package really has, unless another is given: what is refused is refused for what the pin leaves out. */
  const refusalOf = async (dir: string, entry?: Record<string, unknown>): Promise<string[]> => {
    const hashed = await packageIntegrity(dir, await readFile(join(dir, 'package.json'), 'utf8'));
    if (!hashed.ok) throw new Error(hashed.message);
    const result = await resolvePreset({ ...ENTRY, integrity: hashed.integrity, ...entry }, [join(dir, '..')]);
    return result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message}`);
  };

  it('EXT-3 a package is looked at without running its code: skipCode says it holds code and imports nothing', async () => {
    const { dir, marker } = await withCode();
    const looked = await resolvePreset(ENTRY, [join(dir, '..')], undefined, { skipCode: true });
    if (!looked.ok) throw new Error(JSON.stringify(looked.issues));
    expect(looked.preset.hasCode).toBe(true);
    expect(looked.preset.integrity).toMatch(/^sha256-/);
    expect(await ran(marker)).toBe(false);
    await resolvePreset(ENTRY, [join(dir, '..')]);
    expect(await ran(marker)).toBe(true);
  });

  it('EXT-2 a pin that does not cover the preset file, the spec, a packaged file or the code is refused before anything runs', async () => {
    const preset = await install(await tempDir(), 'fake', '0.1.0', '@mandate/fake-preset', { mandate: { sdk: '^1.0.0' }, files: ['spec.json'] });
    expect(await refusalOf(preset)).toEqual(['presets.fake.integrity: preset_integrity_mismatch: the pin does not cover preset.yaml, which the platform loads; the package must list it in "files"']);
    const unpinned = await resolvePreset(ENTRY, [join(preset, '..')]);
    if (!unpinned.ok) throw new Error(JSON.stringify(unpinned.issues));
    expect(unpinned.preset.integrity).toBeUndefined();
    expect(unpinned.preset.unpinnable).toBe('the pin does not cover preset.yaml, which the platform loads; the package must list it in "files"');

    const spec = await install(await tempDir(), 'fake', '0.1.0', '@mandate/fake-preset', { mandate: { sdk: '^1.0.0' }, files: ['preset.yaml'] });
    expect(await refusalOf(spec)).toEqual([expect.stringContaining('the pin does not cover spec.json, which')]);

    const hidden = await install(await tempDir(), 'fake', '0.1.0', '@mandate/fake-preset', { mandate: { sdk: '^1.0.0', preset: '.h/preset.yaml' } });
    await mkdir(join(hidden, '.h'));
    await writeFile(join(hidden, '.h', 'preset.yaml'), await readFile(join(hidden, 'preset.yaml'), 'utf8'));
    expect((await refusalOf(hidden))[0]).toContain('the pin does not cover .h/preset.yaml, which');

    const content = await install(await tempDir(), 'fake', '0.1.0', '@mandate/fake-preset', { mandate: { sdk: '^1.5.0', processes: 'processes.yaml' }, files: ['preset.yaml', 'spec.json'] });
    await writeFile(join(content, 'processes.yaml'), 'version: 1\nprocesses: []\n');
    expect(await refusalOf(content)).toEqual([expect.stringContaining('the pin does not cover processes.yaml, which')]);

    const code = await withCode({ files: ['preset.yaml', 'spec.json', 'code/index.js'] });
    await writeFile(join(code.dir, 'code', 'helper.js'), 'export const a = 1;\n');
    expect(await refusalOf(code.dir)).toEqual([expect.stringContaining('the pin does not cover code/helper.js, which')]);
    expect(await ran(code.marker)).toBe(false);
  });

  it('EXT-2 a pinned package with code and its own node_modules is refused: the pin does not cover what the code imports from there', async () => {
    const { dir, marker } = await withCode();
    const clean = await resolvePreset(ENTRY, [join(dir, '..')], undefined, { skipCode: true });
    if (!clean.ok) throw new Error(JSON.stringify(clean.issues));
    await mkdir(join(dir, 'node_modules', 'dep'), { recursive: true });
    await writeFile(join(dir, 'node_modules', 'dep', 'index.js'), 'export {};\n');
    expect(await refusalOf(dir, { integrity: clean.preset.integrity })).toEqual([
      'presets.fake.integrity: preset_integrity_mismatch: the package holds code and a node_modules directory, which a pin does not cover; ship the code with its dependencies bundled',
    ]);
    expect(await ran(marker)).toBe(false);
    // Without code nothing is imported from there, and the pin stands.
    const declarative = await installWithMandate({ sdk: '^1.0.0' });
    const hashed = await resolvePreset(ENTRY, [join(declarative, '..')]);
    if (!hashed.ok) throw new Error('fixture');
    await mkdir(join(declarative, 'node_modules', 'dep'), { recursive: true });
    expect(await refusalOf(declarative, { integrity: hashed.preset.integrity })).toEqual([]);
  });

  it('EXT-2 a pinned package with the right hash and everything covered loads and runs its code', async () => {
    const { dir, marker } = await withCode();
    const looked = await resolvePreset(ENTRY, [join(dir, '..')], undefined, { skipCode: true });
    if (!looked.ok) throw new Error(JSON.stringify(looked.issues));
    await resolvePreset({ ...ENTRY, integrity: looked.preset.integrity ?? '' }, [join(dir, '..')]);
    expect(await ran(marker)).toBe(true);
  });
});
