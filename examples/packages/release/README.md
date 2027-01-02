# @mandate-examples/release

An extension package without code: two processes and one report for closing a release that lives
in two trackers. It holds no operations of its own. It calls them through two slots, and an
installation binds each to a connection whose preset follows the
[tracker profile](../../../docs/conventions/tracker-profile.md).

| File | What it carries |
| --- | --- |
| `processes.yaml` | `release.check`: reads both trackers and completes only when the release could be closed now; writes nothing |
| `processes.yaml` | `release.close`: closes the milestone in the code tracker, then the version in the planning tracker, each as its own change-set |
| `reports.yaml` | `release.status`: the open and closed issues of the milestone and items of the version, and the milestone and version themselves |

| Slot | Stands for | Operations it calls | Checked against |
| --- | --- | --- | --- |
| `code` | the code tracker | `issues.milestones`, `issues.search`, `issues.close_milestone` | `@mandate/gitea-issues` 2.0.0, `@mandate/gitlab-issues` 2.0.0, `@mandate/github-issues` 1.0.0 |
| `plan` | the planning tracker | `issues.milestones`, `issues.search`, `issues.close_milestone` | `@mandate/openproject-work-packages` 2.0.0, `@mandate/jira-issues` 1.0.0 |

Only operations, arguments and fields of the profile are used. The literals are `open: true` on
the reads and `changes: { open: false }` on the writes: "open" and "close" are the requirement's
own words. No label, state name, project or person is named.

**Server version.** `mandate.sdk` is `^1.5.0`, but the guards use `in` with `of` and the schedule
is a `triggers` entry of `presets`: both need a server of version 1.6.0 or later. From 1.7.0 on the
guards of a write are asked again before it is sent, and a skipped or refused firing is told; on
1.6.0 neither happens. The GitHub and Jira presets page by cursor and need a server of version 1.8.0.

**What was verified.** The bound check passes for the three bindings below, and the configuration
below loads with `mandate validate` once the hash is filled in, also with the changes for
[GitHub and Jira](#with-github-and-jira). `scripts/acceptance/release.sh` runs the package against a
Gitea and an OpenProject sandbox. **With GitHub and Jira nothing was run:** both presets are not
verified against the live system, and the bound check calls neither.

```bash
npx mandate-kit check . --with code=<gitea-issues dir> --with plan=<openproject-work-packages dir>
npx mandate-kit check . --with code=<gitlab-issues dir> --with plan=<openproject-work-packages dir>
npx mandate-kit check . --with code=<github-issues dir> --with plan=<jira-issues dir>
```

## Install it

Put the directory where the server reads presets from (`MANDATE_PRESET_DIRS`) and name it in the
configuration. Placeholders to fill in: the `integrity` hash, the two `base_url` values, the
webhook host, and the release's own values (scopes, titles, IDs).

```yaml
version: 1
presets:
  - { id: gitea-issues, package: '@mandate/gitea-issues', version: '^2.0.0' }
  - { id: openproject-work-packages, package: '@mandate/openproject-work-packages', version: '^2.0.0' }
  - id: release
    package: '@mandate-examples/release'
    version: '^1.0.0'
    integrity: sha256-…          # printed by: mandate preset inspect @mandate-examples/release
    bind: { code: gitea, plan: openproject }
    triggers:
      - id: nightly-release-check
        process: release.check
        schedule: { cron: '0 2 * * *', timezone: Europe/Berlin }
        as: release-bot
        input:                   # the release that is checked; change it for the next release
          code_scope: acme/website
          code_milestone: '1.0'
          code_milestone_id: '1'
          plan_scope: '3'
          plan_version: '1.0'
          plan_version_id: '5'
connections:
  - { id: gitea, adapter: openapi, base_url: 'https://gitea.example.test/api/v1', credential_ref: gitea-token, preset: gitea-issues }
  - { id: openproject, adapter: openapi, base_url: 'https://openproject.example.test', credential_ref: openproject-token, preset: openproject-work-packages, operation_prefix: op }
notifications:
  - { id: release-channel, kind: webhook, url_credential_ref: release-webhook, allowed_hosts: [chat.example.test] }
service_accounts:
  - { client_id: release-bot, role: release_nightly }
roles:
  - id: release_manager          # people who look at the release and close it
    grants:
      - { operation: issues.search, scope: { scope: [acme/website] } }
      - { operation: issues.milestones, scope: { scope: [acme/website] } }
      - { operation: issues.close_milestone, scope: { scope: [acme/website] } }
      - { operation: op.search, scope: { scope: ['3'] } }
      - { operation: op.milestones, scope: { scope: ['3'] } }
      - { operation: op.close_milestone, scope: { scope: ['3'] } }
    approval: { required: always, steps: [{ role: release_approver }] }
    processes: [release.check, release.close]
    reports: [release.status]
    notify: { results: [release-channel] }
  - id: release_approver         # approves each of the two change-sets
    grants: []
    notify: { approval_requests: [release-channel] }
  - id: release_nightly          # the schedule's account: reads only
    grants:
      - { operation: issues.search, scope: { scope: [acme/website] } }
      - { operation: issues.milestones, scope: { scope: [acme/website] } }
      - { operation: op.search, scope: { scope: ['3'] } }
      - { operation: op.milestones, scope: { scope: ['3'] } }
    processes: [release.check]
    notify: { results: [release-channel] }
role_mapping:
  - { group: release-managers, roles: [release_manager] }
  - { group: release-approvers, roles: [release_approver] }
```

Two tracker presets in one configuration cannot both keep the prefix `issues`, so the planning
connection has `operation_prefix: op` and its grants name `op.search`, `op.milestones` and
`op.close_milestone`. For GitLab as the code tracker, replace the first preset and the connection
(`'@mandate/gitlab-issues'`, `base_url` the GitLab root) and write the scope in GitLab's form
(`'42'`); the same snippet then loads.

The package grants nothing and names no role, account or approval rule: those above are the
installation's.

### With GitHub and Jira

Replace the two tracker presets, the two connections and the binding in the configuration above:

```yaml
presets:
  - { id: github-issues, package: '@mandate/github-issues', version: '^1.0.0' }
  - { id: jira-issues, package: '@mandate/jira-issues', version: '^1.0.0' }
    # and in the entry `release`: bind: { code: github, plan: jira }
connections:
  - { id: github, adapter: openapi, base_url: 'https://github-api.example.test', credential_ref: github-token, preset: github-issues }
  - { id: jira, adapter: openapi, base_url: 'https://jira.example.test', credential_ref: jira-token, preset: jira-issues, operation_prefix: op }
```

`code_scope` stays `owner/repo`, and `code_milestone_id` is the number in the milestone's address.
`plan_scope` is the Jira project key (`WEB`), also in the grants of the `op.` operations, and
`plan_version_id` is the version's ID (`'10100'`), which the report shows. Closing the version
releases it. What differs from the other trackers is in
[What this package cannot do](#what-this-package-cannot-do).

### What is approved, and what runs without approval

- The reads of both processes and the report run without approval, as the starter or viewer.
- `release.close` prepares two change-sets with `submit: auto`: closing the milestone, then
  closing the version. Each is approved on its own, under the approval rule of the starter's
  role, and shows `open` of the milestone or version before and after. Nothing is written before
  its approval.
- **That an approval is asked for is the role's rule, not the package's.** Under a role without
  `approval.required: always`, each change-set stays prepared for the starter to confirm.

### Being told every night

The trigger starts `release.check` each night as `release-bot`; the `notify.results` channel of
its role gets one message per run, with a link to the run's page:

| Message | Meaning |
| --- | --- |
| `…: completed` | The release could be closed: both are open, neither has an open issue or item |
| `…: stopped (requirement_failed) at step could_close` | Not yet: an issue or an item is still open |
| `…: stopped (requirement_failed) at step code_open` | The milestone ID names no open milestone of the repository (wrong ID, or closed already), or the title is not its title |
| `…: stopped (requirement_failed) at step plan_open` | The same for the version in the planning tracker |
| `…: stopped (<other code>) at step …` | The check could not be made; see the stops below |

The message never carries the requirement's code or a number; the run's page does.

A firing that became no run is told to the same channel, once a day per reason, as
`Scheduled start of "…" (nightly-release-check) did not happen: …` with the reason:
`previous_run_running` (the previous night's
run is still running), `policy_denied` (the role no longer grants an operation of the process) or
`invalid_input` (the trigger's input no longer fits). **No message is sent** when the role no
longer lists the process (audit log only, `trigger.refused`) or when the firing was missed while the
system was down. A night without a message means the check did not run, not that the release is
fine.

## The processes

Both take the same six inputs, all required:

| Input | What it is |
| --- | --- |
| `code_scope` | The repository or project in the code tracker (Gitea and GitHub `owner/repo`, GitLab project ID or path) |
| `code_milestone` | The milestone's title, as issues name it |
| `code_milestone_id` | The same milestone's ID, as the tracker closes it (GitHub and GitLab: its number within the repository or project) |
| `plan_scope` | The project in the planning tracker (OpenProject: the numeric ID of the project that defines the version; Jira: the project key) |
| `plan_version` | The version's title |
| `plan_version_id` | The same version's ID |

The report's last two tables show the ID for a title. Issues are found by title and a milestone
is closed by ID, and a title that matches nothing counts no open issue; so each process reads the
milestone by its ID, requires exactly one open record, and requires the title given to be that
record's title, before it counts anything. `release.close` does the same again on both sides
between its two writes, reading the milestone, which is closed by then, whatever its state.

### `release.check`

Five reads, no write. Steps: `code_milestone`, `code_open`, `plan_version`, `plan_open`,
`could_close`. A run that completes means every guard held. **Nothing is ever written**, so
"already written" is "nothing" for every stop.

| Stop | At step | What it means | What to do |
| --- | --- | --- | --- |
| `code_milestone_not_open` | `code_open` | No open milestone of `code_scope` has the ID given | Check the ID; a closed milestone needs no check |
| `code_title_is_not_the_milestone` | `code_open` | The title given is not the title of the milestone the ID names | Give the title and the ID of one milestone |
| `plan_version_not_open` | `plan_open` | No open (or locked) version of `plan_scope` has the ID given | Check the ID |
| `plan_title_is_not_the_version` | `plan_open` | The title given is not the title of that version | Give the title and the ID of one version |
| `open_issues` | `could_close` | An issue of the milestone is still open | Close or move the issues |
| `open_items` | `could_close` | An item of the version is still open (evaluated after `open_issues`: one failing code does not say the other holds) | Close or move the items |
| `invalid_arguments` | any | An input is not valid for the bound operation: a Gitea or GitHub scope that is not `owner/repo`, a Jira scope that is not a project key, an ID that is no decimal string, a title with a comma (Gitea), one of the titles `None`, `Any`, `Upcoming`, `Started` (GitLab) | Correct the input |
| `policy_denied` | any | The starter's role does not grant the operation for that scope | Correct the grant or the scope |
| `read_failed` | any | The tracker did not answer, or refused the read: Gitea and GitHub when two milestones share the title | Look at the run's page; rename the milestone if its title is the cause |
| `read_truncated` | `code_open`, `plan_open` | More than 5000 open issues or items | Not a release that can be closed |
| `operation_missing` | any | The preset no longer offers the operation | Fix the configuration |
| `expired`, cancelled | any | No progress for the expiry period, or someone cancelled the run | Start again |

The first six rows are codes of this package: the run's stop code is then `requirement_failed`
and the step carries the code.

### `release.close`

Ten steps: the four reads of the check, `close_code` (write), then `code_milestone_again`,
`code_open_again`, `plan_version_again`, `plan_open_again`, and `close_plan` (write). The approval of the first
write may take days, so what the second depends on is read again after it.

| Stop | At step | What it means | Already written | What to do |
| --- | --- | --- | --- | --- |
| `code_milestone_not_open`, `code_title_is_not_the_milestone` | `code_open`; `close_code` | As in the check; at `close_code`, the milestone was closed, removed or renamed since the first read, usually while the write waited for its approval | Nothing | As in the check; start again with the new title |
| `plan_version_not_open`, `plan_title_is_not_the_version` | `plan_open`; `close_code` | The same for the version | Nothing | The same |
| `open_issues`, `open_items` | `close_code` | An issue or an item is open: before the change-set was prepared, or when it was approved and about to be sent | Nothing | Close or move them, start again |
| `step_not_completed` | `close_code` | The first change-set was rejected, cancelled, expired or failed | Nothing, unless the change-set's page shows a failed execution | Start again when the reason is gone |
| `code_milestone_renamed` | `code_open_again`, `close_plan` | The milestone's title changed, or the milestone was removed: while the first close was sent, or while the second waited for its approval | **The milestone is closed** (or gone) | See "Half-closed" |
| `plan_version_not_open_anymore` | `plan_open_again`, `close_plan` | The version was closed or removed: while the first close was sent, or while the second waited for its approval | **The milestone is closed** | Nothing more to close if the version is closed; otherwise see "Half-closed" |
| `plan_version_renamed` | `plan_open_again`, `close_plan` | The version's title changed, at the same two moments | **The milestone is closed** | See "Half-closed" |
| `issues_opened_meanwhile` | `close_plan` | An open issue is on the (now closed) milestone, before the second change-set was prepared or when it was about to be sent | **The milestone is closed** | See "Half-closed" |
| `items_opened_meanwhile` | `close_plan` | An item of the version was opened or added meanwhile, seen at the same two moments | **The milestone is closed** | See "Half-closed" |
| `step_not_completed` | `close_plan` | The second change-set was rejected, cancelled, expired or failed, or the first was rolled back | **The milestone is closed** (unless rolled back) | See "Half-closed" |
| `preparation_failed` | `close_code`, `close_plan` | The change-set could not be prepared. Not tried: whether this, or `step_not_completed`, is what a version defined by another project ends with (it is outside `plan_scope` and left out of the change-set) | At `close_plan`: **the milestone is closed** | Give the scope that defines the version; see "Half-closed" |
| `unconfirmed_write` | `close_code`, `close_plan` | Only when a schedule starts this process and no approval can be asked for: the role asks for none, or the approval cannot be routed | Nothing by this step: its change-set stays prepared and can no longer be started; at `close_plan` **the milestone is closed** | Give the role an approval rule |
| `invalid_arguments`, `policy_denied`, `read_failed`, `read_truncated`, `operation_missing`, `expired`, cancelled | any | As in the check | Nothing before `close_code` completed; **the milestone is closed** after | As in the check; after `close_code`, see "Half-closed" |

A change-set that has not been started when its run is cancelled or stopped is not executed, also
when somebody approves it later (`process_ended`). The starter cancels it, or it expires. A close
already being sent when the run is cancelled is not held back.

**Half-closed.** After `close_code` completed and before `close_plan` did, the milestone is
closed and the version is open. Starting `release.close` again does not finish it: it stops with
`code_milestone_not_open`. Either roll the `close_code` change-set back (the milestone is open
again) and start the process again once the reason is gone, or close the version with the
planning connection's `close_milestone` tool, which is approved like any change-set but has none
of this package's guards.

**When the guards are asked.** Each write requires both that the titles are still those of the IDs
given and that nothing is open. All of it is read when the write is prepared and again after its
approval, immediately before it is sent. A milestone or version renamed or closed while the write
waits for its approval, or an issue or item opened meanwhile, stops it: the change-set ends `failed`
with `requirement_failed`, although it was approved, and it closes nothing.

**What the guards do not cover.** A change made in the moment between the second look and the write
is not seen. The approver sees `open` of the milestone, not its issues.

**Calls per minute.** Asking again makes the four reads of a write once more as the starter, and the
starter's `calls_per_minute` counts them. A role whose limit is below four cannot close a release.

## The report `release.status`

Inputs: `code_scope`, `code_milestone`, `plan_scope`, `plan_version` (titles; no IDs).

| Block | Source | Counts or shows |
| --- | --- | --- |
| Code tracker: open / closed issues of the milestone | `code_issues`: one `issues.search` of the `code` slot by scope and milestone title, open and closed together | The records with `open` true, and those with `open` false: both numbers from the same read |
| Planning tracker: open / closed items of the version | `plan_items`: the same on the `plan` slot | The same |
| The open issues / the open items | the same two sources | `id`, `title`, `updated_at` of the open ones, at most 500 rows |
| Milestones / versions with the title given | `code_milestones`, `plan_versions`: `issues.milestones` of the scope | `id`, `title`, `open`, `due_on` of those whose title is exactly the input |

- **A title that names nothing shows zeros.** Read the last two tables first: an empty one means
  the title is no milestone or version of that scope, and the zeros above it say nothing. Two
  rows mean two share the title: on OpenProject the item counts are then the sum over those
  versions; on Gitea and GitHub the report is not shown at all (the read fails, `read_failed`).
- `max_records` is 2000 for the issue sources and 500 for the milestone sources. A source that
  holds more keeps the first and the report is marked incomplete ("first 2000 records only"):
  the numbers are then lower bounds, and a milestone table may miss its row.
- The report states no verdict. The release could be closed when both milestone tables show one
  row with `open` true and both open counts are 0; `release.check` is what decides.
- It is computed when opened and stores nothing: no trend, and no sign of a `release.close` run
  in progress (that is on the Processes page).

## Rollback

Each write is its own change-set and is rolled back on its own, last to first: `close_plan`,
then `close_code`.

- `close_code`: the milestone is open again (Gitea and GitHub `state: open`, GitLab `activate`). What the
  tracker recorded when it was closed (times, notifications) stays.
- `close_plan`: on Jira the version is unreleased again. On OpenProject it gets the status `open`. A version that was `locked` before is
  reopened as `open`, not locked again; lock it by hand.
- Closing changes no issue or item, so there is nothing else to restore.

## What this package cannot do

- **Say why, in the nightly message.** The message carries `requirement_failed` and the step,
  not the requirement's code and no count. Workaround: the guards stand on three different steps
  so the step tells the three cases apart (table above); open issues and open items share one.
- **Stand a guard on the read it counts.** A requirement is evaluated before its step runs, so a
  process that only reads needs a step after its last counted read. Workaround: the step
  `could_close` of `release.check` reads the milestone once more and nothing uses its answer.
- **Find a milestone's ID from its title.** Workaround: both are inputs, tied by a requirement;
  the report shows the ID. A person can still give a wrong pair, which stops the run.
- **Follow the next release.** A trigger's input is fixed in the configuration. After the
  release is closed the nightly run stops at `code_open` every night until the trigger's input is
  changed or the trigger removed. No workaround.
- **Be heard from every night.** A missed firing, and a refused one whose role no longer lists the
  process, send nothing (see above).
- **Demand the approval.** A package names no approval rule. Whether "someone must approve each"
  holds is the role's `approval`; nor can the package ask for two different approvers.
- **Close both or neither.** Two trackers are two change-sets. The half-closed state exists, and
  the process cannot resume from it (see "Half-closed"). No workaround in the format: there is
  no branching, so a run cannot skip a milestone that is closed already.
- **Look and write in one step.** What changes between the last look and the write is not seen; see
  "What the guards do not cover".
- **Count everything a reader might expect:**
  - Gitea: pull requests on the milestone are not issues and are not counted.
  - GitLab: only the project's own milestones can be named; a group milestone's ID finds nothing
    (`code_milestone_not_open`). Issues of other projects on a group milestone are not counted.
  - OpenProject: a scope is the project itself. Items of subprojects, and of other projects that
    share the version, are not counted. A version defined by another project is listed for the
    project, so its ID passes the guards, but it cannot be closed under this scope:
    `release.check` completes without counting the defining project's items, and
    `release.close` closes the milestone and then cannot close the version. Give the project
    that defines the version as `plan_scope`. No requirement can tell the two apart: a
    milestone record carries no scope.
  - OpenProject: when the project can use several versions of one title, the items of all of
    them are counted. That errs towards stopping.
  - OpenProject: an item with several target versions counts as an item of each. A locked
    version counts as open and is closed like an open one.
  - Gitea: a repository with more than 50 milestones whose title contains the text may hide a
    second milestone of the same title from the preset's own check.
  - GitHub: pull requests on the milestone are not issues and are not counted.
  - GitHub: **an open issue can be missed, not only seen twice, when the list moves during a count.**
    GitHub counts pages from the top of the list. An issue that leaves the filter while the pages are
    read (closed, or moved off the milestone) moves the later ones forward, and one of them may be
    skipped, so a guard can pass although it is open. One created meanwhile can make another be
    counted twice. No workaround in the package.
  - Jira: **an item reopened or added to the version moments before a count can be missing from it.**
    Counts come from Jira's search, whose index follows a change after seconds, sometimes minutes, so a
    guard can pass although an item is open by then. No workaround in the package.
  - Jira: an issue with several fix versions counts as an item of each. An archived version that was
    not released counts as open.
- **State a verdict in the report**, or compare the two trackers issue by issue: a block shows
  one source, and there is no block that combines two.
