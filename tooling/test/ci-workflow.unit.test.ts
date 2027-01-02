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
  env?: Record<string, string>;
  strategy?: { 'fail-fast'?: boolean; matrix?: { script?: string[]; tracker?: string[] } };
  steps?: { run?: string; uses?: string; if?: string; env?: Record<string, string> }[];
}
const workflow = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')) as { on: Record<string, unknown>; jobs: Record<string, Job> };

/** The acceptance scripts that need only the Gitea sandbox, which each of them starts itself. */
const SCRIPTS = ['phase-9', 'process', 'triggers', 'reports', 'packages', 'trackers'];

describe('PRC-7 TRG-2 RPT-4 EXT-2 PSET-14 CI runs the Gitea acceptance scripts', () => {
  const job = workflow.jobs.acceptance;

  it('PRC-7 TRG-2 RPT-4 EXT-2 CI runs the six Gitea acceptance scripts on push and pull request', () => {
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

describe('NFR-21 CI proves the demo', () => {
  const job = workflow.jobs.demo;
  const RUN = 'bash scripts/acceptance/demo.sh';

  it('NFR-21 CI runs the demo acceptance on push and pull request, with a time limit and the logs of a failure', () => {
    expect(Object.keys(workflow.on)).toEqual(expect.arrayContaining(['push', 'pull_request']));
    expect(job?.if).toBe("github.event_name != 'schedule'");
    expect(job?.['timeout-minutes']).toBe(30);
    const steps = job?.steps ?? [];
    const runs = steps.map((s) => s.run);
    expect(runs).toContain('pnpm install --frozen-lockfile');
    expect(runs.indexOf(RUN)).toBeGreaterThan(runs.indexOf('pnpm install --frozen-lockfile'));
    // The script clones HEAD: a shallow checkout has nothing to clone from.
    const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@')) as { with?: { 'fetch-depth'?: number } } | undefined;
    expect(checkout?.with?.['fetch-depth']).toBe(0);
    expect(steps.find((s) => s.run === RUN)?.env?.MANDATE_ACCEPT_LOG_DIR).toBe('${{ runner.temp }}/acceptance-logs');
    expect(steps.find((s) => s.if === 'failure()')?.run).toContain('acceptance-logs');
    const script = readFileSync(join(root, 'scripts/acceptance/demo.sh'), 'utf8');
    expect(script).toContain('"$MANDATE_ACCEPT_LOG_DIR/$1"');
    // At the end, and of the first stack before the script removes it.
    expect(script).toContain('\n  keep_logs demo.log\n');
    expect(script.indexOf('\nkeep_logs demo-first.log\n')).toBeGreaterThan(0);
    expect(script.indexOf('\nkeep_logs demo-first.log\n')).toBeLessThan(script.indexOf('\nif compose down -v '));
  });
});

describe('PSET-14 CI proves the tracker profile on the other four trackers once a week', () => {
  const job = workflow.jobs['trackers-weekly'];
  const RUN = 'bash scripts/acceptance/trackers.sh ${{ matrix.tracker }}';

  it('PSET-14 without an argument the script runs against Gitea, which is what the matrix of every push runs', () => {
    expect(readFileSync(join(root, 'scripts/acceptance/trackers.sh'), 'utf8')).toContain('TRACKER="${1:-gitea}"');
  });

  it('PSET-14 GitLab and OpenProject run on the schedule only: their sandboxes are too heavy for every push', () => {
    expect(Object.keys(workflow.on)).toContain('schedule');
    // By hand as well: a job that only a schedule starts cannot be tried before it is relied on.
    expect(Object.keys(workflow.on)).toContain('workflow_dispatch');
    expect(job?.if).toBe("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
    expect(job?.strategy?.matrix?.tracker).toEqual(['gitlab', 'openproject', 'github', 'jira']);
    expect((job?.steps ?? []).map((s) => s.run)).toContain(RUN);
  });

  it('PSET-14 GitHub and Jira run their steps only when their secrets are set', () => {
    // A secret cannot be named in `if:`, so the job says in `env` whether they are there: a boolean,
    // not a copy of the secret. GitHub forbids secret names that start with GITHUB_.
    expect(job?.env).toEqual({
      SANDBOX_CONFIGURED:
        "${{ (matrix.tracker == 'gitlab' || matrix.tracker == 'openproject') || (matrix.tracker == 'github' && secrets.SANDBOX_GITHUB_REPO != '' && secrets.SANDBOX_GITHUB_TOKEN != '') || (matrix.tracker == 'jira' && secrets.JIRA_SANDBOX_URL != '' && secrets.JIRA_SANDBOX_PROJECT != '' && secrets.JIRA_SANDBOX_EMAIL != '' && secrets.JIRA_SANDBOX_TOKEN != '') }}",
    });
    const steps = job?.steps ?? [];
    for (const step of steps.filter((s) => s.if !== 'failure()')) expect(step.if, step.run ?? step.uses).toBe("env.SANDBOX_CONFIGURED == 'true'");
  });

  it('PSET-14 SEC-3 a sandbox secret reaches the step of its own tracker only, and no job that runs a pull request', () => {
    const env = job?.steps?.find((s) => s.run === RUN)?.env ?? {};
    const only = (tracker: string, secret: string) => `\${{ matrix.tracker == '${tracker}' && secrets.${secret} || '' }}`;
    expect(env).toEqual({
      MANDATE_ACCEPT_LOG_DIR: '${{ runner.temp }}/acceptance-logs',
      GITHUB_SANDBOX_REPO: only('github', 'SANDBOX_GITHUB_REPO'),
      GITHUB_SANDBOX_TOKEN: only('github', 'SANDBOX_GITHUB_TOKEN'),
      JIRA_SANDBOX_URL: only('jira', 'JIRA_SANDBOX_URL'),
      JIRA_SANDBOX_PROJECT: only('jira', 'JIRA_SANDBOX_PROJECT'),
      JIRA_SANDBOX_EMAIL: only('jira', 'JIRA_SANDBOX_EMAIL'),
      JIRA_SANDBOX_TOKEN: only('jira', 'JIRA_SANDBOX_TOKEN'),
    });
    // The job starts on the schedule and by hand only (asserted above), so never on a pull request,
    // a fork's included; and no other job names a secret.
    for (const [name, other] of Object.entries(workflow.jobs)) {
      if (name !== 'trackers-weekly') expect(JSON.stringify(other), name).not.toContain('secrets.');
    }
    expect(Object.keys(workflow.on)).not.toContain('pull_request_target');
  });

  it('PSET-14 one tracker that fails does not hide the other, a hung one ends, and the logs of a failure stay', () => {
    expect(job?.strategy?.['fail-fast']).toBe(false);
    expect(job?.['timeout-minutes']).toBeLessThanOrEqual(90);
    const steps = job?.steps ?? [];
    expect(steps.find((s) => s.run === RUN)?.env?.MANDATE_ACCEPT_LOG_DIR).toBe('${{ runner.temp }}/acceptance-logs');
    expect(steps.find((s) => s.if === 'failure()')?.run).toContain('acceptance-logs');
    const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@')) as { with?: { 'fetch-depth'?: number } } | undefined;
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

describe('EXT-7 CI runs the release package on two trackers once a week', () => {
  it('EXT-4 EXT-7 the job runs on the schedule and by hand, and runs the release acceptance', () => {
    const job = workflow.jobs['release-weekly'];
    expect(job?.if).toBe("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
    expect((job?.steps ?? []).map((s) => s.run)).toContain('bash scripts/acceptance/release.sh');
  });
});
