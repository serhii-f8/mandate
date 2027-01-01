// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

interface Service {
  image?: string;
  pull_policy?: string;
  build?: { context?: string; dockerfile?: string; target?: string; args?: Record<string, string> };
}
const compose = parse(read('deploy/docker-compose.yml'), { merge: true }) as { services: Record<string, Service> };
const version = (JSON.parse(read('package.json')) as { version: string }).version;
const productVersion = /^export const PRODUCT_VERSION = '([^']*)';/m.exec(read('packages/config/src/product-version.ts'))?.[1];

const SERVICES = ['api', 'worker'] as const;

/** `${VARIABLE:-repository:tag}`, the only form a released image is named in. */
function defaultImage(service: 'api' | 'worker'): { repository: string; tag: string } {
  const image = compose.services[service]?.image ?? '';
  const match = new RegExp(`^\\$\\{MANDATE_IMAGE_${service.toUpperCase()}:-([^}]+):([^:/}]+)\\}$`).exec(image);
  return { repository: match?.[1] ?? image, tag: match?.[2] ?? 'none' };
}

describe('NFR-20 Compose names the released images', () => {
  it('NFR-20 the default image tag of api and worker equals the product version', () => {
    expect(productVersion).toBe(version);
    for (const service of SERVICES) expect(defaultImage(service).tag, service).toBe(productVersion);
  });

  it('NFR-20 the owner in the default image name is the owner of the repository the README clones', () => {
    const owner = /git clone https:\/\/github\.com\/([^/\s]+)\/mandate\.git/.exec(read('README.md'))?.[1];
    expect(owner).toBeDefined();
    for (const service of SERVICES) {
      expect(defaultImage(service).repository, service).toBe(`ghcr.io/${owner}/mandate-${service}`);
    }
  });

  it('NFR-20 api and worker keep a build from the checkout, with the version as its argument', () => {
    for (const service of SERVICES) {
      expect(compose.services[service]?.build, service).toEqual({
        context: '..',
        dockerfile: 'deploy/Dockerfile',
        target: service,
        args: { MANDATE_VERSION: productVersion },
      });
      // `up` pulls a missing tag and `up --build` builds; a pull policy would change one of the two.
      expect(compose.services[service], service).not.toHaveProperty('pull_policy');
    }
  });

  it('NFR-20 no acceptance script starts the stack without --build', () => {
    const scripts = readdirSync(join(root, 'scripts/acceptance')).filter((name) => name.endsWith('.sh'));
    const starting: string[] = [];
    for (const name of scripts) {
      // `compose up` as a command, not the words in a message or a comment.
      const ups = [
        ...read(`scripts/acceptance/${name}`).matchAll(
          /(?:^[ \t]*|\bif |\$\(|&& |\|\| |; )((?:docker )?compose up\b[^;&|)\n]*)/gm,
        ),
      ].map((match) => match[1] ?? '');
      if (ups.length === 0) continue;
      starting.push(name);
      expect(ups.some((up) => up.includes(' --build')), name).toBe(true);
      // Without --build only what runs again what this script has built: one service of the running
      // stack (--no-deps), or phase-1's second start after `down`.
      const again = ups.filter((up) => !up.includes(' --build') && !up.includes(' --no-deps'));
      expect(again.length, `${name}: ${again.join(' / ')}`).toBeLessThanOrEqual(name === 'phase-1.sh' ? 1 : 0);
    }
    // The pattern still finds the starts: a script written another way must not pass unread.
    expect(starting.length).toBeGreaterThanOrEqual(14);
  });

  it('NFR-20 the guide block the clean-room acceptance runs starts the stack with --build', () => {
    // phase-10.sh starts the stack with the commands of installation.md, not with its own.
    const blocks = [...read('docs/guide/installation.md').matchAll(/<!-- doc-test: install -->\n```bash\n([\s\S]*?)```/g)];
    const ups = blocks.flatMap((block) => (block[1] ?? '').split('\n')).filter((line) => line.includes('compose up'));
    expect(ups).toEqual(['docker compose up -d --build --wait']);
  });
});
