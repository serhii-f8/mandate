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
