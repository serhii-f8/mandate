// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONNECTOR_SDK_VERSION } from '@mandate/connector-sdk';
import { EXTENSION_KIT_VERSION } from './version.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const TEMPLATE = join(ROOT, 'packages/extension-kit/template');
const EXAMPLE = join(ROOT, 'examples/preset-template');
const read = (path: string): Promise<string> => readFile(path, 'utf8');

async function filesBelow(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
    const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await filesBelow(dir, path)));
    else out.push(path);
  }
  return out.sort();
}

describe('EXT-5 the template the kit ships', () => {
  it('EXT-5 carries the preset, spec and recordings of the repository\'s template and the preset standards, unchanged', async () => {
    for (const file of ['preset.yaml', 'spec/notes.openapi.json', ...(await filesBelow(join(EXAMPLE, 'test/recordings'))).map((f) => `test/recordings/${f}`)]) {
      expect(await read(join(TEMPLATE, file)), file).toBe(await read(join(EXAMPLE, file)));
    }
    expect(await filesBelow(join(TEMPLATE, 'test/recordings'))).toEqual(await filesBelow(join(EXAMPLE, 'test/recordings')));
    expect(await read(join(TEMPLATE, 'docs/presets.md'))).toBe(await read(join(ROOT, 'docs/conventions/presets.md')));
    // PSET-14 names the tracker profile, so an author outside the repository gets it too.
    expect(await read(join(TEMPLATE, 'docs/tracker-profile.md'))).toBe(await read(join(ROOT, 'docs/conventions/tracker-profile.md')));
  });

  it('EXT-5 NFR-18 the kit, the SDK and the template agree on their versions, and the kit installs nothing of the platform but the SDK', async () => {
    const kit = JSON.parse(await read(join(ROOT, 'packages/extension-kit/package.json'))) as { version: string; private?: boolean; dependencies: Record<string, string> };
    const root = JSON.parse(await read(join(ROOT, 'package.json'))) as { version: string };
    const sdk = JSON.parse(await read(join(ROOT, 'packages/connector-sdk/package.json'))) as { version: string; private?: boolean };
    const template = JSON.parse(await read(join(TEMPLATE, 'package.json'))) as { mandate: { sdk: string }; devDependencies: Record<string, string> };
    expect(kit.version).toBe(root.version);
    expect(EXTENSION_KIT_VERSION).toBe(kit.version);
    expect(sdk.version).toBe(CONNECTOR_SDK_VERSION);
    expect(Object.keys(kit.dependencies).filter((name) => name.startsWith('@mandate/'))).toEqual(['@mandate/connector-sdk']);
    expect(JSON.stringify(kit.dependencies)).not.toContain('@mandate/config');
    // The two packages an extension installs are the only ones that may be published.
    expect([kit.private, sdk.private]).toEqual([undefined, undefined]);
    expect(template.mandate.sdk).toBe(`^${CONNECTOR_SDK_VERSION}`);
    expect(template.devDependencies['@mandate/extension-kit']).toBe(`^${kit.version}`);
    expect(template.devDependencies['@mandate/connector-sdk']).toBe(`^${CONNECTOR_SDK_VERSION}`);
  });
});

describe('EXT-5 the content template the kit ships', () => {
  const CONTENT = join(ROOT, 'packages/extension-kit/template-content');

  it('EXT-5 carries the package standards, the procedure and the formats they refer to, unchanged, so they can be followed outside the repository', async () => {
    for (const [copy, source] of [
      ['docs/packages.md', 'docs/conventions/packages.md'],
      ['docs/write-process.md', 'docs/conventions/write-process.md'],
      ['docs/tracker-profile.md', 'docs/conventions/tracker-profile.md'],
      ['docs/processes.md', 'docs/guide/processes.md'],
      ['docs/reports.md', 'docs/guide/reports.md'],
    ] as const) {
      expect(await read(join(CONTENT, copy)), copy).toBe(await read(join(ROOT, source)));
    }
    expect(await filesBelow(CONTENT)).toEqual(['README.md', 'docs/packages.md', 'docs/processes.md', 'docs/reports.md', 'docs/tracker-profile.md', 'docs/write-process.md', 'package.json', 'processes.yaml', 'reports.yaml']);
  });

  it('EXT-5 NFR-18 the content template asks for this kit and ships every file its manifest names', async () => {
    const template = JSON.parse(await read(join(CONTENT, 'package.json'))) as { mandate: Record<string, string>; files: string[]; devDependencies: Record<string, string> };
    expect(template.devDependencies).toEqual({ '@mandate/extension-kit': `^${EXTENSION_KIT_VERSION}` });
    expect(template.files).toEqual(expect.arrayContaining([template.mandate.processes, template.mandate.reports]));
    const kit = JSON.parse(await read(join(ROOT, 'packages/extension-kit/package.json'))) as { files: string[] };
    expect(kit.files).toContain('template-content');
  });

  it('PKG-1 PKG-7 the skill that writes a process is the procedure the kit ships, and the reviewing skill names every rule of the standards', async () => {
    expect(await read(join(ROOT, '.claude/skills/write-process/SKILL.md'))).toContain('docs/conventions/write-process.md');
    const rules = [...(await read(join(ROOT, 'docs/conventions/packages.md'))).matchAll(/^### (PKG-\d+) /gm)].map((m) => m[1]);
    expect(rules).toEqual(['PKG-1', 'PKG-2', 'PKG-3', 'PKG-4', 'PKG-5', 'PKG-6', 'PKG-7', 'PKG-8']);
    const review = await read(join(ROOT, '.claude/skills/review-package/SKILL.md'));
    for (const rule of rules) expect(review, rule).toContain(`| ${String(rule)} |`);
  });
});
