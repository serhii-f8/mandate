// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../', import.meta.url));

interface Step {
  id?: string;
  uses?: string;
  run?: string;
  if?: string;
  'continue-on-error'?: unknown;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  'continue-on-error'?: unknown;
  needs?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  strategy?: { matrix?: { target?: string[] } };
  steps: Step[];
}
const workflow = parse(readFileSync(join(root, '.github/workflows/images.yml'), 'utf8')) as {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};
const check = workflow.jobs.check?.steps ?? [];
const publish = workflow.jobs.publish?.steps ?? [];
const all = Object.values(workflow.jobs).flatMap((job) => job.steps);
const using = (steps: Step[], action: string): Step[] => steps.filter((s) => s.uses?.startsWith(`${action}@`));
const lines = (value: unknown): string[] => String(value).trim().split('\n');

const BUILD = 'docker/build-push-action';
const ON_PUSH = "github.event_name == 'push'";

describe('NFR-20 the workflow that publishes the api and worker images', () => {
  it('NFR-20 the workflow starts on a version tag and by hand, and by hand it pushes nothing', () => {
    expect(workflow.on).toEqual({ push: { tags: ['v*.*.*'] }, workflow_dispatch: null });
    // Every way out of the runner: a build that pushes (or names another output), a login, an attestation.
    const builds = using(all, BUILD);
    expect(builds).toHaveLength(3);
    for (const { with: inputs } of builds) {
      expect([undefined, `\${{ ${ON_PUSH} }}`]).toContain(inputs?.push);
      expect(inputs).not.toHaveProperty('outputs');
    }
    const conditional = [...using(all, 'docker/login-action'), ...using(all, 'actions/attest')];
    expect(conditional).toHaveLength(2);
    for (const step of conditional) expect(step.if, step.uses).toBe(ON_PUSH);
    expect(all.filter((s) => /docker (image )?push|--push|imagetools create/.test(s.run ?? ''))).toEqual([]);
  });

  it('NFR-20 the job that holds packages: write and id-token: write has exactly the five permissions and runs no run: step', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.jobs.publish?.permissions).toEqual({
      contents: 'read',
      packages: 'write',
      'id-token': 'write',
      attestations: 'write',
      'artifact-metadata': 'write',
    });
    expect(publish.length).toBeGreaterThan(0);
    expect(publish.filter((s) => s.run !== undefined)).toEqual([]);
    // No action of the repository either, and its token does not stay beside the build context.
    expect(publish.filter((s) => s.uses?.startsWith('.'))).toEqual([]);
    expect(using(publish, 'actions/checkout')[0]?.with?.['persist-credentials']).toBe(false);
  });

  it('NFR-20 the job that publishes reads no build cache', () => {
    const builds = using(publish, BUILD);
    expect(builds).toHaveLength(1);
    for (const { with: inputs } of builds) {
      expect(inputs).not.toHaveProperty('cache-from');
      expect(inputs).not.toHaveProperty('cache-to');
    }
    // The set-up actions restore the emulator image and the buildx binary from the same cache by default.
    expect(using(publish, 'docker/setup-qemu-action')[0]?.with?.['cache-image']).toBe(false);
    expect(using(publish, 'docker/setup-buildx-action')[0]?.with?.['cache-binary']).toBe(false);
  });

  it('NFR-20 a version check that fails stops publish', () => {
    // `if: always()` on the job would start it after a failed `check`.
    expect(workflow.jobs.publish).not.toHaveProperty('if');
    for (const part of [workflow.jobs.check, ...check]) expect(part).not.toHaveProperty('continue-on-error');
  });

  it('NFR-20 the version check runs in a job without them, before publish, and compares the tag', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['check', 'publish']);
    expect(workflow.jobs.check?.permissions).toBeUndefined();
    expect(workflow.jobs.publish?.needs).toBe('check');
    const runs = check.map((s) => s.run ?? '').filter((run) => run.includes('tooling/versioning/release-version.mjs'));
    expect(runs).toHaveLength(2);
    // The tag is compared on a tag only: a dry run on a branch has none.
    expect(lines(runs[0]).slice(0, 2)).toEqual(['args=()', 'if [ "$GITHUB_REF_TYPE" = tag ]; then args=(--tag "$GITHUB_REF_NAME"); fi']);
    expect(runs[0]).toContain('node tooling/versioning/release-version.mjs "${args[@]}" |');
    // The built images are asked too: their label and the version their code answers with.
    const tags = using(check, BUILD).map((s) => {
      expect(s.with).toMatchObject({ load: true, platforms: 'linux/amd64' });
      return String(s.with?.tags);
    });
    expect(using(check, BUILD).map((s) => s.with?.target)).toEqual(['api', 'worker']);
    for (const tag of tags) expect(runs[1]).toContain(`--image ${tag}`);
    expect(check.filter((s) => /\b(pnpm|npm|corepack)\b/.test(s.run ?? ''))).toEqual([]);
  });

  it('NFR-20 both targets are built for linux/amd64 and linux/arm64 with provenance and an SBOM', () => {
    expect(workflow.jobs.publish?.strategy?.matrix?.target).toEqual(['api', 'worker']);
    const [build] = using(publish, BUILD);
    expect(build?.with).toMatchObject({
      context: '.',
      file: 'deploy/Dockerfile',
      target: '${{ matrix.target }}',
      platforms: 'linux/amd64,linux/arm64',
      'build-args': 'MANDATE_VERSION=${{ needs.check.outputs.version }}',
      provenance: 'mode=max',
      sbom: true,
    });
    expect(workflow.jobs.check?.outputs?.version).toBe('${{ steps.version.outputs.version }}');
    expect(using(publish, 'actions/attest')[0]?.with).toEqual({
      'subject-name': 'ghcr.io/${{ github.repository_owner }}/mandate-${{ matrix.target }}',
      'subject-digest': `\${{ steps.${build?.id}.outputs.digest }}`,
      'push-to-registry': true,
    });
  });

  it('NFR-20 the tags are the version, major.minor and latest', () => {
    const [meta] = using(publish, 'docker/metadata-action');
    expect(meta?.with?.images).toBe('ghcr.io/${{ github.repository_owner }}/mandate-${{ matrix.target }}');
    expect(lines(meta?.with?.tags)).toEqual(['type=semver,pattern={{version}}', 'type=semver,pattern={{major}}.{{minor}}']);
    // `latest` is what the action adds to a semver tag by itself; a `flavor` could switch it off.
    expect(meta?.with).not.toHaveProperty('flavor');
    expect(using(publish, BUILD)[0]?.with?.tags).toBe(`\${{ steps.${meta?.id}.outputs.tags }}`);
  });

  it('NFR-20 the actions are the majors looked up', () => {
    const used = new Set(all.flatMap((s) => (s.uses === undefined ? [] : [s.uses])));
    expect([...used].sort()).toEqual([
      'actions/attest@v4',
      'actions/checkout@v7',
      'actions/setup-node@v7',
      'docker/build-push-action@v7',
      'docker/login-action@v4',
      'docker/metadata-action@v6',
      'docker/setup-buildx-action@v4',
      'docker/setup-qemu-action@v4',
    ]);
  });
});
