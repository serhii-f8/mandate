# ADR 0081: Waits and schedule triggers for processes

- Status: Accepted
- Date: 2026-12-27

## Context

A process (ADR 0080) is started by a caller and each step runs as soon as the one before it is
done. Two things routine work needs were missing: a run that waits (for a time, or until a record
reaches a state), and a run that starts by itself on a schedule.

Both touch the trust model. A wait must not become a way to keep a run alive past its expiry
unnoticed, and a trigger must not become a way to do what no caller could do: there is no person
behind it, and a service account cannot confirm or approve anything.

## Options considered

1. **Waits as Temporal timers in `processWorkflow`.** A new command in a deployed workflow type:
   a patch, new history fixtures, and the deadline in workflow state where the run page and the
   expiry sweep cannot see it.
2. **Waits as a step the run comes back to.** The step records its deadline in PostgreSQL and the
   activity answers with the time to look again, which the workflow already obeys for a rate
   retry. No new command.
3. **Triggers as a cron inside the worker.** One more scheduler to make safe across several
   workers and restarts.
4. **Triggers as Temporal schedules.** Temporal already fires exactly once across workers, skips
   overlaps and survives restarts.
5. **A signed HTTP event route** next to schedules. No sender is named yet, and a public route
   that starts work is a security surface of its own.

## Decision

- **Waits are steps the run comes back to (option 2).** `wait` records `until` when the step is
  reached; `wait_until` reads one record on every look and compares it with its condition. The
  activity answers `retry_later`; `processWorkflow` is unchanged and needs no patch. A step that
  still waits records so before the run could be taken for idle, so the expiry of ADR 0080 never
  ends a run that is waiting as declared. A look that comes late finishes the wait by its own rule.
- **`wait_until` is an ordinary read.** It goes through the call path of ADR 0079 as the starter
  on every look: a grant that was taken away stops the run. Its operation must return one record;
  the condition may refer to that record only through `{ record: <field> }`.
- **Triggers are Temporal schedules (option 4)**, one per trigger, ID
  `mandate-trigger:<task queue>:<id>` (installations that share a namespace differ in their task
  queue and leave each other's schedules alone), overlap `SKIP`, catch-up window one minute. A schedule starts `triggerWorkflow`, which is one
  activity. The schedule and the workflow carry the trigger ID only; everything else is read from
  the active configuration at the firing, so a reload changes the next firing and a removed
  trigger fires nothing even before its schedule is gone.
- **A firing is a start by a service account.** It passes the start check of PRC-3 with an audited
  decision and creates the run with the code the process tool uses (`startRun` in
  `packages/upstream`). The run records its trigger. A unique index allows one running run per
  trigger, so two firings at once start one run; a firing that finds a running run makes sure it
  has its workflow, so a run orphaned by a crash between its creation and its start does not
  block its trigger.
- **A cancel ends a waiting run in the api.** The workflow of a run at a wait step sleeps until
  the wait's next look, so a cancel request alone would not be seen for hours or days. The api
  ends the run and the waiting step in one transaction; the workflow finds the run ended when it
  wakes.
- **Nothing executes unapproved or unconfirmed.** The loader refuses a triggered process with a
  write step that is not `submit: auto`; at run time a write that needs no approval, or whose
  approval nobody can give, stops the run (`unconfirmed_write`) instead of waiting for a
  confirmation that cannot come. A submission that is refused because the change-set moved is not
  such a case: the next look decides.
- **A triggered run belongs to those who could start it.** The starter cannot open a page, so
  callers whose role lists the process see and cancel the run. Runs started by people keep the
  rule of ADR 0080.
- **The worker reconciles schedules** every minute against the active configuration: create,
  replace (delete and create; a schedule's memo, which holds what it was made from, cannot be
  updated with the pinned client), delete. A failure is logged and retried on the next pass.
- **No event route (option 5) in this version.**

## Consequences

- No workflow command changed: the committed `processWorkflow` histories replay as they are. A new
  workflow type `triggerWorkflow` has its own history fixture.
- `process_run` gains a nullable `trigger` column and a partial index (migration 0020); the audit
  gains `trigger.fired`, `trigger.skipped` and `trigger.refused`; the stop codes gain
  `wait_timeout` and `unconfirmed_write`.
- A long wait costs one activity and one audit row per quarter of the expiry period, and
  `wait_until` one upstream read per `every_seconds`, counted against `calls_per_minute`.
- The cron form is closed: five numeric fields, no names, no seconds, no `@daily`.
- A changed trigger takes effect within a minute, not at once. A firing due in the instant a
  schedule is being replaced is missed. A firing that fails five times is given up; the next
  firing is the retry.
- Readiness of the worker does not report schedule failures; they are in the log. The loader
  takes canonical IANA time zone names only, so it accepts no zone the scheduler refuses.
- Workers that hold different configurations (during a reload) may replace each other's schedules
  until they agree; firings stay correct because each reads the configuration.
- `wait_until` reads at least every half expiry period, also when `every_seconds` is longer.
- `process_run` has a unique partial index on `trigger` for running runs (migration 0021).
- Removing a process from a role hides its triggered runs from that role; audit viewers still see
  them.
- What a system outside cannot do yet: start a process by an HTTP call. It can call the process
  tool as a service account over MCP.

## Verified

2026-12-27, in Docker. Read in `node_modules/@temporalio/client` 1.26.0: `ScheduleClient.create`,
`ScheduleHandle.describe/delete/trigger`, `ScheduleOverlapPolicy.SKIP`, `catchupWindow`, and that
`ScheduleUpdateOptions` omits `memo`. Unit tests: wait and `wait_until` steps (12 cases), trigger
loading (TRG-1), triggered runs and their visibility (TRG-2), firing outcomes (13 cases),
reconciliation (8 cases). Worker integration on a Temporal test server and PostgreSQL: a wait step
on a real workflow with exactly one timer and no new command; a schedule created, triggered,
replaced and deleted by `reconcileSchedules`, whose firing started a run that completed as the
service account; the replay of every committed history including `triggerWorkflow/fired`.

2026-12-27, in Docker, after the review of this increment: six findings were fixed, each with a
test seen failing first (a cancel ends a run at a wait step at once; a poll interval above the
keep-alive is cut to it; time zones are canonical IANA names; one running run per trigger by a
unique index, with the orphaned run's workflow started; `unconfirmed_write` only for a write that
needs no approval or cannot be routed; a schedule another worker created is not a failure, and
schedule IDs carry the task queue). `pnpm lint`, `pnpm typecheck` and the unit tests of every
package pass; `pnpm test:int` passes (db 388, adapters 35, worker 361).
