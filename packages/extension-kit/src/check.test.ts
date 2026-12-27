// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { checkPackage, unshippedFiles } from './check.js';
import { initPackage } from './init.js';

const TEMPLATE = fileURLToPath(new URL('../../../examples/preset-template', import.meta.url));
const EXAMPLE_PACKAGE = fileURLToPath(new URL('../../../examples/packages/issue-triage', import.meta.url));

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function copyOfTemplate(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mandate-kit-check-'));
  dirs.push(root);
  const dir = join(root, 'my-preset');
  await cp(TEMPLATE, dir, { recursive: true, filter: (source) => !source.includes('node_modules') });
  return dir;
}
async function check(dir: string, scriptStatus: (script: string) => number = () => 0) {
  const lines: string[] = [];
  const ran: string[] = [];
  const code = await checkPackage(dir, {
    out: (line) => lines.push(line),
    run: (script) => {
      ran.push(script);
      return scriptStatus(script);
    },
  });
  return { code, lines, ran };
}
async function edit(dir: string, file: string, change: (text: string) => string): Promise<void> {
  await writeFile(join(dir, file), change(await readFile(join(dir, file), 'utf8')));
}

describe('EXT-5 mandate-kit check', () => {
  it('EXT-5 accepts a sound package: its manifest, schemas, contract test, shipped files and load, then its own scripts', async () => {
    const { code, lines, ran } = await check(await copyOfTemplate());
    expect(lines).toEqual([
      'ok package',
      'ok schemas',
      'ok contract',
      'ok files',
      'ok load',
      expect.stringMatching(/^integrity: sha256-[A-Za-z0-9+/]{43}=$/),
      'code: no (declarative)',
      'ok typecheck',
      'ok lint',
      'ok test',
      'preset check: PASS',
    ]);
    expect(ran).toEqual(['typecheck', 'lint', 'test']);
    expect(code).toBe(0);
  });

  it('EXT-5 names what refuses a package and does not run its scripts', async () => {
    const dir = await copyOfTemplate();
    await edit(dir, 'package.json', (text) => text.replace('"spec",', ''));
    await edit(dir, 'preset.yaml', (text) => text.replace('additionalProperties: false', 'additionalProperties: true'));
    const { code, lines, ran } = await check(dir);
    expect(code).toBe(1);
    expect(lines.filter((l) => l.startsWith('FAIL files'))).toEqual([expect.stringMatching(/^FAIL files: package\.json "files" does not ship spec\//)]);
    expect(lines.some((l) => l.startsWith('FAIL schemas: '))).toBe(true);
    expect(lines.at(-1)).toBe('preset check: FAIL');
    expect(ran).toEqual([]);
  });

  it('EXT-5 a preset that does not load, a failing script and a missing test script fail the check', async () => {
    const broken = await copyOfTemplate();
    await edit(broken, 'preset.yaml', (text) => text.replace('risk: read', 'risk: sometimes'));
    const load = await check(broken);
    expect(load.code).toBe(1);
    expect(load.lines.some((l) => l.startsWith('FAIL load: '))).toBe(true);

    const failing = await check(await copyOfTemplate(), (script) => (script === 'test' ? 1 : 0));
    expect(failing.lines).toContain('FAIL test');
    expect(failing.code).toBe(1);

    const untested = await copyOfTemplate();
    await edit(untested, 'package.json', (text) => text.replace('"test": "vitest run --project unit --passWithNoTests"', '"build": "true"'));
    expect((await check(untested)).lines).toContain('FAIL package: package.json: script "test" is missing (PSET-1)');
  });

  it('EXT-4 EXT-5 a package of processes and reports only is accepted without a preset file or a contract test, and its files are checked', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mandate-kit-content-'));
    dirs.push(root);
    const dir = join(root, 'issue-triage');
    await cp(EXAMPLE_PACKAGE, dir, { recursive: true });
    const sound = await check(dir);
    expect(sound.lines).toEqual([
      'ok package',
      'ok schemas',
      'ok contract',
      'ok files',
      'ok load',
      'content: processes triage.defer; reports issues.overview; slots to bind: tracker',
      expect.stringMatching(/^integrity: sha256-/),
      'code: no (declarative)',
      'ok test',
      'preset check: PASS',
    ]);
    // ADR 0085: the loader only warns about code it does not load; the author's check refuses it.
    const withCode = join(root, 'with-code');
    await cp(EXAMPLE_PACKAGE, withCode, { recursive: true });
    await edit(withCode, 'package.json', (text) => text.replace('"mandate": {', '"mandate": { "code": "code/index.js",'));
    const coded = await check(withCode);
    expect(coded.lines).toContain('FAIL package: package.json: mandate.code is set but the package has no preset file, so nothing loads the code (EXT-4)');
    expect(coded.code).toBe(1);
    await edit(dir, 'processes.yaml', (text) => text.replace('submit: auto', 'submit: sometimes'));
    await edit(dir, 'reports.yaml', (text) => text.replace('version: 1', 'version: 1\nroles: []'));
    const broken = await check(dir);
    expect(broken.code).toBe(1);
    expect(broken.lines.filter((l) => l.startsWith('FAIL load: '))).toEqual([
      expect.stringMatching(/^FAIL load: @mandate-examples\/issue-triage\/processes\.yaml processes\[0\]\.steps\[1\]: /),
      'FAIL load: @mandate-examples/issue-triage/reports.yaml roles: a packaged reports file holds `version` and `reports` only',
    ]);
    expect(broken.ran).toEqual([]);
  });

  it('EXT-2 EXT-5 files must ship the directory of the code, not only its entry file: a pin covers every file the code can import', async () => {
    const dir = await copyOfTemplate();
    await edit(dir, 'package.json', (text) => text.replace('"preset": "preset.yaml",', '"preset": "preset.yaml", "code": "dist/index.js",').replace('"spec",', '"spec", "dist/index.js",'));
    const { lines } = await check(dir);
    expect(lines.filter((l) => l.startsWith('FAIL files'))).toEqual(['FAIL files: package.json "files" does not ship dist']);
    expect(unshippedFiles({ files: ['dist'] }, ['dist'])).toEqual([]);
  });

  it('EXT-5 a directory without a package is not checked', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mandate-kit-none-'));
    dirs.push(root);
    expect(await check(root)).toMatchObject({ code: 2, lines: [`${root} is not a preset package: no readable package.json`] });
  });
});

describe('EXT-5 mandate-kit init', () => {
  it('EXT-5 writes a package the check accepts, under the name given, and refuses a directory that is not empty', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mandate-kit-init-'));
    dirs.push(root);
    const dir = join(root, 'acme-notes');
    const lines: string[] = [];
    expect(await initPackage(dir, { name: '@acme/notes', out: (line) => lines.push(line) })).toBe(0);
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { name: string; devDependencies: Record<string, string> };
    expect(pkg.name).toBe('@acme/notes');
    expect(Object.keys(pkg.devDependencies)).toEqual(expect.arrayContaining(['@mandate/connector-sdk', '@mandate/extension-kit', 'typescript', 'vitest']));
    expect(JSON.stringify(pkg)).not.toContain('workspace:');
    expect(await readFile(join(dir, 'test', 'contract.unit.test.ts'), 'utf8')).toContain("from '@mandate/extension-kit'");
    expect(await readFile(join(dir, 'docs', 'presets.md'), 'utf8')).toContain('PSET-1');
    const checked = await check(dir);
    expect(checked.lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(checked.ran).toEqual(['typecheck', 'test']);
    expect(await initPackage(dir, { name: '@acme/notes', out: (line) => lines.push(line) })).toBe(1);
    expect(lines.at(-1)).toBe(`${dir} exists and is not empty`);
    expect(await initPackage(join(root, 'x'), { name: 'Not A Name', out: (line) => lines.push(line) })).toBe(2);
  });
});
