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

interface Starts {
  /** How many `compose up` commands the script has. */
  ups: number;
  /** Whether the script builds from the checkout at all. */
  building: boolean;
  /** The `up` commands that may run an image this script has not built. */
  unbuilt: string[];
}

/** Reads a script's `compose up` and `compose build` as commands, not the words in a message or a comment. */
function starts(script: string): Starts {
  const code = script.replace(/^[ \t]*#.*$/gm, '');
  // `compose build` counts for a later `compose up` only when both are the one function of the script, on one project.
  const oneProject = [...code.matchAll(/\bPROJECT=/g)].length === 1 && [...code.matchAll(/^compose\(\) \{ docker compose -p "\$PROJECT" /gm)].length === 1;
  const found: Starts = { ups: 0, building: false, unbuilt: [] };
  let built = false;
  for (const match of code.matchAll(/(?:^[ \t]*|\bif |\$\(|&& |\|\| |; )((?:docker )?compose (up|build)\b[^;&|)\n]*)/gm)) {
    const command = (match[1] ?? '').trim();
    if (match[2] === 'build') {
      // Without the name of a service: the whole project.
      if (oneProject && /^compose build(?: >|$)/.test(command)) built = found.building = true;
      continue;
    }
    found.ups += 1;
    if (command.includes(' --build')) found.building = true;
    // --no-deps starts one service of the running stack again.
    else if (!command.includes(' --no-deps') && !(built && command.startsWith('compose up'))) found.unbuilt.push(command);
  }
  return found;
}

/**
 * Whether phase-10.sh builds api and worker from its clone, under the names the Compose file gives them, before
 * it runs the guide's blocks: a plain `up` then starts that build and pulls nothing.
 */
function buildsBeforeTheGuide(script: string): boolean {
  const code = script.replace(/^[ \t]*#.*$/gm, '');
  const build = /^if ! dc build >"\$WORK\/build\.log" 2>&1; then\n(?:[ \t]+.*\n)*?[ \t]+.*; exit 1\nfi$/m.exec(code);
  const unset = code.search(/^unset MANDATE_IMAGE_API MANDATE_IMAGE_WORKER$/m);
  const guide = code.search(/^[ \t]*run_sections install\b/m);
  const inClone = /^dc\(\) \{ \(cd "\$CLONE" && docker compose "\$@"\); \}$/m.test(code);
  return build !== null && inClone && unset >= 0 && unset < build.index && build.index < guide;
}

describe('NFR-20 Compose names the released images', () => {
  it('NFR-20 the default image tag of api and worker equals the product version', () => {
    expect(productVersion).toBe(version);
    for (const service of SERVICES) expect(defaultImage(service).tag, service).toBe(productVersion);
  });

  it('NFR-20 .env.example and the configuration guide write the default images of the Compose file', () => {
    for (const service of SERVICES) {
      const variable = `MANDATE_IMAGE_${service.toUpperCase()}`;
      const { repository, tag } = defaultImage(service);
      expect(read('.env.example').split('\n'), variable).toContain(`# ${variable}=${repository}:${tag}`);
      expect(read('docs/guide/configuration.md'), variable).toContain(`\n| \`${variable}\` | \`${repository}:${tag}\` |`);
    }
  });

  it('NFR-20 the owner in the default image name is the owner of the repository the README clones', () => {
    const owner = /git clone (?:--branch \S+ )?https:\/\/github\.com\/([^/\s]+)\/mandate\.git/.exec(read('README.md'))?.[1];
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
      const { ups, building, unbuilt } = starts(read(`scripts/acceptance/${name}`));
      if (ups === 0) continue;
      starting.push(name);
      expect(building, name).toBe(true);
      // phase-1's second start, after `down`, runs again what its first one built.
      expect(unbuilt.length, `${name}: ${unbuilt.join(' / ')}`).toBeLessThanOrEqual(name === 'phase-1.sh' ? 1 : 0);
    }
    // The pattern still finds the starts: a script written another way must not pass unread.
    expect(starting.length).toBeGreaterThanOrEqual(15);
  });

  it('NFR-20 a start without --build counts as built only after a build of the whole project in the same script', () => {
    const frame = 'PROJECT="mandate-x-$$"\ncompose() { docker compose -p "$PROJECT" -f compose.yaml "$@"; }\n';
    const build = 'if compose build >"$WORK/build.log" 2>&1; then\n  pass built\nfi\n';
    const up = 'if compose up -d --wait >"$WORK/up.log" 2>&1; then\n  pass up\nfi\n';
    const refused = { ups: 1, building: false, unbuilt: ['compose up -d --wait >"$WORK/up.log" 2>'] };

    expect(starts(frame + build + up)).toEqual({ ups: 1, building: true, unbuilt: [] });

    expect(starts(frame + up)).toEqual(refused);
    // Too late, one service only, another project, or only words in a comment.
    expect(starts(frame + up + build).unbuilt).toEqual(refused.unbuilt);
    expect(starts(frame + build.replace('compose build', 'compose build api') + up)).toEqual(refused);
    expect(starts(frame + build.replace('compose build', 'docker compose build') + up)).toEqual(refused);
    expect(starts(`${frame}${build}PROJECT=other\n${up}`).unbuilt).toEqual(refused.unbuilt);
    expect(starts(`${frame}# first; compose build\n${up}`)).toEqual(refused);
  });

  it('NFR-20 the guide block starts the stack plainly, and the clean-room acceptance builds the checkout before it runs it', () => {
    // phase-10.sh starts the stack with the commands of installation.md, not with its own.
    const blocks = [...read('docs/guide/installation.md').matchAll(/<!-- doc-test: install -->\n```bash\n([\s\S]*?)```/g)];
    const ups = blocks.flatMap((block) => (block[1] ?? '').split('\n')).filter((line) => line.includes('compose up'));
    expect(ups).toEqual(['docker compose up -d --wait']);

    expect(buildsBeforeTheGuide(read('scripts/acceptance/phase-10.sh'))).toBe(true);
  });

  it('NFR-20 a build counts for the guide only when it is of the whole clone, comes first and ends the run when it fails', () => {
    const script = read('scripts/acceptance/phase-10.sh');
    const build = 'if ! dc build >"$WORK/build.log" 2>&1; then';
    expect(script.split(build)).toHaveLength(2);
    for (const other of ['if ! dc build api >"$WORK/build.log" 2>&1; then', '# if ! dc build; then', 'if false; then']) {
      expect(buildsBeforeTheGuide(script.replace(build, () => other)), other).toBe(false);
    }
    // Too late, no exit, other image names, another directory.
    expect(buildsBeforeTheGuide(script.replace(build, () => `run_sections install\n${build}`))).toBe(false);
    expect(buildsBeforeTheGuide(script.replaceAll('; exit 1\n', '\n'))).toBe(false);
    expect(buildsBeforeTheGuide(script.replace('unset MANDATE_IMAGE_API MANDATE_IMAGE_WORKER', ''))).toBe(false);
    expect(buildsBeforeTheGuide(script.replace('dc() { (cd "$CLONE" && ', 'dc() { (cd "$REPO" && '))).toBe(false);
  });
});
