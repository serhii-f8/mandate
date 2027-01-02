# Processes

A process is a declared, ordered list of steps. Each step calls one operation. Reads run as the
person who started the process; every write is an ordinary change-set with its own hash, approval,
execution, audit and rollback. A process adds order and a record of where a run stands; it adds no
way around a grant, an approval rule or a limit, and it keeps no business data of its own.

Use a process when the same sequence is done often enough that it should be named, reviewed once as
configuration, and granted to a role as a whole: "close a release", "defer what was not triaged",
"prepare the weekly price update".

This page shows one process from declaration to rollback. The keys are specified in the
[configuration reference](configuration.md#processes).

## Declare it

The example is [`examples/processes/defer-triage.yaml`](../../examples/processes/defer-triage.yaml),
for a tracker bound through a preset that conforms to the
tracker profile (`docs/conventions/tracker-profile.md`), `@mandate/gitea-issues` 2.0.0 here:

```yaml
version: 1
processes:
  - id: triage.defer
    title: Defer untriaged issues
    input_schema:
      type: object
      additionalProperties: false
      required: [scope]
      properties:
        scope: { type: string, minLength: 1, maxLength: 200 }
    steps:
      - id: deferred
        call: issues.search
        args: { scope: { input: scope }, labels: [wontfix], open: true, fields: [id] }
      - id: untriaged
        call: issues.search
        args: { scope: { input: scope }, labels: [triage], open: true, fields: [id] }
      - id: defer
        call: issues.set_labels
        submit: auto
        require:
          - code: already_deferred
            require: [{ equals: [{ from: deferred, count: true }, { value: 0 }] }]
        args: { scope: { input: scope }, ids: { from: untriaged, items: id }, changes: { labels: [bug, wontfix] } }
```

What the parts mean:

- **`id`** is the name of the tool a client calls to start the process. It must not be the name of an
  operation or of a built-in tool.
- **`input_schema`** is what the starter gives. An argument may be taken only from an input the
  schema requires.
- **`steps`** run in order. A step's arguments are literals and references from a closed set:
  `{ input: <name> }`, `{ from: <step>, items: <field> }` (one field over the items of an earlier
  list read), `{ from: <step>, value: <field> }` (one field of an earlier single-record read),
  `{ from: <step>, count: true }` and `{ from: <step>, targets: written }` (the target IDs an earlier
  write step wrote). There are no expressions.
- **`require`** stops the run before the step is prepared when a predicate does not hold; the run
  then ends `stopped` with the code `requirement_failed` and the step carries your code
  (`already_deferred` here). The predicates are `present`, `absent`, `equals` and `in`; `in` takes
  a list of literals (`values`) or a field over the items of an earlier list read (`of`). A step's
  requirements are evaluated before its arguments are resolved, so a requirement stops a step that
  would otherwise be skipped for an empty list. A requirement needs a step to stand on and is
  evaluated before that step runs, so it cannot stand on the read it counts: a process that only
  reads ends with one more read, after the ones its requirements count, and puts them there. A
  run that completes then means that they all held.
- **`submit: auto`** asks for approval as the starter when the starter's approval rule requires it.
  When no approval is required the change-set stays prepared for the starter to confirm, so a
  process never executes a write that no person confirmed or approved. The default, `manual`, leaves
  the submission to the starter in both cases.

A step that takes the items or the count of a read needs to know it has the whole list. The read
operation says so with `paging`, in one of three forms:

- `none`: the upstream answers everything at once.
- `{ page_arg, page_size_arg }`: the run asks for page after page until one is empty, so a server that
  caps its pages below the declared size is still read to its end.
- `{ cursor_arg, page_size_arg }`, since 1.8.0: each page answers the cursor of the next. The run asks
  for the first page without a cursor and hands each cursor back, until a page answers none. A short or
  an empty page with a cursor is not the end.

An operation mapped to HTTP says with `response.next_cursor` where the cursor is:

```yaml
upstream:
  method: GET
  path: /issues
  query: { cursor: { arg: cursor }, limit: { arg: limit } }
  response: { items: issues, next_cursor: page.next }
paging: { cursor_arg: cursor, page_size_arg: limit, page_size: 100 }
```

The loader refuses a process whose list read declares none of them, and a run
that reads more than 5000 records, or gets an answer that was cut short, stops instead of acting
on part of the list.

### When a guard is checked

The first check happens when the step is prepared. Hours may pass before an approver decides, so a
guard is asked a second time, immediately before the change-set's first write:

- The steps the `require` of the write step refers to (reads and `wait_until` steps) are read again,
  with the arguments they were first read with. Other earlier steps are not repeated, and the
  requirements of other steps are not asked again. What must still be true when the write is sent
  therefore belongs in the write step's own `require`. A `wait_until` step is read once, without
  waiting.
- A guard over a list sees the list as it is at that moment. If an issue was opened while the close
  of its milestone waited for approval, the close is not sent.
- It costs the reads twice. Both times they are ordinary calls as the starter: authorized, audited
  and counted against `calls_per_minute`.
- It happens before the first batch, not before every batch, and not again once the change-set began
  to write: its own writes may have changed what the guard asks about. A change made upstream between
  this check and the write is not seen; that window is short, but it is not zero.

When a guard no longer holds, nothing is written. The change-set ends `failed` with the error code
`requirement_failed`, although it was approved. The run ends `stopped`, and its step carries your
code, as if the guard had failed the first time. Start the process again when the reason is gone. A
read that is now denied (`policy_denied`) or no longer gives the whole list (`read_truncated`) ends
both in the same way. A read that fails is tried five times within about 15 seconds; one that
`calls_per_minute` refuses waits for the next minute before it is tried again, and counts as one of
the five. After that the change-set ends `failed` with `executor_error`, and the run stops
`step_not_completed` when it next looks, up to 15 minutes later. A role whose `calls_per_minute` is
lower than the number of reads the guard makes never gets through: raise the limit.

## Grant it

A role lists the processes it may start, and it must also hold a grant for every operation the steps
call. Scope, field denials, approval rules and limits are those of the grants: the process is
authorized step by step as its starter, by the same path as a tool call.

```yaml
roles:
  - id: issue_manager
    grants:
      - { operation: issues.search, scope: { scope: [acme/website] } }
      - { operation: issues.get_many, scope: { scope: [acme/website] } }
      - { operation: issues.set_labels, scope: { scope: [acme/website] } }
    approval: { required: always, steps: [{ role: content_lead }] }
    processes: [triage.defer]
```

After `config apply`, ask whether a group may start it (the answer is for the active revision):

```bash
docker compose exec api node dist/cli.js config explain --process triage.defer --groups content
```

A caller none of whose roles lists the process does not see the tool and gets the answer of an
unknown tool. A role that lists it without granting one of its operations is denied when it starts
it, before a run exists.

## Run it

The starter calls the tool with the input:

```json
{ "name": "triage.defer", "arguments": { "scope": "acme/website" } }
```

The answer carries a run ID. `get_process_run` shows where the run stands:

```json
{
  "run_id": "…",
  "process": "triage.defer",
  "status": "running",
  "steps": [
    { "id": "deferred", "status": "read_done" },
    { "id": "defer", "status": "waiting", "changeset_id": "…" }
  ],
  "pageUrl": "https://mandate.example.com/app/processes/…"
}
```

`pageUrl` is the address of the run's page. The answer of the start carries it too, so a run that
stops before it prepares a change-set can still be opened.

The write step is now a change-set of the starter, waiting for approval. It is reviewed, approved
and executed like any other; its page and the `get_changeset` answer name the run and the step it
belongs to, and the run's page (`/app/processes/<run id>`, linked from the change-set) lists the
steps with the change-set of each write. The page is for the starter and for those who may view the
audit log.

![The page of a running process: two steps done, the third checking every two minutes until a stated time](images/process-run.png)

The mark beside a step says where it stands: done, skipped, the step the run stands at, stopped or
not reached. While the run is running the page follows it; nothing has to be reloaded. A step the
run waits at says what it waits for: `Waiting until …` for a wait for a time, and
`Checks every 2 minutes, gives up …` for a wait for a condition. The line under the title says
when the run last moved. `get_process_run` answers the same as `progressed_at` and, on the waiting
step, `until` and `every_seconds`.

When the change-set completes, the run goes on to its next step, and ends `completed` after the
last one. A run that cannot go on ends `stopped` with one code:

| Code | What happened |
| --- | --- |
| `step_not_completed` | The step's change-set was rejected, cancelled, expired or failed, or an earlier write step was rolled back. |
| `policy_denied` | The starter may no longer call the step's operation, or a read its guard needs, or start the process. |
| `invalid_arguments` | The resolved arguments are not valid for the operation. |
| `requirement_failed` | A `require` of the step did not hold, when it was prepared or [before its write](#when-a-guard-is-checked); the step carries the requirement's code. |
| `read_truncated` | A read gave more than 5000 records, or an answer the upstream cut short, or a read by cursor ended below the total the upstream named (step code `total_not_reached`): look at the operation's `response.next_cursor`. |
| `read_failed` | A read failed upstream, or an upstream read by page number answered the same page twice (step code `paging_ignored`): it ignores the page argument the operation declares. Pages whose records are all alike, as when the read asks only for `open`, are not taken for a repeat. A read by cursor ends the same way when a page answers a cursor that was already sent, or when five empty pages in a row each answer another; pages that look alike do not end it. |
| `operation_missing` | The operation is no longer defined or enabled. |
| `preparation_failed` | The step could not be prepared. |
| `expired` | No progress for `process_runs.expire_after_hours` (168 by default). A step that waits as declared is progress. |
| `wait_timeout` | A `wait_until` step did not see its condition within `timeout_seconds`. |
| `unconfirmed_write` | A run started by a trigger reached a write that needs no approval; nobody is there to confirm it. |

### Find a run

**Processes** in the page header (`/app/processes`) lists the runs you may look at, newest first:
the ones you started and, of the runs a schedule started, those of a process one of your roles
lists. Someone who may view the audit log sees every run and who started it. The links above the
table narrow it to one status. Below it the page names the processes you can start, what each
needs and the schedule that starts it; it starts nothing itself.

![The list of process runs: one running, two stopped by a nightly schedule with the reason, one completed, one cancelled; below it the processes the viewer can start](images/processes.png)

An AI client asks for the same list with `list_process_runs` (`status`, `limit` up to 50,
`cursor`). The tool lists your runs and the scheduled runs of your processes, never every run.
A row holds no input and nothing a step read.

### Be told when a run ends

A run that ends tells the `notify.results` channels of the roles of its starter that list the
process: `Close a release: completed`, `Close a release: stopped (read_failed) at step open_issues`
or `…: cancelled`, with a link to the run's page and nothing a step read. For a run a schedule
started, that is the role of the trigger's service account, so that role is where the channel of
the people who own the schedule belongs:

```yaml
roles:
  - id: nightly_triage
    processes: [triage.defer]
    notify: { results: [ops-webhook] }
```

A notification about a change-set that is a step of a run begins with the process and the step's
position (`Close a release, step 3 of 4.`). A start from an AI client that fails tells nobody, since
the caller has the answer. A scheduled firing that became a run whose workflow could not be
started is told as stopped. The message carries the stop code and the step, not the code of the
requirement that failed; the run's page shows that.

A scheduled firing that became no run tells the same channels, those of the service account's role:

| Reason | What happened |
| --- | --- |
| `previous_run_running` | The trigger's previous run is still running, so this firing was skipped. |
| `policy_denied` | The role no longer grants every operation the process calls. |
| `invalid_input` | The process does not accept the trigger's input any more. |

The message names the process, the trigger and the reason, links to `/app/processes` and holds
nothing of the input. Each channel is told once per trigger, reason and UTC day: a schedule of
every five minutes behind a run that waits a day for its approval sends one message that day, not
288.

Two firings tell nobody: one of a trigger the configuration no longer has (`unknown_trigger`), and
one whose service account's role no longer lists the process, because the channels are those of a
role that lists it. A role without `notify.results` has no channel to tell. A firing missed while
the system was down leaves no message and no audit row. So a schedule that must be heard from every
time still needs somebody to notice a missing message.

Every firing is in the audit log, told or not. `notified` on `trigger.skipped` and
`trigger.refused` is the number of channels such a firing is told to. It is the same on every
firing of a day, although only the first queues a message; `notification.sent` shows what was
delivered.

The starter may stop a run with `cancel_process_run`. It stops before its next step, and at once
when it is waiting at a wait step.

A change-set that has not been started when its run ends is not executed, whether the run was
cancelled or stopped. Its start is refused with `process_ended`, from the moment somebody asks to
cancel the run. The change-set keeps its status: cancel it, or let it expire. Its page and
`get_changeset` say why it will not be executed. It is not submitted for approval any more and no
items can be excluded from it. When its approval was already requested, an approver can still approve
it; the approval is recorded and starts nothing.

Excluding items from a step makes a new change-set that takes the step's place. The one before it is
cancelled.

Cancelling a run does not stop a change-set that is already writing: it goes on to its end. To stop
it, its requester cancels the change-set itself with `cancel_changeset`; it then stops after the
current batch, and what was written stays written until it is rolled back.

## Wait

A step may wait instead of calling an operation:

```yaml
steps:
  - id: settle
    wait: { seconds: 3600 }
  - id: built
    wait_until:
      call: builds.get          # an operation of yours that returns one record
      args: { id: { input: build } }
      require: [{ equals: [{ record: status }, { value: passed }] }]
      every_seconds: 600
      timeout_seconds: 86400
```

`wait` holds the run for that long, counted from the moment the step is reached. `wait_until`
reads one record every `every_seconds` and goes on when every predicate holds; `{ record: <field> }`
is a field of the record just read, and later steps may use the record
(`{ from: built, value: version }`). The read is an ordinary call as the starter: it needs the
grant, counts against `calls_per_minute`, and a denial stops the run. The operation must return one
record, so it declares no `paging`. When `timeout_seconds` pass first, the run stops with
`wait_timeout`.

A wait survives restarts and may be longer than the expiry period: a run that waits as declared
does not expire. The run's page shows which step waits.

## Start it on a schedule

A process may start by itself:

```yaml
service_accounts:
  - { client_id: triage-bot, role: issue_manager }
processes:
  - id: triage.nightly
    # …
    triggers:
      - id: nightly-triage
        schedule: { cron: '0 2 * * *', timezone: Europe/Berlin }
        as: triage-bot
        input: { scope: acme/website }
```

At each firing the worker starts a run as the service account, with the trigger's input, through
the same check as a call of the tool. What follows is an ordinary run with these differences:

- Every write step must be `submit: auto` (the loader refuses the process otherwise), and the
  account's role must ask for approval of it. The change-set then waits for an approver like any
  other. A triggered write that needs no approval stops the run with `unconfirmed_write`; its
  change-set stays prepared and cannot be started any more, by the account or by anyone else. It
  expires, or the account cancels it.
- The run is shown, with its trigger, to everyone whose role lists the process, on its page and
  through `get_process_run`; they may cancel it. The service account needs no OAuth client for
  this.
- A firing while the trigger's previous run is still running is skipped, and the channels of the
  account's role are [told once a day](#be-told-when-a-run-ends). A firing missed while the
  system was down is not made up.

The time zone is a canonical IANA name in its exact spelling (`Europe/Berlin`, not an offset).
The cron has five numeric fields (minute, hour, day of month, month, day of week) with `*`, lists,
ranges and steps: `*/15 * * * *`, `0 6 * * 1-5`. Names and a seconds field are refused.

Two things differ from the cron of a Unix system:

- When both the day of the month and the day of the week are set, both must match. `0 6 13 * 5`
  fires on a Friday the 13th, not on every 13th and every Friday.
- A date that never comes is accepted. `0 0 31 2 *` loads and never fires; the loader checks the
  form of the fields, not the calendar.

A trigger that is added, changed or removed takes effect within a minute of the configuration
being applied. Every firing is in the audit log: `trigger.fired` with the run, `trigger.skipped`,
or `trigger.refused` with a reason.

## Roll a step back

Rollback stays per change-set. A step of a run can be rolled back while no later step of the run is
executing or holds writes that were not rolled back; otherwise the request is refused with
`process_order`. Roll the steps of a run back last to first.

## What a run keeps

A run stores the definition it started with, its input, and what its read steps returned (reduced to
the fields later steps refer to), so it can go on after a restart. When the run ends, its input and
those read results are cleared. The run, the status of each step and the change-sets stay; what was
written is in the change-sets and in the audit log, which records the start, every step change and
the end with the starter as actor, and never an input, an argument or anything a step read.

## Limits

- 1 to 20 steps in a process; at most 5000 records kept from one read step.
- An operation of an MCP upstream cannot be a step.
- A change-set of a run cannot be put in a plan.
- Steps run one after another. There is no branching, no loop and no parallel step.
- A wait is at most 30 days. A process has at most 10 triggers.
- A process cannot be started by an HTTP call from another system; a service account can call its
  tool over MCP.

## Try it

`bash scripts/acceptance/process.sh` runs this example against the Gitea sandbox on the composed
stack: it starts the process as one user, approves the step as another, checks the labels in Gitea,
shows that a second run is stopped by the guard, rolls the step back and cancels a third run.

`bash scripts/acceptance/triggers.sh` does the same for a process that starts on a schedule and
waits (`nightly-triage.yaml` in the same directory): a run appears without a call, waits, is
submitted for approval as the service account, later firings are skipped and told once, and
removing the trigger deletes the schedule.

## Background

- [Specification](../SPEC.md), sections 5.13 and 5.14: requirements `PRC-1` to `PRC-15`, `TRG-1` to `TRG-3`, and `UI-8`.
- [ADR 0080](../decisions/0080-processes.md): why a process is a list of change-sets.
- [ADR 0081](../decisions/0081-waits-and-schedule-triggers.md): how a run waits and why a trigger is a Temporal schedule.
- [ADR 0094](../decisions/0094-guards-at-execution.md): why a guard is asked again before the write.
- [ADR 0095](../decisions/0095-a-firing-that-became-no-run.md): who is told of a firing that became no run.
- [`examples/processes/nightly-triage.yaml`](../../examples/processes/nightly-triage.yaml): a process with a wait and a trigger.
