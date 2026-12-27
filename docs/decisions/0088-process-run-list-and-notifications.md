# ADR 0088: Runs can be found: one list for the page and the tool, and a run that ends tells its channels

- Status: Accepted
- Date: 2026-12-27
- Amends: ADR 0080, ADR 0083

## Context

After 1.5.0 a process run could be opened only by someone who had its ID: the answer of the start
carried it, and nothing else did. A run a trigger started at night had no starter to hold that
answer, so a run that stopped was found only in the audit log, by those who may read it. Three
things were missing: a place to find runs, a way to tell a run that waits as declared from one
that stands still, and word that a run ended.

The rule of who may look at a run existed three times (the page, `get_process_run`,
`cancel_process_run`), each time over one run that was already loaded. A list needs the same rule
as a query.

## Options considered

1. **A page only.** Solves it for a person at a browser; the AI client that started the run still
   cannot answer "what happened to last night's run".
2. **A page and a tool over one query and one rule.** Chosen.
3. **Notifications only.** Tells of the end, finds nothing afterwards, and tells nobody whose
   role has no channel.

For notifications:

1. **A second outbox for runs.** Two dispatch loops, two retry policies to keep alike.
2. **Run rows in the one outbox.** Chosen: a row belongs to a change-set or to a run, never both.

## Decision

- **The rule is in `core`.** `runVisibleTo` says who may look at a run: its starter; for a run a
  trigger started, a caller one of whose roles lists the process; and, where the caller is given
  it, everyone. The page of a run, the two tools and the list use it. `ProcessRunRepository.list`
  takes the same value and applies it in the query, so a page of the list is never filtered after
  it was cut.
- **The page may list every run, the tool never does.** A viewer of the audit log sees every run
  on `/app/processes`, with its starter, as the audit page already shows them. `list_process_runs`
  lists what `get_process_run` would answer, so a model is not handed runs its caller could not
  ask about one by one.
- **The starter is a stored generated column** (`starter_subject`, migration 0022), indexed with
  the start time. The starter stays one JSON value; the column cannot disagree with it.
- **The order is the start time, then the ID, newest first,** with a cursor that names the last
  row. A cursor is checked for shape at the boundary; a malformed one is a 400, not a query.
- **The page starts nothing.** It names the processes the viewer can start and says to start one
  from the AI client. A form here would be a second path into `startProcessRun` with its own
  input handling, and the design principle keeps the pages to showing, approving and credentials.
- **A run that ends queues its notifications in the ending transaction** (migration 0023: an
  outbox row has a change-set with round and step, or a run; a check constraint keeps it to one,
  and a partial unique index keeps a run to one row per kind and channel). Ending is already
  idempotent, so a run is told of once. Kinds: `run_completed` and `run_stopped`; a cancelled and
  an expired run are told as stopped, with the words saying which.
- **Who is told:** the `results` channels of the roles of the starter that list the process,
  under the configuration active at the end. For a triggered run that is the service account's
  role, which is where an operator puts the channel of the people who own the schedule. A start
  by the process tool that fails tells nobody: the caller holds the refusal. A firing has no
  caller, so a run of a trigger whose workflow could not be started is told as stopped
  (`preparation_failed`); the whole-branch review found the first form of this rule left the
  night case silent.
- **`list_process_runs` is a name a minor version takes.** An operation, process or report that
  has it keeps it, the loader warns (ADR 0085), and the built-in tool is not offered. Refusing
  would stop a configuration that loaded on 1.5.0 from loading on 1.6.0 (NFR-18).

## Consequences

- A person finds a run without its ID, and an AI client can list them. Who may open a run is
  unchanged.
- A waiting step says until when. `progressed_at` is on the run; a run whose last move is old and
  that waits for nothing is the one to look at.
- Roles with `notify.results` now also hear of runs of the processes they list. An installation
  that wants results of change-sets and not of runs in one channel has no switch for it.
- A notification about a step of a run names the process and the step's position, so the mail of
  a five-step process reads as one piece of work.
- A 1.5.0 worker that claims a run row cannot render it: it retries with the usual backoff (eight
  attempts, about an hour) and then marks it failed. A 1.6.0 worker that claims it in between
  delivers it. Upgrade every worker within the hour, workers first, as the upgrade guide says.
- A model can now enumerate the caller's runs. Rows carry no input and nothing a step read.

## Verified

- Read the 1.5.0 dispatcher (`git show v1.5.0:apps/worker/src/notifications/dispatcher.ts`): a row
  whose change-set cannot be loaded is an `internal` failure, retried, then `failed`.
- The contracts of the run repository and the outbox run against the in-memory and the PostgreSQL
  implementations: ending twice queues once; a row with both owners or neither is refused by the
  database.
- End to end (`apps/api/test/e2e/processes.e2e.test.ts`): the list on the page and through the
  tool, per viewer; the tool hidden when its name is taken.
