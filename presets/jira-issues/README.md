# @mandate/jira-issues

Jira Cloud issues preset 1.0.0 (CONN-1, PRC-5, OPS-5, OPS-6). **Its recordings were written by hand
from Atlassian's OpenAPI document and documentation, not recorded, and the preset is not verified
against the live system.** What rests on the documents alone is listed under [What was not
verified](#what-was-not-verified).

It is written to the [operation profile for tracker presets](../../docs/conventions/tracker-profile.md):
a process or a report written against `issues.search`, `issues.set_labels` and the other profile
operations runs on Jira unchanged, as far as the [Tracker profile](#tracker-profile) table says. It is
for Jira **Cloud** only; see [Jira Data Center](#jira-data-center).

## Use

```yaml
presets:
  - { id: jira-issues, package: '@mandate/jira-issues', version: '^1.0.0' }
connections:
  - id: jira
    adapter: openapi
    base_url: https://jira.example.test              # the address of your Jira Cloud site, without a path
    credential_ref: jira-token                       # entered on the credential page
    preset: jira-issues
    preset_params: { site_url: https://jira.example.test }   # optional: for the field `url`
    # The preset has no default test: it cannot know a project. Code reads need `fields`.
    test: { operation: issues.search, args: { scope: WEB, fields: [id], page_size: 1 } }
```

**Credential.** Auth is `basic`: on the credential page the user name is the e-mail address of an
Atlassian account and the password is an API token of that account. Everything the preset does is done
as that account and with its permissions, so give the connection an account of its own. It needs, in
the projects the connection serves: Browse projects, Edit issues, Transition issues, Resolve issues
where the workflow asks for it, Add comments, and for `issues.close_milestone` Administer projects.
An API token expires, at the latest a year after it was made; then every request is refused until a new
one is entered. After several failed logins Jira can ask the account for a CAPTCHA, which only a person
signing in can answer.

**An API token with scopes** does not work on the site's own address. For such a token `base_url` is
Atlassian's API gateway with the path `/ex/jira/<cloud ID>`, as Atlassian's page on API tokens
describes; `site_url` stays the address people use.

**Parameter `site_url`.** A string, empty by default. When it is set, an issue has the field `url`:
`<site_url>/browse/<key>`. When it is empty the field is absent, because nothing Jira answers is an
address for people. A value that is no http or https address, or that has a query or a user name in
it, fails the two issue reads.

The api finds the package through `MANDATE_PRESET_DIRS`; `mandate validate <dir> --preset-dir presets`
checks it from the repository. A preset with code is code you install: after installing a new version,
run `config apply` and restart `api` and `worker`.

## Operations

All paths are under `/rest/api/3`.

| Operation | Risk | Arguments | Upstream |
| --- | --- | --- | --- |
| `issues.search` | read | `scope`, `fields`, `q`, `open`, `state` (a status name), `labels` (≤10, all of them), `milestone` (a version name), `cursor`, `page_size` (1-100, default 50) | code `search_issues`: `GET /search/jql`, up to 10 pages of it; before it `GET /project/{key}/statuses` with `state` and `GET /project/{key}/versions` with `milestone` |
| `issues.get_many` | read | `scope`, `ids` (1-50 issue keys), `fields` | code `get_issues`: one `POST /issue/bulkfetch` |
| `issues.update_fields` | write | `scope`, `ids` (1-500), `changes` (`title`, `state` (a status name), `milestone` (a version name or null); at least one) | code `update_fields`, per issue: `GET /issue/{key}`, then `PUT /issue/{key}` for title and version, and `GET` and `POST /issue/{key}/transitions` for the status; for a version name, the version list once per batch |
| `issues.set_labels` | write | `scope`, `ids` (1-500), `changes.labels` (0-100, the complete set afterwards) | code `set_labels`, per issue: `GET /issue/{key}`, then `PUT /issue/{key}` |
| `issues.comment` | write_opaque | `scope`, `id` (an issue key), `body` | code `comment`: `GET /issue/{key}`, then `POST /issue/{key}/comment`, sent once |
| `issues.milestones` | read | `scope`, `fields`, `open`, `state` (`unreleased`/`released`/`archived`), `ids` (1-50 version IDs), `cursor`, `page_size` (1-100, default 100) | code `list_milestones`: `GET /project/{key}`, then `GET /project/{key}/versions` |
| `issues.close_milestone` | write | `scope`, `ids` (1-20 version IDs), `changes.open` (only `false`) | code `close_milestones`: `GET /project/{key}` once per batch, then per version `GET` and `PUT /version/{id}` with `released` |

`scope` is the **project key** (`WEB`), in capitals, and is required on every operation. `ids` of issues
are **issue keys** (`WEB-12`). A key that begins with another project's key is not sent: the reads leave
it out, the writes fail it.

**Fields of an issue** (`fields` of the two issue reads): `id`, `title`, `state`, `open`, `labels`,
`milestone`, `assignees`, `updated_at`, `url`, `scope`, and on `issues.get_many` only `body` and
`next_states`.

- `id` is the issue key, not the number Jira calls `id`.
- `state` is the name of the issue's status, as the project calls it. `labels` are sorted by code point.
- `milestone` is the name of the issue's fix version, or null. An issue with several fix versions has
  the sorted **list** of their names here; `issues.update_fields` refuses to change it.
- `assignees` holds the display name of the one assignee, or nothing. When that name is an e-mail
  address the account ID is answered instead: an e-mail address is the user name of a credential, and
  the platform does not look for user names in answers.
- `updated_at` is Jira's time in UTC. `scope` is the key of the project Jira names in the issue.
- `body` is the text of the description, one line per block; tables, colours and links behind a text
  are lost. An issue without a description has an empty text.
- `next_states` are the names of the statuses the issue can be changed to now by this account, sorted,
  one entry per transition. See [Changing a status](#changing-a-status).

**Fields of a version** (a milestone of the profile): `id` (Jira's ID as a decimal string), `title` (its
name), `state`, `open`, `due_on` (the release date, `YYYY-MM-DD`, or null) and `scope`.

An unknown key, an issue the account cannot see and an issue that was moved to another project are left
out of `issues.get_many`, and core reports them `not_found`.

### How `open` maps

An issue is open when the **category** of its status is not "Done", whatever the status is called. A
category the preset does not know fails the read rather than being guessed. `open` and `state` can be
given together; both must hold.

A version is open when it is **not released**. Archiving is something else in Jira: `state` is
`archived` for every archived version, and its `open` still says whether it was released.

`open: false` is not offered as a change of an issue: it does not say which status is meant.

### Paging by `cursor`

`issues.search` answers Jira's `nextPageToken` as the next cursor. The last page is the one Jira says is
the last (`isLast`, or no token), never one that is short: Jira may answer fewer issues than asked for.
An answer that says it is not the last and has no token fails the read. Hand the cursor back with the
same other arguments; Jira lets it expire after seven days. Pages without a matching issue are read
past, at most 10 in one read.

Jira answers a project's versions as one whole list. `issues.milestones` cuts it into pages, and its
cursor is the position in that list.

### `q`, `labels`, `state` and `milestone` of `issues.search`

The filter is one JQL text, `project = "WEB" AND … ORDER BY created DESC`. Every value goes in quoted
and escaped, so a value cannot add a clause.

- `q` is searched as a phrase in the title only (`summary ~ "\"…\""`). It is Jira's text search: not
  case-sensitive, it also finds other forms of a word, and it ignores common English words. The signs
  `"`, `\`, `*` and `?` are replaced by spaces; a `q` of nothing else is refused.
- `labels` must all be on the issue, each exact and case-sensitive.
- `state` and `milestone` are exact names. The preset looks them up in the project and searches by ID, so
  a version called `10100` is not mistaken for the version with that ID. A name the project does not
  have finds nothing, and no search is sent. When the name is gone on a later page (the version was renamed
  during a walk, say), the read fails: an empty page would look like the end.
- Jira's search may be case-insensitive and its index is behind the issues, so the preset applies
  `open`, `state`, `labels` and `milestone` once more to the fields it gets.

**A change is found late.** Jira's search index follows a change after seconds, sometimes minutes: an
issue changed a moment ago can be missing from a search. `issues.get_many`, and with it every write, its
verification and its rollback, reads the issues themselves and is not affected.

### Scope and a sample grant

Grant by `scope` on all seven operations. The three writes list it in `scope_args`, and core re-checks
every record against the project Jira names. Jira finds a **moved** issue by its former key and a
**renamed** project by its former key, so the code reads the issue, or the project and the version, again
before each write and sends nothing when the key is another one by now. The preset itself grants
nothing:

```yaml
roles:
  - id: triager
    grants:
      - { operation: issues.search, scope: { scope: [WEB] } }
      - { operation: issues.get_many, scope: { scope: [WEB] } }
      - { operation: issues.set_labels, scope: { scope: [WEB] } }
      - { operation: issues.comment, scope: { scope: [WEB] } }
```

### The writes

The two issue writes read current state with `issues.get_many` in batches of 50 and cap a change-set at
500 targets; `issues.close_milestone` reads with `issues.milestones` by `ids` and takes at most 20. All
three roll back with `replay_previous_state`. Every write sets a complete value, and a status the issue
has already needs no transition, so sending a record again is harmless. A 2xx is reported `ok` and core's
verify read then decides; a 409 (another update at the same time), a 429, a 5xx or a transport error is
`retriable` and stops sending for the rest of the batch; anything else fails that record.

- **A version is found by its exact name** among the project's versions. An unknown name fails the
  record unsent. `null` removes the version.
- **A title has no space at either end.** A change to one that has is refused; a rollback restores a title
  as it was read.
- **Labels are given sorted, each once.** Core compares the list by order. A record in another order is
  failed and nothing is sent.
- **An unknown label is created, not refused.** Jira has no list of allowed labels.

#### Changing a status

Jira has no request that sets a status. An issue gets one by a **transition** of its workflow, and which
there are depends on the issue, its status and the account. `issues.update_fields` with `state` reads the
issue's transitions and performs the one that leads to the status with exactly that name. When **none or
several** do, that record ends `upstream_failed` and nothing is sent for it, not even its title. A rollback
is held to the same rule: without exactly one transition back to the status before, its item ends
`upstream_failed`, nothing is sent, and the issue keeps its new status.

The item does not say why: code of a preset can report a record as failed but has no message to give. The
choices are read **beforehand**, in the field `next_states` of `issues.get_many`: before preparing a
change, and before asking for a rollback. A name that is missing there cannot be reached in one step; a name that is
there twice cannot be chosen.

A transition can ask for more than a status (a screen with a required field, for example a resolution).
The preset sends none of that, Jira refuses, and the record fails. Jira may also run what the workflow
attaches to a transition: set a resolution, an assignee, other fields.

A record that changes the status **and** the title or the version needs two requests, in a rollback in
the opposite order. A temporary failure of the second (a 409, a 429, a 5xx, a timeout) is tried again
twice, after 1 and after 3 seconds. **What remains:** a record can end as `drift` for good, with one half
applied, the other not sent again, and a rollback that skips it. That happens when

- the second request is refused, or is still failing after that, for whatever reason;
- the 300 seconds of a batch run out, or the worker stops, between the two requests;
- the first request is applied but its answer is lost (a timeout, a 5xx). The second is then not sent, and
  the next attempt finds the record half changed.

Change status and fields in two change-sets when that matters.

### Why every operation is code

A mapping fills a path, a query or a body with whole arguments and cannot rename a field or translate a
value (PSET-3). The search needs a JQL text built from several arguments; every answer needs its fields
renamed and `open` worked out; the issue writes need a look at the issue and at its transitions first;
`issues.comment` needs the text as a document; `issues.close_milestone` sends the opposite of `open`.

## Tracker profile

How this preset stands against the [operation profile for tracker presets](../../docs/conventions/tracker-profile.md).
The contract test proves it with the profile's suite (PSET-14).

| Profile operation | Status |
| --- | --- |
| `issues.search` | conforms, without: `ids` |
| `issues.get_many` | conforms |
| `issues.update_fields` | conforms, without: a state change that the workflow cannot take back |
| `issues.set_labels` | conforms, without: unknown labels are refused |
| `issues.comment` | conforms |
| `issues.milestones` | conforms |
| `issues.close_milestone` | conforms |

- `issues.search` takes no `ids`; `issues.get_many` reads issues by key.
- `scope` is required on every operation, not only on the writes.
- A rollback of a status needs exactly one transition back to the status before. Where the workflow has
  none, that record's rollback fails and the issue keeps its new status.
- An unknown label is created, so a misspelled one is not noticed. Compare with the labels a search
  answers before approving.

## Known limits

- **Rate limits.** Jira answers 429 with a `Retry-After` header that code of a preset cannot see. A read
  is tried again by the platform after its own delay, except `issues.get_many`, which is a POST and
  fails; a write becomes `retriable`. Jira also limits the writes to one issue (20 in 2 seconds, 100 in 30
  seconds) and the work of a whole site per hour. Keep change-sets small.
- **A renamed project fails** the reads under its former key, and the writes send nothing. Change the
  `scope`, also in the grants.
- **A version can be missed in a walk.** The cursor of `issues.milestones` is a position in a list that is read
  again for each page: when a version is deleted during a walk, the next page skips one. A page holds 100.
- **Team-managed projects** can have several statuses of one name, one per issue type. `state` searches
  for all of them.
- **Permissions look like absence.** An issue, a project or a version the account cannot see is answered
  404 or left out, and a transition it may not perform is not in `next_states`.
- **About 50 pages of Jira's search in a row without a matching issue stop a walk.** One read passes at
  most 10 of them and a process or a report stops after five reads without an issue, with
  `paging_ignored`. The code blames the paging of Jira, which is not at fault.
- **A very large page fails.** The platform reads at most 5 MB of an answer. Ask for fewer issues at once
  when descriptions are very long.

## What cannot be rolled back

- **`issues.comment`** is opaque: a comment cannot be shown as a before and after, and the preset has no
  call that removes one. The POST is sent once. A timeout, a 5xx or a 2xx that cannot be read leaves it
  unknown whether the comment exists.
- **What a caller can trigger with the text:** the comment is one paragraph of plain text. Markup, an
  `@name` and JSON stay text: nobody is mentioned. The watchers of the issue are notified, and automation
  rules and apps that listen to comments run. In a Jira Service Management project the comment is public:
  **the customer sees it**. The preset does not filter the text; whoever approves the comment sees it.
- **A status with no single transition back** stays, as said above. What a transition did beside the
  status (a resolution, an assignee, a rule that ran) is not undone by the way back.
- **Versions are restored by name.** A version that was deleted or renamed in between fails that
  record's rollback.
- **A rollback restores the fields the change-set shows and nothing else.** The history of the issue, the
  notifications and the times stay. Releasing a version leaves its release date as it is, and setting it
  back does too.

## Jira Data Center

The preset was not written for Jira Data Center and does not work there:

- its REST API is version 2 (`/rest/api/2`); there is no version 3;
- a comment and a description are wiki markup, a string, not a document;
- search is `/search` with `startAt` and `total`, without a page token, and there is no
  `/issue/bulkfetch`;
- a user has a name and a key, no account ID;
- a personal access token is sent as `bearer`; `basic` takes a user name and a password.

These come from general knowledge of that product; its documentation was not read for this preset.

## What was not verified

These rest on Atlassian's documents, or on the absence of a statement in them, and need a live test:

- every request and answer of the recordings;
- the keys of the status categories (`new`, `indeterminate`, `done`, `undefined`): the examples of the
  documentation show others, and a key the preset does not know fails the read;
- that `statusCategory != Done` also finds statuses without a category;
- that `labels = "…"` finds a label in exactly that case, and an unknown one nothing rather than an
  error (the answer is checked again in code, so a different answer cannot add a wrong issue);
- that `isLast` is there on every page, and that a page before the last always has a token;
- that `GET /project/{key}/versions` answers all versions, however many, and `releaseDate` as a day;
- that a former project key is answered with the new one, and a moved issue with its new key;
- that an unavailable transition is left out or marked `isAvailable: false`;
- that setting `released` alone leaves the other members of a version as they are;
- whether Jira strips a space at either end of a title (the preset refuses such a title);
- that Jira takes a paragraph that ends in a line break;
- the longest status and version name: the schemas take 255 characters.

## Vendored spec and recordings

`spec/jira.openapi.json` is Atlassian's published document "The Jira Cloud platform REST API" (version 3,
`info.version` as in the file), read on 2027-01-01 and reduced by `scripts/reduce-spec.mjs` to the
twelve operations on nine paths the preset uses and what they reference, without servers, examples,
vendor extensions, links and most descriptions. The document names the **Apache License 2.0** as its
licence (`info.license`); the text is in [spec/LICENSE](spec/LICENSE) (PSET-2).

`test/recordings/*.json` (reads) and `test/recordings/write/*.json` (writes) are `{ "exchanges": [...] }`
files of the `RecordedExchange` type of `@mandate/testing`. They were written for one small made-up
project, and a test compares every request and answer with the vendored spec. The document describes the
fields of an issue as "any value", so for those the test proves nothing. No header is stored.

`scripts/record.mjs` replaces them from a project of a sandbox site. **It has not been run.** Its head
says how to set the project up. It replaces the site's host, account IDs, display names and e-mail
addresses, leaves avatars out, and refuses an answer that holds a token-like value:

```sh
JIRA_SANDBOX_URL=<https origin> JIRA_SANDBOX_EMAIL=<e-mail> JIRA_SANDBOX_TOKEN=<token> pnpm --filter @mandate/jira-issues record
```
