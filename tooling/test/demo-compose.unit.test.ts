// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../', import.meta.url));

interface Service {
  image?: string;
  build?: unknown;
  pull_policy?: string;
  user?: string;
  environment?: Record<string, string>;
  env_file?: unknown;
  extends?: unknown;
  secrets?: unknown;
  volumes?: string[];
  ports?: string[];
  depends_on?: Record<string, { condition: string }>;
  healthcheck?: unknown;
  networks?: unknown;
}
interface Compose {
  name?: string;
  services: Record<string, Service>;
}
const read = (path: string): string => readFileSync(join(root, path), 'utf8');
const compose = (path: string): Compose => parse(read(path), { merge: true }) as Compose;

/** The `docker compose` commands of a text that name the demo's file, each up to the end of its line or quotation. */
function demoCommands(text: string): string[] {
  // A command may go on after a backslash at the end of a line.
  return [...text.replace(/\\\n/g, ' ').matchAll(/docker compose (?:(?!docker compose )[^`'\n])*compose\.demo\.yaml[^`'\n]*/g)].map((match) => match[0]);
}
const files = (directory: string, extension: string): string[] =>
  readdirSync(join(root, directory), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith(extension))
    .map((path) => `${directory}/${path}`);

const demo = compose('compose.demo.yaml');
const main = compose('deploy/docker-compose.yml');
const sandbox = compose('deploy/sandbox/gitea/compose.yaml');

function service(of: Compose, name: string): Service {
  const found = of.services[name];
  if (found === undefined) throw new Error(`no service ${name}`);
  return found;
}

describe('NFR-21 compose.demo.yaml', () => {
  it("NFR-21 the demo's Gitea is the sandbox's version", () => {
    const gitea = service(demo, 'gitea');
    const original = service(sandbox, 'gitea');
    expect(gitea.image).toBe(original.image);
    expect(service(demo, 'demo-gitea-admin').image).toBe(original.image);
    expect(gitea.healthcheck).toEqual(original.healthcheck);
    // The same settings, except that every link names the address a person's browser uses.
    expect(gitea.environment).toEqual({
      ...original.environment,
      GITEA__server__ROOT_URL: 'http://localhost:${MANDATE_GITEA_PORT:-4391}/',
      GITEA__server__PUBLIC_URL_DETECTION: 'never',
    });
    expect(gitea).not.toHaveProperty('networks');
  });

  it('NFR-21 every published port is on 127.0.0.1 behind a variable', () => {
    const ports = Object.values(demo.services).flatMap((entry) => entry.ports ?? []);
    expect(ports).toEqual(['127.0.0.1:${MANDATE_GITEA_PORT:-4391}:3000']);
  });

  it('NFR-21 the demo sets MANDATE_DEMO=1 on api, mounts deploy/demo/config on api and worker, and has its own project name', () => {
    expect(demo.name).toBe('mandate-demo');
    expect(demo.name).not.toBe(compose('compose.yaml').name);
    expect(service(demo, 'api').environment).toEqual({ MANDATE_DEMO: '1' });
    for (const name of ['api', 'worker']) {
      // The same target as the main file's mount, which it therefore replaces.
      expect(service(main, name).volumes, name).toContain('./config:/etc/mandate/config:ro');
      expect(service(demo, name).volumes, name).toEqual(['./deploy/demo/config:/etc/mandate/config:ro']);
    }
  });

  it('NFR-21 demo-seed holds no Docker socket and no credential of Mandate', () => {
    const seed = service(demo, 'demo-seed');
    expect(Object.keys(seed.environment ?? {}).sort()).toEqual(['GITEA_PASSWORD', 'GITEA_URL', 'GITEA_USER']);
    for (const inherited of ['env_file', 'extends', 'secrets']) expect(seed).not.toHaveProperty(inherited);
    expect(seed.volumes).toEqual(['./deploy/demo/seed.mjs:/demo/seed.mjs:ro', './deploy/sandbox/gitea/seed.mjs:/demo/gitea-seed.mjs:ro']);
    expect(Object.keys(service(demo, 'demo-gitea-admin').environment ?? {})).toEqual(['GITEA_PASSWORD']);
  });

  it('NFR-21 NFR-20 demo-seed runs the image that api pulls or builds, and neither pulls nor builds it again', () => {
    const seed = service(demo, 'demo-seed');
    expect(seed.image).toBe(service(main, 'api').image);
    // Two builds under one tag end in `image ... already exists` (ADR 0098).
    expect(seed).not.toHaveProperty('build');
    expect(seed.pull_policy).toBe('never');
  });

  it('NFR-21 the worker waits for the seed, so a failed seed fails the start', () => {
    expect(service(demo, 'worker').depends_on).toEqual({ 'demo-seed': { condition: 'service_completed_successfully' } });
    expect(service(demo, 'demo-seed').depends_on).toEqual({ 'demo-gitea-admin': { condition: 'service_completed_successfully' } });
    expect(service(demo, 'demo-gitea-admin').depends_on).toEqual({ gitea: { condition: 'service_healthy' } });
  });

  // COMPOSE_PROJECT_NAME, from the shell or `.env`, wins over the file's `name`, and `-p` wins over both. Without
  // it the demo would start on, and `down -v` delete, the volumes of the installation that variable names.
  it('NFR-21 every demo command that is written down names the project, so it cannot reach another installation', () => {
    const withCommands = ['compose.demo.yaml', 'deploy/demo/seed.mjs', 'docs/commands.md', 'CHANGELOG.md', 'docs/decisions/0098-demo-profile.md'];
    for (const path of withCommands) expect(demoCommands(read(path)).length, path).toBeGreaterThan(0);
    for (const path of [...withCommands, 'README.md', 'docs/SPEC.md', ...files('docs/guide', '.md')]) {
      for (const command of demoCommands(read(path))) expect(command, path).toMatch(/^docker compose -p mandate-demo -f /);
    }
  });

  it('NFR-21 an acceptance script runs the demo under a project of its own and asks the guide for the -p mandate-demo commands', () => {
    const commands = files('scripts/acceptance', '.sh').flatMap((path) => demoCommands(read(path)));
    const own = commands.filter((command) => command.startsWith('docker compose -p "$PROJECT" '));
    expect(own).toHaveLength(1);
    const quoted = commands.filter((command) => !own.includes(command));
    expect(quoted).toHaveLength(2);
    for (const command of quoted) expect(command).toMatch(/^docker compose -p mandate-demo -f /);
  });

  it('NFR-21 the search finds a demo command however it is wrapped', () => {
    expect(demoCommands('run `docker compose -f a.yaml -f compose.demo.yaml up` or `docker compose up`')).toEqual(['docker compose -f a.yaml -f compose.demo.yaml up']);
    expect(demoCommands('docker compose \\\n  -f compose.demo.yaml down -v\n')).toHaveLength(1);
    expect(demoCommands('The file `compose.demo.yaml` is not for `docker compose up`.')).toEqual([]);
  });
});
