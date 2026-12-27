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
  steps?: { run?: string; uses?: string; if?: string; env?: Record<string, string> }[];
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

  it('PRC-7 TRG-2 RPT-4 EXT-2 a failed script leaves the logs of its stack in the job output', () => {
    const steps = job?.steps ?? [];
    const run = steps.find((s) => s.run === 'bash scripts/acceptance/${{ matrix.script }}.sh');
    expect(run?.env?.MANDATE_ACCEPT_LOG_DIR).toBe('${{ runner.temp }}/acceptance-logs');
    const show = steps.find((s) => s.if === 'failure()');
    expect(show?.run).toContain('acceptance-logs');
    for (const script of SCRIPTS) {
      expect(readFileSync(join(root, 'scripts/acceptance', `${script}.sh`), 'utf8'), script).toContain(`"$MANDATE_ACCEPT_LOG_DIR/${script}.log"`);
    }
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

describe('AUTH-8 a containerised test run reaches the tests with its gateway address', () => {
  it('AUTH-8 Turborepo passes MANDATE_TEST_HOST_GATEWAY to the integration and end-to-end tasks', () => {
    // Turborepo hands a task only the variables it is told about; without this the variable set by
    // the runner never reaches Vitest, and the Keycloak tests fail where the tests run in a container.
    const turbo = JSON.parse(readFileSync(join(root, 'turbo.json'), 'utf8')) as { tasks: Record<string, { passThroughEnv?: string[] }> };
    for (const task of ['test:int', 'test:e2e']) expect(turbo.tasks[task]?.passThroughEnv, task).toContain('MANDATE_TEST_HOST_GATEWAY');
  });
});
