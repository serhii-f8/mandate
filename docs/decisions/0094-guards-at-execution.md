# ADR 0094: The guards of a run step are asked again before its first write, and a change-set of an ended run does not start

- Status: Accepted
- Date: 2026-12-28
- Requirements: CS-5, PRC-7, PRC-8, PRC-15, SEC-11
- Amends: ADR 0080, ADR 0081

## Context

A write step of a process run may have requirements (`require`): close the milestone only when no
issue is open. They were evaluated once, when the step was prepared, over reads made earlier in the
run. The change-set then waited for its approval, for hours or days, and was executed on what had
been true before the wait. The approver sees the change, not what the guard counted. Writing a
package from a requirement named this as a gap (ADR 0091, item 9).

A second gap was next to it. A run that is cancelled or stopped leaves the change-set it prepared.
Nothing looked at the run when that change-set was started, so an approver could execute a step of a
sequence that no longer existed. By then the run's input and read results are cleared (PRC-10), so
its guards could not be asked either.

A third way led around both. Excluding items from a step derives a new change-set that takes the
step. The source left the run, stayed `prepared`, and could be started as a change-set without a run.

## Options considered

For the guards:

1. **Keep what the guard's reads returned and compare a fresh read with it.** It refuses on every
   change, also one the guard does not ask about, and it stores more upstream data.
2. **Read again what the requirements refer to and evaluate the same requirements.** It says what
   the author of the process wrote. It costs the reads a second time. Chosen.
3. **Let the change-set of a step expire sooner.** It makes the gap smaller and does not close it.

For the change-set of an ended run:

1. **Cancel it when the run ends.** The end of a run would write to other change-sets, and a
   change-set is cancelled by its own cancel (ADR 0080).
2. **Refuse its start.** Chosen.

For the source of an exclusion:

1. **Remember the run it was a step of and refuse its start.** A new column and a migration, for a
   change-set nobody has a use for.
2. **Cancel it in the transaction that hands the step over.** Chosen. The guard of the database
   already permits that transition.

## Decision

- **The guard is asked in the worker's execution guard**, inside the body of the `beginExecution`
  activity, after the check that the earlier write steps are `completed` (PRC-8) and after the local
  checks (kind, action, files): it reads upstream and may stop the run, so what can be refused without
  it is refused first. No command of a workflow changes, so there is no patch and no new history
  fixture.
- **They are asked before the first write only.** A reset, or a fresh workflow of an `executing`
  change-set, passes the execution guard again, and the step's own writes may have made its
  requirement false: closing the last open issue is what the step was for. So the guards are skipped
  once a batch of the change-set was ever claimed. Claimed, not completed: a batch in flight may have
  written and has no written item yet. Every older check is made as before.
- **Only the step's own requirements are asked.** The reads and
  `wait_until` steps they refer to are read again, as the starter, by the path of a step's read:
  policy, audit row, `calls_per_minute`, paging and the 5000-record limit. Their arguments come from
  the run's input and the stored results, so a read that no requirement names is not repeated. What
  an earlier write wrote is taken from the record. The stored results are not replaced: later steps
  were declared against the first read, and the write's arguments are sealed.
- **A guard that does not hold ends both.** The guard stops the run (`requirement_failed`,
  `policy_denied`, `read_truncated`, or `operation_missing` when the read's operation is gone) and
  the change-set ends `failed` with the matching error code, nothing written. A retried activity
  that finds the run stopped this way at this step gives the same answer again and ends nothing
  twice.
- **A read that failed decides nothing.** An upstream failure and a refusal by `calls_per_minute`
  fail the activity, which is retried, five attempts in all. After that the change-set ends `failed`
  with `executor_error`. A refusal by `calls_per_minute` can only turn out differently in the next
  minute window, so that failure carries `nextRetryDelay`: the rest of the window and one second. The
  delay is part of the failure the activity reports, not of a workflow command. It counts as one of
  the five attempts.
- **A change-set of a run that has ended does not start.** `startExecution` reads the run under the
  lock it already takes and refuses with `process_ended`; the worker's guard asks again before and
  after its reads. The change-set keeps its status when the start is refused. An approval is still
  recorded: what is refused is the execution, not the decision.
- **Nor is it submitted or derived.** `submitForApproval` refuses a `prepared` step of such a run with
  `process_ended`: approvers would be asked about a change that cannot be made. A derivation from it
  is refused the same way. An approval requested before the run ended can still be recorded.
- **An exclusion hands the step over or fails.** The derived change-set is sealed as the step and the
  source is `cancelled`, in one transaction under the lock of the run. When the run does not go on,
  or the source was submitted, cancelled or derived from meanwhile, nothing is handed over and the
  derived change-set ends `failed`: sealed outside the run it would be the same way around.
- **A run somebody asked to cancel counts as ended.** Its workflow ends it at its next look, and no
  write may start in between. One function of `core`, `runGoesOn`, answers this for the start and
  for the worker, so the two cannot disagree.

## Consequences

- An approved change-set can end `failed` because the data changed while it waited. That is the
  purpose. A person starts the process again; a change-set is immutable and is not prepared anew.
- Each source of a guard is read twice, and both reads count against the starter's limit.
- Two exclusions from one step at the same time no longer give two change-sets: the second is refused.
  A change-set outside a run is derived as before, and its source stays `prepared`.
- The workflow of a source cancelled by an exclusion is not woken. It ends when the change-set would
  have expired.
- A role whose `calls_per_minute` is lower than the number of reads a guard makes can never pass it.
  Its change-sets end `executor_error` after about four minutes.
- Two uses of 1.6.0 end. The starter of a cancelled run can no longer carry its change-set through.
  The change-set of a triggered run stopped `unconfirmed_write` can no longer be confirmed by the
  service account over MCP (ADR 0081 left it that way out). The rule has no exception.
- What is refused is the start. A change-set that is already writing when its run is cancelled or
  stopped goes on: no batch looks at the run. Its requester stops it with `cancel_changeset`
  (EXE-7).
- A 1.6.0 worker does not ask the guards again, so the guarantee holds once every worker is
  replaced. The workers cannot come first: only the `api` migrates, and a worker refuses to start
  without migration 0025 (ADR 0095). One `api` is replaced, then the workers, then the other `api`
  instances.

Known limits:

- The check and the write are not one transaction with the upstream. A change between them is not
  seen. The same holds for a cancel that arrives after the guard's last look at the run.
- The retries of a guard read that fails upstream take about 15 seconds together with the default
  settings. An upstream that is down for longer ends the change-set `executor_error`.
- A source that a 1.6.0 `api` handed over stays `prepared` outside its run and can be started as a
  change-set without one, until it expires or is cancelled.
- After exhausted retries nothing tells the run. It learns of the failed change-set at its own next
  look, up to 15 minutes later by default, and stops `step_not_completed`.
- The guard does not repeat the check of PRC-3 that a role of the starter still lists the process.
  The reads and the write are authorized, each by its own grant.
- When a cancel is requested during the guard's reads and a requirement also fails, the run ends
  `stopped`, not `cancelled`. Nothing is written either way.

## Verified

2026-12-28, on this branch:

- `scripts/acceptance/release.sh`, check `guard-at-execution`, on the composed stack with Gitea: the
  close of a milestone was approved while the worker was paused, an issue of the milestone was
  opened, and the worker went on. The change-set ended `failed` with `requirement_failed` and 0
  items written, Gitea showed the milestone open, and the run was `stopped` with `open_issues` on
  its step. The same script without the opened issue closed the milestone and failed the check.
- The same script, check `guard-rename-at-execution`: the milestone itself was renamed under the
  approved close. The change-set ended `failed` with `requirement_failed` and 0 items written, the
  milestone stayed open, and the run was `stopped` with `code_title_is_not_the_milestone`.
- `nextRetryDelay`, in the pinned packages. `ApplicationFailureOptions` of `@temporalio/common` 1.26.0
  says it overrides the delay until the next retry and stays subject to the maximum of attempts and
  the total time of the policy; `failure-converter.js` puts it into the failure sent to the server.
  `beginExecution` has no schedule-to-close timeout, and its start-to-close and heartbeat timeouts
  count per attempt, so nothing cuts a minute's wait short. On the test server: after a refused read
  the pending activity had a retry interval of 56 seconds where the policy's longest was 0.2, and a
  read refused near the end of a window was made again after it and the change-set executed.
- On the same server and PostgreSQL: a fresh workflow of a change-set that had written its first batch
  goes on although its requirement is false by then; five failed guard reads end the change-set
  `executor_error` and the run stops `step_not_completed` at its own look; an attempt whose answer is
  lost after the guard stopped the run answers the same again, with one `process.ended` row and one
  row in the outbox.
- `bash scripts/ci.sh` passed in one run. In it: the unit tests of the guard
  (`packages/upstream/src/process/run-guard.test.ts`: holds, fails, denied, truncated, failed and
  rate-limited reads, an ended and a cancelled run, a second check); the guard on a Temporal test
  server and PostgreSQL, with a read that fails once and is retried
  (`apps/worker/test/integration/process.int.test.ts`); the refused start over MCP and on the page,
  with the approval recorded and the change-set cancelled afterwards
  (`apps/api/test/e2e/processes.e2e.test.ts`); and the replay of every committed history, with no
  fixture changed.
- Read, not run: the retry policy of `beginExecution` (`slowRetry` in
  `apps/worker/src/workflows/changeset.ts`; 1, 2, 4 and 8 seconds between five attempts with the
  default tuning), and that a finish after exhausted retries does not signal the run (`inRun` is set
  only by an answer of `beginExecution`).
