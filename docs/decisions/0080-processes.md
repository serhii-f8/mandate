# ADR 0080: Processes: steps prepared when reached

- Status: Accepted
- Date: 2026-12-26

## Context

A plan (ADR 0074) orders change-sets that were all prepared before the plan was made. It cannot
hold a step whose arguments come from what an earlier step found or did: "label the issues that
are closed once none is open" needs the list of closed issues at the moment the step is reached.

An AI client can call the next tool itself. What it cannot give is a sequence that survives days
and restarts, has no model between its steps, is audited as one thing and shows a person where
it stands.

ADR 0074 considered and rejected two neighbouring designs for plans: preparing a step late
(its option 2), because a plan promises that every approval was given on a sealed hash before the
plan ran; and a parent workflow that owns the steps (its option 3), because it breaks EXE-1.

## Options considered

| Option | Trade-off |
| --- | --- |
| A hook on the change-set workflow: when a step ends, an activity prepares the next | No new workflow type. Cannot wait, time out or be triggered later; every ability adds a command to `changesetWorkflow` |
| **A process: a declared list of steps and, per run, its own workflow over the shared call path** | One refactoring of the trust path (ADR 0079), done once. Change-set workflows stay as they are except for one notification |
| Extend plans with late preparation | Mixes two meanings in one concept and loses the promise of ADR 0074 |

## Decision

A **process** is declared in the configuration: an ordered list of 1 to 20 steps, each a call of
one operation. A step's arguments are literals and a closed set of references to the process
inputs and to the results of earlier steps; a requirement is a set of predicates over the same
references. There is no expression language, no branch and no loop.

How this differs from the two designs ADR 0074 rejected:

- **Late preparation, but not inside a plan.** Plans keep their promise. A change-set belongs to
  a plan or to a process run, never both. Each write step of a run is an ordinary change-set:
  sealed, hashed, approved or confirmed by a person, executed by its own workflow, audited and
  rolled back on its own.
- **No workflow owns another.** The workflow of a run starts no child and awaits no change-set
  workflow. It prepares a step through the same call path as a tool call, and learns that a
  change-set ended from a signal that carries no data. EXE-1 holds.

A role lists the processes it may start. A caller may start one when a role of the caller lists
it and grants every operation its steps call; the decision on each step, with scope and fields on
its real arguments, is made when the step is reached.

A read operation may declare how it pages. A step may take the items or the count of a read only
when its operation declares it, so a process never acts on part of a list as if it were the whole.

This record is implemented in parts. Declaring, loading, granting and explaining processes come
first (PRC-1, PRC-2, PRC-3, PRC-5; configuration schema and connector SDK 1.5.0). Running them
follows.

## Consequences

- The configuration schema gains `processes`, `process_runs`, the role key `processes` and the
  operation key `paging`. `paging` is shared with presets, so the connector SDK moves too.
- `get_process_run` and `cancel_process_run` become reserved tool names before the tools exist,
  so that the release that adds them breaks no configuration a second time.
- A configuration can declare a process that nothing runs yet. `validate`, `diff` and `explain`
  treat it fully, so it can be reviewed before runs exist.
- An argument is never left out: an input used in `args` must be required. An earlier form
  dropped the argument of an optional input that was not given; the review showed that this turns
  a missing filter into "everything", for a read and for the write that follows it.
- A step whose list is empty is skipped, and so is a later step that takes a list from it. No
  requirement over a skipped step holds, so a guard that did not run stops the run instead of
  passing.
- The check that a read step requests a referenced field uses the operation's closed field list
  when it has one, and otherwise works only when the step names its fields as a literal list.
- No shipped preset declares `paging`, and `overrides` cannot add it. Until a preset declares it
  (a minor version of the preset, with `"sdk": "^1.5.0"`), a process can take the items or the
  count only of a read operation the configuration itself declares.
- A run is told of a change by the change-set's own workflow. Its execution end is one new
  command behind `changeset-workflow-process-notify-20261226`, reached only when the change-set
  is a step of a run. The end of its preparation, an expiry, and a look that finds it rejected
  or cancelled tell the run from the activity body, which adds no command; the api therefore
  needs no hook where a rejection or a cancellation is recorded, because both already wake that
  workflow. The run's own look every 15 minutes covers every signal that was lost.
- The waits of a run travel with the answer of `advanceStep`, so they are not workflow code and
  a test can shorten them.
- The step logic lives in `packages/upstream` and has no Temporal in it. The worker's activity
  wraps it; the api's end-to-end tests drive a run with it in process.
- An operation bound to an upstream MCP tool cannot be a step in this release: the worker has no
  view of pinned tools, so a step whose schema comes from one stops the run
  (`preparation_failed`), and a read of one answers `read_failed`.
- `get_process_run` and `cancel_process_run` are listed only to a caller a role of whom lists a
  process. A starter whose role no longer does can reach neither; the run stops at its next look,
  because every look checks that a role of the starter still lists the process. Removing a
  process from a role is therefore how an operator stops its runs.
- The starter's groups are those of the start. A user removed from a group at the identity
  provider keeps acting through a running run until a role or a grant changes in the
  configuration, as for a change-set that is executing.
- Order holds in both directions: a later step blocks the rollback of an earlier one
  (`process_order`), and an earlier step that is not `completed` blocks the start of a later one
  (`process_blocked`, checked at the start under the run's lock and again by the execution guard).
- `submit: auto` submits a change-set only in its first approval round, so a returned change-set
  is never resubmitted, whatever the run recorded before a crash.
- The worker sweeps idle runs every 15 minutes (`expireIdleRuns`), so a run whose workflow never
  started or failed for good still ends `expired`.
- Cancelling a run does not cancel a change-set it prepared. That stays the starter's, by
  `cancel_changeset`.
- `advanceStep` sends no heartbeat. A worker that dies during a long read delays the step by up
  to 15 minutes.

## Verified

2026-12-26, in Docker: the loader tests refuse each case of PRC-1, PRC-2, PRC-3 and PRC-5 with
its own message; `pnpm build`, `pnpm lint`, `pnpm typecheck` and the unit tests of every package
pass; the three API reports are current and the version gate accepts 1.4.0 to 1.5.0 as additive
against `main`. Integration and end-to-end tests were not rerun for this part.

2026-12-26, in Docker, for running a process (PRC-4 to PRC-9): `pnpm build`, `pnpm lint`,
`pnpm typecheck` and the unit tests of every package pass. `pnpm test:int` passes (worker 354
tests, including the replay of every committed history with the nine new ones and ten cases of
`processWorkflow` on a Temporal test server and PostgreSQL; db 379; adapters 35). `pnpm test:e2e`
passes 392 tests, including 13 that start, follow, change, cancel and deny a run through the MCP
endpoint; the 2 that fail (`keycloak.e2e.test.ts`, AUTH-8) fail the same way without this change.
Not exercised end to end here: the rollback of a step (the in-memory executor of the api tests
opens no rollback window; the order rule is tested against PostgreSQL), and a run on the composed
stack with a real tracker.

2026-12-27, in Docker, after the review of this part: six findings were fixed, each with a test
seen failing first (start order of run steps in both repositories and the guard, no second
automatic submission, paging lost during a run, a process no longer listed, the expiry sweep, the
stop code of the in-memory twin). `pnpm lint`, `pnpm typecheck` and the unit tests of every
package pass; `pnpm test:int` passes (db 382, adapters 35, worker 354); `pnpm test:e2e` passes
392 tests and fails the same 2 Keycloak tests as before. One existing worker test
(`config-revisions.int.test.ts`, CFG-3) read the audit row of a reload as soon as the holder
showed the new hash, although the holder appends that row afterwards; it failed in two full runs
under load and now waits for the row.


2026-12-27, visibility and proof (UI-8, PRC-10): a run's input and the results of its steps are
cleared in the transaction that ends it, and a run is never deleted, because its change-sets
refer to it and have no retention period. The run's page is served to the starter and to audit
viewers only. The preset `@mandate/gitea-issues` 1.1.0 declares paging on `issues.search`; it is
the first shipped preset a process can count a read of. `bash scripts/acceptance/process.sh`
passed on the composed stack against the Gitea sandbox (Gitea 28.3.0): `triage.defer` started by
one user, its write step approved by another on the page and executed, the labels of five issues
checked in Gitea, a second run stopped by its requirement, the step rolled back to the seeded
labels, a third run cancelled, the run's page 200 for the starter and 404 for the approver, and
the run's audit rows under one correlation ID without an input value. In Docker: worker
integration 354 of 354, database integration 384, end-to-end 393 passed and the same 2 Keycloak
tests (AUTH-8) failed as on the base branch.
