# Upgrading

This page covers moving a running installation to a new release. Take a backup first (see
[Backup and restore](backup-and-restore.md)): migrations only go forward, so a backup is the way back.

## Upgrade steps

From your working copy of the repository, with the version you upgrade to in place of `<version>`:

```bash
git fetch --tags
git checkout v<version>
docker compose pull
docker compose up -d --wait
```

- `git checkout v<version>` moves the Compose files and the example configuration to the release. The
  Compose file of a release names the `api` and `worker` images of that release.
- `docker compose pull` fetches those images, and the current image of every other service. It works on
  a release tag from 1.7.0 on, the first release with published images. On a checkout whose images are
  not published (an older release, or `main` once it names the next version) it exits 1 and says so: run
  `docker compose build` instead. A checkout of `main` that still names the last release gets that
  release's images, not its own code: build there too.
- If your working copy carries its own changes to the source, run `docker compose build` instead of
  `docker compose pull`: a published image does not contain them.
- If you pin images by digest in `MANDATE_IMAGE_API` and `MANDATE_IMAGE_WORKER` (see
  [Production hardening](production.md#9-pin-images-by-digest)), set the digests of the new release
  before you pull. These variables win over the Compose file, so the old ones would keep the old release.
- `docker compose up -d --wait` replaces the containers whose image changed and waits for their
  health checks.
- Database migrations run when the `api` starts, under a lock, so starting several instances at once
  is safe. You run nothing by hand. The `worker` does not migrate: with a migration of its version
  missing it refuses to start (`database schema is not migrated … start api first`).
- When you replace instances one after another instead of all at once, use this order: one `api`,
  which applies the migrations; then every worker; then the other `api` instances. Do not apply a
  configuration that uses something new before every worker is replaced. The new `api` accepts it
  at once, and a worker that is still old stops a process run at a step kind it has never heard of
  (`operation_missing`).

Then check the version and readiness:

```bash
curl -fsS "http://localhost:${MANDATE_API_PORT:-8400}/healthz"
curl -fsS "http://localhost:${MANDATE_API_PORT:-8400}/readyz"
```

`/healthz` answers with the product `version`. `/readyz` answers 200 when the database is reachable
and a configuration is active.

## Re-run `config apply`

After every upgrade, re-run `config apply` on your configuration directory:

```bash
docker compose exec -T api node dist/cli.js config diff /etc/mandate/config
docker compose exec -T api node dist/cli.js config apply /etc/mandate/config --actor upgrade
```

The active configuration revision is stored in PostgreSQL together with a hash that covers the files
and the preset code. A release can change that hash without any change to your files, for example when
a preset's code changes. Until you apply again, the stored revision no longer matches what the release
computes, and the platform refuses it with `configuration_mismatch` rather than run something
different from what an operator reviewed. `config diff` shows what changes; `config apply` stores a
new revision. Running workflows and change-sets already prepared are not affected.

A release may also tighten what the loader accepts. If `config diff` or `config apply` reports an
error after an upgrade, fix the named key and run them again. The notes of each release list such
changes (see the [CHANGELOG](../../CHANGELOG.md)).

## Running change-sets survive an upgrade

Change-sets execute as Temporal workflows, and one can wait days for an approval. Replacing the `worker`
does not lose them: Temporal keeps the history and the new worker replays it. The release process
guarantees this with workflow patching: every change to the steps of a deployed workflow type sits
behind a patch marker, and CI replays committed histories of old executions against the new code. See
[Versioning](versioning.md).

Two rules for you:

- Never send a signal or terminate a workflow from the Temporal CLI or UI. Payloads are encrypted, and
  plaintext input makes the workflow impossible to replay.
- Keep `MANDATE_TEMPORAL_KEYS` and `MANDATE_MASTER_KEYS` the same across the upgrade, and never remove a
  key that open workflows or stored credentials still use.

## Upgrading to 1.8.0

1.8.0 is additive: the configuration schema is 1.7.0 and the connector SDK 1.6.0, and a configuration
or a preset that loads on 1.7.0 loads unchanged. There is no migration.

New and optional: a read may declare that it pages by a cursor, and a process or a report then reads it
to its end ([Processes](processes.md#declare-it)). To use it in a preset of your own:

1. Give the operation an optional string argument for the cursor.
2. Say where the next cursor is: `response.next_cursor` for an HTTP binding, `nextCursor` beside `items`
   in what a code operation returns. Leave it out on the last page, and only there.
3. Declare `paging: { cursor_arg, page_size_arg, page_size }` in place of `page_arg`.
4. Declare `"sdk": "^1.6.0"` in `package.json` (`mandate.sdk`). An older platform then refuses the preset
   with `preset_sdk_incompatible` instead of failing on a key it does not know.

Replace every `worker` and `api` instance before you apply a configuration that uses the form: an
instance still on 1.7.0 refuses it.

## Upgrading to 1.7.0

1.7.0 is additive for configurations: a configuration that loads on 1.6.0 loads on 1.7.0, with
warnings where a new check found something, and the configuration schema and the connector SDK do not
change. What a process run does changes in three ways, and so does what an AI client is told.

**The guards of a write step are checked twice.** The `require` of a write step is evaluated when
the step is prepared and again, over fresh reads, before its first write
([When a guard is checked](processes.md#when-a-guard-is-checked)). An approved change-set can
therefore end `failed` with `requirement_failed`, and its run `stopped`, because the data changed
while it waited. The second reads count against the starter's `calls_per_minute`. One that is refused
waits for the next minute, so an execution can start up to a few minutes later; a limit lower than the
number of reads a guard makes ends it `failed` with `executor_error`, so raise such a limit.

**A change-set of a run that has ended is not started any more.** Its start is refused with
`process_ended`, also from the moment somebody asks to cancel the run. A change-set that is already
writing when its run ends goes on, as on 1.6.0; its requester stops it with `cancel_changeset`. Two
things that worked on 1.6.0 no longer do:

- The starter of a cancelled run could still carry a prepared change-set through. Now it can only be
  cancelled, or left to expire. Start the process again instead.
- The change-set of a scheduled run that stopped with `unconfirmed_write` could be confirmed by the
  service account over MCP. Now it cannot. If you relied on that, give the account's role an
  approval rule: the run then waits for the approver and goes on.

This holds for runs that ended before the upgrade too. Such a change-set is not submitted for approval
any more either, and nothing can be excluded from it. An approval requested before is still recorded
and starts nothing.

**Excluding items from a step of a run cancels the change-set they were excluded from.** The new
change-set takes its place in the run. On 1.6.0 the old one stayed prepared outside the run and could
still be started, without the run's guards. One that a 1.6.0 `api` left behind stays as it is: cancel
it, or let it expire.

**A scheduled firing that became no run is told.** The `notify.results` channels of the service
account's role now hear that a firing was skipped or refused, once a day per trigger and reason
([Be told when a run ends](processes.md#be-told-when-a-run-ends)). A schedule that regularly fires
behind its own previous run sends one message a day.

**A client may ask before more calls.** Every tool now states three hints, and an operation of risk
`write` that is not a create, or of risk `write_opaque`, has `destructiveHint: true`; it was `false`. A
client that asks its user before a destructive tool may now ask before such a call. What the call does
has not changed: it prepares a change-set. `cancel_changeset` and `cancel_process_run` are announced as
destructive too, because a cancel can stop an execution part way. Reconnect the client, or refresh its
tool list, after the upgrade: a client that kept the old list keeps the old hints ([Connecting Claude and ChatGPT](connecting-clients.md)).

**`rollback_changeset` is announced read-only.** It only checks and answers a link, so a client may now
call it without asking. The rollback itself is still confirmed on the page.

**A refused tool call says more.** The text of 1.6.0 is followed by a sentence that says what to do
next, and the code is in `structuredContent.code`. A script that compares a whole text must compare its
start, or better the code. An unknown tool, and `tools/list` without an audit log, are still answered as
JSON-RPC errors with the same messages; they gain `error.data.code`, `unknown_tool` and
`audit_unavailable`.

`mandate validate` can print three new warnings: an operation without a title, a tool name over 64
characters, a description that instructs the model
([Errors and warnings](configuration.md#errors-and-warnings)). A CI job that runs it with `--strict`
fails on them until the configuration is changed.

To replace instances one after another, start one 1.7.0 `api` first: it applies migration 0025, and
a 1.7.0 worker does not start without it. Then replace every worker, then the other `api`
instances. In between:

- A 1.6.0 worker beside a new `api` does not check guards again and sends no notice of a firing.
  Both hold only once every worker is replaced.
- An `api` still on 1.6.0 can start a change-set of an ended run. A 1.7.0 worker then ends it
  `failed` with nothing written: with `process_ended`, or, when the run was stopped at that same
  step by a failed requirement or a denied or cut-short read, with the code of that stop. A run
  stopped there with `operation_missing` ends its change-set `policy_denied`.
- An `api` still on 1.6.0 leaves the source of an exclusion prepared outside its run (see above).

Migration 0025 adds a table, `trigger_notification`, and changes no existing one. It is safe beside
running workflows and beside instances still on 1.6.0, which do not read it.

## Upgrading to 1.6.0

The platform is additive: a configuration that loaded on 1.5.0 loads on 1.6.0, with warnings where
a new check found something. **The three tracker presets are not.** Each is 2.0.0 and conforms to
the tracker profile (`docs/conventions/tracker-profile.md`, ADR 0087), so that one process, report or
package runs against any of them. The presets ship with the product, so the new image holds
2.0.0 only. A configuration that binds one with `version: '^1.0.0'` no longer resolves it and
does not load, and the configuration that was active stays active. Change the range to `'^2.0.0'`
and move what names the old operations and arguments, then run `config diff` and `config apply`.

What to change in roles (the grants and their `scope`), processes, reports and whatever calls the
tools:

**`@mandate/gitea-issues`**

| 1.x | 2.0.0 |
| --- | --- |
| arguments `owner`, `repo` | `scope`, one string `owner/repo`; a grant's `scope: { owner: [acme], repo: [website] }` becomes `scope: { scope: [acme/website] }` |
| `numbers` | `ids` |
| `number` on `issues.comment` (an integer) | `id` (a string) |
| `comment.body` | `body` |
| `limit` | `page_size` |
| record field `number` (an integer) | `id` (a string) |
| record fields `owner`, `repo` | `scope` |
| `with_labels` on the two writes | removed: read with `issues.search` and hand its `id` values to `ids` |
| `issues.search` without `state` answers open issues | answers open and closed; send `open: true` |
| `labels` on `issues.search` described as any of them | all of them, which is what Gitea always did; an unknown label now finds nothing, where Gitea answered every issue |

New: `open` and `milestone` on `issues.search`, the operations `issues.milestones` and
`issues.close_milestone`. A label name that two labels share now fails the record.

**`@mandate/gitlab-issues`**

| 1.0.0 | 2.0.0 |
| --- | --- |
| `issues.list` | `issues.search` |
| `issues.get` | `issues.get_many` (takes `ids`, answers a list) |
| `issues.set_state` | `issues.update_fields` (`changes.state`, also `title` and `milestone`) |
| argument `project` (a number) | `scope`, a string: `"42"` or the project's path; a grant's `scope: { project: [42] }` becomes `scope: { scope: ['42'] }` |
| `iids`, `iid` | `ids`, `id` (strings) |
| `note.body` | `body` |
| `search` | `q` |
| `per_page` | `page_size` |
| record field `iid` (a number) | `id` (a string); the installation-wide `id` is gone |
| record fields `project_id`, `web_url`, `description` | `scope`, `url`, `body` (on `issues.get_many`) |

New: `issues.set_labels`, `issues.milestones`, `issues.close_milestone`; `open` and `milestone`
on `issues.search`.

**`@mandate/openproject-work-packages`**

| 1.0.0 | 2.0.0 |
| --- | --- |
| record field `id` (a number) | a string: a report or a check that compares it with a number no longer matches |

New: `open` on the two list reads and in every record, `ids` on `issues.milestones`, declared
paging, and `issues.close_milestone`.

Each preset's README has the full list. `examples/processes`, `examples/reports` and
`examples/packages/issue-triage` are written to the profile and show the new form: a write no
longer picks its targets itself, a read step does and the write takes its `id` values.

Two migrations run on start: 0022 adds a stored column and two indexes to `process_run` (the
table is rewritten once; it is small), and 0023 lets a row of `notification_outbox` belong to a
process run. Both are safe beside running workflows and beside instances still on 1.5.0, with one
limit: **upgrade every worker within the hour.** A 1.5.0 worker that picks up the notification of
an ended run cannot render it, retries for about an hour and then marks it failed; a 1.6.0 worker
that picks it up in between delivers it. Start one 1.6.0 `api` first, because only the `api` applies
migrations, then replace the workers.

Migration 0024 adds an index by time to `change_set` and to `approval`, for reports over the
installation's own record. It is a plain `CREATE INDEX` and both are built in one transaction:
writes to the two tables wait until both indexes are built, a moment on most installations. With millions of change-sets, upgrade in a quiet
hour. New and optional: a report source `records` with `window`, the block key `avg`, and
`Download CSV` under a report's tables ([Reports](reports.md#report-on-what-went-through-mandate)).

A role with `notify.results` now also hears when a run of a process it lists ends, if the run's
starter has the role. `list_process_runs` is a new built-in tool; an operation, process or report
of yours with that name keeps it, the loader warns, and the built-in tool is not offered until it
is renamed.

A requirement that compares a list with a value (`equals` or `in` over `{ from: …, items: … }` or
`{ from: …, targets: written }`) never held and still loads; the loader now warns about it. To ask
whether a value is among the items of a list read, use `in` with `of`
([configuration reference](configuration.md#processes)). A packaged process can now be scheduled:
the `presets` entry that installs the package takes `triggers`
([Schedule a packaged process](extension-packages.md#schedule-a-packaged-process)).

A process read whose upstream answers the same page twice now stops the run `read_failed`
(`paging_ignored`) at the second page; it used to read to the 5000-record limit. A page size
larger than the operation's `response.max_items` loads with a warning.

## Upgrading to 1.5.0

1.5.0 is additive: the configuration schema and the connector SDK are 1.5.0, and a configuration
that loaded before still loads, with one exception: an operation whose tool name is exactly
`get_process_run` or `cancel_process_run` no longer loads, because those names are reserved for
built-in tools. Rename it or give it another `tool_name` under `overrides` before upgrading.

New and optional: `processes`, `process_runs`, the role key `processes` and the operation key
`paging` ([Configuration](configuration.md#processes)). A preset of your own that declares
`paging` declares `"sdk": "^1.5.0"`.

Upgrade every `worker` and `api` instance before you add a process to the configuration. A run is
a workflow of a new type, `processWorkflow`, which only a 1.5 worker runs, and a 1.4 process does
not know the configuration keys. Migration `0019_process_runs` adds two tables and two columns on
change-sets; it runs on start and does not touch existing rows. A change-set workflow that is
running during the upgrade is not affected: the one new command of `changesetWorkflow` is behind a
patch and is reached only by a change-set that is a step of a run.

Also new and optional in 1.5.0, each inert until the configuration uses it:

- `wait` and `wait_until` on a process step, and `triggers` on a process, which starts it on a
  schedule as a declared service account ([Processes](processes.md)). Migrations `0020` and `0021`
  add `process_run.trigger` and its index.
- `reports`, the role key `reports` and `rate_limits.reports_user_per_minute`
  ([Reports](reports.md)). A report stores nothing, so it has no migration.
- `integrity`, `bind` and `id_prefix` on a `presets` entry, and `presets_require_integrity`
  ([Extension packages](extension-packages.md)). A configuration without a pin loads as before.
  Set `presets_require_integrity` only after every `presets` entry has its `integrity`; until then
  the configuration is refused.

The trusted pages changed in look, not in address: every page names the signed-in user, and the
page of a process run follows a running run.

## Upgrading to 1.4.0

1.4.0 is additive: the configuration schema and the connector SDK are 1.4.0, and a
configuration that loaded before still loads, unless an operation is named `list_staged_files` (below). A preset of your own that declares `files` on an
operation declares `"sdk": "^1.4.0"` in its `package.json` (`mandate.sdk`), which an older platform
refuses with `preset_sdk_incompatible`.

The built-in tool `list_staged_files` is new, so its name is reserved: a configuration with an
operation whose ID or tool name is exactly `list_staged_files` no longer loads. Rename the operation
before you upgrade.

Upgrade every `worker` and `api` instance before you add `files` to an operation or the global
`files` settings. A 1.3 process does not know the key, so a configuration that uses it must not
reach one; it refuses it and keeps its previous configuration (CFG-2). A change-set with files is
sealed with hash version 3, which an older process refuses, so none may run after the first file
change-set exists. With the single-host Compose setup, `docker compose up -d --wait` replaces both
containers together and there is nothing more to do.

The migration `0018_staged_files` adds two tables (`staged_file`, `change_set_file`) and a trigger
that allows only the removal of a file's content. It changes no existing table, runs on start and is
safe with several instances and with running workflows. Change-sets without files are sealed and
executed exactly as before, and no workflow changed. After the upgrade the worker removes the
content of staged files after `files.staged_ttl_hours` and `files.keep_days`
([Staged files](usage.md#administer)); nothing is purged before a file is staged.

The template preset, `examples/preset-template`, is 1.4.0 and shows a file argument on
`notes.attach`. The Magento and Gitea presets do not change.

## Upgrading to 1.3.0

1.3.0 is additive: the configuration schema and the connector SDK are 1.3.0, and a configuration that
loaded before still loads, unless an operation's ID or tool name is `create_plan`: that is now the name
of a built-in tool, so rename the operation. A change-set whose operation declares no
`verify_after` runs exactly as before.

Upgrade every `worker` and `api` instance before you add `verify_after` to an operation. A 1.2
process does not know the key or the verification stage, so a configuration that uses it must not
reach one. With the single-host Compose setup, `docker compose up -d --wait` replaces both
containers together and there is nothing more to do.

A preset of your own that uses `verify_after` in a manifest declares `"sdk": "^1.3.0"` in its
`package.json` (`mandate.sdk`), which an older platform refuses with `preset_sdk_incompatible`. The
template preset does so, and shows the stage on `notes.update_title`.

The migration `0016_verification` adds nullable (or defaulted) columns to `change_item` and
`change_set` that record how far a verification got, adds a check constraint and replaces the update
guard, and runs on start, as every migration does. Change-sets that are already running or finished
are not affected.

The migration `0017_plans` adds the `plan` table and two nullable columns on `change_set` that place
a change-set in a plan, with their check and unique index, and redefines the update guard so a
plan membership cannot change once a change-set left `prepared`. It also runs on start. Upgrade
every `worker` and `api` instance before anyone creates a plan: an older `api` does not know the
`create_plan` tool, and an older `worker` would not start the next step of a plan after one
completed. Change-sets outside a plan are not affected. The tool name `create_plan` is now reserved,
so an operation named exactly `create_plan` no longer loads: rename it before you upgrade.

## Upgrading to 1.2.0

Upgrade every `api` and `worker` instance before anyone prepares a new change-set. From 1.2.0 on, a
change-set records the version of its hash format, and new change-sets use version 2. Change-sets
prepared before the upgrade keep version 1 and verify, execute and roll back as before. A 1.1
process that is still running cannot compute a version 2 hash: it refuses such a change-set as
`hash_mismatch` when it checks the hash before execution or rollback, so the change-set fails
instead of running. A 1.1 `api` can still derive a new change-set from a version 2 one: it produces a
version 1 copy without an action, which runs as before for an update, and which the 1.2.0 execution
guard refuses for a create or delete operation. With the single-host Compose setup,
`docker compose up -d --wait` replaces both containers together and there is nothing more to do.

A preset of your own that uses `records_arg`, `action`, `checks` or `lookups` declares
`"sdk": "^1.2.0"` in its `package.json` (`mandate.sdk`), which an older platform refuses with
`preset_sdk_incompatible`. The template preset does so.

The migration `0015_change_set_hash_version` adds two columns to `change_set` with defaults and runs
on start, as every migration does.

## Upgrading to 1.1.0

1.1.0 is additive, with one step for most installations. The image ships the Magento preset 1.1.0
only. If your configuration pins it exactly, as the 1.0.0 `deploy/config/connections.yaml`, the preset
README and [Connecting Magento](connecting-magento.md) showed:

```yaml
  - { id: magento-catalog, package: '@mandate/magento2-catalog', version: '1.0.0' }
```

the pin no longer resolves and `config diff` and `config apply` fail. Change it before you apply, to
the exact new version or to a range that follows 1.x:

```yaml
  - { id: magento-catalog, package: '@mandate/magento2-catalog', version: '1.1.0' }
```

Without `preset_params` the 1.1.0 preset loads the same operations as 1.0.0. A preset of your own
keeps loading with `mandate.sdk: ^1.0.0`; if you add `params` to it, declare `^1.1.0`, which a 1.0.x
platform refuses with `preset_sdk_incompatible` (see [Presets](presets.md#parameters)). The rest of
the notes are in the [CHANGELOG](../../CHANGELOG.md).

## Upgrading to 1.0.0

The 1.0.0 notes (changes in what the loader accepts, the SDK range, and credential entry) are in the
[CHANGELOG](../../CHANGELOG.md). Read them before you upgrade from a release before 1.0.

## Roll back

There is no downgrade of the database. To go back to an earlier release, restore the backup you took
before the upgrade together with that release's images (see [Backup and restore](backup-and-restore.md)).

## Background

- [ADR 0069](../decisions/0069-change-set-hash-version.md): why a change-set records the version of
  its hash format, and how version 1 change-sets keep verifying.
