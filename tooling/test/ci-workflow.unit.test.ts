// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../', import.meta.url));

interface Job {
  if?: string;
  'timeout-minutes'?: number;
  strategy?: { 'fail-fast'?: boolean; matrix?: { script?: string[] } };
  steps?: { run?: string; uses?: string }[];
}
const workflow = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')) as { on: Record<string, unknown>; jobs: Record<string, Job> };

/** The acceptance scripts that need only the Gitea sandbox, which each of them starts itself. */
const SCRIPTS = ['phase-9', 'process', 'triggers', 'reports', 'packages'];

describe('PRC-7 TRG-2 RPT-4 EXT-2 CI runs the Gitea acceptance scripts', () => {
  const job = workflow.jobs.acceptance;

  it('PRC-7 TRG-2 RPT-4 EXT-2 CI runs the five Gitea acceptance scripts on push and pull request', () => {
    expect(Object.keys(workflow.on)).toEqual(expect.arrayContaining(['push', 'pull_request']));
    expect(job?.strategy?.matrix?.script).toEqual(SCRIPTS);
    expect((job?.steps ?? []).map((s) => s.run)).toContain('bash scripts/acceptance/${{ matrix.script }}.sh');
    // Not on the nightly dependency scan.
    expect(job?.if).toBe("github.event_name != 'schedule'");
  });

  it('PRC-7 TRG-2 RPT-4 EXT-2 one script that fails does not hide the others, and a hung one ends', () => {
    expect(job?.strategy?.['fail-fast']).toBe(false);
    expect(job?.['timeout-minutes']).toBeLessThanOrEqual(45);
  });

  it('PRC-7 TRG-2 RPT-4 EXT-2 every script of the matrix exists, starts the sandbox itself and tests a full clone', () => {
    for (const script of SCRIPTS) {
      const file = join(root, 'scripts/acceptance', `${script}.sh`);
      expect(existsSync(file), script).toBe(true);
      expect(readFileSync(file, 'utf8'), script).toContain('deploy/sandbox/gitea/up.sh');
    }
    // The scripts clone HEAD: a shallow checkout has nothing to clone from.
    const checkout = (job?.steps ?? []).find((s) => s.uses?.startsWith('actions/checkout@')) as { with?: { 'fetch-depth'?: number } } | undefined;
    expect(checkout?.with?.['fetch-depth']).toBe(0);
  });
});
