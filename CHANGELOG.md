# Changelog

All notable changes are recorded here. The project follows [semantic versioning](docs/guide/versioning.md).

## Unreleased

## 1.8.0

The platform and the extension kit are 1.8.0, the connector SDK is 1.6.0 and the configuration schema is
1.7.0; every change is additive, and a configuration that loaded on 1.7.0 loads unchanged. It adds reads
that page by a cursor, in processes, guards and reports, and two presets written to the tracker profile:
GitHub issues and Jira Cloud issues. **Neither preset has run against the live system:** both are proven
against recordings written from the vendors' OpenAPI documents, and their READMEs say what that leaves
open. The sentence of 1.7.0's known issue is corrected. See
[Upgrading](docs/guide/upgrading.md#upgrading-to-180).

### Added

- A read can declare that it pages by a cursor: `paging: { cursor_arg, page_size_arg, page_size }`, with `response.next_cursor` for an HTTP binding or `nextCursor` beside the items of a code operation. Processes, their guards and reports read such a list to the page that answers no cursor. A cursor that was already sent, or five empty pages in a row, stops the read with `paging_ignored`. A direct call answers `next_cursor`. Connector SDK 1.6.0, configuration schema 1.7.0, both additive (PRC-5, PRC-15, RPT-4, ADR 0099).
- A next cursor of a code operation that has no JSON form (`NaN`, an infinity, a function) fails the read `invalid_response`, as any other malformed one does. It would read as "no further page" (PRC-5).
- The text of a direct call whose page was cut short says to narrow the request and does not also say to go on with `next_cursor`: the records cut off are not behind that cursor (PRC-5, MCP-4).
- A process step or guard whose walk by cursor ends below a total the upstream named stops `read_truncated` (step code `total_not_reached`), where a report shows incomplete. A mistyped `next_cursor` path is found that way when the operation maps `total` (PRC-5, PRC-15, ADR 0099).
- A report source whose page was cut short is incomplete also when that page answers a cursor that was already sent; it does not fail the report `paging_ignored` (RPT-4, ADR 0099).
- The tracker profile accepts a list read that pages by cursor: `cursor` and `page_size` in place of `page` and `page_size`, never both, and `trackerProfileContract` of the extension kit accepts either declaration. `issues.search` still may not declare `none` (PSET-14).
- `@mandate/github-issues` 1.0.0: search, field updates, labels, comments and milestones of GitHub issues, written to the tracker profile and paging by cursor. **It is not verified against the live system:** its recordings were written from GitHub's OpenAPI description. A rate limit that GitHub answers with 403 is a failure and is not retried, a renamed repository fails, and there is no GitHub App authentication. A search by milestone fails when the milestone is renamed or deleted while its pages are read, so that the pages read so far do not pass as the whole list; see [its README](presets/github-issues/README.md) (PSET-14, CONN-1).
- `@mandate/jira-issues` 1.0.0: search, field updates, labels, comments and versions (as milestones) of Jira Cloud issues, written to the tracker profile and paging by cursor. **It is not verified against the live system:** its recordings were written from Atlassian's OpenAPI document. A status is changed by the one transition of the workflow that leads to it: where none or several do, that issue fails unsent, and a rollback needs one transition back; `next_states` of `issues.get_many` lists what is on offer. An unknown label is created, not refused. Jira Data Center is not covered; see [its README](presets/jira-issues/README.md) (PSET-14, CONN-1).
- `examples/packages/release` 1.1.1 passes the bound check with GitHub as the code tracker and Jira as the planning tracker, its processes and report unchanged. The check calls neither system. Its README has the configuration for the pair and what differs, such as counts that follow Jira's search index late, or can miss an issue of a GitHub list that moves while it is read. Only the README and the version changed; the README is part of the content hash, so an installation that pinned the package must pin it again (EXT-7, PSET-14, ADR 0100).

### Fixed

- A tool call that names a `cancelled` change-set ends with "Call it again with other arguments." and no longer says "Prepare the change-set again.", so a client is not led to prepare a second change-set that holds excluded items again. This closes the known issue of 1.7.0. `failed` and `expired` change-sets are answered as before (SEC-11, ADR 0096).

## 1.7.0

The platform and the extension kit are 1.7.0; the configuration schema and the connector SDK do not
change, and a configuration that loaded on 1.6.0 loads, with warnings where a new check found
something. It adds released images, a demo with one command and a quick start, guards of a process
step that are checked again before the first write, notices for scheduled firings that became no
run, and tools that say to a client whether they read or change.
Two uses of a change-set whose process run has ended no longer work; see
[Upgrading](docs/guide/upgrading.md#upgrading-to-170).

### Known issues

- A tool call that names a `cancelled` change-set can be answered with "Prepare the change-set again.",
  also when it was cancelled because items were excluded from it. A client that follows the sentence
  may prepare a second change-set that holds the excluded items again. Policy and approval apply to
  that change-set as to any other, so read what you approve; the sentence is corrected in the next
  release.

### Added

- The guards of a write step of a process run are checked again immediately before its first write. The reads its `require` refers to are made again as the run's starter, audited and counted, and the requirements are evaluated over what they answer now. A guard that no longer holds ends the change-set `failed` with `requirement_failed`, nothing written, and stops the run; so do a read that is denied (`policy_denied`) or cut short (`read_truncated`). A read refused by `calls_per_minute` is made again in the next minute. A change-set that began to write is not asked again, also when its workflow is reset. Before, a change-set approved days later was executed on what had been true when it was prepared (PRC-15, ADR 0094).
- A scheduled firing that became no run is told. When a firing is skipped (`previous_run_running`) or refused (`policy_denied`, `invalid_input`), the `notify.results` channels of the service account's role that lists the process get one notice per trigger, reason and UTC day. The audit rows `trigger.skipped` and `trigger.refused` carry `notified`, the number of channels such a firing is told to. Migration `0025_trigger_notification` (TRG-2, NTF-1, ADR 0095).
- Every tool has a title and states `readOnlyHint`, `destructiveHint` and `openWorldHint`, so a client can tell a read from a change. An operation without a configured title is served with its ID read as words (MCP-12, ADR 0096).
- A server card at `GET /mcp/server-card` (SEP-2127), readable without a token: name, version, description, the MCP address and its protocol versions, nothing of the configuration. The server also reports its real version to clients; it said `0.0.0` (MCP-14, ADR 0096).
- `MANDATE_DOCUMENTATION_URL`: the address of your own documentation, served in the server card and as `resource_documentation` of the protected-resource metadata (MCP-14, AUTH-2).
- Loader warnings `operation_without_title`, `tool_name_too_long` (with its `operation_prefix` the operation has an ID over 64 characters, which no grant can name) and `description_reads_as_instruction` (CFG-2, MCP-12, MCP-13, SEC-6).
- Guide: [Connecting Claude and ChatGPT](docs/guide/connecting-clients.md).
- Released images: `ghcr.io/serhii-f8/mandate-api` and `ghcr.io/serhii-f8/mandate-worker` for `linux/amd64` and `linux/arm64`, published from the release's tag as `<version>`, `<major>.<minor>` and `latest`, with provenance, an SBOM and a signed attestation. `MANDATE_IMAGE_API` and `MANDATE_IMAGE_WORKER` name others, or the same by digest (NFR-20, ADR 0097).
- `api` and `worker` say when they run on a secret shipped for development: a warning at start that names the variables, and `development_secrets: true` on `/readyz`, whose status does not change. A list of keys counts when any of its keys is one (NFR-22, NFR-10).
- `MANDATE_DEMO=1` marks a demo installation: `demo: true` on `/readyz` of the `api`, a warning at start and a line on every trusted page. It allows nothing, and it is off unless set (NFR-21).
- A demo with one command: `docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml up -d --wait` starts the stack beside a Gitea with seeded issues, with roles for a person who asks and another who approves. `docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml logs demo-seed` shows the token to enter on the credential page. It is a project of its own, `mandate-demo`, with its own data (NFR-21, ADR 0098).
- Guide: a [quick start](docs/guide/quickstart.md) that ends with a change asked for from Claude Code, approved by another person and rolled back, on one machine. The README's Quickstart is its first step, and [Installation](docs/guide/installation.md) is the reference of a standard installation (NFR-9, NFR-21).

### Changed

- **A change-set of a process run that has ended, or that somebody asked to cancel, is not started any more.** Its start is refused with the new code `process_ended`; an approval is still recorded, and the change-set can be cancelled. A change-set already writing when its run ends goes on; its requester stops it with `cancel_changeset`. The starter of a cancelled run can no longer carry a prepared change-set through, and the change-set of a scheduled run stopped `unconfirmed_write` can no longer be confirmed over MCP. The page and `get_changeset` say why it will not be executed (PRC-7, PRC-8, SEC-11, ADR 0094).
- **A `prepared` step of such a run is not submitted for approval, and no items can be excluded from it** (`process_ended`): nobody is asked to approve what cannot be executed (PRC-7, APR-1, CS-5).
- **Excluding items from a step of a process run cancels the change-set they were excluded from.** It used to stay `prepared` outside the run, where it could be started without the run's guards. Two exclusions from one step at the same time no longer both succeed (PRC-8, CS-5, ADR 0094).
- `examples/packages/release` 1.1.0: the two closing steps repeat what ties each title to its ID, so a milestone or version renamed or closed while its close waits for approval is not closed (`code_title_is_not_the_milestone`, `plan_version_renamed` and their neighbours, now also at `close_code` and `close_plan`). Its README says when the guards are asked and what they do not cover. The content hash changes: pin the new one (PRC-15, EXT-4).
- Integration and end-to-end tests start one PostgreSQL container per package and test run instead of one per test file (NFR-15).
- **A client may now ask before a `write` that is not a create, and before a `write_opaque`:** their `destructiveHint` is `true` (it was `false`). It may also ask before `cancel_changeset` and `cancel_process_run`, which stated nothing and are now announced as destructive: a cancel can stop an execution part way. What the calls do has not changed. Reconnect the client or refresh its tool list after the upgrade (MCP-12, ADR 0096).
- **`docker compose up` runs the released images** instead of building: it builds from the checkout only when they cannot be pulled, or with `--build`. The local images are named `ghcr.io/serhii-f8/mandate-*:<version>`, no longer `mandate-*:local`. The steps of an upgrade are now `git fetch --tags`, `git checkout v<version>`, `docker compose pull`, `docker compose up -d --wait`; see [Upgrading](docs/guide/upgrading.md) (NFR-9, NFR-20).
- `rollback_changeset` is announced read-only (`readOnlyHint` is `true`, it was `false`): it checks and answers a link, and the rollback is confirmed on the page (MCP-8, MCP-12).
- **The text of a refused tool call ends with a next step, and its code is in `structuredContent.code`.** The text of 1.6.0 stays as its start; a script must match the start of a text, or the code. "Tool failed." and "Audit unavailable" name the correlation ID. The JSON-RPC errors for an unknown tool and for an unavailable audit log keep their messages and gain `error.data.code`, `unknown_tool` and `audit_unavailable` (SEC-11, ADR 0096).
- The description of `list_staged_files` describes instead of instructing (SEC-6), and that of `cancel_changeset` says that it also stops a running execution (EXE-7).

### Fixed

- Guide: the order of a rolling upgrade. It said workers first, which cannot work for a release with a migration: only the `api` migrates, and a worker refuses to start on an older schema. The order is one `api`, every worker, the other `api` instances (NFR-5).

## 1.6.0

The platform is additive: the configuration schema and the extension kit are 1.6.0, the connector
SDK stays 1.5.0, and a configuration that loaded on 1.5.0 loads, with warnings where a new check
found something. It adds reports over Mandate's own record with CSV download, a list of process
runs, notifications when a run ends, triggers for packaged processes, loader warnings and a kit
check of a package against the presets it is bound to.
**The three tracker presets are 2.0.0 and breaking:** a configuration that pins one with `^1.0.0`
does not load until it is moved. See [Upgrading](docs/guide/upgrading.md#upgrading-to-160).

### Added

- Reports over what went through Mandate. A report source can be `records: changesets` or `records: approvals` with a `window`, read from the installation's own tables: changes per week or by operation, the average time to a decision (`avg`, new beside `count` and `sum`), decisions by outcome, what was rolled back. Such a report is for roles with `view_audit`, on the trusted pages only, and shows no argument, item value or comment. `examples/reports/activity.yaml` (RPT-7, ADR 0093).
- `Download CSV` under every table of a report on its page: every row the table matches, not the 500 a view shows, computed by the rules of a view and audited as `report.exported` (RPT-8).
- `examples/packages/release`: two processes and a report for a release that lives in a code tracker and a planning tracker, written from a requirement with the kit and the procedure alone (ADR 0091). `scripts/acceptance/release.sh` runs it against the Gitea and the OpenProject sandbox, weekly in CI. The OpenProject sandbox gains a version `0.9` without work packages.
- A requirement of a process step can ask whether a value is among the items of an earlier list read: `{ in: <reference>, of: { from: <read step>, items: <field> } }`. It ties a name the starter gives to the record an ID names, so a guard that counts records found by a title no longer passes on a title that matches nothing. `equals` and `in` over a list reference never held; the loader now warns about them (PRC-2).
- `mandate-kit check <dir> --with <slot>=<preset dir>` checks a package of processes and reports against the presets its slots are bound to, with the loader an installation runs: an operation the preset lacks, an argument it does not take, a list from a read without declared paging, a report source that is not a read and whatever the loader would only warn an installation about are found by the author, not by the installation. Without `--with` the check says what it skipped. `mandate-kit init --content` writes such a package with the package standards (PKG-1 to PKG-8) and the procedure for writing a process. `loadBoundContent` is exported for a package's own tests (EXT-5).
- Skills `write-process` and `review-package`, and the standards they follow: `docs/conventions/packages.md` and `docs/conventions/write-process.md`.
- A `presets` entry can schedule the processes its package holds: `triggers`, each a trigger plus `process`. A packaged process could not be scheduled at all: the package may carry no trigger, and the refusal pointed to a place the configuration did not have. The configuration schema is 1.6.0 (EXT-7, TRG-1, ADR 0089).
- Process runs can be found. The page `/app/processes`, linked from the header for those one of whose roles lists a process, lists the runs a viewer may look at with their status and stop reason, filtered by status, and names the processes the viewer can start. The built-in tool `list_process_runs` answers the same list to an AI client. A viewer of the audit log sees every run on the page; the tool never lists more than `get_process_run` would answer (UI-11, PRC-13, UI-10, ADR 0088).
- A waiting step says what it waits for: `get_process_run` and the run's page answer `until` and, for a wait for a condition, `every_seconds`, and when the run last moved (`progressed_at`) (PRC-14, UI-8).
- A process run that ends tells the `notify.results` channels of the roles of its starter that list the process, once, with the outcome, the stop code and step, and a link. A notification about a change-set that is a step of a run names the process and the step's position (NTF-1).
- The tracker profile is something a package can rely on: `issues.close_milestone`, `open` as an argument and a field, `id` as a string in records, declared paging, and a suite, `trackerProfileContract` of `@mandate/extension-kit`, that a preset's contract test calls (PSET-14, ADR 0087). `KitOperation` carries `inputSchema`, `paging` and `maxItems`.
- A configuration load can warn without refusing. A successful load carries `warnings`; `mandate validate` prints them and exits 0, and `mandate validate --strict` exits 1 when there is one. `api` and `worker` log each warning once per loaded revision and record their number in the `config.load` audit row. A check added in a minor release is a warning (CFG-2, CFG-3, AUD-1, ADR 0085).
- Loader warnings for what loads and cannot work: a paging declaration whose `page_arg` equals its `page_size_arg`, or whose `page_size` is larger than the operation's `response.max_items`; a step or report source that sets a page argument itself (the platform sets both while it reads the pages); a role that lists a process or a report without granting an operation it calls; a report `where` over an input that is not required; a `wait_until` whose arguments refer to the record it waits for; a package of processes and reports that declares `mandate.code` (PRC-3, PRC-5, PRC-12, RPT-1, RPT-2, EXT-4).

### Changed

- A package that calls, through a slot, an operation its bound connection does not have is refused with the operation named (`issues.set_labels is not an operation of connection …`), beside `names an operation that is not defined`.
- **Breaking for configurations that bind them:** the tracker presets `@mandate/gitea-issues`, `@mandate/gitlab-issues` and `@mandate/openproject-work-packages` are 2.0.0 and conform to the tracker profile, so one process, report or package runs against each. Operations and arguments are renamed (`scope`, `ids`, `id` as a string, `page_size`; GitLab's `issues.list`, `issues.get` and `issues.set_state` become `issues.search`, `issues.get_many` and `issues.update_fields`), `open` is an argument and a field, and each offers `issues.milestones` and `issues.close_milestone`. A configuration that pins `^1.0.0` does not load until it is moved; [upgrading](docs/guide/upgrading.md#upgrading-to-160) lists every name.
- The example process, report and package (`examples/processes`, `examples/reports`, `examples/packages/issue-triage`) are written to the profile: a read selects the issues and hands their `id` values to the write.
- A `presets` entry without `integrity` under `presets_require_integrity: true` is refused with the code `preset_integrity_required` in its message (it was `is required: presets_require_integrity is set`). A script that matches the old text must match the code instead (EXT-2).
- The refusal catalogue of SEC-11 now covers processes, triggers, reports and extension packages: every stop code, start and view denial, trigger refusal, report failure code and pin refusal names its test, and a new code without an entry fails the type-check (SEC-11).
- The answer of a process start and of `get_process_run` carries `pageUrl`, the address of the run's page, and ends its text with `Open: <address>`. A run that stopped before any write step had no link anywhere. The descriptions of `get_process_run` and `cancel_process_run` now say who may see a run (PRC-7, UI-8, TRG-2).
- Reports: a view that was refused or failed now writes a `report.viewed` audit row with outcome `error` and its code (before, only a computed report left one), and an unexpected failure while computing is answered `unavailable` (503 on the page) instead of a bare 500. A block over part of its source carries `read`, the number of records read, and the text, the widget and the page say "first N records only". A view without an input that an `equals` or `in` condition of a `where` compares with is refused `invalid_arguments`; it used to show zero as a complete answer (RPT-4, RPT-5, AUD-1, ADR 0086).
- `mandate-kit check` fails a package of processes and reports only that declares `mandate.code`: nothing loads that code (EXT-4, EXT-5).

### Fixed

- `mandate-kit check` no longer runs a `test` script that is `mandate-kit check` itself, and refuses one that chains the check with other commands. A package without code has exactly that script, as the shipped example does, and with the kit installed the check started itself without end (EXT-5).
- `gitea-issues`: `labels` on `issues.search` finds the issues that carry all of the names, and an unknown label or milestone finds nothing. Gitea drops a name it does not know and answers every issue, which 1.x passed on. A label name that two labels share fails the record instead of picking one.
- Tracker presets: labels given out of order are refused unsent; they were written, ended as drift and could not be rolled back. A comment whose 2xx answer could not be read is an unknown outcome, not a posted comment.
- A process read whose upstream ignores the page argument stops the run `read_failed` (`paging_ignored`) at the second page. It used to read the same page until the 5000-record limit and stop `read_truncated` (PRC-5). A page whose records are all alike is not taken for a repeat, in a process read and in a report source, which used to fail on it.
- CI runs the acceptance scripts that need only the Gitea sandbox (`phase-9`, `process`, `triggers`, `reports`, `packages`) on every push and pull request; they ran only on a developer's machine before.
- Guides: `deny_fields` refuses a call that touches a listed field, it does not remove the field from an answer (POL-3); a trigger whose cron sets both day fields fires only when both match, and a date that never comes loads (TRG-1); workers are replaced before the `api` in a rolling upgrade. The README of `@mandate/gitea-issues` names the licence of its vendored specification (PSET-2).

## 1.5.0

Additive release: the configuration schema, the connector SDK and the new extension kit are 1.5.0.
It adds processes, schedule triggers, reports and extension packages, and two tracker presets (GitLab issues, OpenProject work packages).
One configuration no longer loads: an operation whose tool name is exactly `get_process_run` or
`cancel_process_run`. See [Upgrading](docs/guide/upgrading.md#upgrading-to-150).

### Added

- An extension kit for AI coding agents: the binding preset standards `docs/conventions/presets.md` (rules `PSET-1` to `PSET-13`), the skills `write-preset` and `review-preset` in `.claude/skills/`, and `pnpm preset:check <preset-dir>`, which accepts a preset only when the mechanical rules hold, nothing outside the package changed, its own gates pass and `mandate validate` accepts it. No behaviour of the server and no versioned interface changes (NFR-19, ADR 0077). Guide: [Extending Mandate with a coding agent](docs/guide/extending-with-agents.md).
- Preset `@mandate/gitlab-issues` 1.0.0 for GitLab issues: `issues.list` and `issues.get` (read), `issues.create` and `issues.comment` (opaque writes), and `issues.set_state` (close or reopen, with diff and rollback). It is the first preset written with the extension kit. Its recordings come from a GitLab CE 19.6.4 sandbox, `deploy/sandbox/gitlab` (NFR-17).
- An operation profile for tracker presets, `docs/conventions/tracker-profile.md`: the operation IDs, argument names and field names a tracker preset offers, as a convention outside `core`. `gitea-issues` and `gitlab-issues` predate it and say where they differ (ADR 0078).
- Preset `@mandate/openproject-work-packages` 1.0.0 for OpenProject work packages, the first written to the tracker profile: `issues.search`, `issues.get_many` and `issues.milestones` (read), `issues.update_fields` (title, state and milestone, with diff and rollback) and `issues.comment` (opaque). All five are code operations. Recorded against OpenProject 17.9.12, `deploy/sandbox/openproject`. A version is restored by name on rollback (NFR-17).
- `pnpm preset:check` requires an array bound in input schemas and the presence of `test/contract.unit.test.ts`, and notes that files git ignores are not checked for scope (NFR-19).

- The configuration may declare processes (`processes`), a role may list the processes it may start (`processes`), and a read operation may declare how it pages (`paging`). The loader checks them, the configuration diff lists them and `mandate config explain --process <id>` says who may start one. Processes are not run yet. The configuration schema, the connector SDK and the product are 1.5.0 (PRC-1, PRC-2, PRC-3, PRC-5, NFR-18, ADR 0080). **Action needed before upgrading:** a configuration with an operation whose tool name is exactly `get_process_run` or `cancel_process_run` no longer loads; rename it.
- A declared process can be run. A role's process is a tool named by its ID; starting it creates a run that prepares each step when it is reached, as the starter, through the same authorization as a tool call. A read step is walked to its end; a write step is an ordinary change-set with its own approval, execution, audit and rollback. `get_process_run` and `cancel_process_run` show a run to its starter and take its cancellation. A run stops when no role of its starter lists the process any more, and the worker stops idle runs every 15 minutes. A step of a run starts only over completed earlier steps (new start refusal `process_blocked`). New audit actions `process.started`, `process.step` and `process.ended`; migration `0019_process_runs`; a second workflow type, `processWorkflow` (PRC-4 to PRC-9, ADR 0080).
- A page for a process run, `/app/processes/<run id>` (`GET /api/v1/process-runs/<id>`), for the run's starter and for those who may view the audit log: the steps with their status, code and the change-set of each write step. A change-set that is a step of a run names the run, the step and its position on its page, in `get_changeset` and in `review_changeset` (UI-8, APR-5).
- When a process run ends, its input and what its read steps returned are cleared; the run, the step statuses and the change-sets remain (PRC-10).
- A guide to processes, `docs/guide/processes.md`, the example `examples/processes/defer-triage.yaml`, and `scripts/acceptance/process.sh`, which runs the example against the Gitea sandbox.
- A process step may wait: `wait: { seconds }` holds the run for a time, and `wait_until` reads one record on an interval until a condition holds or a timeout stops the run with `wait_timeout` (PRC-11, PRC-12). A run that waits as declared does not expire. The run workflow gained no command.
- A process may start on a schedule: `triggers` on a process name a five-field cron, a time zone, a declared service account and an input. The worker keeps one Temporal schedule per trigger and starts each run as that account through the same check as a tool call; a firing while the previous run still runs is skipped. A triggered run is visible to and cancellable by those whose role lists the process. Every write of such a run needs approval: one that needs none stops the run with `unconfirmed_write` (TRG-1 to TRG-3, ADR 0081). New audit actions `trigger.fired`, `trigger.skipped`, `trigger.refused`; migrations `0020` and `0021` add `process_run.trigger` and its unique index for running runs.
- The example `examples/processes/nightly-triage.yaml` and `scripts/acceptance/triggers.sh`, which runs it on the composed stack with its schedule set to every minute.
- The configuration may declare reports (`reports`): read-only views computed on request from read operations, with sources that take literals and inputs and blocks from a closed set (`stat`, `bars`, `table`). A role lists the reports it may see (`reports`). A report runs as its viewer through the authorization of a tool call for every source, answers all or nothing, says when it is over the first records only, and stores nothing it reads (RPT-1 to RPT-6, ADR 0082). A view reads at most 100 pages per source, and `rate_limits.reports_user_per_minute` (default 30) bounds the views of one person.
- A report is a read-only tool named by its ID, a third widget bundle (`report.html`) and trusted pages: `/app/reports` and `/app/reports/<id>` (`GET /api/v1/reports`, `GET /api/v1/reports/<id>`, `POST /api/v1/reports/<id>/result`) (UI-9). The audit log has the action `report.viewed`.
- A guide to reports, `docs/guide/reports.md`, the example `examples/reports/open-issues.yaml`, and `scripts/acceptance/reports.sh`, which runs the example against the Gitea sandbox and compares its numbers with Gitea's own.
- A `presets` entry may pin its package to a content hash (`integrity: sha256-…`); a package whose installed content differs, or whose hash leaves out a file the platform loads, is refused with `preset_integrity_mismatch` before any of it runs, and `presets_require_integrity: true` refuses unpinned presets. `mandate preset inspect <package>` prints the hash, whether the package holds code and what it carries, without running the package; `mandate validate` and the configuration diff show whether each preset is pinned and holds code (EXT-2, EXT-3).
- A preset package may carry processes and reports (`mandate.processes`, `mandate.reports`) that call through slots; the `presets` entry binds each slot to a connection (`bind`) and may prefix the IDs (`id_prefix`). A package may hold processes and reports only. A package grants nothing (EXT-4).
- `@mandate/extension-kit` 1.5.0: a preset can be written, tested and accepted outside this repository with the kit and `@mandate/connector-sdk` installed. The kit offers `loadPreset`, the contract-test helpers and the command `mandate-kit` (`init`, `check`); its interface has a committed report under the semver gate. `@mandate/connector-sdk` is no longer private. A manually started workflow prepares both for publication; nothing is published yet (EXT-5, EXT-6).
- A guide to extension packages, `docs/guide/extension-packages.md`, the example package `examples/packages/issue-triage`, `tooling/extension-kit/outside.sh` (the proof outside the repository, run in CI) and `scripts/acceptance/packages.sh`.
- Every trusted page names the signed-in user in its header and links the audit page for a session that may view it (UI-10, ADR 0084).
- The page of a process run marks where each step stands, counts the steps done and follows a running run without a reload (UI-8).
- Preset `@mandate/gitea-issues` 1.1.0: `issues.search` declares how it pages (`paging`), so a process step may take its items or their count. The preset now declares `mandate.sdk: ^1.5.0`.

### Changed

- A report shows numbers that follow each other in one row, at the intended size (they were drawn at twice it), and its bars in the colours of the page or the host. The approval queue shows a change-set's expiry as a date and time instead of the raw timestamp (UI-9, UI-10).
- A preset written for a connector SDK this platform does not provide is refused with `preset_sdk_incompatible` even when its manifest holds keys this platform does not know; before, the unknown key was reported instead (EXT-1).
- A change-set that is a step of a process run tells the run when its execution finished, behind the workflow patch `changeset-workflow-process-notify-20261226`. A change-set outside a run records nothing new.
- The authorization of an operation call, the opening of a change-set and the calculation of what a submission needs moved from `apps/api` to `packages/upstream`, so the worker can use the same code. A tool call behaves as before (ADR 0079).

## 1.4.0

Additive release: the configuration schema and the connector SDK are 1.4.0. A preset that declares
`files` declares `mandate.sdk: ^1.4.0`. See [Upgrading](docs/guide/upgrading.md#upgrading-to-140).

### Added

- An opaque operation with an HTTP binding may declare `files`: 1 to 5 file arguments, each with `at`
  (a path of required objects ending in a `format: uuid` string), `send`, `media_types`, `max_bytes`
  and `part`; the global `files` settings (`max_bytes`, `staged_ttl_hours`, `keep_days`,
  `per_user_count`, `per_user_bytes`) may be set in one document. The loader checks both and refuses
  a grant scope that names a one-segment file argument (OPS-8, ADR 0075).
- A change-set with files stores each file's descriptor in its arguments and is sealed with hash
  version 3; change-sets without files keep version 2 (CS-4, CS-10).
- `list_staged_files` answers the upload page URL and the caller's own staged files, and a tool call passes a staged file by ID; `list_staged_files` is now a reserved tool name (MCP-11, CS-10). **Action needed before upgrading:** a configuration with an operation named exactly `list_staged_files` no longer loads; rename it.
- An opaque call with a `send: base64` file loads the stored content inside the activity, compares its hash with the sealed descriptor and sends it as base64; changed or missing content, or links that do not match the operation, end the item `failed/file_unavailable` with nothing sent (EXE-4, CS-10).
- The change-set detail, `get_changeset` and `review_changeset` list a change-set's staged files without content, and the page API serves each file as a download and an image or text preview to whoever may see the change-set; purged files answer 410 (APR-5, UI-7).
- A worker job removes the content of staged files after `files.staged_ttl_hours`, or `files.keep_days` after the last change-set that used them ended, hourly, and audits each run that removed something as `files.purged` (CS-10). The migration `0018_staged_files` is forward-only. Upgrade every `api` and `worker` before adding `files` to the configuration.
- `examples/preset-template` is 1.4.0 (`mandate.sdk: ^1.4.0`) and gains `notes.attach`, an opaque write with a base64 file argument (OPS-8, NFR-9).
- The connector SDK's `CallTarget` gains `http_multipart` with `FilePart` parts (since 1.4.0, additive): the OpenAPI adapter sends an opaque call's files as a `multipart/form-data` request, once; an adapter that does not know the kind sends nothing (CONN-9, ADR 0076).
- `files[].send: multipart` (with `part`) is accepted: an opaque call sends its staged files as `multipart/form-data` parts after the same hash checks as base64, once; the loader requires one `send` for the operation, a top-level `at` and unique parts (CONN-9, OPS-8).

## 1.3.0

Additive release: the configuration schema and the connector SDK are 1.3.0. A preset that uses
`verify_after` declares `mandate.sdk: ^1.3.0`. See [Upgrading](docs/guide/upgrading.md#upgrading-to-130).

### Added

- `manifest.verify_after` declares a verify-after stage: checks, with their own lookups and reason
  codes, that confirm the written items after the last batch, with `after_seconds`, `every_seconds`
  and `timeout_seconds`. The loader validates it (OPS-2, EXE-12, ADR 0073).
- The preset template declares `verify_after` on `notes.update_title` and is version 1.3.0
  (NFR-17).
- The usage guide explains the stage: what it shows, the `concurrent_executions` slot it holds, that
  a rollback waits for it and the read load (NFR-9, EXE-12).
- `changesetWorkflow` runs the verify-after stage after the last batch, on workflow timers, and
  continues as new on long verifications. A cancel during verification stops it; the change-set then
  ends with the status its items give, not `cancelled` (EXE-12, EXE-6, EXE-7, EXE-10). The deadline
  is checked after every look, so a long round cannot outlast `timeout_seconds`; the start of
  verification is retried until PostgreSQL answers; a cancel stops verification also on a run
  started without resume state; a record without a readable identifier on the verification read is
  `verify_read_failed`; a delayed look of an older round changes nothing.
- `get_changeset`, the execution answer, the change-set page and the widget show the verification:
  confirmed and not-confirmed counts, `Verifying: N of M confirmed` while checks are pending, and
  `Not confirmed: <check title or code>` on an unconfirmed item (MCP-4, UI-4, EXE-12).
- Plans: change-sets of one requester can be put in order (2 to 20 steps); a step starts only after
  the one before it completed, and a change-set derived from a prepared step takes its place
  (CS-9, EXE-13, CS-5, ADR 0074).
- `create_plan` creates a plan from MCP, `get_changeset` shows a step's plan, the execution guard
  refuses a step whose predecessor is not `completed`, and a step cannot roll back while a later step
  runs or holds writes that were not rolled back (a later step that wrote nothing does not block it); `create_plan` is now a reserved tool name (MCP-10, EXE-13, EXE-8).
  **Action needed before upgrading:** a configuration with an operation named exactly `create_plan`
  must rename it, or it no longer loads.
- A plan step that ends `completed` starts the next step by itself when that one is `approved`, as
  `system` with the requester's identity and role limits, behind a new `changesetWorkflow` patch
  (EXE-13, EXE-10).
- The change-set and approval views, on the pages and in the widgets, show the plan: "Step N of M in
  plan ...", one row per step and, for a step whose predecessor is not `completed`, what it waits
  for. The page answer marks the steps the viewer may open; only those link (UI-4, APR-5, CS-9).
- The result view has a **Not confirmed** tab (items pending or unconfirmed), opened first when nothing
  failed; `get_changeset` and the page items route take `verification: not_confirmed` (or a single
  verification status), and `get_changeset` reads "verifying: N of M confirmed" while verifying
  (EXE-12, UI-4, MCP-8).
- A plan step behind one that ended `failed`, `rejected`, `cancelled`, `expired`, `rolled_back` or
  `completed_with_errors` shows "Blocked: step N ended ...; this step cannot start", an approved step
  whose predecessor completed shows "Ready to start", and the `plan_blocked` refusal says the same;
  an early approval of a plan step says it starts when the step before it completes (EXE-13, UI-4).
- The usage guide explains plans (ordering, per-change-set approval, expiry sizing, rollback order, what a
  plan cannot do), the architecture guide the start path of an advanced step, and the upgrade guide
  migration `0017` (CS-9, EXE-13, NFR-9).

## 1.2.0

Upgrade every `api` and `worker` before preparing new change-sets. See
[Upgrading](docs/guide/upgrading.md#upgrading-to-120).

### Added

- Change-sets record the version of their hash format and their manifest action (`hash_version`,
  `action`, migration `0015`); new change-sets use version 2, which binds the action into the hash,
  and change-sets prepared before the upgrade keep verifying under version 1 (CS-4, ADR 0069).
- `manifest.records_arg` is the alternative to `values_arg`: an array of closed records, each with its
  own values. `values_arg` becomes optional (exactly one of the two); the touched fields of a records
  call, for deny and allow fields and approval field rules, are the union of the records' keys without
  `id_field` (OPS-2, CS-2, POL-3, POL-5, ADR 0070). Configuration schema and connector SDK 1.2.0.
- `manifest.action: update | create | delete` lets a change-set create or delete records, with the same
  diff, drift check, verification and rollback; a delete needs a `destructive` operation. Execution
  refuses a change-set whose stored action differs from the operation's (OPS-2, EXE-8, ADR 0071).
- The approval page and widget, the detail answer and the prepared result name the action: a `new` or
  `delete` badge, a dash for the missing side, and `Approve creating N records` / `Approve deleting N
  records` on the approve control (APR-5, APR-6, MCP-4, ADR 0071).
- `manifest.checks` exclude, during preparation, items that fail a precondition built from a closed
  predicate set (`present`, `absent`, `equals`, `in`, `found`, `not_found`), with the check's own
  reason code; the views show its `title` beside the code (CS-3, ADR 0072).
- `manifest.lookups` let checks read another system during preparation: up to 5 reads of a read
  operation on any connection, keyed by the target, a value or a current-record field, through that
  connection's own egress rules, pacing and credential. Lookup values are never stored, shown,
  audited or returned; a failed lookup read fails the preparation with `lookup_failed`, an
  incomplete one (truncated, or fewer records than the reported total) with `incomplete_read`
  (OPS-7, ADR 0072).

## 1.1.0

Additive release: the connector SDK (1.1.0) and the configuration schema (1.1.0) gain optional members
only. One step on upgrade: the image ships the Magento preset 1.1.0 only, so a configuration that pins
`@mandate/magento2-catalog` with `version: '1.0.0'` (as the shipped `deploy/config/connections.yaml`, the
preset README and the Magento guide told you to write) no longer resolves and `config apply` fails.
Change the pin to `'1.1.0'` or `'^1.0.0'`. A preset of your own that starts using `params` must declare
`mandate.sdk: ^1.1.0`. See [Upgrading](docs/guide/upgrading.md#upgrading-to-110).

### Added

- `rate.requests_per_second` on a connection paces its upstream requests, retries included, and a
  `Retry-After` the client honours holds the whole connection (CONN-6, ADR 0064).
  `ConnectionSettings.minIntervalMs` carries it to adapters.
- `auth.scheme: oauth_password` (with `client_auth: basic | body`) fetches upstream tokens with the OAuth
  password grant, for upstreams that offer nothing else. The credential scheme `oauth_password`
  is appended to `CREDENTIAL_SCHEMES` and `AuthSettings` gains the matching variant (CONN-3, ADR 0065).
- `auth.scheme: oauth1` signs each upstream request with OAuth 1.0a (`signature_method: HMAC-SHA256 | HMAC-SHA1`),
  for upstreams such as Magento 2 integrations. Not available on `mcp` connections. The credential scheme
  `oauth1` is appended to `CREDENTIAL_SCHEMES` and `AuthSettings` and `SecretMaterial` gain variants
  (CONN-3, ADR 0065).
- `grants[].approval` and `approval.field_rules` route approval per grant and per touched field: a grant's
  rule replaces the role's, and the first field rule naming a touched field replaces that. Submission, the
  execution guard and `config explain` use the same resolution (POL-5, ADR 0066). A field rule naming a
  field that the operation's closed fields argument does not list is refused.
- Presets declare typed parameters with defaults (`params` in `preset.yaml`), and a connection sets them
  with `preset_params`; `{ $param: <name> }` nodes in the preset's operations and test take the
  connection's value. Code operations receive the values as `ctx.params`, carried by
  `ConnectionSettings.presetParams` (CONN-8, ADR 0067). An operation's `id`, `fields_arg` and
  `manifest.values_arg` and the test's `operation` cannot be parameters. The preset template is 1.1.0.
- `@mandate/magento2-catalog` 1.1.0 takes the parameters `scope_attribute` (default `brand`) and `read_fields`
  (default the 1.0.0 field list); without them it behaves as 1.0.0. It requires connector SDK `^1.1.0`
  (CONN-8).

## 1.0.1

A maintenance release. No upgrade steps: the connector SDK, the configuration schema and both
presets stay at 1.0.0.

### Changed

- Dependencies: Temporal SDK 1.26.0, NestJS 12.5.1, OpenTelemetry 2.12.1 and 0.223.2 (patches within
  the 2.x line), jose 6.2.18, nodemailer 10.6.0.
- Build and CI: vitest 5.1.1, turbo 2.11.13, `actions/checkout` and `actions/setup-node` v7.

### Fixed

- A unit test bounded 10,000 policy evaluations to 200 ms and failed on shared CI runners. The
  bound is now 2 s.
- Three integration tests that stop a worker by force matched an error text that Temporal SDK
  1.26 no longer reports first. They now match the timeout error the SDK raises.

## 1.0.0

First stable release. The connector SDK and the configuration schema are now public, versioned
interfaces (see [Versioning](docs/guide/versioning.md)).

### Upgrade notes

Read these before you upgrade from a release before 1.0.

- **Re-run `config apply` after upgrading.** The configuration hash now covers more than before (see the
  Magento preset item below), and preset code changed. A stored revision from before the upgrade is
  refused with `configuration_mismatch` until you run `config diff` and `config apply` again.
- **Stricter loading of opaque and bulk operations.** The loader refuses a `write_opaque` grant without
  approval steps (unless the role says `required: never`), an opaque `GET` or `bulk` binding, and a bulk
  write on a destructive operation without a manifest. A configuration that loaded before can now be
  refused; fix the key the error names.
- **Magento preset hash.** The Magento preset's `package.json` gained an `mandate` block, which changes the
  configuration hash. See the first item: re-run `config apply`.
- **MCP tools with schemas that fail strict validation.** An MCP tool whose own schema does not pass the
  strict Ajv check needs an operator-supplied `input_schema` on its operation.
- **`config diff` and `disabled ~`.** For an MCP connection, `config diff` can print `disabled ~` lines.
  They follow the live tool list of the upstream, so they can appear or move without any change to your
  files.
- **Servers that mirror parameters in headers.** An MCP server that requires mirrored `Mcp-Param`
  headers refuses opaque calls.
- **Gitea credential.** The Gitea credential is the bare token, entered on the credential page:
  paste the bare access token, not `token <t>`. The adapter sends it as `Authorization: Bearer <t>`.
- **Connector SDK range moves from 0.6 to 1.0.** The SDK is now 1.0.0, and the two shipped presets
  declare `mandate.sdk` as `^1.0.0`. A preset you wrote for the 0.6 SDK declares `^0.6.0`, which does not
  match 1.0.0: the loader refuses it with `preset_sdk_incompatible`. Rebuild and re-test it against the
  1.0 SDK, then set its range to `^1.0.0`.

### Added

- Versions 1.0.0 for the product, the connector SDK (`@mandate/connector-sdk`), the configuration schema
  and both shipped presets (`@mandate/magento2-catalog`, `@mandate/gitea-issues`).
- Committed public surface reports, `packages/connector-sdk/api-report.d.ts`,
  `packages/config/schema/mandate-config.v1.json` and `packages/config/schema/mandate-preset.v1.json` (the
  preset format), and a semver gate in CI that compares them with the base branch.
- A `version` field in the `/healthz` answer of the `api` and the `worker`: `{"ok":true,"version":"1.0.0"}`.
- The user guide in `docs/guide/`: installation, connecting Magento, roles and approvals, a first bulk
  update, backup and restore, configuration reference, presets, MCP upstreams, service accounts,
  upgrading, production hardening, operations and versioning.
- A commented example configuration in `examples/config/` and a contract-tested preset template in
  `examples/`.
- `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` and `SECURITY.md`.

### Changed

- **OpenTelemetry 2.x.** The `api`, the `worker` and the upstream package moved to the OpenTelemetry JS
  SDK 2.12 and exporters 0.223 to clear two high advisories. The Prometheus series keep their names and
  labels. OTLP trace exports now give up after 2 seconds, so a collector that is down no longer delays
  shutdown. Workflow spans keep their parent linkage through an adapter for the Temporal plugin, which
  keeps its own 1.x SDK internally. See ADR 0054.
- The project is licensed under the Apache License 2.0 (`LICENSE`, `NOTICE`), and every source file
  carries an SPDX header.

### Security

- A dependency gate in CI blocks high advisories; the OpenTelemetry upgrade above cleared the two that
  blocked it.
