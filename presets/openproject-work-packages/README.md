# @mandate/openproject-work-packages

OpenProject work packages preset 2.0.0 (CONN-8), which conforms to the
[operation profile for tracker presets](../../docs/conventions/tracker-profile.md): search work
packages, get work packages by ID, list versions, change the title, status and version of work
packages, close versions, and comment on a work package. A work package is the profile's issue, a
version is its milestone, and a project is its scope. OpenProject has no labels, so
`issues.set_labels` is not offered.

2.0.0 is not compatible with 1.0.0: see [Changes from 1.0.0](#changes-from-100).

All six operations are code (see [Why every operation is code](#why-every-operation-is-code)).

The preset was written from OpenProject's OpenAPI document and run against an OpenProject 17.9.12
sandbox: every operation has a recorded exchange, and the built code module was also run against
the sandbox directly. See [What was verified](#what-was-verified) for the list, for the three places
where OpenProject 17.9.12 does not do what the document says, and for what still rests on the
document.

## Use

```yaml
presets:
  - { id: openproject-work-packages, package: '@mandate/openproject-work-packages', version: '^2.0.0' }
connections:
  - id: openproject
    adapter: openapi
    base_url: https://openproject.example.test     # the OpenProject root, without /api/v3
    credential_ref: openproject-token               # entered on the credential page
    preset: openproject-work-packages
    operation_prefix: op                            # optional: op.search, op.get_many, …
```

**Base URL.** The code sends paths that start with `/api/v3`, as in the vendored spec, so
`base_url` is the root of the installation (with its path prefix, if it has one).

**Credential.** Auth is `bearer`: on the credential page enter an API token of an OpenProject user
(the user's account page creates one). The preset can do what that user can do: use a user whose
role in the projects allows viewing and editing work packages and adding comments. The recordings
were made with an administrator's token. The preset holds no credential.

**Connection test.** The preset's own test is `issues.search` for one work package of any project
(`{ fields: [id], page_size: 1 }`), which works on every installation the token can read.

The api finds the package through `MANDATE_PRESET_DIRS`; `mandate validate <dir> --preset-dir presets`
checks it from the repository.

## Operations

| Operation | Risk | Arguments | Upstream |
| --- | --- | --- | --- |
| `issues.search` | read | `fields`; optional `scope`, `q`, `state` (a status name), `open` (a boolean), `milestone` (a version name), `page` (default 1), `page_size` (1-100, default 20) | code `search_issues`: `GET /api/v3/work_packages` with filters, after `GET /api/v3/statuses` when `state` is given or the field `open` is asked for, and a version list when `milestone` is given |
| `issues.get_many` | read | `ids` (1-50 decimal strings), `fields`; optional `scope` | code `get_issues`: one `GET /api/v3/work_packages/{id}` per ID |
| `issues.milestones` | read | `fields`; optional `scope`, `state` (`open`, `locked`, `closed`), `open` (a boolean), `ids` (1-100 decimal strings) | code `search_milestones`: `GET /api/v3/projects/{scope}/versions`, or `GET /api/v3/versions` without a scope |
| `issues.update_fields` | write | `scope`, `ids` (1-500 decimal strings), `changes` (`title`, `state`, `milestone`; at least one) | code `update_fields`: per work package `GET /api/v3/work_packages/{id}`, then `PATCH /api/v3/work_packages/{id}` |
| `issues.close_milestone` | write | `scope`, `ids` (1-20 version IDs as decimal strings), `changes` (`open`, which must be `false`) | code `close_milestones`: per version `GET /api/v3/versions/{id}`, then `PATCH /api/v3/versions/{id}` |
| `issues.comment` | write_opaque | `id` (a decimal string), `body`; optional `scope` | code `comment`: `POST /api/v3/work_packages/{id}/activities`, sent once; with a `scope`, after `GET /api/v3/work_packages/{id}` |

- **`scope`** is the numeric ID of a project as a decimal string (`"3"`), on every operation. The
  project's identifier (`acme-website`) is refused: a work package names its project by ID only,
  and the scope is compared with that. Without a `scope`, a read covers every project the token
  can see and a comment goes to any work package the token can comment on. `issues.update_fields`
  and `issues.close_milestone` require it. A scope matches the project itself, not its
  subprojects. The scope of a version is the project that defines it.
- **`id`** is the work package ID, the number OpenProject shows after `#`. It is unique in the
  installation, not only in the project. It is a decimal string everywhere: in `ids`, in `id` and
  in every returned record (`"44"`), so the `id` values of a search can be passed as `ids` as they
  are. The `id` of a version is a decimal string in the same way.
- **`fields`** is required on the three reads. Work packages: `id`, `title` (the subject), `state`
  (the name of the status), `open`, `milestone` (the name of the version), `milestones`,
  `assignees`, `updated_at`, `scope` (the project ID as a decimal string), and on
  `issues.get_many` also `body` (the description as written, Markdown; empty when there is none).
  Versions: `id`, `title` (the name), `state`, `open`, `due_on` (the end date as `YYYY-MM-DD`, or
  null) and `scope` (the ID of the project that defines the version, as a decimal string, or null
  when OpenProject does not show that project). Nothing else is returned.
- **`open`** is a boolean, an argument of `issues.search` and `issues.milestones` (true: the open
  ones, false: the closed ones, left out: both) and a field of every work package and version.
  How it maps to OpenProject is under [How `open` maps](#how-open-maps).
- **`state`** carries OpenProject's own values. For a work package it is the exact, case-sensitive
  name of a status of the installation. An administrator can add, rename and remove statuses; a new
  OpenProject 17.9 has `New`, `In specification`, `Specified`, `Confirmed`, `To be scheduled`,
  `Scheduled`, `In progress`, `Developed`, `In testing`, `Tested`, `Test failed`, `Closed`,
  `On hold` and `Rejected`. For a version it is `open`, `locked` or `closed`.
- **`milestone`** is the exact name of a version, the `title` that `issues.milestones` returns, or
  null when the work package has none. OpenProject 17.9 lets a work package have several target
  versions. Then `milestone` is the list of their names, as `milestones` is (`["1.0", "1.1"]`): a
  value that is neither a name nor null, so such a work package never reads as one without a
  version. It is found by a search for any of the names, and `issues.update_fields` does not change
  its `milestone` (see [`issues.update_fields`](#issuesupdate_fields)). `milestones` always lists
  the names: none, one or several.
- **`assignees`** holds the name of the assignee, a user or a group: OpenProject has at most one.
- `issues.search` returns the work packages newest first (by descending ID) and the total. Without
  `state` and `open` it returns every status, closed ones included. A `state` or a `milestone` that no status
  or version has returns an empty list, not an error. Without a `scope`, `milestone` matches the
  versions of that name in every project.
- **`q` is matched by OpenProject's own `search` filter, not by this preset.** That filter covers
  the subject and also text the operation does not return: the description (which only
  `issues.get_many` returns) and the comments (which no operation returns). On the sandbox a search
  for a phrase that is only in a comment returned the work package (recorded), and so did a phrase
  that is only in a description (tried by hand). So hits and `total` can reveal that such text
  contains a phrase, to a role that was never granted the text itself: a caller can test phrases
  one by one. What else the filter covers (attachments, with OpenProject's full-text extension)
  depends on the installation. Grant `issues.search` with that in mind; the preset cannot narrow
  the filter to the subject.
- `issues.get_many` leaves out an ID that does not exist, that the token cannot see, or whose work
  package belongs to another project than `scope`.
- `issues.milestones` with a `scope` returns the versions the project can use, which includes
  versions other projects share with it; such a version has the other project's ID as its `scope`.
  With `ids` it returns those versions only, in the order
  asked; an ID that is not in the list is left out.
- **Paging.** `issues.search` declares `paging` by `page` and `page_size` with a page of 100, which
  is the most one answer holds, so a process step or a report can read all its pages. A page past
  the end of the list is answered empty (recorded), which is where such a walk ends.
  `issues.get_many` and `issues.milestones` declare `paging: none`: each answers the whole list.
  OpenProject does not page its lists of versions (it ignores `pageSize` and `offset` there,
  recorded), and one answer of `issues.milestones` holds at most 500 versions, the platform's
  limit; a list longer than that is cut and marked as cut.

The preset declares no parameters (`preset_params`).

### How `open` maps

| | `open: true` | `open: false` |
| --- | --- | --- |
| Work package | its status is not a closed one (`isClosed` of the status is false) | its status is a closed one (`isClosed` is true) |
| Version | its `state` is `open` or `locked` | its `state` is `closed` |

- **Work packages.** Which statuses are closed ones is the installation's setting, not a list in
  this preset: an administrator marks a status as closed. A new OpenProject 17.9 has two, `Closed`
  and `Rejected`; the other twelve are open. As an argument, `open` is OpenProject's own status
  filter (operator `o` for open, `c` for closed). Together with `state` it keeps the statuses of
  that name that are open or closed as asked, so `state: Closed` with `open: true` returns nothing.
  As a field, `issues.get_many` takes it from the status that a work package read on its own
  embeds, at no further request. A list of work packages embeds no status, so `issues.search`
  reads `GET /api/v3/statuses` once per call when `open` is among the `fields` asked for (not per
  work package, and not at all when the field is not asked for). A work package in the answer that
  is not open as the argument asked, or whose status the list does not have, fails the search.
- **Versions.** A version's `state` is `open`, `locked` or `closed`. A locked version takes no new
  work packages and is not finished, so it is not closed: `open` is true for it, `open: true`
  returns the open and the locked versions, and `open: false` returns the closed ones only. Use
  `state: locked` to tell the two apart. OpenProject has no filter by status on its version lists
  (it refuses one with a 400), so the preset filters the list it read. A version in a state other
  than these three fails the read instead of being called open.
- **Closing.** `issues.close_milestone` writes `open: false` as the status `closed`, for an open
  and for a locked version alike. A rollback writes `open: true` as the status `open`. So when a
  locked version is closed, a rollback reopens it as `open`, not as `locked`: the change-set holds
  `open`, which is true for both, and not the state
  (see [What cannot be rolled back](#what-cannot-be-rolled-back)).
- `state` stays beside `open` with OpenProject's own values, in the arguments and in the records.
  On `issues.milestones` the two narrow together: `state: locked` with `open: true` returns the
  locked versions, and with `open: false` nothing.

### Scope and a sample grant

Every operation takes `scope`, so a grant can scope on it; a call without the argument is then
denied. The code enforces the scope where OpenProject's path does not: `issues.search` filters on
the project and fails if the answer holds a work package of another one, `issues.get_many` leaves
such a work package out, `issues.comment` reads the work package and sends nothing when it belongs
to another project. `issues.update_fields` is held to the scope twice: at preparation and before
each batch the platform compares the project of every work package it reads with the argument
(`scope_args`), and the code writer reads each work package once more just before its `PATCH` and
writes nothing when it is in another project by then (it was moved in between).
`issues.close_milestone` is held to the scope the same way, on the project that defines the
version: the platform compares the `scope` of every version it reads with the argument, and the
code writer reads each version once more before its `PATCH` and writes nothing when another
project defines it. A version that another project defines and shares with the project is outside
that scope: `issues.milestones` lists it for the project, and `issues.close_milestone` under the
project's scope leaves it out (the platform compares the scopes and excludes it). It is closed
under the scope of the project that defines it. **A version whose defining project OpenProject
does not show has `scope: null`.** OpenProject leaves that link out for a user who may not see the
project, which a token of a user who is not an administrator can meet with a shared version. The
version is still listed, null equals no `scope` argument, so the platform excludes it and the
writer sends nothing for it; it cannot be closed with that token. The preset grants nothing. A role that may triage one project could look like this:

```yaml
roles:
  - id: triager
    grants:
      - { operation: issues.search, scope: { scope: ['42'] } }
      - { operation: issues.get_many, scope: { scope: ['42'] } }
      - { operation: issues.milestones, scope: { scope: ['42'] } }
      - { operation: issues.update_fields, scope: { scope: ['42'] } }
      - { operation: issues.close_milestone, scope: { scope: ['42'] } }
      - { operation: issues.comment, scope: { scope: ['42'] } }
    approval:
      required: always
      steps: [{ role: triage_lead }]
  - id: triage_lead
    grants: []
```

The scope values are strings, like the argument: `42` does not match `"42"`.

## Tracker profile

How this preset stands against the [operation profile for tracker presets](../../docs/conventions/tracker-profile.md).

| Profile operation | Status |
| --- | --- |
| `issues.search` | conforms, without: `labels`, `ids`, `url` |
| `issues.get_many` | conforms, without: `labels`, `url` |
| `issues.update_fields` | conforms |
| `issues.set_labels` | not offered |
| `issues.comment` | conforms |
| `issues.milestones` | conforms, without: `page`, `page_size` |
| `issues.close_milestone` | conforms |

- The contract test calls the profile's suite (`trackerProfileContract`, PSET-14) over the loaded
  operations and over one record of each read as the preset returned it for a recording.
- `issues.milestones` takes no `page` and no `page_size`: OpenProject answers the list of versions
  whole, and the operation declares `paging: none`.
- What the two reads are without: OpenProject has no labels, so there is no `labels` argument and
  no `labels` field. Its API gives no link to the work package's page that the code could return
  (the code does not know the connection's base URL), so there is no `url` field. `issues.search`
  takes no `ids`; `issues.get_many` reads work packages by ID. A call that names one of these is
  refused by the input schema.
- `scope` is required on `issues.update_fields` and `issues.close_milestone`, the writes with a
  manifest, and optional elsewhere.
- `state` and `milestone` are names, in the arguments and in the fields: `issues.search` with
  `milestone: "1.0"` finds what `issues.update_fields` with `changes.milestone: "1.0"` wrote, and
  `"1.0"` is a `title` of `issues.milestones`. The one value outside that: the field `milestone`
  of a work package with several target versions is the list of their names, because OpenProject
  then has no single milestone to name.
- Beyond the profile, a work package has the fields `milestones` and `scope`, and a version has
  the field `scope`.

## Changes from 1.0.0

2.0.0 brings the preset to the extended profile (ADR 0087). A configuration, a process or a report
written for 1.0.0 has to be looked at for the first point:

- **`id` is a string in every record** of `issues.search`, `issues.get_many` and
  `issues.milestones` (`"44"`, where 1.0.0 returned the number `44`), and so in the before and
  after of a change-set. A report or a check that compares an `id` with a number no longer
  matches. `ids` and the `id` of `issues.comment` were strings already.
- **New: `open`**, an optional argument of `issues.search` and `issues.milestones` and a field of
  every work package and version ([How `open` maps](#how-open-maps)).
- **New: `ids`** on `issues.milestones`.
- **New: declared paging** on the three reads, so they can feed a process step or a report. The
  package now needs SDK 1.5.0 (`mandate.sdk` is `^1.5.0`).
- **`issues.milestones` holds up to 500 versions** in one answer; 1.0.0 cut the list at 100.
- A version has the new field `scope`, the ID of the project that defines it, or null when
  OpenProject does not show that project.
- **Stricter reads.** A version in a state other than `open`, `locked` and `closed` fails
  `issues.milestones`. `issues.get_many` fails when the status a work package embeds is missing
  or has no `isClosed`; it is also the read before of `issues.update_fields`, so that write is not
  prepared then. Every status of `GET /api/v3/statuses` must carry `isClosed`: a search by `state`
  or with the field `open`, and a status change of `issues.update_fields`, fail otherwise. 1.0.0
  read none of these values and returned such records.
- **New: `issues.close_milestone`**, a write that closes versions
  ([`issues.close_milestone`](#issuesclose_milestone)), and with it the field `scope` of a version.
  A role needs a grant for it; no operation was removed or renamed.

## What cannot be rolled back

- **`issues.comment`** is opaque. A comment that was added stays: the preset does not edit or
  delete comments, and OpenProject 17.9.12 has no call that deletes one. The call is sent once. If
  its outcome is unknown (a timeout after sending, or an answer that is not JSON, as a proxy's
  page would be; 1.0.0 reported the latter as added), the comment may or may not exist: look at the
  work package before sending again, because a second call adds a second comment.
- **`issues.update_fields`** can be rolled back (`replay_previous_state`): the rollback writes the
  title, the status and the version that were read before the change. It restores those three
  values only. The entries in the work package's activity, the notifications OpenProject sent and
  the time of the last update are not undone. OpenProject may refuse the way back: a role's
  workflow can allow `New` to `Closed` and not `Closed` to `New`, and a version that was closed or
  locked in the meantime cannot be assigned again. Such a record fails in the rollback and keeps
  the new value.
- **The version is restored by name, not by ID.** The change-set holds the name the work package's
  version had, and the rollback looks that name up in the versions the project can use at that
  moment. Two limits follow:
  - If the project then sees two versions of that name (its own and one another project shares
    with it), the name does not say which one the work package had: the record fails in the
    rollback, nothing is written and the work package keeps the new version.
  - If the version was renamed after the change, its old name is no longer in the list and the
    record fails the same way. If, after the rename, another version was given the old name, the
    rollback assigns that other version: the work package then shows the name the diff showed and
    is not the version it had. The code cannot detect this.

  The platform has no place to keep the version's ID for the rollback: a record of a rollback
  holds the fields of `changes` as they were read before (the names) and the fields of
  `write.carry_fields`, which are read again at the time of the rollback, when the work package
  already has the new version.
- **`issues.close_milestone`** can be rolled back (`replay_previous_state`): the rollback sets a
  version that the change closed to the status `open`. A version that was closed before the call
  has no change, is not part of the change-set and stays closed. What a rollback does not undo:
  the time of the version's last update, and anything OpenProject or a person did because the
  version was closed.
- **A version that was `locked` is not locked again.** `open` is true for a locked version, so
  closing it shows true to false, and the rollback restores `open: true` by writing the status
  `open`. The lock is not restored: a rollback record holds the previous values of the changed
  fields only, which is `open`, and cannot carry the previous status. Lock such a version again by
  hand; `state` of `issues.milestones` shows which versions are locked before they are closed.
- A version that someone locked or reopened after the change is open already, and the rollback
  leaves it as it is. A version whose defining project changed after the change is not rolled back.
- **A work package that was moved to another project** after the change is not rolled back: it is
  outside the scope of the call, and the record ends `gone` or fails.
- A title is restored as it was read, also one the input schema would not let a caller write
  (OpenProject stores a subject with a tab or a line break). Nothing is lost there.

## What a caller can trigger with text

OpenProject runs no commands in the text it is sent: there is nothing like a quick action that
changes a work package from a comment or a title. What text can do:

- **Mentions notify.** A comment that mentions a user or a group notifies them, by the mention
  markup of OpenProject's editor (a `mention` element with the user's ID) and by the text forms
  `user#<id>`, `user:"<login>"` and `group#<id>`. A role that may comment may therefore send a
  notification to any user it can name. The preset does not refuse this; the approver sees the text
  before it is sent.
- **References link.** `#<id>` in a comment is shown as a link to that work package. Nothing is
  written to the other work package.
- **Notifications.** Every change and every comment notifies the watchers, the author and the
  assignee of the work package, as OpenProject is configured to. The preset does not switch that
  off.
- A title a caller writes is one line of at most 255 characters without control characters. (A
  rollback writes the previous title back as it was read, whatever it holds.) A comment is limited
  to 65,535 characters here.

What mentions and references do was not provoked on the sandbox: it is OpenProject's documented
behaviour, and the sandbox has one user.

## `issues.update_fields`

The write is prepared as a change-set: the platform reads the work packages with
`issues.get_many` (50 per read), shows `title`, `state` and `milestone` before and after, leaves
out work packages that already have the values (`no_change`), and those that do not exist, that the
token cannot see or whose project is not the `scope` argument (all `not_found`: the read is given
the scope and leaves a work package of another project out, so the platform never sees one and
`out_of_scope` does not occur), and caps a change-set at 500 work packages.

After approval the code writer `update_fields` (`src/update.ts`) handles each record on its own:

- A record carries the ID, the project the platform read (`scope`, through `write.carry_fields`)
  and the values to write. The writer reads the work package, for its current lock version, its
  project and the number of its target versions. OpenProject refuses a `PATCH` without the current
  lock version (409).
- **The scope is checked again here.** The `PATCH` path names no project, and a work package can
  be moved between the platform's read and this one. The record fails and nothing more is sent
  for it (no list, no `PATCH`) unless the `scope` argument of the call, the record's `scope` and
  the project of the work package just read are the same.
- It resolves the status name in `GET /api/v3/statuses` and the version name in
  `GET /api/v3/projects/{scope}/versions`, each read once per batch. The project in that path is
  the `scope` argument of the call, not what OpenProject answered. A name that the list does not
  have exactly once fails the record and nothing is written: `closed` is not `Closed`, and two
  versions called `1.0` (the project's own and a shared one) are not one version.
- It sends one `PATCH` with exactly what the record holds: `subject` for the title, the status as
  `_links.status`, the version as `_links.targetVersions` with one link, or an empty list for null.
  In a rollback the records carry the values read before execution, so the same code restores them
  (with the limits under [What cannot be rolled back](#what-cannot-be-rolled-back)).
- **Several target versions.** The reads return the list of the names as `milestone`, so the
  change-set shows it: `["1.0", "1.1"]` before and the new value after, for `changes.milestone`
  a name and for `changes.milestone: null` alike. Neither is `no_change`, and the item is not
  excluded at preparation: it is part of the change-set that is approved. At execution its record
  fails and nothing is written (the item ends `failed` with `upstream_failed`): writing one
  version over several would drop the others, and the rollback could not bring them back. The
  title and the status of such a work package can be changed; a call that changes them together
  with `milestone` fails for that work package as a whole.
- A 2xx is `ok`; the platform's verify read then decides. A 429, a 5xx, a transport error or a 409
  (someone changed the work package between the read and the `PATCH`) is `retriable` and stops
  sending for the rest of the batch; the retry reads the work package again. Any other answer
  (403, 404, 422, …) is `failed` for that record only.
- A repeated record asks for the values the work package already has, so a retried batch changes
  nothing more.

## `issues.close_milestone`

The write is prepared as a change-set: the platform reads the versions with `issues.milestones`
(by `ids`, under the `scope`) and shows `open` before and after. What it leaves out is the
platform's decision, made from what that read answers, and the preset's tests do not run it: by
the platform's rules a version that is closed already has no change (the read answers
`open: false`, which is what `changes` asks for), one the project's list does not have is not
found, and one that another project defines, or whose `scope` is null, is out of scope. A
change-set holds at most 20 versions. `changes` is always
`{ open: false }`; the input schema refuses `true`.

After approval the code writer `close_milestones` (`src/close.ts`) handles each record on its own:

- A record carries the ID, the project that defines the version (`scope`, through
  `write.carry_fields`) and `open`. The writer reads the version with `GET /api/v3/versions/{id}`.
- **The scope is checked again here.** The record fails and no `PATCH` is sent unless the `scope`
  argument of the call, the record's `scope` and the defining project of the version just read
  are the same.
- A version that already is as the record says (closed going forward; open or locked in a
  rollback) is `ok` without a `PATCH`, so a retried batch writes nothing twice. A version has no
  lock version.
- Otherwise it sends one `PATCH` with `{ "status": "closed" }`, or `{ "status": "open" }` in a
  rollback. Going forward a record that asks for anything but a close fails unsent, and so does a
  rollback record that asks for anything but a reopening.
- A 2xx is `ok`. A 429, a 5xx or a transport error is `retriable` and stops sending for the rest
  of the batch. Any other answer (403, 404, 422, …) is `failed` for that record only.
- After the last batch the platform reads the versions once more and confirms that each is closed
  (`verify_after`, check `not_closed`).

Work packages keep a closed version as their target version; OpenProject only stops new
assignments to it. Closing a version does not change, close or move its work packages.

## Why every operation is code

A mapping in `preset.yaml` sends arguments as they are and returns top-level keys of the answer
under their own names: it can rename neither an argument nor a field, and its body is one literal,
one argument or one record field. OpenProject's API fits none of that, and the profile fixes the
names:

- **The three reads.** OpenProject answers HAL+JSON. A list is in `_embedded.elements`; the title
  is `subject`; the state is the title of the link `_links.status`; the milestone is in the list
  `_links.targetVersions`; the project is the last segment of `_links.project.href`; a version's
  title is `name` and its due date `endDate`. `issues.search` also has to build OpenProject's
  `filters` parameter, a JSON text, and to turn a status or version name into the ID the filter
  takes. The profile's `id` is a string where OpenProject's is a number, and `open` is the
  opposite of a status's `isClosed` or a comparison of a version's `status`: a mapping translates
  no value. `issues.get_many` cannot use the `id` filter either: one unknown ID fails the whole list
  with a 400, where the manifest needs the known ones.
- **`issues.update_fields`.** The `PATCH` needs the lock version of the work package, which only a
  read just before it gives, and takes the status and the version as links that are looked up by
  name.
- **`issues.close_milestone`.** The profile writes the field `open`, and OpenProject takes a
  `status`: `open: false` has to become `{ "status": "closed" }`, which a mapping cannot do. The
  path names no project, so the scope can only be enforced by reading the version first.
- **`issues.comment`.** The body is `{ "comment": { "raw": <text> } }`. A mapping cannot wrap the
  profile's `body` argument into that object. The path names no project, so a `scope` can only be
  enforced by reading the work package first.

The code module (`src/`, built to `dist/`) is self-contained and sends every request through
`ctx.http.send`. It reads from OpenProject only what it returns or needs: IDs, names, titles of
links, the lock version, and the links of statuses and versions, which it sends back only when they
are plain and end in the resource's own path. Every request path is built from the arguments of
the call: the project from `scope`, a work package from the ID the caller named (the writer gets it
back in the record, as the number the read answered for that ID, and takes a whole number only).
A project, a link or any other text of an answer is never put into a path.

A preset with code is code you install: after installing a new version, run `config apply` and
restart `api` and `worker`.

## Vendored spec and recordings

`spec/openproject.openapi.json` is OpenProject's OpenAPI document ("OpenProject API V3 (Stable)",
`openapi: 3.2.0`), reduced to the nine operations the code calls, on seven paths. Of each operation
it keeps the path, the method, the `operationId`, the path parameters, the query parameters the
code sends (`offset`, `pageSize`, `filters` and `sortBy`, on the list of work packages only), and
the response codes. The three
request bodies are reduced to the properties the code sends. The two operations on
`/api/v3/versions/{id}` were added for 2.0.0 from the API description the sandbox itself serves
(`/api/v3/spec.json`, the same document as OpenProject 17.9.12 publishes it, `openapi: 3.1.2`
there), reduced in the same way. The `servers` block, the examples, the
response schemas, the tags and every link to the vendor's documentation were removed. The security
scheme is the document's (`BasicAuth`); it declares no bearer scheme, although its text describes
the API token as a bearer token, which is what the preset uses.

**No description text of the upstream document.** The document's descriptions are someone else's
text and none of it is in the file. OpenAPI requires a description on each response; those were
replaced with a short sentence written for this package, and so was `info.description`. The paths,
operation IDs, parameter names, property names and types are the upstream ones. The contract test
asserts that no description in the file is longer than 120 characters or names the vendor. What
this README says about behaviour was read in the full document or seen on the sandbox, and cannot
be looked up in the vendored file.

**Licence.** The document states no licence: it has no `info.license`, and the page it is published
on names none. OpenProject itself is published under the GNU GPL version 3; whether that is meant to
cover the API document is not said. That is not a statement of Apache-2.0 or anything more
permissive. The reduced file holds no prose of the document, but its structure (paths, names and
types) is taken from it. Whoever accepts this preset decides whether the file may be vendored.

**Recordings.** `test/recordings/*.json` (reads), `test/recordings/write/*.json` (writes) and
`test/recordings/observed/*.json` were recorded from the sandbox of `deploy/sandbox/openproject`
(OpenProject 17.9.12, seeded with `deploy/sandbox/openproject/seed.mjs`), not written by hand. With
the sandbox up and seeded, and `OPENPROJECT_SANDBOX_URL` (the root of the sandbox) and
`OPENPROJECT_SANDBOX_TOKEN` (`bash deploy/sandbox/openproject/token.sh`) in the environment:

```bash
pnpm --filter @mandate/openproject-work-packages record
pnpm --filter @mandate/openproject-work-packages record -- <case> [<case> ...]
```

The second form records the named cases only and leaves every other recording as it is. That is
how the recordings of 2.0.0 were added: the six read cases, the four write cases and the two
observations that are new (`search-website-open`, `search-website-not-open`,
`search-website-open-field`, `search-closed-name-open`, `get-many-from-search`,
`milestones-website-ids`, `write/close-milestone-6`, `write/close-milestone-closed-before-6`,
`write/close-milestone-locked-5`, `write/close-milestone-other-project-1`,
`observed/lists-ignore-page-size`, `observed/version-states`) were recorded for it, and the
recordings of 1.0.0 were kept, because the requests of their cases did not change. The two sets
show two states of the sandbox: when 1.0.0 was recorded the seed left the work packages without a
version, and since then it assigns `1.0` and `1.1`. So work package 44 has no version in
`get-many-website` and version `1.0` in `get-many-from-search`.

**Use the named form until the 1.0.0 cases are recorded again.** A plain full run records every
case against today's seed, and the expectations of the cases that show a version would no longer
hold: `milestone: null` in `search-website-closed` and `get-many-website`; in
`write/update-milestone-41-42` the two work packages found for `1.0` and the rollback to no
version; the work package without a version after `observed/patch-deprecated-version-link`; and
the unit tests that take a work package without a version from those recordings. Recording them
again means changing those expectations with them.

`scripts/record.mjs` sends the requests named in `test/cases.json`, `test/write-cases.json` and
`test/observation-cases.json` the way the preset sends them, and writes one file per case: method,
path, string query values, body, and the status and body OpenProject answered. A lock version is
written in a case as `"$lockVersion"`; the recorder sends the number OpenProject answered to the
read before, as the writer does. The contract test replays the reads and the writes through the
adapter, in order, and checks that every recording belongs to a case.

- **What is not OpenProject's answer.** No header is written. Every `email` and every `avatar` is
  replaced with `null`: a work package read on its own embeds its author, with the mailbox and a
  link to an outside avatar service. Nothing else is changed. The links in the answers are paths
  without a host.
- **What the recorder leaves behind.** After each write case it sets the subject, the status and
  the target versions of every work package the case patched to what it read before the case, and
  the status of every version the case patched. A comment stays: each run adds one comment to work package 40 and says so. The entries in the work
  packages' activity, their update times and their lock versions stay as well. Running the seed
  again resets subjects and statuses, not comments.
- **A first step that is not the preset's.** `write/close-milestone-closed-before-6` and
  `write/close-milestone-locked-5` begin with a `PATCH` that closes or locks the version, as a
  person would have done before the call. The contract test replays what follows it. The recorder
  set both versions back to `open` afterwards.
- **`observed/`** holds requests the preset does not send, kept as evidence of six things the
  code is built around: a `PATCH` without a lock version (409), the `id` filter with one unknown ID
  (400), the single `version` link (accepted and ignored), a `PATCH` that sets two target
  versions (accepted), the lists of versions and statuses asked for the second page of one element
  (answered whole), and a project whose versions were set to `locked` and `closed`. They are not
  replayed as writes; the work package read after the two target versions and the list of versions
  read after the two status changes are replayed through `issues.get_many` and
  `issues.milestones`.

### What was verified

Against OpenProject 17.9.12, by the recordings named, and by running the built code module against
the sandbox:

- The API token is accepted as a bearer token on all nine endpoints, and the answers
  (`application/hal+json`) are read as JSON by the platform's client (every recording; the contract
  test answers with that media type).
- The `filters` used: `project =` returns the work packages of that project (`search-website-page-2`:
  10 of 10), `status *` returns closed ones too, `status =` takes status IDs (`search-website-closed`),
  `search **` matches the subject (`search-hostile-title`) and the text of a comment
  (`write/search-comment-text`: the phrase of the comment of `write/comment-40` returns work
  package 40, whose subject and description do not hold it), `version =` takes version IDs and
  finds work packages by target version (`write/update-milestone-41-42`). `offset` is the page number,
  `pageSize` the page size, and the answer carries `total`. A page past the end is answered 200
  with no elements and the same `total` (`search-website-past-end`: page 5 of pages of 3, of 10).
- `status o` returns the work packages whose status is not a closed one and `status c` the others
  (`search-website-open`: 8 of the project's 10, all `New`; `search-website-not-open`: the 2 that
  are `Closed`). Two status filters in one request are not combined (tried by hand: of a status ID
  and `o` together, only the one that comes last is applied), so the preset sends one.
- `GET /api/v3/statuses` gives `isClosed` for every status (`Closed` and `Rejected` of the 14), a
  work package read on its own embeds its status with `isClosed` (`get-many-website`), and an
  element of the list of work packages embeds nothing (`search-website-open-field`).
- The lists of versions and of statuses are not paged: asked for `pageSize=1&offset=2`,
  `GET /api/v3/versions` answered all 6 versions, `GET /api/v3/projects/3/versions` both and
  `GET /api/v3/statuses` all 14, each with `count` equal to `total`
  (`observed/lists-ignore-page-size`). A filter by status on the list of versions is refused with
  a 400 (tried by hand).
- A version can be `locked` or `closed`, and the list of the project shows it so
  (`observed/version-states`); the contract test reads `open` and the `open` filter over that
  answer.
- `PATCH /api/v3/versions/{id}` with `{ "status": "closed" }` closes an open version and a locked
  one, and with `{ "status": "open" }` reopens it; the project's list read afterwards shows it
  (`write/close-milestone-6`, `write/close-milestone-locked-5`). A version read on its own links
  the project that defines it (`write/close-milestone-other-project-1`: version 1 of the demo
  project, read and not written under scope 3). Tried by hand as well: a `PATCH` that asks for
  the status a version has is answered 200 and leaves its update time as it was, a version has no
  lock version, an unknown status is refused with a 422, and an unknown ID is a 404.
- A work package that does not exist is a 404 on its own read (`get-many-website`), and one unknown
  ID fails the `id` filter for the whole list with a 400 (`observed/id-filter-unknown-id`).
- A `PATCH` needs the current lock version (`observed/patch-without-lock-version`: 409). `subject`,
  `_links.status` and `_links.targetVersions` are written as sent, and an empty `targetVersions`
  removes the version (`write/update-title-state-40`, `write/update-milestone-41-42`).
- A `PATCH` that asks for the status the work package already has is answered 200 and changes
  nothing, not even the update time or the lock version (`write/update-state-repeat-43`). The
  writer's safe repetition holds.
- A comment is stored as sent and answered 201 (`write/comment-40`). It cannot be emptied or
  deleted afterwards (tried by hand: 400 and 404).
- A subject that reads as an instruction comes back as text and nothing follows from it
  (`search-hostile-title`).
- A work package can have two target versions (`observed/two-target-versions`); the reads then
  return both names as `milestone` and in `milestones`, and the writer refuses to change its
  `milestone` (contract test over that recording).
- A subject may hold a tab and a line break, and a `PATCH` stores them as sent
  (`write/update-title-control-characters-46`, the request a rollback of such a title sends). A
  bell character was stored as well (tried by hand).
- A work package of another project than the scope is read and not written
  (`write/update-other-project-48`: one `GET`, nothing after it).

Where OpenProject 17.9.12 does not do what the document says:

- **The `version` link.** The document describes a single `version` link on a work package,
  deprecated in favour of `targetVersions`. 17.9.12 does not return it and ignores it in a `PATCH`
  (`observed/patch-deprecated-version-link`: 200, and no version is set). The preset reads and
  writes `targetVersions` only. An older OpenProject that has only `version` is not supported: the
  reads fail on it instead of reporting no milestone. When 1.0.0 was recorded the seed of the
  sandbox set versions through that link, so the work packages in those recordings have no
  version, and the recordings of 1.0.0 that show one set it themselves.
- **The `id` filter**, as above: the document does not say that an unknown ID fails the request.
- **Labels.** The document lists a `labels` link on a work package. 17.9.12 returns none.

What still rests on the document, or on OpenProject's general documentation:

- That a token of a user who is not an administrator is enough, with which permissions, and what
  OpenProject answers when one is missing (the sandbox has an administrator's token only).
- That the `project =` filter leaves out the work packages of subprojects, and that
  `GET /api/v3/projects/{id}/versions` includes versions shared by other projects (the sandbox has
  neither). If the filter did return a subproject's work package, a scoped search would fail, not
  return it.
- That the lists of statuses and versions are not paged on another version of OpenProject than
  17.9.12. The code checks that a list holds as many elements as its `total` and fails otherwise.
- An installation that caps the page size below 100: the search returns the shorter page as it is
  (unit test only; the sandbox answered a page of 1000 when asked).
- A version whose defining project is not shown: read in OpenProject's source, where the link is
  left out for a user who may not see the project. The sandbox has an administrator's token only,
  so `scope: null` is covered by unit tests.
- A status other than `Closed` that is a closed one in use (`Rejected` is one; no seeded work
  package has it), and a version in a state other than the three.
- An assignee: no seeded work package has one. The mapping to `assignees` is covered by a unit
  test over an edited recording.
- A version that another project shares with the project, and one whose defining project changes
  between preparation and the write: the sandbox shares no version. The contract test uses a
  version of another project, and the unit tests of the closer cover the rest. What OpenProject
  answers to closing a version when the token lacks the permission was not provoked either.
- A work package that is moved to another project between preparation and the write, two versions
  of one name in a project, and a renamed version were not provoked (the sandbox has no shared
  version, and the seed is left as it is); the unit tests of the writer cover them with edited
  recordings.
- A `429`, a `5xx`, a 409 between the read and the `PATCH`, and a refused status change (a
  workflow, a closed version) were not provoked; the unit tests of the writer cover the status
  codes with invented answers.
- What mentions and references in a comment do (see
  [What a caller can trigger with text](#what-a-caller-can-trigger-with-text)).
- An installation below a path prefix (`/openproject/api/v3/…`): the code accepts links with a
  prefix, by unit test only.
