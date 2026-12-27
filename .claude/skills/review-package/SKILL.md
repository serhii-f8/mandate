---
name: review-package
description: Use when asked to review a package of processes and reports (examples/packages/ or one written for an installation), or before a new or changed one is committed.
---

# Review a package

You read; you change no file. The rules are in `docs/conventions/packages.md`. The formats they
refer to are explained in `docs/guide/processes.md`, `docs/guide/reports.md` and
`docs/conventions/tracker-profile.md`.

## Steps

1. Run `node packages/extension-kit/dist/cli.js check <dir> --with <slot>=<preset dir>` (after
   `pnpm build`) once for every binding the README names, and keep the full output. A failed
   check is the first finding; go on with the review anyway.
2. Run `git status --short` (it shows an uncommitted package; `git diff --stat <base>` shows what
   was committed since the work started): anything outside the package is a finding.
3. Go through every rule below, in order. For each, look at the files named and decide: passed,
   or a finding.
4. Walk each process once as a run that stops at each step in turn, and compare with the README.
   Then walk each guard with a wrong input: a name that matches nothing, an ID of another record.
   Where the guides are silent, read `packages/core/src/process/references.ts` and
   `packages/upstream/src/process/advance-step.ts`; say which statements you could not verify.

## The rules

| Rule | Look at | Ask |
| --- | --- | --- |
| PKG-1 | every write step | Does a `require` on it, or on a step before it, read the state it depends on in the same run? If none, does the README say why? Could the guard pass on stale or partial data (a read without the right filter, a count over the wrong list, a count of 0 from a name that matches nothing)? A limit the README discloses is still a finding when a requirement could have closed it. |
| PKG-2 | README, every `require`, every step | Is every `code` in the README? Every platform stop code the process can meet? For each: what was already written, and what to do? |
| PKG-3 | every literal in `args`, `where`, titles | Does any literal belong to one installation? Is a literal the requirement names called out in the README? |
| PKG-4 | every `call`, `fields`, `record` | Only profile operations, arguments and fields on a tracker slot? Does the README list each slot's operations? |
| PKG-5 | every block of every report | Does each title or description say what is counted and where? `max_records` on every source? Are numbers that will be compared from one read? |
| PKG-6 | README | The `presets` entry, `bind`, `triggers` where meant, the grants, what is approved, what a rollback does? Does the package name a role, an account or an approval rule? |
| PKG-7 | README `## What this package cannot do`, the requirement | Read the requirement sentence by sentence: is each met, or on the list? Is any workaround in the YAML missing from the list? |
| PKG-8 | the check output, `package.json` | PASS for every binding named? `files` complete? |

## Report

One line per rule, in order: `PKG-n PASS` or `PKG-n FAIL <file>:<where> <what is wrong>`, one
line per finding. Then the requirement sentences that are neither met nor listed. Then the full
output of each check. Do not propose rewrites; say what is wrong and where.
