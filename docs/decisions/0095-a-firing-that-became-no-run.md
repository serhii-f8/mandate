# ADR 0095: A scheduled firing that became no run tells the service account's channels, once a day

- Status: Accepted
- Date: 2026-12-28
- Requirements: TRG-2, TRG-3, NTF-1, NTF-2, NTF-3
- Amends: ADR 0081, ADR 0088

## Context

A run that ends tells its channels (ADR 0088). A scheduled firing that is skipped or refused creates
no run, so it told nobody. It left an audit row, which only those who may view the audit log can
find, and only when they look. A nightly check behind a run that waits for an approval could stand
still for a week, and the people who own the schedule saw the same silence as on a quiet night. ADR
0091 lists this as a gap (item 10).

## Options considered

Who is told:

1. **A list of channels on the trigger.** A new configuration key, while channels belong to roles
   everywhere else.
2. **The `results` channels of the service account's role that lists the process**, as for a run
   that ended. Chosen. It needs no new key, and the people who hear how the runs end also hear that
   one did not start.

How often:

1. **Every firing.** A schedule of every five minutes behind a run that waits a day sends 288
   messages.
2. **Once per trigger, reason, UTC day and channel.** Chosen.

Where the notice waits for delivery:

1. **A new kind of row in `notification_outbox`.** The claim of that table has no filter by kind. A
   1.6.0 worker beside a new one would claim a row it cannot read, throw, and use up an attempt
   of every row it claimed with it.
2. **A table of its own with the same delivery columns.** Chosen. A 1.6.0 worker never reads it.

## Decision

- **Three reasons are told:** `previous_run_running`, `policy_denied` and `invalid_input`. A firing
  whose run was created but whose workflow could not be started (`executor_unavailable`) has a run,
  and that run is told as stopped (ADR 0088); it gets no second message.
- **The unique key of `trigger_notification` (migration 0025) is trigger, reason, day and channel.**
  A second insert is a no-op, so the daily limit holds for several workers and for a retried firing.
- **The audit row is written first and stays the record.** The notice is queued after it. A queue
  that fails is logged and changes neither the firing nor its row (NTF-3).
- **A firing knows its own run.** Every attempt of a firing carries the run ID of its Temporal
  workflow, which is the correlation ID of the firing's rows and of the run it creates. An attempt made
  again after the first one created the run finds that ID on it and answers `fired`; it used to count
  the run as a previous one and tell the channels that the firing did not happen.
- **Who is told and what happens when that fails are one option of the firing**, so a failure to queue,
  or to work out the channels, cannot go unreported. When the channels cannot be worked out the audit
  row says `notified: 0`.
- **`notified` in the audit row is the number of channels such a firing is told to**, as in
  `process.ended`. The row is written before the queue is asked and cannot be changed afterwards, so
  it cannot say how many notices were stored. Every firing of a day says the same number, although
  only the first queues. `notification.sent` is the proof of delivery.
- **The dispatcher claims from both tables in each pass** and delivers with the same sends, retries
  and audit events. The notice has a port of its own, and its kind (`trigger_not_started`) is not
  one of `notification_outbox`.
- **The message** names the process, the trigger and the reason and links to `/app/processes`. It
  holds nothing of the input (NTF-2, SEC-3).

## Consequences

- A role with `notify.results` hears more than on 1.6.0. A schedule that always fires behind its own
  previous run is told once a day; the remedy is the schedule.
- Still silent: a trigger the configuration no longer has (`unknown_trigger`: there is no account to
  tell), a service account whose role no longer lists the process or has no channel, and a firing
  missed while the system was down, which is no firing. Whoever must hear from a schedule every time
  still has to notice a missing message.
- The day is the UTC day, not that of the trigger's time zone. A condition that lasts over midnight
  UTC is told again.
- A firing whose answer was lost after its `trigger.fired` row was written leaves that row twice, with
  one run ID. A firing whose run also ended before it was tried again starts a second run.
- Rows of `trigger_notification` are not removed, like those of `notification_outbox`. There is at
  most one per trigger, reason, day and channel.

## Verified

2026-12-28, on this branch:

- `scripts/acceptance/triggers.sh`, check `skipped-told-once`, on the composed stack: two firings of
  an every-minute schedule were skipped behind one waiting run; the webhook got one message with the
  reason and the link, `trigger_notification` held one row, `sent`, and there was one
  `notification.sent`. Both `trigger.skipped` rows said `notified: 1`. The same script with no
  channel on the role told nobody and failed the check.
- Read `packages/db/src/notification-outbox.ts` at `v1.6.0`: the claim selects by state and time
  only, and the conversion of a claimed row throws for a row without a change-set or a run, after
  the claim has counted the attempt.
- `bash scripts/ci.sh` passed in one run. In it: a five-minute trigger behind a run that takes a
  day queues one row (`packages/upstream/src/process/fire-trigger.test.ts`), and the contract of the
  outbox, with its unique key, against the in-memory and the PostgreSQL implementation
  (`packages/testing/src/trigger-notification-outbox-contract.ts`).
