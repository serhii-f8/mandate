# @mandate/gitlab-issues

GitLab issues preset 1.0.0 (CONN-8): list the issues of a project, get one issue, create an issue,
close or reopen issues, and comment on an issue. Four operations are mappings in `preset.yaml`; one,
`issues.set_state`, is code (see [Why one code operation](#why-one-code-operation)).

The preset was written from GitLab's OpenAPI document and then run against a GitLab CE 19.6.4
sandbox: every operation has a recorded exchange, and each behaviour the preset depends on was
checked there. See [What was verified](#what-was-verified) for the list, and for the two points
that still rest on the document.

## Use

```yaml
presets:
  - { id: gitlab-issues, package: '@mandate/gitlab-issues', version: '^1.0.0' }
connections:
  - id: gitlab
    adapter: openapi
    base_url: https://gitlab.example.test          # the GitLab root, without /api/v4
    credential_ref: gitlab-token                    # entered on the credential page
    preset: gitlab-issues
    # The preset has no default test: it cannot know a project.
    test: { operation: issues.list, args: { project: 42, fields: [iid], per_page: 1 } }
```

**Base URL.** The operation paths start with `/api/v4`, as in the vendored spec, so `base_url` is
the root of the installation.

**Credential.** Auth is `api_key` with the header `PRIVATE-TOKEN`: on the credential page enter the
access token alone as the key. The recordings were made with a personal access token of scope
`api`. GitLab's document says that a project or group access token works as well and that the scope
`read_api` is enough for the two reads; neither was tried. The preset holds no credential.

The api finds the package through `MANDATE_PRESET_DIRS`; `mandate validate <dir> --preset-dir presets`
checks it from the repository.

## Operations

| Operation | Risk | Arguments | Upstream |
| --- | --- | --- | --- |
| `issues.list` | read | `project`, `fields`, `iids` (1-100 decimal strings), `state` (`opened`/`closed`/`all`; GitLab's default is `all`), `labels` (1-10 names, all of them), `search`, `page` (GitLab's default is 1), `per_page` (1-100, default 20) | `GET /api/v4/projects/{project}/issues` |
| `issues.get` | read | `project`, `iid` (integer), `fields` | `GET /api/v4/projects/{project}/issues/{iid}` |
| `issues.create` | write_opaque | `project`, `issue` (`title`, and optionally `description`, `labels` (1-20 names), `confidential`, `due_date` as `YYYY-MM-DD`) | `POST /api/v4/projects/{project}/issues`, body = `issue`, sent once |
| `issues.set_state` | write | `project`, `iids` (1-500 decimal strings), `changes.state` (`closed` or `opened`) | code `set_state`: one `PUT /api/v4/projects/{project_id}/issues/{iid}` per issue with `state_event` `close` or `reopen` |
| `issues.comment` | write_opaque | `project`, `iid` (integer), `note.body` | `POST /api/v4/projects/{project}/issues/{iid}/notes`, body = `note`, sent once |

- **`project`** is the numeric ID of the project, on every operation. A project path (`group/name`)
  is refused: the manifest compares the argument with the `project_id` GitLab returns, and a grant
  scopes on the same number.
- **`iid`** is the issue number within the project, the one GitLab shows after `#`. It is an
  integer on `issues.get` and `issues.comment`, and a list of decimal strings (`iids`) on
  `issues.list` and `issues.set_state`, because core passes target IDs as strings.
- **`fields`** is required on both reads and is an enum of `iid, id, project_id, title,
  description, state, labels, confidential, issue_type, due_date, created_at, updated_at, closed_at,
  user_notes_count, web_url`. Nothing else is returned: authors, assignees and milestones are not
  available. A text longer than 4000 characters is cut in a read result. The values are GitLab's:
  `state` is `opened` or `closed`, `description` is `null` when the issue has none, and `web_url`
  is whatever link GitLab builds (19.6.4 answers with `…/-/work_items/<iid>`). `id` is GitLab's
  installation-wide ID of the issue, not the number: the number is `iid`.
- **`labels`** names may not contain commas (the list is sent comma-joined) or control characters.
  In `issues.list`, GitLab reads the names `None` and `Any` as "no label" and "any label".
- `issues.list` returns no total: GitLab reports it only in a response header. A page shorter
  than `per_page` is the last one. The issues come newest first.

The preset declares no parameters (`preset_params`).

### Scope and a sample grant

Every operation takes `project`, so a grant can scope on it; `issues.set_state` also checks the
`project_id` of every issue it reads against the argument (`scope_args`). The preset grants
nothing. A role that may triage one project could look like this:

```yaml
roles:
  - id: triager
    grants:
      - { operation: issues.list, scope: { project: [42] } }
      - { operation: issues.get, scope: { project: [42] } }
      - { operation: issues.create, scope: { project: [42] } }
      - { operation: issues.set_state, scope: { project: [42] } }
      - { operation: issues.comment, scope: { project: [42] } }
    approval:
      required: always
      steps: [{ role: triage_lead }]
  - id: triage_lead
    grants: []
```

The scope values are numbers, like the argument: `"42"` does not match `42`.

## Tracker profile

How this preset stands against the [operation profile for tracker presets](../../docs/conventions/tracker-profile.md).
Version 1.x keeps GitLab's own names and does not conform; conforming renames operations and
arguments, which is a 2.0.

| Profile operation | Status |
| --- | --- |
| `issues.search` | differs: offered as `issues.list`; the scope is `project` (the numeric ID), not `scope`; `search` for `q`, `per_page` for `page_size`, `iids` for `ids`; no `milestone` argument; the field `iid` for `id` (the field `id` here is GitLab's installation-wide ID), `web_url` for `url`; no `milestone` or `assignees` field |
| `issues.get_many` | differs: offered as `issues.get`, which returns one issue by `iid` (an integer), and as `issues.list` with `iids`; `project` for `scope`; the field `description` for `body` |
| `issues.update_fields` | differs: offered as `issues.set_state`, for the state only; `project` for `scope`, `iids` for `ids`; `changes` has `state` and neither `title` nor `milestone` |
| `issues.set_labels` | not offered |
| `issues.comment` | differs: `project` for `scope`; `iid` (an integer) for `id`; the text is `note.body` |
| `issues.milestones` | not offered |
| `issues.close_milestone` | not offered |

`state` carries GitLab's values: `opened` and `closed` on an issue, and also `all` as the filter of
`issues.list`. `issues.create` is outside the profile.

## What cannot be rolled back

- **`issues.create`** is opaque. GitLab assigns the issue number, so there is nothing to read
  before the call and no inverse; the preset has no delete operation. The call is sent once. If its
  outcome is unknown (a timeout after sending), the issue may or may not exist: check before
  sending again, because GitLab offers no idempotency key and a second call creates a second issue.
- **`issues.comment`** is opaque. A comment that was added stays; the preset does not edit or
  delete notes.
- **`issues.set_state`** can be rolled back (`replay_previous_state`): the rollback reopens what
  was closed and closes what was reopened. It restores the state only. The state-change entries in
  the issue's history, the notifications GitLab sent and the `closed_at` time of the first close
  are not undone.

## What a caller can trigger with text

GitLab acts on some of the text it is sent. The preset refuses what it can and states the rest.

- **Quick actions are refused.** GitLab runs a line that starts with a slash (`/close`,
  `/assign`, `/label`, `/promote`, …) as a command of the token's user, in a comment and in the
  description of a new issue alike (verified against GitLab CE 19.6.4: a comment `/close` was
  answered 202 and closed the issue, and an issue created with such a line in its description
  came back closed, the line removed from the text). The input schemas of `note.body` and
  `issue.description` refuse any text in which a line starts with a slash, also after spaces or
  tabs. GitLab 19.6.4 ran only a slash in the first column of a line, so the refusal after spaces
  or tabs is stricter than that version needs; it stays, because a later version may read the
  line differently. This also refuses harmless lines such as a file path at the start of a line;
  put such text after other characters or in a list item. `issue.title` is one line without
  control characters; a title that starts with a slash is not run (verified against GitLab CE
  19.6.4).
- **Labels are created.** `issues.create` with a label name the project does not have creates a
  new project label (verified against GitLab CE 19.6.4). A role that may create issues may
  therefore add labels to the project.
- **Mentions and references notify.** `@name` in a description or a comment notifies that user or
  group, and a reference such as `#12` adds a cross-reference entry to the other issue. This is
  ordinary GitLab behaviour and is not refused; the approver sees the text before it is sent.
- A description or a comment is limited to 65,535 characters here; GitLab accepts more.

## `issues.set_state`

The write is prepared as a change-set: the platform reads the issues with `issues.list` (by
`iids`, 100 per read, every state), shows `state` before and after, leaves out issues that already
have the state (`no_change`), that do not exist in the project (`not_found`) or whose `project_id`
is not the `project` argument (`out_of_scope`), and caps a change-set at 500 issues.

### Why one code operation

GitLab reports the state as `state: opened | closed` but changes it with another field and other
words, `state_event: reopen | close`, in the JSON body of `PUT …/issues/{iid}`. A mapping cannot
express that call: a body template is one literal, one argument or one record field, so it can
neither rename `state` to `state_event` nor turn `closed` into `close`. Sending the argument
through as an opaque call would lose the before and after and the rollback. The code writer
`set_state` (`src/state.ts`, built to `dist/`) does the translation and nothing else:

- One `PUT` per record, through `ctx.http.send`, built from the record alone: the issue number,
  the carried `project_id` (`write.carry_fields`) and the state. In a rollback the records carry
  the state read before execution, so the opposite event is sent.
- A record whose `project_id` or `iid` is not a positive integer, or whose state is neither
  `opened` nor `closed`, is `failed` and nothing is sent for it.
- A 2xx is `ok`; the platform's verify read then decides. A 429, a 5xx or a transport error is
  `retriable` and stops sending for the rest of the batch. Any other answer (403, 404, …) is
  `failed` for that record only.
- A repeated record asks for the state the issue already has, so a retried batch changes nothing
  more.
- Nothing is read from GitLab's answer.

A preset with code is code you install: after installing a new version, run `config apply` and
restart `api` and `worker`.

## Vendored spec and recordings

`spec/gitlab.openapi.json` is GitLab's OpenAPI 3 document (`info.version` 19.8), reduced to the
five operations of the preset and the schemas they reference, converted from YAML to JSON. The
`servers` block, examples and external documentation entries were removed; of the security schemes
only `PRIVATE-TOKEN` was kept.

**No description text of the upstream document.** Every `description` was removed where OpenAPI 3
does not require one: on operations, parameters, schemas and schema properties. OpenAPI 3 requires
one on each response; those 17 were replaced with a short sentence written for this package. The
paths, parameter names, schema names, property names and types are the upstream ones, unchanged. The
contract test asserts that no description in the file is longer than 80 characters or names the
vendor. What this README says about behaviour (label creation, quick actions, `None` and `Any`,
token scopes) was read in the full upstream document and can no longer be looked up in the vendored
file.

**Licence.** The upstream document states the licence CC BY-SA 4.0 for itself. That is not
Apache-2.0 or more permissive: it requires attribution and that an adapted copy is shared under
the same licence. The reduced file no longer holds the document's prose, but its structure (paths,
names and types) is still taken from it, so it is treated as an adapted copy under CC BY-SA 4.0, not
under the Apache-2.0 licence of this package; its `info.license` says so. Whoever accepts this
preset decides whether the file may be vendored.

**Recordings.** `test/recordings/*.json` (reads), `test/recordings/write/*.json` (writes) and
`test/recordings/observed/*.json` were recorded from the sandbox of `deploy/sandbox/gitlab`
(GitLab CE 19.6.4, seeded with `deploy/sandbox/gitlab/seed.mjs`), not written by hand. With the
sandbox up and seeded, and `GITLAB_SANDBOX_URL` (the root of the sandbox) and
`GITLAB_SANDBOX_TOKEN` (`bash deploy/sandbox/gitlab/token.sh`) in the environment:

```bash
pnpm --filter @mandate/gitlab-issues record
```

`scripts/record.mjs` sends the requests named in `test/cases.json`, `test/write-cases.json` and
`test/observation-cases.json` the way the preset sends them, and writes one file per case: method,
path, string query values, body, and the status and body GitLab answered. The contract test
replays the reads and the writes through the adapter and checks that every recording belongs to a
case.

- **What is not GitLab's answer.** No header is written. Every `avatar_url` is replaced with
  `null`: GitLab builds it as a link to an outside avatar service from a hash of the user's email
  address. Nothing else is changed. The links GitLab returned name the sandbox's own host,
  `gitlab-sandbox`, which resolves only on the sandbox network.
- **What the recorder leaves behind.** After each write case it closes or reopens the issue to
  the state it had, deletes the comment it added and deletes the issue it created (the sandbox
  token is an administrator's; GitLab lets only an Owner or an administrator delete an issue, and
  the recorder says so when it is refused). The entries in the issues' history and their
  `updated_at` times stay, and GitLab does not give out the number of a deleted issue again, so
  the created issue has a higher number on every run.
- **`observed/`** holds requests the preset never sends, because its input schemas refuse them:
  quick actions sent straight to GitLab. They are the evidence for
  [What a caller can trigger with text](#what-a-caller-can-trigger-with-text) and are not replayed.

### What was verified

Each of these rested on the spec alone in the first version of this preset. The recording or the
observation that settles it is named.

- `PRIVATE-TOKEN` is accepted on all five endpoints, and a JSON body is accepted on the three
  writes: verified against GitLab CE 19.6.4 (every recording was made that way).
- `iids` and `labels` are accepted comma-joined in the query: verified against GitLab CE 19.6.4.
  `iids=7,9` returned issues 9 and 7 (`list-by-iids`), and `labels=bug,docs` returned only the
  issue that had both labels (`write/create`, second exchange).
- With `iids` and no `state`, GitLab returns the named issues in every state, and `per_page=100`
  is accepted: verified against GitLab CE 19.6.4 (`list-by-iids` returns the open issue 9 and the
  closed issue 7). The sandbox has ten issues, so a page of a hundred was not filled. A number the
  project does not have is left out of the answer, without an error.
- `state_event: close` on a closed issue and `reopen` on an open one are answered with 200 and
  change nothing, not even `updated_at`: verified against GitLab CE 19.6.4
  (`write/set-state-close-closed-8`, `write/set-state-reopen-open-6`). The writer's safe
  repetition holds.
- An issue the project does not have is answered 404 on the write, which the writer reports as
  `failed` for that record: verified against GitLab CE 19.6.4 (`write/set-state-missing-999`).
- `labels` is accepted as a JSON array of names on create: verified against GitLab CE 19.6.4
  (`write/create`: the new issue has both labels).
- Quick actions run in a comment and in the description of a new issue, on a line that starts
  with a slash in the first column, and not after spaces: verified against GitLab CE 19.6.4
  (`observed/`). So the refusal is complete for that version. Also tried by hand and not run: a
  slash after a tab, a form feed, a vertical tab, a no-break space or a zero-width space, after a
  lone carriage return, in a block quote, in a list item, in a code fence and in the middle of a
  line.
- The fields of `fields` are present, with these names and types, in the issue GitLab returns:
  verified against GitLab CE 19.6.4 (`get-7`).
- `state` defaults to `all` and `per_page` to 20, `page` and `search` work as the table says, and
  the label names `None` and `Any` mean "no label" and "any label": verified against GitLab CE
  19.6.4 (`list-closed-page-2`, `list-search`; the defaults and the two names by hand).

Nothing in `preset.yaml` or in the code writer had to change: GitLab behaved as assumed in every
case.

Two points still rest on GitLab's document, because the sandbox has one administrator's personal
access token: that a project or group access token is accepted, and that the scope `read_api` is
enough for the reads. A `429` and a `5xx` on the write were not provoked either; the unit tests of
the writer cover them with invented answers.
