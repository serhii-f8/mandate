# @mandate/gitlab-issues

GitLab issues preset 2.0.0 (CONN-8), written to the
[operation profile for tracker presets](../../docs/conventions/tracker-profile.md): search the
issues of a project, get issues by number, change their title, state or milestone, set their
labels, comment on an issue, list the project's milestones and close milestones; and, outside the
profile, create an issue. Seven operations are code (see [Why code](#why-code)); `issues.create` is
a mapping in `preset.yaml`.

2.0.0 renames the operations and arguments of 1.0.0: see [Changes in 2.0.0](#changes-in-200).

The preset was written from GitLab's OpenAPI document and run against a GitLab CE 19.6.4 sandbox:
every operation has a recorded exchange, and each behaviour the preset depends on was checked
there. See [What was verified](#what-was-verified) for the list, and for the points that still rest
on the document.

## Use

```yaml
presets:
  - { id: gitlab-issues, package: '@mandate/gitlab-issues', version: '^2.0.0' }
connections:
  - id: gitlab
    adapter: openapi
    base_url: https://gitlab.example.test          # the GitLab root, without /api/v4
    credential_ref: gitlab-token                    # entered on the credential page
    preset: gitlab-issues
    # The preset has no default test: it cannot know a project.
    test: { operation: issues.search, args: { scope: '42', fields: [id], page_size: 1 } }
```

**Base URL.** The request paths start with `/api/v4`, as in the vendored spec, so `base_url` is
the root of the installation.

**Credential.** Auth is `api_key` with the header `PRIVATE-TOKEN`: on the credential page enter the
access token alone as the key. The recordings were made with a personal access token of scope
`api`. GitLab's document says that a project or group access token works as well and that the scope
`read_api` is enough for the reads; neither was tried. The preset holds no credential.

The api finds the package through `MANDATE_PRESET_DIRS`; `mandate validate <dir> --preset-dir presets`
checks it from the repository. The preset declares paging on its reads, so it needs connector SDK
1.5.0 (`"sdk": "^1.5.0"`). A preset with code is code you install: after installing a new version,
run `config apply` and restart `api` and `worker`.

## Operations

| Operation | Risk | Arguments | Upstream |
| --- | --- | --- | --- |
| `issues.search` | read | `scope`, `fields`, `q`, `state` (`opened`/`closed`/`all`), `open`, `labels` (1-10 names, all of them), `milestone` (a title), `ids` (1-100), `page`, `page_size` (1-100, default 20) | code `search_issues`: `GET /api/v4/projects/{scope}/issues` |
| `issues.get_many` | read | `scope`, `ids` (1-100), `fields` | code `get_issues`: one `GET /api/v4/projects/{scope}/issues` with `iids` and `per_page=100` |
| `issues.update_fields` | write | `scope`, `ids` (1-500), `changes` (`title`, `state` (`opened`/`closed`), `milestone` (a title or null); at least one) | code `update_fields`: one `PUT /api/v4/projects/{scope}/issues/{id}` per issue; for a milestone title one `GET …/milestones` per batch and title |
| `issues.set_labels` | write | `scope`, `ids` (1-500), `changes` (`labels`: 0-20 names, the complete set afterwards) | code `set_labels`: `GET /api/v4/projects/{scope}/labels` once per batch (not for an empty set), then one `PUT /api/v4/projects/{scope}/issues/{id}` per issue |
| `issues.comment` | write_opaque | `scope`, `id`, `body` | code `comment`: `POST /api/v4/projects/{scope}/issues/{id}/notes` with `{ "body": … }`, sent once; for a project path one `GET /api/v4/projects/{scope}` before it |
| `issues.milestones` | read | `scope`, `fields`, `state` (`active`/`closed`), `open`, `ids` (1-100), `page`, `page_size` (1-100, default 20) | code `search_milestones`: `GET /api/v4/projects/{scope}/milestones` |
| `issues.close_milestone` | write | `scope`, `ids` (1-20), `changes` (`open`, which must be `false`) | code `close_milestones`: one `PUT /api/v4/projects/{scope}/milestones/{global_id}` per milestone with `state_event` |
| `issues.create` | write_opaque | `scope`, `issue` (`title`, and optionally `description`, `labels` (1-20 names), `confidential`, `due_date` as `YYYY-MM-DD`) | mapping: `POST /api/v4/projects/{scope}/issues`, body = `issue`, sent once |

With a project path as `scope`, each read and `issues.comment` first send `GET /api/v4/projects/{scope}` (see
**`scope`** below).

### Arguments and fields

- **`scope`** is the project and is required on every operation, because an issue number means
  nothing without its project. It is a string in one of two forms: the project's numeric ID
  (`"42"`), or its full path (`"group/project"`, with subgroups `"group/sub/project"`). In a
  request path the value is percent-encoded into one segment (`group%2Fproject`), as GitLab asks.
  A path is made of segments of letters, digits, `_`, `-` and `.`; a segment that starts with `.`
  or `-` is refused, although GitLab allows a leading `.`: name such a project by its ID. The two
  forms are two different scopes to a grant and to a change-set, also when they name the same
  project (see [Scope and a sample grant](#scope-and-a-sample-grant)).
  - With an ID, the `project_id` of every issue and milestone GitLab returns must be that ID.
  - With a path, a read asks GitLab for the project first and takes its ID from the answer for the
    same comparison. GitLab resolves a path in any letter case; the preset requires the scope to
    be the project's own `path_with_namespace`, character for character, and fails the read
    otherwise. Give the path exactly as GitLab writes it. `issues.comment` asks the same question
    first and posts nothing when the spelling differs.
  - **`issues.create` does not hold to the spelling.** It is a mapping, sends one request and
    reads nothing first, so under the scope `Group/Project` it creates the issue in
    `group/project`, where GitLab resolves the path. A grant is compared with the scope as
    written, so that call needs a grant for that spelling; a grant for `group/project` does not
    cover it.
  - A record of another project in an answer fails the read; it is not returned.
- **`id`** of an issue is its number within the project, GitLab's `iid`, the one shown after `#`.
  It is a string everywhere: in `ids`, in `id` of `issues.comment` and in every record. GitLab's
  installation-wide ID of an issue is not returned.
- **The `id` of a milestone is its `iid`**: its number within the project, the one in the
  milestone's address (`…/-/milestones/2`), as a string. It is what `issues.milestones` returns
  and takes in `ids`, and what `issues.close_milestone` takes. GitLab's API addresses a milestone
  by another number, its installation-wide ID; the preset returns it as the extra field
  `global_id` (a number) and uses it only inside `issues.close_milestone`. `issues.milestones`
  lists the project's own milestones, not those of its groups: a group's milestones are numbered
  separately and cannot be closed through the project.
- **`open`** maps to GitLab's states as follows.
  - On an issue, `open` is `true` exactly when `state` is `opened`, and `false` when it is
    `closed`. GitLab has no other issue state; an issue with another one fails the read.
  - On a milestone, `open` is `true` exactly when `state` is `active`, and `false` when it is
    `closed`.
  - As an argument, `open: true` asks GitLab for `state=opened` (milestones: `state=active`),
    `open: false` for `state=closed`; left out, both are answered.
  - `state` beside it takes GitLab's own words: `opened`, `closed` or `all` for issues, `active`
    or `closed` for milestones. A `state` and an `open` that contradict each other are refused and
    nothing is sent: `closed` with `open: true`, `opened` or `active` with `open: false`, and
    `all` with any `open`. The same thing said twice (`opened` with `open: true`) is accepted.
    The refusal is made by the code, because an input schema here has no combinator at its root;
    the call then fails with `upstream_error`.
- **`fields`** is required on the three reads. Issues: `id`, `title`, `state`, `open`, `labels`,
  `milestone`, `assignees`, `updated_at`, `url`, and outside the profile `scope`, `created_at`,
  `closed_at`, `due_date`, `confidential`; `issues.get_many` also has `body`. Milestones: `id`,
  `title`, `state`, `open`, `due_on`, and outside the profile `global_id`, `scope`. Both also have
  `project`, which the writes carry. Nothing else is returned. A text longer than 4000 characters is cut in a read result.
  - `labels` are the label names, sorted by code point (Unicode scalar value: digits, then
    capitals, then small letters; `Bug` before `bug`), whatever order GitLab answered in.
  - `milestone` is the title of the issue's milestone, or null. A GitLab issue has at most one.
  - `assignees` are usernames.
  - `url` is GitLab's `web_url` (19.6.4 answers with `…/-/work_items/<id>`).
  - `body` is GitLab's `description`; an issue without one has the empty string.
  - `due_on` is the milestone's `due_date` (`YYYY-MM-DD`) or null.
  - `scope` is the scope argument of the read, once the record's project was compared with it. It
    is the value a grant and `scope_args` compare.
  - `project` is the project as GitLab answered it: under an ID scope the record's own
    `project_id` as a decimal string, under a path scope the `path_with_namespace` of the project
    GitLab resolved the path to. A read only returns records for which it equals `scope`. The
    writes carry it into every record (`write.carry_fields`).
- **`q`** is GitLab's `search`: matched against titles and descriptions.
- **`labels`** of `issues.search`: an issue matches when it has all of them. A name may not
  contain a comma (the list is sent comma-joined) or a control character. The names `None` and
  `Any`, in any letter case, are refused: GitLab reads them as "no label" and "any label", not as
  names.
- **`milestone`** of `issues.search` is a milestone's exact title. The words `None`, `Any`,
  `Upcoming` and `Started`, in any letter case, are refused: GitLab reads them as filters of its
  own, not as titles.
- **`ids`** are sent comma-joined as `iids`, the form GitLab's document declares for the
  parameter.
- **Paging.** `issues.search` and `issues.milestones` page by `page` and `page_size`, sent as
  `page` and `per_page`; a process step or a report walks them 100 at a time, which is the most
  GitLab answers per page and the most one answer here may hold. GitLab gives a total only in a
  response header, so none is returned: an empty page ends a walk. Issues come newest first.
  `issues.get_many` declares `paging: none`: it takes at most 100 numbers, asks for a page of 100
  and so answers every issue it was asked for in one request, in the order asked. A number the
  project does not have is left out.

The preset declares no parameters (`preset_params`).

### Scope and a sample grant

Every operation takes `scope`, so a grant can scope on it. The three writes with a manifest also
declare `scope_args`, by which the platform compares the `scope` of every record it read with the
argument; that field is the argument itself, so the comparison cannot fail and is not what keeps a
write inside the project. What does is the read before each write (see [The writes](#the-writes)). The preset grants
nothing (PSET-13). A role that may triage one project could look like this:

```yaml
roles:
  - id: triager
    grants:
      - { operation: issues.search, scope: { scope: ['42'] } }
      - { operation: issues.get_many, scope: { scope: ['42'] } }
      - { operation: issues.update_fields, scope: { scope: ['42'] } }
      - { operation: issues.set_labels, scope: { scope: ['42'] } }
      - { operation: issues.comment, scope: { scope: ['42'] } }
      - { operation: issues.milestones, scope: { scope: ['42'] } }
      - { operation: issues.close_milestone, scope: { scope: ['42'] } }
      - { operation: issues.create, scope: { scope: ['42'] } }
    approval:
      required: always
      steps: [{ role: triage_lead }]
  - id: triage_lead
    grants: []
```

The scope values are strings, like the argument, and are compared as written: a grant for `'42'`
does not cover a call with the same project's path, and the other way round. Grant the form the
callers use, or both (`scope: ['42', 'group/project']`). The ID is the safer one to grant: it
stays with the project when the project is renamed or moved, while a path that was given up can
be taken by another project.

## Tracker profile

How this preset stands against the [operation profile for tracker presets](../../docs/conventions/tracker-profile.md).
The contract test proves it with the profile's suite (`trackerProfileContract`, PSET-14).

| Profile operation | Status |
| --- | --- |
| `issues.search` | conforms |
| `issues.get_many` | conforms |
| `issues.update_fields` | conforms |
| `issues.set_labels` | conforms |
| `issues.comment` | conforms |
| `issues.milestones` | conforms |
| `issues.close_milestone` | conforms |

`state` carries GitLab's values: `opened` and `closed` on an issue (and `all` as the filter of
`issues.search`), `active` and `closed` on a milestone. `scope` is required on every operation.
`issues.create` is outside the profile, and so are the fields `scope`, `project`, `created_at`,
`closed_at`, `due_date`, `confidential` and `global_id`.

## What cannot be rolled back

- **`issues.create`** is opaque. GitLab assigns the issue number, so there is nothing to read
  before the call and no inverse; the preset has no delete operation. The call is sent once. If its
  outcome is unknown (a timeout after sending), the issue may or may not exist: check before
  sending again, because GitLab offers no idempotency key and a second call creates a second issue.
- **`issues.comment`** is opaque. A comment that was added stays; the preset does not edit or
  delete notes. The call is sent once. Only GitLab's own 2xx answer counts as added. A refusal
  (a 4xx other than 408, also a 429) is reported as not added. A timeout, a transport error, a
  5xx, a redirect, or a 2xx that is not JSON (the login page of a proxy in front of GitLab is one)
  leaves the outcome unknown: nothing reads the comment back, so look at the issue before sending
  again.
- **`issues.update_fields`** can be rolled back (`replay_previous_state`): the rollback writes the
  title, state and milestone read before the change. The milestone is restored by title, not by
  ID: a rollback record holds the previous values of the changed fields only, so it cannot carry
  the milestone's ID. If the milestone was renamed or deleted in between, the title no longer
  names a milestone and that issue's rollback fails; if another milestone has taken the title, the
  issue gets that one. A title can only be written without a space at either end (GitLab strips
  it, `observed/title-outer-space-stripped`); a title GitLab holds is restored as it was read. The
  state-change entries in the issue's history, the notifications GitLab
  sent and the `closed_at` time of the first close are not undone.
- **`issues.set_labels`** can be rolled back: the rollback writes the complete label set read
  before the change. The labels are restored by name; when a label of the previous set was deleted
  in between, that issue's rollback fails rather than create the label anew. The label entries in
  the issue's history stay. Names given in another order than the reads return are refused before
  anything is sent (see [`issues.set_labels`](#issuesset_labels)), so no label write lands that
  the change-set does not show and a rollback would not undo.
- **`issues.close_milestone`** can be rolled back: a milestone that was open before is activated
  again (`state_event: activate`). A milestone that was closed already is not part of the
  change-set (no change), and a rollback record that says it was closed asks GitLab to close it,
  which leaves it closed. Closing a milestone changes nothing on its issues, so there is nothing
  else to restore; the milestone's `updated_at` stays changed.

## What a caller can trigger with text

GitLab acts on some of the text it is sent. The preset refuses what it can and states the rest.

- **Quick actions are refused.** GitLab runs a line that starts with a slash (`/close`,
  `/assign`, `/label`, `/promote`, …) as a command of the token's user, in a comment and in the
  description of a new issue alike (verified against GitLab CE 19.6.4: a comment `/close` was
  answered 202 and closed the issue, and an issue created with such a line in its description
  came back closed, the line removed from the text). The input schemas of `body` of
  `issues.comment` and of `issue.description` refuse any text in which a line starts with a slash,
  also after spaces or tabs, and the comment code checks it once more. GitLab 19.6.4 ran only a
  slash in the first column of a line, so the refusal after spaces or tabs is stricter than that
  version needs; it stays, because a later version may read the line differently. This also
  refuses harmless lines such as a file path at the start of a line; put such text after other
  characters or in a list item. A title is one line without control characters, and on
  `issues.update_fields` without a space at either end; a title that starts with a slash is not
  run, on a new issue and on `issues.update_fields` (verified against
  GitLab CE 19.6.4).
- **`issues.set_labels` creates no label; `issues.create` does.** GitLab creates, as a new project
  label, any label name it is sent that the project does not have, on an update as on a create
  (verified against GitLab CE 19.6.4, `observed/label-created-by-put`; `Bug` beside `bug` is a
  new label too). In `issues.set_labels` a name the project does not have is refused: the writer
  reads the labels the project can use and sends nothing for an issue whose set has an unknown
  name (see [`issues.set_labels`](#issuesset_labels)). `issues.create` is a mapping and sends
  the names as given, so a role that may create issues may add labels to the project.
- **Mentions and references notify.** `@name` in a description or a comment notifies that user or
  group, and a reference such as `#12` adds a cross-reference entry to the other issue. This is
  ordinary GitLab behaviour and is not refused; the approver sees the text before it is sent.
- A description or a comment is limited to 65,535 characters here; GitLab accepts more.

## The writes

Every request path is built from the arguments of the call: the project from `scope`, the issue
number from the record's `id`, which is the `ids` argument. The one exception is stated under
`issues.close_milestone`.

What binds a write to the project is the read before it. The platform reads every target through
`issues.get_many` or `issues.milestones`, under the scope of the call, before each batch and in
both directions, and those reads fail on a record of another project. Each record then carries
`project`, the project as GitLab answered it in that read (`write.carry_fields`), and a writer
sends nothing for a record whose `project` is not the `scope` of its call: the record is
`failed`. That second check holds only for records that came from such a read; it adds nothing
for a caller, who cannot set a record.

All three writers share these rules. One `PUT` per record, built from the record, so a rollback
(records carry the values read before) restores them. A 2xx is `ok`; the platform's verify read
then decides. A 429, a 5xx or a transport error is `retriable` and stops sending for the rest of
the batch. Any other answer (403, 404, …) is `failed` for that record only. A repeated record asks
for what the issue or milestone already has; GitLab answers 200 and changes nothing, not even
`updated_at`, so a retried batch changes nothing more.

### `issues.update_fields`

The write is prepared as a change-set: the platform reads the issues with `issues.get_many` (by
`ids`, 100 per read), shows `title`, `state` and `milestone` before and after, leaves out issues
that already have the values (`no_change`) or that the project does not have (`not_found`), and
caps a change-set at 500 issues.

- `state: closed` is sent as `state_event: close`, `state: opened` as `state_event: reopen`.
- `milestone` is a title. GitLab takes a milestone as `milestone_id` and ignores, with a 200, an
  ID it does not know or one of another project (verified, `observed/unknown-milestone-id-ignored`),
  so the writer looks the title up: `GET …/milestones?title=<title>&include_ancestors=true`, once
  per title and batch, among the milestones of the project and of its groups. Exactly one must
  have the title. None, or more than one, fails the record and nothing is written for it: a name
  is never guessed between two (PSET-10). GitLab 19.6.4 refuses to create a second milestone of
  one title across a project and its group, so two matches should not occur. `milestone: null`
  removes the milestone, without a lookup.

### `issues.set_labels`

Prepared like `issues.update_fields`, with `labels` before and after. `changes.labels` is the
complete set the issues have afterwards, not labels to add; an empty list removes every label.

- The writer reads `GET …/labels?include_ancestor_groups=true` (100 per page, until a short page)
  once per batch: the labels the project can use, its own and those of its groups
  (`observed/group-label-in-project-list`). Every name of a record must be among them exactly as
  written; otherwise the record is `failed` and nothing is sent for it. That holds in a rollback
  as well. A project with more than 2000 labels fails every record instead of being paged forever.
- An empty set names no label, so the list is not read for it: `labels: []`, and a rollback to
  no labels, work in a project of any size.
- **Give the names in the order the reads return them**: sorted by code point. The platform
  compares a label list position by position. `[docs, bug]` on an issue that has `bug` and `docs`
  is shown as a change, and were it written, the verify read would find `[bug, docs]`, the
  platform would report that nothing changed, and no rollback would undo the write. So going
  forward the writer refuses a record whose names are not in that order: the issue is `failed`
  and nothing is sent for it. Take the order from a read, or sort by code point (`['A', 'b']`,
  not `['b', 'A']`).

### `issues.close_milestone`

The profile closes a milestone by writing `open: false`; `changes.open` accepts no other value.
The platform reads the milestones with `issues.milestones` (by `ids`), shows `open` before and
after, and leaves out a milestone that is closed already (`no_change`) or that the project does
not have (`not_found`). At most 20 milestones per call.

- `open: false` is sent as `state_event: close`. In a rollback `open: true` is sent as
  `state_event: activate`.
- GitLab's path takes the milestone's installation-wide ID, not its number. The writer has it
  from the record: `global_id` is carried from the platform's read (`write.carry_fields`). This is
  the one request path that holds a value GitLab answered. It is a positive integer, checked
  again by the writer, placed after the project of the call; GitLab answers 404 for the ID of
  another project's milestone under this project (`observed/milestone-id-of-another-project`),
  so it cannot reach outside the scope.

### `issues.comment` and `issues.create`

Both are sent once after approval. `issues.comment` takes the issue number as the string `id` and
the text as the string `body`. With a project path as `scope` it asks for the project first, as
the reads do, and posts nothing unless the scope is the project's own path; whatever stops that
question, the answer is that no comment was added. `issues.create` asks nothing first (see
`scope` under [Arguments and fields](#arguments-and-fields)).

## Why code

The profile fixes names that are not GitLab's, and a mapping can rename neither a field nor an
argument, nor translate a value (the limit is stated in the profile document). Per operation:

- `issues.search`, `issues.get_many`: `id` is GitLab's `iid` and must be a string, `url` is
  `web_url`, `body` is `description`, `milestone` is the title inside an object, `assignees` are
  the usernames inside objects, and `open` does not exist upstream. The arguments `q`,
  `page_size`, `ids` and `open` are GitLab's `search`, `per_page`, `iids` and a `state`.
- `issues.milestones`: `id` is the `iid` as a string, `due_on` is `due_date`, `open` is derived
  from `state`.
- `issues.update_fields`: the state is read as `state` but written as `state_event` with other
  words, and the milestone is read as a title but written as an ID that must be looked up.
- `issues.set_labels`: a mapping would let GitLab create every unknown name as a new label.
- `issues.close_milestone`: `open: false` is `state_event: close`, and the path takes an ID that
  is not the profile's `id`.
- `issues.comment`: GitLab wants `{ "body": <text> }`; a mapping's body is one literal, one
  argument or one record field, so it cannot wrap the string argument `body` into an object.

The code is in `src/` and built to `dist/`. It calls GitLab only through `ctx.http.send`, reads
from an answer only the fields named above, each with its type checked, and treats every text
GitLab returns as data: a title that reads as an instruction comes back as a title (the sandbox's
issue 10 is such a title, and the contract test checks it).

## Vendored spec and recordings

`spec/gitlab.openapi.json` is GitLab's OpenAPI 3 document (`info.version` 19.8), reduced to the
eight operations the preset sends and the schemas they reference, converted from YAML to JSON. The
`servers` block, examples and external documentation entries were removed; of the security schemes
only `PRIVATE-TOKEN` was kept. Of each operation only the parameters the preset sends are kept,
and of each of the four request bodies only the properties it sends: `title`, `state_event`,
`milestone_id` and `labels` on the issue `PUT`, `state_event` on the milestone `PUT`, `body` on
the note, and `title`, `description`, `labels`, `due_date` and `confidential` on the new issue.
The response schemas are whole.
2.0.0 added, from the same document, `GET /api/v4/projects/{id}`,
`GET /api/v4/projects/{id}/milestones`, `PUT /api/v4/projects/{id}/milestones/{milestone_id}` and
`GET /api/v4/projects/{id}/labels`, and removed `GET /api/v4/projects/{id}/issues/{issue_iid}`,
which is no longer sent. For `GET /api/v4/projects/{id}` the response schema was left out: it
references most of the document, and the preset reads two of its properties, `id` and
`path_with_namespace`, which were verified against the sandbox.

The loader checks the mapping of `issues.create` against this file. The seven code operations name
no path in `preset.yaml`, so the loader does not check theirs; the contract test does instead: it
asserts that every request of every case is one of the file's operations with query parameters the
file names. One request of the recorder is not in the file: `POST /api/v4/projects/{id}/milestones`,
which prepares a case and which the preset never sends.

**No description text of the upstream document.** Every `description` was removed where OpenAPI 3
does not require one: on operations, parameters, schemas and schema properties. OpenAPI 3 requires
one on each response; those were replaced with a short sentence written for this package. The
paths, parameter names, schema names, property names and types that remain are the upstream ones,
unchanged. The
contract test asserts that no description in the file is longer than 80 characters or names the
vendor. What this README says about behaviour was read in the full upstream document or seen in
the sandbox and cannot be looked up in the vendored file.

**Licence.** The upstream document states the licence CC BY-SA 4.0 for itself. That is not
Apache-2.0 or more permissive: it requires attribution and that an adapted copy is shared under
the same licence. The reduced file no longer holds the document's prose, but its structure (paths,
names and types) is still taken from it, so it is treated as an adapted copy under CC BY-SA 4.0, not
under the Apache-2.0 licence of this package; its `info.license` says so. Whoever accepts this
preset decides whether the file may be vendored.

**Recordings.** `test/recordings/*.json` (reads), `test/recordings/write/*.json` (writes, with the
reads between them) and `test/recordings/observed/*.json` were recorded from the sandbox of
`deploy/sandbox/gitlab` (GitLab CE 19.6.4, seeded with `deploy/sandbox/gitlab/seed.mjs`), not
written by hand. With the sandbox up and seeded, and `GITLAB_SANDBOX_URL` (the root of the sandbox)
and `GITLAB_SANDBOX_TOKEN` (`bash deploy/sandbox/gitlab/token.sh`) in the environment:

```bash
pnpm --filter @mandate/gitlab-issues record
```

`scripts/record.mjs` sends the requests named in `test/cases.json`, `test/write-cases.json` and
`test/observation-cases.json` the way the preset sends them, and writes one file per case: method,
path, string query values, body, and the status and body GitLab answered. The contract test
replays the reads and the writes through the adapter, in order, and checks that every recording
belongs to a case.

- **What is not GitLab's answer.** No header is written. Every `avatar_url` is replaced with
  `null`: GitLab builds it as a link to an outside avatar service from a hash of the user's email
  address. Of the answer to `GET /api/v4/projects/{id}` only `id` and `path_with_namespace` are
  kept, the two fields the preset reads; the rest is some hundred settings of the project, among
  them clone addresses in the user@host form. Nothing else is changed. The links GitLab returned
  name the sandbox's own host, `gitlab-sandbox`, which resolves only on the sandbox network.
- **Placeholders.** One case creates a milestone, and GitLab assigns its ID and its number anew on
  every run. The case file names them `$milestone_id` and `$milestone_iid`; the recording holds
  the numbers of the run.
- **What the recorder leaves behind.** After each write case it puts back the title, state, labels
  and milestone of every issue the case addressed and the state of every milestone, deletes the
  comment, the issue, the milestone and the group label it created, and deletes a label the project did not have
  before (the sandbox token is an administrator's; GitLab lets only an Owner or an administrator
  delete an issue, and the recorder says so when it is refused). The entries in the issues'
  history and their `updated_at` times stay, and GitLab does not give out the number of a deleted
  issue or milestone again, so a created one has a higher number on every run.
- **`observed/`** holds requests the preset never sends: quick actions, a label name the project
  does not have, a milestone ID GitLab does not have, a project path in another letter case, a
  title with a space at its end, the ID of another project's milestone, and a new group label
  followed by the project's label list. They are the evidence for what this README says GitLab
  does with them and are not replayed, except the project path in another letter case, which the
  contract test answers to a read and to a comment to see both refused.

### What was verified

Each of these is settled by the recording or the observation named, against GitLab CE 19.6.4.

- `PRIVATE-TOKEN` is accepted on all eight endpoints, and a JSON body on the writes (every
  recording was made that way).
- A project path, percent-encoded into one segment, is accepted wherever the ID is: on reads
  (`search-by-path-and-ids`, `milestones-open-by-path-and-ids`), on a `PUT`
  (`write/update-state-repeat-by-path`) and on a `POST` (`write/comment-3-by-path`, after the
  question for the project; `write/create-by-path`). GitLab resolves a path in another letter
  case to the same project (`observed/project-path-in-another-case`), which is why the preset
  compares the spelling.
- `iids` and `labels` are accepted comma-joined in the query: `iids=7,999,9` returned issues 9
  and 7 (`get-many`; a number the project does not have is left out, without an error), and
  `labels=bug,docs` returned only the issue that had both labels (`write/create`, second
  exchange). With `iids` and no `state`, GitLab returns the named issues in every state.
- `per_page` is at most 100: asked for 101, GitLab answered a page size of 100 in its
  `X-Per-Page` header and no error, on issues, milestones and labels alike (by hand; a recording
  holds no header). The sandbox has ten issues, so a page of a hundred was not filled.
- `state` defaults to all states and `per_page` to 20, `page` and `search` work as the table
  says (`search-closed-page-2`, `search-q`); `milestone=<title>` returns the issues of that
  milestone (`search-milestone`), also for a milestone of the project's group (by hand); the
  words `None` and `Any` in `labels` and `milestone` are filters in any letter case (by hand).
- The fields the preset reads are present, with these names and types, in the issue and the
  milestone GitLab returns (`get-many`, `milestones-all`).
- `state_event: close` on a closed issue and `reopen` on an open one are answered with 200 and
  change nothing (`write/update-state-repeat-by-path`). An issue the project does not have is
  answered 404 (`write/update-missing-999`).
- `title`, `state_event` and `milestone_id` are taken in one `PUT`, and `milestone_id: null`
  removes the milestone (`write/update-title-milestone-3`). The milestone list's `title` filter is
  exact (`write/update-milestone-unknown`; `title=1` did not match `1.0`, by hand).
- `labels` as a JSON array replaces the set, and an empty array clears it (`write/set-labels-3`).
- The label list of a project holds the labels of its group beside its own, with
  `is_project_label: false` (`observed/group-label-in-project-list`, asked with
  `include_ancestor_groups=true` as the preset asks). By hand: the list was the same without the
  parameter and with `include_ancestor_groups=false`, and GitLab put the group's label on an
  issue of the project without adding a label to the list.
- A title sent with a space at its end, or at its start, or with a tab there, is stored without
  it, answered 200 (`observed/title-outer-space-stripped`; the other two by hand). Two spaces
  inside a title and a no-break space at its end are kept (by hand).
- A milestone's number and its ID differ (`write/close-milestone-number-is-not-id`: the first
  milestone of a second project has number 1 and another ID); `iids` selects by number and the
  `PUT` path takes the ID. `state_event: close` on a closed milestone is answered 200 and changes
  nothing, and `activate` reopens it (`write/close-milestone-2`). A `PUT` with the ID of another
  project's milestone is answered 404 and leaves that milestone as it was
  (`observed/milestone-id-of-another-project`); so is a `PUT` with the number in place of the ID
  (by hand).
- Quick actions run in a comment and in the description of a new issue, on a line that starts
  with a slash in the first column, and not after spaces (`observed/`). Also tried by hand and not
  run: a slash after a tab, a form feed, a vertical tab, a no-break space or a zero-width space,
  after a lone carriage return, in a block quote, in a list item, in a code fence and in the
  middle of a line.

Still resting on GitLab's document, because the sandbox has one administrator's personal access
token: that a project or group access token is accepted, and that the scope `read_api` is enough
for the reads. Not provoked either: a `429`, a `5xx`, a redirect and a 2xx that is not JSON (the
unit tests cover them with invented answers), a label list longer than one page, two milestones
of one title, and label names outside ASCII (GitLab's own order of such names was not looked at;
the preset sorts every list itself).

## Changes in 2.0.0

2.0.0 conforms to the tracker profile; a configuration written for 1.0.0 must be changed as
follows.

Operations:

- `issues.list` is now `issues.search`.
- `issues.get` is now `issues.get_many`: it takes `ids`, a list of strings, and returns a list.
  `issues.get` on a number the project does not have was an error (GitLab's 404);
  `issues.get_many` leaves that number out of the list and returns the others.
- `issues.set_state` is now `issues.update_fields`, which also changes `title` and `milestone`.
- New: `issues.set_labels`, `issues.milestones`, `issues.close_milestone`.
- `issues.comment` and `issues.create` keep their names.

Arguments:

- `project` (a number) is now `scope` (a string: `"42"`, or the project path) on every operation.
  A grant's `scope: { project: [42] }` becomes `scope: { scope: ['42'] }`.
- `iids` is now `ids` (`issues.search`, `issues.update_fields`).
- `iid` (an integer) of `issues.get` is now `ids` (a list of strings) of `issues.get_many`.
- `iid` (an integer) of `issues.comment` is now `id` (a string).
- `note.body` of `issues.comment` is now `body`.
- `search` is now `q`.
- `per_page` is now `page_size`.
- New on `issues.search`: `open`, `milestone`.
- `labels` of `issues.search` no longer accepts the names `None` and `Any`.

Fields of a record:

- `iid` (a number) is now `id` (a string).
- `id` (GitLab's installation-wide ID) is no longer returned.
- `project_id` (a number) is now `scope` (the scope argument, a string).
- `web_url` is now `url`.
- `description` is now `body`, on `issues.get_many` only, and is the empty string instead of null
  when the issue has none.
- `labels` are now sorted by code point.
- New: `open`, `milestone`, `assignees`, `project`.
- No longer returned: `issue_type`, `user_notes_count`.

Other:

- `"sdk"` is now `^1.5.0`.
- `issues.comment` with a project path sends `GET /api/v4/projects/{scope}` before the `POST`.
- `issues.get_many` reads through the issue list; `GET /api/v4/projects/{id}/issues/{issue_iid}`
  is no longer sent.
