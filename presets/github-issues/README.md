# @mandate/github-issues

GitHub issues preset 1.0.0 (CONN-1, PRC-5, OPS-5, OPS-6). **Its recordings were written by hand from
GitHub's OpenAPI description and documentation, not recorded, and the preset is not verified against
the live system.** What rests on the documents alone is listed under [What was not
verified](#what-was-not-verified).

It is written to the [operation profile for tracker presets](../../docs/conventions/tracker-profile.md):
a process or a report written against `issues.search`, `issues.set_labels` and the other profile
operations runs on GitHub unchanged. The two lists page by a cursor, so the preset needs SDK 1.6.0.

## Use

```yaml
presets:
  - { id: github-issues, package: '@mandate/github-issues', version: '^1.0.0' }
connections:
  - id: github
    adapter: openapi
    base_url: https://github-api.example.test       # the root of GitHub's REST API, see below
    credential_ref: github-token                     # entered on the credential page
    preset: github-issues
    # The preset has no default test: it cannot know a repository. Code reads need `fields`.
    test: { operation: issues.search, args: { scope: acme/website, fields: [id], page_size: 1 } }
```

**Base URL.** For repositories on GitHub's own site it is the address every example of GitHub's REST
documentation starts with (the host `api.` in front of GitHub's domain, no path). The preset was not
written for GitHub Enterprise Server, whose API root ends in `/api/v3` and which may not know the API
version the preset sends.

**Credential.** Auth is `bearer`: on the credential page paste a fine-grained personal access token
for the repositories the connection serves, with the repository permission **Issues: read and write**
(read is enough for the three reads). Give it no other permission.

**Headers.** The preset's code sends two headers on every request, so there is nothing to configure:
`user-agent: mandate-github-issues`, without which GitHub refuses a request, and
`x-github-api-version: 2026-03-10`, the newest version GitHub's documentation named on 2027-01-01 and
the version of the vendored spec. The adapter adds `accept: application/json` and the credential.

The api finds the package through `MANDATE_PRESET_DIRS`; `mandate validate <dir> --preset-dir presets`
checks it from the repository. A preset with code is code you install: after installing a new version,
run `config apply` and restart `api` and `worker`.

**Parameters.** The preset declares none. In particular there is no default for `scope`: every call
names its repository.

## Operations

| Operation | Risk | Arguments | Upstream |
| --- | --- | --- | --- |
| `issues.search` | read | `scope`, `fields`, `open`, `state` (`open`/`closed`/`all`), `labels` (≤10 names, all of them), `milestone` (a title), `cursor`, `page_size` (1-100, default 30) | code `search_issues`: `GET /repos/{owner}/{repo}/issues`, up to 10 pages of it; with `milestone`, the milestone list before |
| `issues.get_many` | read | `scope`, `ids` (1-50 decimal strings), `fields` | code `get_issues`: one `GET /repos/{owner}/{repo}/issues/{issue_number}` per ID |
| `issues.update_fields` | write | `scope`, `ids` (1-500), `changes` (`title`, `state` (`open`/`closed`), `milestone` (a title or null); at least one) | code `update_fields`: one `PATCH /repos/{owner}/{repo}/issues/{issue_number}` per issue; for a milestone title, the milestone list once per batch |
| `issues.set_labels` | write | `scope`, `ids` (1-500), `changes.labels` (0-100 names, the complete set afterwards) | code `set_labels`: the label list once per batch (not for an empty set), then one `PUT /repos/{owner}/{repo}/issues/{issue_number}/labels` per issue |
| `issues.comment` | write_opaque | `scope`, `id` (a decimal string), `body` | code `comment`: `POST /repos/{owner}/{repo}/issues/{issue_number}/comments`, sent once |
| `issues.milestones` | read | `scope`, `fields`, `open`, `state` (`open`/`closed`/`all`), `ids` (1-50 decimal strings), `cursor`, `page_size` (1-100, default 100) | code `list_milestones`: `GET /repos/{owner}/{repo}/milestones`, or one `GET /repos/{owner}/{repo}/milestones/{milestone_number}` per ID |
| `issues.close_milestone` | write | `scope`, `ids` (1-20 decimal strings), `changes.open` (only `false`) | code `close_milestones`: one `PATCH /repos/{owner}/{repo}/milestones/{milestone_number}` per milestone with `state` |

`scope` is `owner/repo` and is required on every operation: every path of the API names the
repository. Each part is of letters, digits, `_`, `.` and `-`; `.` and `..` and a third segment are
refused.

**Fields of an issue** (`fields` of the two issue reads): `id`, `title`, `state`, `open`, `labels`,
`milestone`, `assignees`, `updated_at`, `url`, `scope`, and `body` on `issues.get_many` only.

- `id` is the issue number as a decimal string (`"12"`), not the large `id` GitHub gives beside it.
  The `id` values of a read go into `ids` as they are.
- `state` is GitHub's own value, `open` or `closed`. `open` is the boolean beside it.
- `labels` are label **names**, sorted by code point. `assignees` are login names.
- `milestone` is the milestone's title, or null. A GitHub issue has at most one milestone.
- `url` is the issue's page (`html_url`). `scope` is the issue's own repository, as GitHub spells it.

**Fields of a milestone:** `id` (the milestone's number as a decimal string, the one in its address),
`title`, `state` (`open` or `closed`), `open`, `due_on` (GitHub's timestamp, or null) and `scope`.

GitHub answers pull requests among the issues. The reads leave them out; an unknown number, a deleted
issue (410) or a pull request in `ids` is left out as well, and core reports it `not_found`.

### How `open` maps

GitHub has two states, for issues and for milestones alike: `open: true` asks for `state=open`,
`open: false` for `state=closed`, and without `open` and `state` both are answered (`state=all`).
When both are given they must say the same thing; any other pair, also `state: all` with `open`, is
refused before anything is sent. Why an issue was closed (`state_reason`) is not a field.

### Paging by `cursor`

`issues.search` and `issues.milestones` answer a next cursor while there may be more; hand it back as
`cursor` with the same other arguments, `page_size` included. A read that answers none was the last.
The cursor is GitHub's page number.

A page of GitHub's issue list can hold nothing but pull requests. `issues.search` reads on past such
pages, at most 10 in one read; then it answers no issues and the cursor to go on from. A page can
therefore hold fewer issues than `page_size` and is still not the last. A process or a report stops
with `paging_ignored` after five empty pages in a row: at its page of 100, that is a stretch of 5000
pull requests without a matching issue.

A list ends on an **empty** page of GitHub's, never on one that is merely not full: GitHub does not
promise full pages, and the preset sees no response header and so not GitHub's `Link`. A walk
therefore takes one read more than there are pages, and its last read answers nothing and no cursor.

GitHub's pages are counted from the top of a list that may change during a walk. An issue created
meanwhile moves the others back, and the walk may see one twice. An issue that leaves the filter
meanwhile (closed during a walk over the open ones, say) moves the later ones forward, and **the walk
may miss one**.

### `labels` and `milestone` of `issues.search`

An issue matches when it has **all** the names in `labels`, each exact and case-sensitive. The names
go to GitHub as its `labels` filter, and the preset applies them once more to what GitHub answers,
because the documentation does not say what an unknown name or a name in another case finds. A name
the repository does not have finds nothing. A name with a comma cannot be searched for (GitHub reads a
comma-joined list); `issues.set_labels` takes it.

`milestone` is a title. GitHub filters by number, so each read first reads the repository's
milestones, open and closed, and looks the title up. A title nobody has finds nothing, and no issue
request is sent. When the title is gone on a later page (the milestone was renamed or deleted during a
walk), the read fails: an empty page would look like the end. A title that two milestones have fails
the search.

### Scope and a sample grant

Grant by `scope` on all seven operations. The three writes list it in `scope_args`, and core re-checks
every record against the repository GitHub names in the issue or the milestone; the code writers
compare it once more and build every path from the argument, never from an answer. The match is exact
and **case-sensitive**: GitHub itself reads `Acme/website` as `acme/website`, but a write under that
spelling finds no record in scope. The preset itself grants nothing:

```yaml
roles:
  - id: triager
    grants:
      - { operation: issues.search, scope: { scope: [acme/website] } }
      - { operation: issues.get_many, scope: { scope: [acme/website] } }
      - { operation: issues.set_labels, scope: { scope: [acme/website] } }
      - { operation: issues.comment, scope: { scope: [acme/website] } }
```

### The writes

The two issue writes read current state with `issues.get_many` in batches of 50 and cap a change-set at
500 targets; `issues.close_milestone` reads with `issues.milestones` by `ids` and takes at most 20. All
three roll back with `replay_previous_state`. The values to set come from each record, never from
`changes`: in a rollback the records carry what was read before. Every write sets a complete value, so
sending a record again is harmless. A 2xx is reported `ok` and core's verify read then decides; a 429,
a 5xx or a transport error is `retriable` and stops sending for the rest of the batch; anything else
fails that record.

- **A change GitHub drops ends as `drift`.** GitHub's documentation says that labels and a milestone
  are silently dropped when the user has no push access to the repository: the answer is a 2xx. The
  verify read then finds the old value.
- **Unknown labels are refused.** The writer reads the repository's labels and fails a record with a
  name that is not among them, compared exactly, without sending anything. No label is created.
- **Labels are given sorted, each once.** Core compares the list by order, and a read answers it
  sorted by code point. A record in another order is failed and nothing is sent.
- **A milestone is found by its exact title**, among all milestones of the repository. None or two of
  that title fail the record unsent. `null` removes the milestone.
- The label list and the milestone list are read to their empty page, at most 20 pages with entries
  (2000 when they are full). A repository with more labels fails `issues.set_labels`; one with more
  milestones fails a search by milestone and a write of one.

### Why every operation is code

A mapping fills a path segment with a whole argument and cannot rename a field or translate a value
(PSET-3). GitHub's paths need the owner and the repository as two segments and the profile names them
in one argument; the profile's `id` (a string) and `open` (a boolean) are GitHub's `number` and
`state`. That holds for every operation. In addition `issues.search` skips pull requests and looks a
title up, `issues.set_labels` refuses unknown names, `issues.comment` wraps `body` in an object, and
the two headers go out with each request.

## Tracker profile

How this preset stands against the [operation profile for tracker presets](../../docs/conventions/tracker-profile.md).
The contract test proves it with the profile's suite (PSET-14).

| Profile operation | Status |
| --- | --- |
| `issues.search` | conforms, without: `q`, `ids` |
| `issues.get_many` | conforms |
| `issues.update_fields` | conforms |
| `issues.set_labels` | conforms |
| `issues.comment` | conforms |
| `issues.milestones` | conforms |
| `issues.close_milestone` | conforms |

- GitHub's issue list has no text search, so there is no `q`. Its separate search endpoint answers at
  most 1000 results and has its own rate limit; the preset does not use it.
- `issues.search` takes no `ids`; `issues.get_many` reads issues by number.
- `scope` is required on every operation, not only on the writes.
- `state` takes GitHub's values: `open` and `closed`, and also `all` as a filter.

## Known limits

- **A rate limit can look like a missing permission.** GitHub answers 403 or 429 for both of its rate
  limits, and 403 also for a token without permission. What tells them apart is in the response
  headers and the message, and code of a preset sees the status only, so the preset cannot tell. A 429
  is retried, by the platform for a read and by the next attempt for a write. **A 403 is a failure and
  is not retried:** a read fails, and each record that got one is `failed`. After an unexpected 403
  wait for the limit to pass (the primary one resets hourly) before looking at the token.
- **Large change-sets can meet the secondary limit.** GitHub asks for a second between writes and
  allows about 80 requests that create content per minute and 500 per hour; the writer does not wait
  between records, and it goes on with the batch after a 403. Keep change-sets small.
- **A moved repository fails.** GitHub answers 301 for a renamed or transferred repository, and the
  platform follows no redirect. Change the `scope` to the new name.
- **A transferred issue fails the whole read** of `issues.get_many`, also a 301: the status does not
  say whether the issue or the repository moved. Leave its number out.
- **No GitHub App authentication.** An installation token expires after an hour and the connection has
  no way to renew it. Use a personal access token.
- **A list that changes during a walk can lose an issue** or show one twice, because GitHub counts
  pages; see [Paging by `cursor`](#paging-by-cursor). Run the process or the report again when the
  result must be complete.
- **About 50 pages of GitHub's list in a row without a matching issue stop a walk.** One read passes at
  most 10 of them and a process or a report stops after five reads without an issue, with
  `paging_ignored`. The code blames the paging of GitHub, which is not at fault.
- **A very large page fails.** The platform reads at most 5 MB of an answer. Search with a smaller
  `page_size` if issues have very long texts; a process or a report always asks for 100.
- When GitHub retires API version 2026-03-10, every request is answered 410. The lists then fail;
  `issues.get_many` reads a 410 as a deleted issue and answers none. Update the preset.

## What cannot be rolled back

- **`issues.comment`** is opaque: a comment cannot be shown as a before and after, and the preset has
  no call that removes one. The POST is sent once. A timeout, a 5xx or a 2xx that cannot be read leaves
  it unknown whether the comment exists. A number in `id` that belongs to a pull request puts the
  comment on that pull request: GitHub numbers both together.
- **What a caller can trigger with the text:** GitHub renders it as Markdown, notifies the people and
  teams it mentions, links what it names (`#12`), and marks the issue as a duplicate when the comment
  says `Duplicate of #12`. Workflows and apps of the repository that listen to comments run. The preset
  does not filter the text; whoever approves the comment sees it.
- **Labels and milestones are restored by name.** A label or a milestone that was deleted or renamed in
  between is an unknown name: that issue's rollback fails and it stays as it is.
- **A rollback restores the fields the change-set shows and nothing else.** Closing an issue again does
  not bring back the reason it was closed with (`not_planned`, `duplicate`): GitHub sets its default.
  The timeline entries, the notifications and the times stay.
- **A milestone that was deleted** after `issues.close_milestone` cannot be reopened; its rollback item
  fails.

## What was not verified

These rest on GitHub's documents, or on the absence of a statement in them, and need a live test:

- every request and answer of the recordings, including that an open pull request has no `merged_at`;
- that an empty page comes only after the end of a list;
- that `labels` finds the issues with all the names, and an unknown name none (checked again in code,
  so a different answer can cost pages but not add a wrong issue);
- that a number of another repository's milestone is unknown in this one;
- that `PUT …/labels` takes an empty list: the description says so in words, while its schema asks for
  at least one name;
- that an unknown milestone number is answered 404 by the update, which the description does not list;
- the longest title and label name: the schemas take 255 and 50 characters.

## Vendored spec and recordings

`spec/github.openapi.json` is `descriptions/api.github.com/api.github.com.2026-03-10.json` of the
repository `github/rest-api-description`, read on 2027-01-01 and reduced by `scripts/reduce-spec.mjs`
to the nine operations on seven paths the preset uses and what they reference, without servers,
examples, vendor extensions and links. The description is under the MIT licence, Copyright (c) 2020
GitHub; the text is in [spec/LICENSE](spec/LICENSE) (PSET-2).

`test/recordings/*.json` (reads) and `test/recordings/write/*.json` (writes) are `{ "exchanges": [...] }`
files of the `RecordedExchange` type of `@mandate/testing`. They were written for one small made-up
repository, and a test compares every request and answer with the vendored spec. No header is stored;
the tests pin the two headers separately.

`scripts/record.mjs` replaces them from a repository of a sandbox organization. **It has not been
run.** Its head says how to set the repository up. It replaces account names, e-mail addresses and
every host, and refuses an answer that holds a token-like value:

```sh
GITHUB_SANDBOX_REPO=<owner/repo> GITHUB_SANDBOX_TOKEN=<token> pnpm --filter @mandate/github-issues record
```
