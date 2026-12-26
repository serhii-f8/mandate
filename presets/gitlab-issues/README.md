# @mandate/gitlab-issues

GitLab issues preset 1.0.0 (CONN-8): list the issues of a project, get one issue, create an issue,
close or reopen issues, and comment on an issue. Four operations are mappings in `preset.yaml`; one,
`issues.set_state`, is code (see [Why one code operation](#why-one-code-operation)).

The preset was written from GitLab's OpenAPI document alone. No operation has run against a GitLab
installation; see [What rests on the spec alone](#what-rests-on-the-spec-alone) before you rely on a
write.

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
access token alone as the key. A personal, project or group access token works; GitLab's document
names the scope `api` for read and write access and `read_api` for reading. The preset holds no credential.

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
  available. A text longer than 4000 characters is cut in a read result.
- **`labels`** names may not contain commas (the list is sent comma-joined) or control characters.
  In `issues.list`, GitLab reads the names `None` and `Any` as "no label" and "any label".
- `issues.list` returns no total: GitLab reports it only in a response header. A page shorter
  than `per_page` is the last one.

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
  `/assign`, `/label`, `/promote`, …) as a command of the token's user. The input schemas of
  `note.body` and `issue.description` refuse any text in which a line starts with a slash, also
  after spaces or tabs. This also refuses harmless lines such as a file path at the start of a
  line; put such text after other characters or in a list item. `issue.title` is one line without
  control characters.
- **Labels are created.** `issues.create` with a label name the project does not have creates a
  new project label. A role that may create issues may therefore add labels to the project.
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

**Recordings.** There was no sandbox. `test/recordings/*.json` (reads) and
`test/recordings/write/*.json` (writes) were written by hand from the spec, one exchange per file:
method, path, string query values, body and the response. All names, hosts and texts in them are
invented. They show that the preset sends what the spec describes, not that GitLab answers that
way.

### What rests on the spec alone

Record against a test installation before you rely on these:

- `PRIVATE-TOKEN` is accepted on all five endpoints, and a JSON body is accepted on the three
  writes.
- `iids` and `labels` are accepted comma-joined in the query (`iids=7,9`), as the spec's
  `style: form, explode: false` says.
- With `iids` and no `state`, GitLab returns the named issues in every state, and at most 100 of
  them fit one page (`per_page=100`). The read before a write depends on both.
- `state_event: close` on a closed issue and `reopen` on an open one are answered with a 2xx and
  change nothing. The spec does not say; the writer's safe repetition depends on it. If GitLab
  refuses instead, a retried batch reports such a record as failed although the state is right.
- `labels` is accepted as a JSON array of names on create (the spec types it as an array; the
  upstream document describes it as comma-separated).
- GitLab runs quick actions only on lines that start with a slash, so the refusal above is
  complete. The upstream document confirms quick actions in notes; that they also run in the
  description of a new issue is assumed, which is why the description is checked the same way.
- The fields of `fields` are present, with these names and types, in the issue GitLab returns.
