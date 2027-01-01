// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { checkPackage, parseCheckArgs, unshippedFiles } from './check.js';
import { initPackage } from './init.js';

const TEMPLATE = fileURLToPath(new URL('../../../examples/preset-template', import.meta.url));
const EXAMPLE_PACKAGE = fileURLToPath(new URL('../../../examples/packages/issue-triage', import.meta.url));
const RELEASE_PACKAGE = fileURLToPath(new URL('../../../examples/packages/release', import.meta.url));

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
async function check(dir: string, scriptStatus: (script: string) => number = () => 0, bind?: Readonly<Record<string, string>>) {
  const lines: string[] = [];
  const ran: string[] = [];
  const code = await checkPackage(dir, {
    ...(bind === undefined ? {} : { with: new Map(Object.entries(bind)) }),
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
      // EXT-5: what was not looked at is said, with how to have it looked at.
      'skipped bound: whether each call names an operation of its slot and fits its arguments; give --with tracker=<preset dir>',
      'content: processes triage.defer; reports issues.overview; slots to bind: tracker',
      expect.stringMatching(/^integrity: sha256-/),
      'code: no (declarative)',
      // Its `test` script is this check: running it would start the check again, without end.
      'skipped test: the script runs mandate-kit check',
      'preset check: PASS',
    ]);
    expect(sound.ran).toEqual([]);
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
      expect.stringMatching(/^FAIL load: @mandate-examples\/issue-triage\/processes\.yaml processes\[0\]\.steps\[2\]: /),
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

describe('EXT-5 mandate-kit check --with: a content package against the presets its slots bind', () => {
  const preset = (name: string): string => fileURLToPath(new URL(`../../../presets/${name}`, import.meta.url));
  async function copyOfExample(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'mandate-kit-with-'));
    dirs.push(root);
    const dir = join(root, 'issue-triage');
    await cp(EXAMPLE_PACKAGE, dir, { recursive: true });
    return dir;
  }
  const bound = (lines: readonly string[]): string[] => lines.filter((l) => l.startsWith('FAIL bound: '));

  it.each(['gitea-issues', 'gitlab-issues'])('EXT-5 the example package is accepted with its slot bound to %s, and the check says what it was bound to', async (name) => {
    const checked = await check(await copyOfExample(), () => 0, { tracker: preset(name) });
    expect(checked.lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(checked.lines).toContain(`ok bound (tracker=@mandate/${name})`);
    expect(checked.lines.some((l) => l.startsWith('skipped bound'))).toBe(false);
    expect(checked.code).toBe(0);
  });

  it('EXT-7 PSET-14 the release package binds to GitHub as code and Jira as plan', async () => {
    // As committed, not a copy: both presets page by cursor, which the package was not written for.
    const checked = await check(RELEASE_PACKAGE, () => 0, { code: preset('github-issues'), plan: preset('jira-issues') });
    expect(checked.lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(checked.lines).toContain('ok bound (code=@mandate/github-issues, plan=@mandate/jira-issues)');
    expect(checked.code).toBe(0);
  });

  it('EXT-5 a preset that lacks what the package calls refuses it, and an operation is named as the package names it', async () => {
    // Work packages carry no labels: the triage package cannot run on OpenProject, and the check says so before an installation finds out.
    const checked = await check(await copyOfExample(), () => 0, { tracker: preset('openproject-work-packages') });
    expect(checked.code).toBe(1);
    expect(bound(checked.lines)).toEqual([
      'FAIL bound: @mandate-examples/issue-triage/processes.yaml processes[0].steps[0].args.labels: is not an argument of operation issues.search',
      'FAIL bound: @mandate-examples/issue-triage/processes.yaml processes[0].steps[1].args.labels: is not an argument of operation issues.search',
      'FAIL bound: @mandate-examples/issue-triage/processes.yaml processes[0].steps[2].call: issues.set_labels is not an operation of connection tracker, which slot "tracker" is bound to',
      'FAIL bound: @mandate-examples/issue-triage/reports.yaml reports[0].sources[1].args.labels: is not an argument of operation issues.search',
      'FAIL bound: @mandate-examples/issue-triage/reports.yaml reports[0].blocks[2].bars.count_by: field labels is not a field of operation issues.search',
    ]);
  });

  it('EXT-5 refuses a call of an operation the bound preset does not have, by the loader\'s own words', async () => {
    const dir = await copyOfExample();
    await edit(dir, 'processes.yaml', (text) => text.replace('operation: issues.set_labels', 'operation: issues.archive'));
    const checked = await check(dir, () => 0, { tracker: preset('gitea-issues') });
    expect(checked.code).toBe(1);
    expect(bound(checked.lines)).toContain('FAIL bound: @mandate-examples/issue-triage/processes.yaml processes[0].steps[2].call: issues.archive is not an operation of connection tracker, which slot "tracker" is bound to');
    // Without the binding the same package passes: this is what the binding adds.
    expect((await check(dir)).code).toBe(0);
    expect(checked.ran).toEqual([]);
  });

  it('EXT-5 refuses an argument the operation does not take, a report that reads through a write, and a list taken from a read that declares no paging', async () => {
    const dir = await copyOfExample();
    await edit(dir, 'processes.yaml', (text) => text.replace('labels: [wontfix], open: true', 'labelz: [wontfix], open: true'));
    let checked = await check(dir, () => 0, { tracker: preset('gitea-issues') });
    expect(bound(checked.lines)).toEqual([expect.stringMatching(/processes\.yaml processes\[0\]\.steps\[0\]\.args\.labelz: /)]);

    const reports = await copyOfExample();
    await edit(reports, 'reports.yaml', (text) => text.replace('operation: issues.search', 'operation: issues.set_labels'));
    checked = await check(reports, () => 0, { tracker: preset('gitea-issues') });
    expect(checked.code).toBe(1);
    expect(bound(checked.lines).join('\n')).toMatch(/reports\.yaml reports\[0\]\.sources\[0\]/);

    // A copy of a preset whose list read no longer says how it pages.
    const root = await mkdtemp(join(tmpdir(), 'mandate-kit-unpaged-'));
    dirs.push(root);
    const unpaged = join(root, 'gitea-issues');
    await cp(preset('gitea-issues'), unpaged, { recursive: true, filter: (source) => !source.includes('node_modules') });
    await edit(unpaged, 'preset.yaml', (text) => {
      const without = text.replace(/^ +paging: .*\n/gm, '');
      if (without === text) throw new Error('the preset declares no paging on one line');
      return without;
    });
    checked = await check(await copyOfExample(), () => 0, { tracker: unpaged });
    expect(checked.code).toBe(1);
    expect(bound(checked.lines).join('\n')).toMatch(/processes\.yaml processes\[0\]\.steps\[2\]\.args\.ids/);
  });

  it('EXT-5 a slot the package does not have, a slot left unbound, a directory that is no preset and a binding of a preset package are usage errors, never a pass', async () => {
    const dir = await copyOfExample();
    const gitea = preset('gitea-issues');
    const last = async (bind: Readonly<Record<string, string>>): Promise<[number, string | undefined]> => {
      const checked = await check(dir, () => 0, bind);
      expect(checked.ran).toEqual([]);
      return [checked.code, checked.lines.at(-1)];
    };
    expect(await last({ nope: gitea, tracker: gitea })).toEqual([2, '@mandate-examples/issue-triage has no slot "nope"; its slots: tracker']);
    expect(await last({})).toEqual([2, 'slot "tracker" is not bound: give --with tracker=<preset dir>']);
    expect(await last({ tracker: join(dir, 'missing') })).toEqual([2, `${join(dir, 'missing')} is not a preset package: no readable package.json with a name and a version`]);
    // A package of processes only offers no operation to bind a slot to.
    expect((await check(dir, () => 0, { tracker: dir })).code).toBe(1);
    expect(await check(await copyOfTemplate(), () => 0, { tracker: gitea })).toMatchObject({ code: 2, lines: ['--with is for a package of processes and reports only'] });
  });

  it('EXT-5 PRC-2 what the loader only warns an installation about refuses the package: a requirement that never holds is the author\'s to fix', async () => {
    const dir = await copyOfExample();
    await edit(dir, 'processes.yaml', (text) => text.replace('equals: [{ from: deferred, count: true }, { value: 0 }]', 'equals: [{ from: deferred, items: id }, { value: 0 }]'));
    const checked = await check(dir, () => 0, { tracker: preset('gitea-issues') });
    expect(checked.code).toBe(1);
    expect(bound(checked.lines)).toEqual([expect.stringMatching(/processes\.yaml processes\[0\]\.steps\[2\]\.require\[0\]\.require\[0\]\.equals\[0\]: is a list, which equals no value/)]);
    expect(checked.lines.some((l) => l.startsWith('ok bound'))).toBe(false);
  });

  it('EXT-5 --with on a package that has no slot is a usage error, not a pass', async () => {
    const dir = await copyOfExample();
    await edit(dir, 'package.json', (text) => text.replace('    "processes": "processes.yaml",\n', '').replace('    "processes.yaml",\n', ''));
    await edit(dir, 'reports.yaml', () => 'version: 1\nreports: []\n');
    const checked = await check(dir, () => 0, { tracker: preset('gitea-issues') });
    expect([checked.code, checked.lines.at(-1)]).toEqual([2, '@mandate-examples/issue-triage has no slot to bind']);
  });

  it('EXT-5 two slots may bind the same preset: each gets a connection of its own', async () => {
    const dir = await copyOfExample();
    await edit(dir, 'reports.yaml', (text) => text.replaceAll('slot: tracker', 'slot: plan'));
    const checked = await check(dir, () => 0, { tracker: preset('gitea-issues'), plan: preset('gitea-issues') });
    expect(checked.lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(checked.lines).toContain('ok bound (plan=@mandate/gitea-issues, tracker=@mandate/gitea-issues)');
  });
});

describe('EXT-5 mandate-kit check: its arguments', () => {
  it('EXT-5 reads a directory and any number of --with slot=dir; anything else is a usage error', () => {
    expect(parseCheckArgs([])).toEqual({ dir: '.', with: new Map() });
    expect(parseCheckArgs(['pkg', '--with', 'code=../a', '--with', 'plan=/b'])).toEqual({ dir: 'pkg', with: new Map([['code', '../a'], ['plan', '/b']]) });
    expect(parseCheckArgs(['--with', 'code=a'])).toEqual({ dir: '.', with: new Map([['code', 'a']]) });
    for (const bad of [['a', 'b'], ['--with'], ['--with', 'code'], ['--with', '=a'], ['--with', 'code='], ['--with', 'code=a', '--with', 'code=b'], ['--other']]) {
      expect(parseCheckArgs(bad), bad.join(' ')).toBeUndefined();
    }
  });
});

describe('EXT-5 mandate-kit init --content', () => {
  it('EXT-5 writes a package of a process and a report that the check accepts, alone and bound, with the rules and the procedure beside it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mandate-kit-init-content-'));
    dirs.push(root);
    const dir = join(root, 'acme-release');
    const lines: string[] = [];
    expect(await initPackage(dir, { name: '@acme/release', content: true, out: (line) => lines.push(line) })).toBe(0);
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { name: string; mandate: Record<string, string>; files: string[] };
    expect(pkg.name).toBe('@acme/release');
    expect(pkg.mandate).toMatchObject({ processes: 'processes.yaml', reports: 'reports.yaml' });
    expect(pkg.mandate.preset).toBeUndefined();
    expect(await readFile(join(dir, 'README.md'), 'utf8')).toContain('@acme/release');
    expect(await readFile(join(dir, 'docs', 'packages.md'), 'utf8')).toContain('PKG-1');
    expect(await readFile(join(dir, 'docs', 'write-process.md'), 'utf8')).toContain('mandate-kit check');
    expect((await check(dir)).lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    const boundCheck = await check(dir, () => 0, { tracker: fileURLToPath(new URL('../../../presets/gitea-issues', import.meta.url)) });
    expect(boundCheck.lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(boundCheck.code).toBe(0);
    expect(lines.at(-1)).toContain('mandate-kit check');
  });
});

describe('EXT-5 a script that is the check itself', () => {
  async function withTest(script: string) {
    const root = await mkdtemp(join(tmpdir(), 'mandate-kit-script-'));
    dirs.push(root);
    const dir = join(root, 'issue-triage');
    await cp(EXAMPLE_PACKAGE, dir, { recursive: true });
    await edit(dir, 'package.json', (text) => text.replace('"test": "mandate-kit check ."', `"test": ${JSON.stringify(script)}`));
    return check(dir);
  }

  it('EXT-5 is skipped only when the check is all it runs; chained with another command it is a finding, since skipping it would skip that command', async () => {
    for (const alone of ['mandate-kit check .', 'npx mandate-kit check . --with tracker=../gitea-issues', '  mandate-kit check  ']) {
      const checked = await withTest(alone);
      expect(checked.lines, alone).toContain('skipped test: the script runs mandate-kit check');
      expect([checked.code, checked.ran], alone).toEqual([0, []]);
    }
    for (const chained of ['mandate-kit check . && vitest run', 'vitest run && mandate-kit check .', 'mandate-kit check .; vitest run', 'mandate-kit check . | tee log', 'vitest run $(mandate-kit check .)']) {
      const checked = await withTest(chained);
      expect(checked.lines, chained).toContain('FAIL test: the script runs mandate-kit check beside other commands; this check cannot run it without starting itself, so those commands would not run: give them a script of their own');
      expect([checked.code, checked.ran], chained).toEqual([1, []]);
    }
    // A script that only mentions the words runs.
    const other = await withTest('vitest run # not mandate-kit checking');
    expect(other.ran).toEqual(['test']);
  });
});
