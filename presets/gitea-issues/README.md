# @mandate/gitea-issues

Gitea issues preset 2.0.0 (CONN-8, PRC-5, OPS-5, OPS-6), written to the
[operation profile for tracker presets](../../docs/conventions/tracker-profile.md): a process or a
report written against `issues.search`, `issues.set_labels` and the other profile operations runs
on Gitea unchanged. 2.0.0 renames arguments and fields of 1.x; [Changes in 2.0.0](#changes-in-200)
lists each old name with its new one. The preset needs SDK 1.5.0.

## Use

```yaml
presets:
  - { id: gitea-issues, package: '@mandate/gitea-issues', version: '^2.0.0' }
connections:
  - id: gitea
    adapter: openapi
    base_url: https://gitea.example.test/api/v1    # the Gitea root plus /api/v1
    credential_ref: gitea-token                     # entered on the credential page
    preset: gitea-issues
    # The preset has no default test: it cannot know a repository. Code reads need `fields`.
    test: { operation: issues.search, args: { scope: acme/website, fields: [id], page_size: 1 } }
```

**Credential.** Auth is `bearer`: on the credential page paste the bare access token (40 hex
characters), not `token <t>`; the adapter sends `Authorization: Bearer <t>`, which Gitea accepts.
Scope `write:issue` is enough for every operation, on public and private repositories.

The api finds the package through `MANDATE_PRESET_DIRS`; `mandate validate <dir> --preset-dir presets`
checks it from the repository.

**Parameters.** The preset declares none. In particular there is no default for `scope`: every
call names its repository.

## Operations

| Operation | Risk | Arguments | Upstream |
| --- | --- | --- | --- |
| `issues.search` | read | `scope`, `fields`, `open`, `state` (`open`/`closed`/`all`), `labels` (≤10 names, all of them), `milestone` (a title), `q`, `page` (default 1), `page_size` (1-50, default 30) | code `search_issues`: `GET /repos/{owner}/{repo}/issues?type=issues`; with `milestone`, one `GET /repos/{owner}/{repo}/milestones?name=` before the first page |
| `issues.get_many` | read | `scope`, `ids` (1-50 decimal strings), `fields` | code `get_issues`: one `GET /repos/{owner}/{repo}/issues/{index}` per ID |
| `issues.update_fields` | write | `scope`, `ids` (1-500), `changes` (`title`, `state`) | code `update_fields`: `PATCH /repos/{owner}/{repo}/issues/{index}` per issue |
| `issues.set_labels` | write | `scope`, `ids` (1-500), `changes.labels` (0-20 names, the complete set afterwards) | code `set_labels`: the label list, then `PUT /repos/{owner}/{repo}/issues/{index}/labels` with IDs |
| `issues.comment` | write_opaque | `scope`, `id` (a decimal string), `body` | code `comment`: `POST /repos/{owner}/{repo}/issues/{index}/comments`, sent once |
| `issues.milestones` | read | `scope`, `fields`, `open`, `state` (`open`/`closed`/`all`), `ids` (1-50 decimal strings), `page` (default 1), `page_size` (1-50, default 50) | code `list_milestones`: `GET /repos/{owner}/{repo}/milestones`, or one `GET /repos/{owner}/{repo}/milestones/{id}` per ID |
| `issues.close_milestone` | write | `scope`, `ids` (1-20 decimal strings), `changes.open` (only `false`) | code `close_milestones`: `GET`, then `PATCH /repos/{owner}/{repo}/milestones/{id}` with `state` |

`scope` is `owner/repo` and is required on every operation: every path of Gitea's API names the
repository.

**Fields of an issue** (`fields` of the two issue reads): `id`, `title`, `state`, `open`, `labels`,
`milestone`, `assignees`, `updated_at`, `url`, `scope`, and `body` on `issues.get_many` only.

- `id` is the issue number as a decimal string (`"12"`). The `id` values of a read go into `ids`
  of `issues.get_many` and of the writes as they are.
- `state` is Gitea's own value, `open` or `closed`. `open` is the boolean beside it.
- `labels` are label **names**, sorted by code point. `assignees` are login names.
- `milestone` is the milestone's title, or null. A Gitea issue has at most one milestone.
- `url` is the issue's page as Gitea gives it (`html_url`).
- `scope` is `owner/repo` of the issue's own repository, as Gitea names it.

Pull requests are never returned; an unknown number or a pull request in `ids` is left out (core
reports it `not_found`).

**Fields of a milestone:** `id` (the milestone ID as a decimal string), `title`, `state` (`open` or
`closed`), `open`, `due_on` (Gitea's timestamp, or null) and `scope`. A milestone's answer names no
repository, so its `scope` is the scope it was asked under; the path is what ties it to the
repository.

### How `open` maps

Gitea has two states, for issues and for milestones alike, so the mapping is exact:

| `open` | Gitea `state` |
| --- | --- |
| `true` | `open` |
| `false` | `closed` |

As an argument of `issues.search` and `issues.milestones`, `open: true` asks for `state=open` and
`open: false` for `state=closed`. Without `open` and without `state` both are answered
(`state=all`); in 1.x the search answered the open issues only. `state` is still taken, with
Gitea's values `open`, `closed` and `all`. When both are given they must say the same thing
(`state: open` with `open: true`, `state: closed` with `open: false`); any other pair, also
`state: all` with `open`, is refused before anything is sent, rather than one of the two being
ignored.

### `milestone` of `issues.search`

`milestone` is a title and nothing else. Gitea's own `milestones` parameter matches a title first,
then falls back to a milestone ID, and when the value is neither it drops the filter and answers
every issue. The preset therefore keeps only the issues whose milestone has exactly the title that
was asked for: a value that is no title finds nothing. A title may not contain a comma (Gitea reads
a comma-joined list).

Gitea allows two milestones with one title and matches the first of them only, so such a search
would answer part of the issues and look complete. Before the first page the preset therefore
looks the title up (`GET …/milestones?state=all&name=<title>`, one request) and **fails the search
when more than one milestone has exactly that title**. Later pages do not repeat the lookup. Its
limit: the lookup reads 50 milestones whose title contains the text, so in a repository with more
of those a second milestone of the title can go unseen.

### `labels` of `issues.search`

An issue matches when it has **all** the names given, each exact and case-sensitive. That is what
Gitea 28.3.0 does, whatever its API description says ("any of this label names"): recorded against
the sandbox, `labels=bug` answers ten open issues and `labels=bug,triage` the five of them that
have both. Gitea drops a name that is no label of the repository: `labels=no-such-label` answers
every issue, and `labels=bug,no-such-label` the issues with `bug`. The preset therefore keeps only
the issues whose own labels hold every name that was asked for: a name the repository does not
have finds nothing. This matters for a process that hands the `id` values of a search to a write.

Label names (`labels`, `changes.labels`) may not contain commas (the search sends them
comma-joined) or control characters; the input schemas refuse them. `q` is one line without
control characters.

### `ids` of `issues.milestones`

Gitea looks `{id}` of a milestone up as an ID and, when no milestone of the repository has it, as a
title. The preset asks by ID only: a milestone that Gitea found by its title is left out of the
read, and the writer of `issues.close_milestone` reads the milestone first and sends nothing unless
the milestone read has the ID asked for. With `ids`, every ID is read, `open` and `state` filter
what was read, and `page` and `page_size` cut what is left, so no page is empty before the last.

The ID of a milestone of another repository finds nothing: Gitea binds the ID to the repository in
the path. Recorded against the sandbox, `GET /repos/acme/website/milestones/3` answers 404 while
milestone 3 belongs to `acme/internal`; `issues.milestones` leaves it out and
`issues.close_milestone` sends no PATCH for it.

### Scope

Grant by `scope`, e.g. `scope: { scope: [acme/website] }`, on all seven operations. The three
writes list it in `scope_args`, and core re-checks every record against the `scope` the read
returned; the code writers compare it once more and build every path from the argument, never from
an answer. The match is exact and **case-sensitive**: a call with `Acme/website` against a grant of
`acme/website` is refused (fails closed), although Gitea itself would accept it.

For the issue operations that holds even without a grant scope, because an issue's `scope` is the
repository as Gitea names it: an issue write under `Acme/website` finds no record in scope. The two
milestone operations take the scope **as the caller spelled it**: a milestone's answer names no
repository, so there is nothing to compare the spelling with, and Gitea reads `Acme/website` as
`acme/website`. There only the value list of the grant enforces the case, so give a role that may
use `issues.milestones` or `issues.close_milestone` a grant scope. The input schema
takes exactly `owner/repo`, each part of letters, digits, `_`, `.` and `-`, and neither `.` nor `..`.

A sample grant for the person who writes the roles; the preset itself grants nothing:

```yaml
roles:
  - id: triager
    grants:
      - { operation: issues.search, scope: { scope: [acme/website] } }
      - { operation: issues.get_many, scope: { scope: [acme/website] } }
      - { operation: issues.set_labels, scope: { scope: [acme/website] } }
      - { operation: issues.comment, scope: { scope: [acme/website] } }
```

### Write manifests

The two issue writes read current state with `issues.get_many` (batches of 50) and cap a
change-set at 500 targets; `issues.close_milestone` reads with `issues.milestones` by `ids` and
takes at most 20. All three roll back with `replay_previous_state`, carry `scope` in every record
(`write.carry_fields`) and select by `ids` only: the 1.x selector `with_labels` is gone. A process
reads with `issues.search` and hands the `id` values on.

### `issues.set_labels`

Gitea's `PUT …/labels` silently drops unknown names and IDs, so the writer resolves names itself:

- It lists the repository's labels and maps each name to its ID: exact, case-sensitive, and
  repository labels only (an organisation label or `Bug` for `bug` is unknown). A record with an
  unknown name is `failed` and nothing is sent for it.
- The Gitea server's `max_response_items` must be at least 50; otherwise label names past the
  first page read as unknown and the record fails.
- A repository with more than 1000 labels makes `set_labels` fail.
- If a repository has two labels with the same name (Gitea allows it), a record that names it
  fails and nothing is sent for it: either label could be meant, and the diff and the rollback
  know labels by name only. Records that do not name it are written.
- A PUT that Gitea answers with 2xx is reported `ok`; core's verify read then decides, so a
  partial result ends `drift`. A 429, a 5xx or a transport error is `retriable` and stops sending
  for the rest of the batch.
- The labels to set come from each record, never from `args.changes`: in a rollback the records
  carry the labels read before execution while the arguments still describe the forward change.
  The PUT replaces the whole label set, so sending a record again after a retried batch is
  harmless.
- **Labels are given sorted, each once.** A read answers label names sorted by code point, and
  core compares the list by order. `[triage, bug]` would be written, end as `drift` at the verify
  read and could not be rolled back, so the writer fails such a record and sends nothing.

### `issues.close_milestone`

The change is `changes: { open: false }`, the only value the schema takes: the operation closes and
does nothing else. The change-set shows `open` of every milestone before and after. A milestone
that is closed already has no change. The writer sends `state: closed` for `open: false`; core
reads the milestones again afterwards and marks one that is still open as `drift`. In a rollback
the record holds the value read before, so the writer sends `state: open` only for a milestone that
was open before.

### Why every operation is code

A mapping fills a path segment with a whole argument and cannot rename a field or translate a
value (PSET-3). Gitea's paths need the owner and the repository as two segments, and the profile
names them in one argument, `scope`; the profile's `id` (a string) and `open` (a boolean) are
Gitea's `number` (an integer) and `state` (a word). That holds for every operation. In addition
`issues.set_labels` must refuse the label names Gitea would drop, `issues.comment` wraps `body` in
an object, and the two milestone operations and the `milestone` filter must refuse what Gitea finds
by falling back from an ID to a title or from a title to an ID.

## Tracker profile

How this preset stands against the [operation profile for tracker presets](../../docs/conventions/tracker-profile.md).
The contract test proves it with the profile's suite (PSET-14).

| Profile operation | Status |
| --- | --- |
| `issues.search` | conforms, without: `ids` |
| `issues.get_many` | conforms |
| `issues.update_fields` | conforms, without: `milestone` |
| `issues.set_labels` | conforms |
| `issues.comment` | conforms |
| `issues.milestones` | conforms |
| `issues.close_milestone` | conforms |

- `issues.search` takes no `ids`; `issues.get_many` reads issues by ID.
- `changes` of `issues.update_fields` has `title` and `state` and no `milestone`: this version
  cannot move an issue to another milestone. Gitea itself can; the preset does not offer it yet.
- `scope` is required on every operation, not only on the writes.
- `state` takes Gitea's values: `open` and `closed` in a record and in `changes.state`, and also
  `all` as a filter. A process or a report written to the profile uses `open`.

## What cannot be rolled back

- **`issues.comment`** is opaque: a comment cannot be shown as a before and after, and the preset
  has no call that removes one. The POST is sent once. A timeout or a 5xx leaves it unknown whether
  the comment exists. Gitea renders the text as Markdown, notifies the people it mentions
  and links the issues it names (`#12`); a caller can trigger exactly that.
- **Labels are restored by name.** A rollback of `issues.set_labels` writes the label names read
  before. A label that was deleted or renamed in between is an unknown name: that issue's rollback
  fails and its labels stay as they are. So is a name that two labels have by then: the record
  fails rather than attach one of them.
- **A rollback restores the fields the change-set shows and nothing else.** Reopening an issue or a
  milestone does not remove what Gitea recorded when it was closed: the entry in the issue's
  timeline, the notifications that were sent, and the `updated_at` and `closed_at` times.
- **A milestone that was deleted** after `issues.close_milestone` cannot be reopened; its rollback
  item fails.

## Changes in 2.0.0

Old name, new name:

- Arguments `owner` and `repo`, on every operation → `scope`, one string `owner/repo`. A grant's
  `scope: { owner: [acme], repo: [website] }` becomes `scope: { scope: [acme/website] }`.
- Argument `numbers` (`issues.get_many`, `issues.update_fields`, `issues.set_labels`) → `ids`.
- Argument `number` (an integer) of `issues.comment` → `id` (a decimal string).
- Argument `comment.body` of `issues.comment` → `body` (a string, no longer inside an object).
- Argument `limit` of `issues.search` → `page_size`.
- Field `number` (an integer) in every record → `id` (a decimal string).
- Fields `owner` and `repo` in every record → `scope` (`owner/repo`).
- Argument `with_labels` of `issues.update_fields` and `issues.set_labels` → removed. Read with
  `issues.search` (`labels`, `open: true`) and pass the `id` values as `ids`, which is now required.
- `changes.labels` of `issues.set_labels` keeps its name.

New, and one changed default:

- `issues.search` without `state` now answers open and closed issues; 1.x answered the open ones.
  Pass `open: true` for the old behaviour.
- `issues.search` takes `open` and `milestone`; `state` together with a contradicting `open` is
  refused.
- New fields `open`, `milestone`, `assignees` and `url`, and `body` on `issues.get_many`.
- New operations `issues.milestones` and `issues.close_milestone`.
- `issues.get_many` declares `paging: none` and `issues.milestones` declares its pages, so both can
  feed a process step or a report.
- `issues.update_fields` and `issues.comment` are code operations now. The requests they send are
  the same as in 1.x. The outcome reported for `issues.comment` differs in three cases:
  - a call that never left (`busy`: the connection's request limit; `credential_missing`,
    `credential_unusable`; a refused address) was reported as not sent and is now reported as
    refused, because a code call has no not-sent outcome. Either way nothing was applied;
  - a 2xx answer that is not JSON (a proxy's page, say) was accepted, since 1.x did not read the
    answer, and is now unknown: nothing verifies an opaque call afterwards;
  - a 408 was reported as refused and is now unknown, since Gitea may have worked on the request.

  Unchanged: a readable 2xx is a success, any other 4xx (also 429) a refusal, and a redirect (3xx;
  never followed), a 5xx, a timeout or a transport error unknown.
- `labels` of `issues.search` finds the issues with all the names, which is what Gitea always did;
  the 1.x description said "any of them". A name the repository does not have now finds nothing
  (1.x passed on Gitea's answer, every issue), and so does a `with_labels`-style selection built
  on it.
- `issues.set_labels` fails a record that names a label two labels of the repository share; 1.x
  attached the first.

## Vendored spec and recordings

`spec/gitea.swagger.json` is `GET /swagger.v1.json` of Gitea 28.3.0 filtered to the nine operations
on seven paths that the preset uses, without `example` keys. The document names its licence in `info.license`: MIT, the licence of Gitea itself
(PSET-2). `test/recordings/*.json` (reads) and `test/recordings/write/*.json` (writes) were recorded
from the sandbox; they are `{ "exchanges": [...] }` files of the `RecordedExchange` type of
`@mandate/testing`: method, path relative to `/api/v1`, string query values, body, and the
response. No header is stored. The record script changes two things in what Gitea answered: every
`email` is emptied, and the address the script called becomes the sandbox's own host
(`gitea-sandbox:3000`), so no recording names an address of the machine (PSET-7).

Re-record against the freshly seeded sandbox (`bash deploy/sandbox/gitea/up.sh`, then
`deploy/sandbox/gitea/seed.mjs`), and seed again afterwards:

```sh
# GITEA_SANDBOX_URL: the address the sandbox answers at, without /api/v1
GITEA_SANDBOX_URL=<sandbox address> GITEA_SANDBOX_TOKEN="$(bash deploy/sandbox/gitea/token.sh)" \
  pnpm --filter @mandate/gitea-issues record
```

The script closes milestone 1.0 while it records the reads, so they show a closed milestone, and
reopens both milestones at the end. For one write case it creates a second label named `bug` in
`acme/website` and deletes it again by its ID.
