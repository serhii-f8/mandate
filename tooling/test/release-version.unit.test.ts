// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { collectVersions, compare } from '../versioning/release-version-lib.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = fileURLToPath(new URL('../versioning/release-version.mjs', import.meta.url));

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'release-version-'));
  made.push(d);
  return d;
};

interface Tree {
  root?: string;
  product?: string;
  arg?: string;
  api?: string;
  worker?: string;
  changelog?: string;
}

/** A repository with only the files the versions are read from, every place at 2.3.4 unless overridden. */
function tree(t: Tree = {}): string {
  const dir = tmp();
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const image = (name: string, tag: string): string =>
    `    image: \${MANDATE_IMAGE_${name.toUpperCase()}:-ghcr.io/serhii-f8/mandate-${name}:${tag}}\n`;
  put('package.json', JSON.stringify({ version: t.root ?? '2.3.4' }));
  put('packages/config/src/product-version.ts', `export const PRODUCT_VERSION = '${t.product ?? '2.3.4'}';\n`);
  put('deploy/Dockerfile', `FROM x\nARG MANDATE_VERSION=${t.arg ?? '2.3.4'}\n`);
  put(
    'deploy/docker-compose.yml',
    `services:\n  api:\n${image('api', t.api ?? '2.3.4')}  worker:\n${image('worker', t.worker ?? '2.3.4')}`,
  );
  put('CHANGELOG.md', t.changelog ?? '# Changelog\n\n## 2.3.4\n\n## 2.3.3\n');
  return dir;
}

const report = (t: Tree, tag?: string): string[] => compare(collectVersions(tree(t)), tag === undefined ? {} : { tag });

describe('NFR-20 release versions', () => {
  it('NFR-20 the versions of the repository agree', () => {
    expect(compare(collectVersions(root))).toEqual([]);
  });

  it('NFR-20 a tag that is not v + the version is refused and named', () => {
    expect(report({}, 'v2.3.4')).toEqual([]);
    expect(report({}, 'v2.3.5')).toEqual(['tag v2.3.5 != v2.3.4']);
  });

  it('NFR-20 a tag without v, with a suffix or with a fourth part is refused', () => {
    for (const tag of ['2.3.4', 'v2.3.4-rc1', 'v2.3.4.1', '']) {
      expect(report({}, tag), tag).toEqual([`tag ${tag || 'none'} != v2.3.4`]);
    }
  });

  it('NFR-20 each place that differs is reported by its name', () => {
    expect(report({})).toEqual([]);
    expect(report({ product: '2.3.5' })).toEqual(['packages/config/src/product-version.ts 2.3.5 != 2.3.4']);
    expect(report({ arg: '2.3.5' })).toEqual(['deploy/Dockerfile 2.3.5 != 2.3.4']);
    expect(report({ api: '2.3.5' })).toEqual(['deploy/docker-compose.yml:MANDATE_IMAGE_API 2.3.5 != 2.3.4']);
    expect(report({ worker: 'latest' })).toEqual(['deploy/docker-compose.yml:MANDATE_IMAGE_WORKER latest != 2.3.4']);
    expect(report({ changelog: '## 2.3.5\n' })).toEqual(['CHANGELOG.md 2.3.5 != 2.3.4']);
    // The root version is what the others are compared with, so they are the ones named.
    expect(report({ root: '2.3.5' })).toEqual(
      [
        'packages/config/src/product-version.ts',
        'deploy/Dockerfile',
        'deploy/docker-compose.yml:MANDATE_IMAGE_API',
        'deploy/docker-compose.yml:MANDATE_IMAGE_WORKER',
        'CHANGELOG.md',
      ].map((place) => `${place} 2.3.4 != 2.3.5`),
    );
  });

  it('NFR-20 a root version that is not x.y.z, and a place that has none, are reported', () => {
    expect(report({ root: '2.3' })[0]).toBe('package.json 2.3 != x.y.z');
    const dir = tree();
    writeFileSync(join(dir, 'deploy/Dockerfile'), 'FROM x\n');
    writeFileSync(join(dir, 'CHANGELOG.md'), '## Unreleased\n');
    expect(compare(collectVersions(dir))).toEqual(['deploy/Dockerfile none != 2.3.4', 'CHANGELOG.md none != 2.3.4']);
  });

  it('NFR-20 under Unreleased the top released version may be lower, until there is a tag', () => {
    const changelog = '## Unreleased\n\n## 2.2.10\n';
    expect(report({ changelog })).toEqual([]);
    expect(report({ changelog }, 'v2.3.4')).toEqual(['CHANGELOG.md 2.2.10 != 2.3.4']);
  });

  it('NFR-20 a released version that is higher, or lower with no Unreleased above it, is reported', () => {
    expect(report({ changelog: '## Unreleased\n\n## 2.10.0\n' })).toEqual(['CHANGELOG.md 2.10.0 != 2.3.4']);
    expect(report({ changelog: '## 2.3.3\n\n## Unreleased\n' })).toEqual(['CHANGELOG.md 2.3.3 != 2.3.4']);
  });

  it('NFR-20 a Compose default that is missing or of another form is a difference, not a note', () => {
    for (const image of ['mandate-api:local', 'ghcr.io/serhii-f8/mandate-api:2.3.4', '${MANDATE_IMAGE_API-a:2.3.4}', '${MANDATE_IMAGE_API:-a}']) {
      const dir = tree();
      writeFileSync(join(dir, 'deploy/docker-compose.yml'), `services:\n  api:\n    image: ${image}\n`);
      expect(compare(collectVersions(dir)), image).toEqual([
        'deploy/docker-compose.yml:MANDATE_IMAGE_API none != 2.3.4',
        'deploy/docker-compose.yml:MANDATE_IMAGE_WORKER none != 2.3.4',
      ]);
    }
  });
});

describe('NFR-20 release-version.mjs', () => {
  const version = collectVersions(root).expected;

  /** A `docker` that answers `inspect` and `run` with the given versions; an empty one fails. */
  function run(args: string[], docker: { label?: string; exported?: string } = {}) {
    const bin = tmp();
    const answer = (v: string | undefined): string => (v ? `echo '${v}'` : 'echo "No such image" >&2; exit 1');
    writeFileSync(
      join(bin, 'docker'),
      `#!/bin/sh\nif [ "$1" = inspect ]; then ${answer(docker.label)}; else ${answer(docker.exported)}; fi\n`,
    );
    chmodSync(join(bin, 'docker'), 0o755);
    const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` };
    return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env });
  }

  it('NFR-20 prints the version and exits 0 when every place agrees', () => {
    const r = run(['--image', 'a:1'], { label: version, exported: version });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toBe(`VERSION ${version}\n`);
  });

  it('NFR-20 --tag is compared: a well-formed tag of another version is named and the exit is 1', () => {
    const r = run(['--tag', 'v0.0.0']);
    expect(r.status).toBe(1);
    expect(r.stdout.trim().split('\n')).toContain(`tag v0.0.0 != v${version}`);
  });

  it('NFR-20 an image whose label or exported version differs is reported and the exit is 1', () => {
    const r = run(['--image', 'a:1', '--image', 'b:1'], { label: '9.9.9', exported: '8.8.8' });
    expect(r.status).toBe(1);
    expect(r.stdout.trim().split('\n')).toEqual(
      ['a:1', 'b:1'].flatMap((ref) => [
        `${ref}:label 9.9.9 != ${version}`,
        `${ref}:PRODUCT_VERSION 8.8.8 != ${version}`,
      ]),
    );
  });

  it('NFR-20 an image that cannot be read is not agreement', () => {
    const r = run(['--image', 'a:1']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`a:1:label none != ${version}`);
    expect(r.stderr).toContain('No such image');
  });

  it('NFR-20 an unknown argument or a missing value is a usage error', () => {
    for (const args of [['--tga', 'v1.0.0'], ['--tag'], ['--image'], ['--image', '--tag']]) {
      const r = run(args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr).toContain('usage:');
    }
  });
});
