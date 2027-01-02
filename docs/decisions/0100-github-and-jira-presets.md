# ADR 0100: The GitHub and Jira presets are written from the vendors' documents and say they are not verified against the live system

- Status: Accepted
- Date: 2027-01-01
- Requirements: PSET-14, PSET-2, PSET-7, PSET-9, CONN-1, EXT-7, PRC-5
- Builds on: ADR 0091, ADR 0099

## Context

Two presets are added to the tracker profile: `@mandate/github-issues` and `@mandate/jira-issues`, both
1.0.0. Cursor paging (ADR 0099) made them possible. There was no GitHub organization and no Jira Cloud
site to record against when they were written, and both systems behave in ways the profile does not know:
GitHub mixes pull requests into its issues and hides part of its answer in headers; Jira has no request
that sets a status.

The release package (ADR 0091) was written before either preset. Whether it binds to both unchanged is
the test of the profile.

## Options considered

| | What | Trade-off |
| --- | --- | --- |
| A. Wait for sandboxes | Record first, release then | The recordings prove the live behaviour. Nothing ships until the owner provides two accounts |
| **B. Recordings from the vendors' OpenAPI documents** | Written by hand, each compared with the vendored document by a test, and the status said wherever the preset is named | Ships now (PSET-9 allows it). What the documents do not say stays a guess. Chosen |
| C. The same, described as recorded | | A false statement. Ruled out |

## Decision

**Status.** Both presets are **not verified against the live system**. That means: no request of theirs
has ever reached GitHub or Jira. Their recordings were written from the vendors' OpenAPI documents, as
read on 2027-01-01, not captured from the systems. The tests prove how the code behaves against those
recordings. They do not prove that GitHub or Jira answers what the recordings hold, or that the
documents are complete or right. Each README says so in its first
paragraph and lists what rests on the documents alone; the changelog says it too. The status is dropped
for a preset when its record script has run against a sandbox and its contract test passes on what was
recorded.

**Both presets**

- Each was added in two commits: the package alone (with `pnpm-lock.yaml`), then its registration in the
  lists and the tool-surface fixture of the repository. `pnpm preset:check <dir> --base HEAD~1` after the
  first shows that a preset needs no change to `core`, `api` or `worker`.
- A parameter of a preset needs a default. Jira's site address is the parameter `site_url` with the
  default `''`; an issue has the field `url` only when it is set.

**GitHub**

- **The preset's code sends the headers,** `user-agent: mandate-github-issues` and
  `x-github-api-version: 2026-03-10`, on every request. A connection has no key for headers, and adding
  one would change the configuration schema for one tracker. 2026-03-10 was the newest version in
  GitHub's documentation on 2027-01-01 and is the version of the vendored document.
- **A list ends on an empty page,** not on a short one. GitHub does not promise full pages, and code of a
  preset does not see the `Link` header. A short page taken as the last would end a walk early and look
  complete. The cost is one more request per list.
- **A 403 is a failure.** GitHub answers it for a rate limit and for a missing permission, and the preset
  sees only the status. It is not retried, and it does not stop a batch: the writer goes on with the other
  records.
- **A transferred issue fails `issues.get_many`.** GitHub answers 301 and the platform follows no
  redirect; the status does not say whether the issue or the repository moved.
- **`scripts/record.mjs` of the preset and the repository's `scripts/acceptance/trackers.sh` name GitHub's
  real API address.** They cannot work without it. The plan asked for
  no real host in any file; PSET-7 lists the manifest, the spec, the recordings, the tests and the README,
  and those hold none.

**Jira**

- **A status is changed by the one transition that leads to it.** Where none or several do, the record
  fails and nothing is sent for it; a rollback is held to the same rule.
- **That failure cannot say what the choices are.** The design asked for a message that lists them. A code
  writer answers `ok`, `failed` or `retriable` per record and has no place for a text, so the item shows
  `upstream_failed`. Instead `issues.get_many` has the field `next_states`: the statuses on offer, one
  entry per transition, to be read before a change is prepared. The connector SDK is not changed for one
  tracker.
- **A status and a field in one record are two requests.** After a temporary failure the second is tried
  again twice inside the writer, after 1 and 3 seconds, because the platform would find the record half
  changed and give it up. A record still ends as `drift`, one half applied, and a rollback skips it, when
  the second request is refused or keeps failing, when the 300 seconds of a batch run out or the worker
  stops between the two, and when the first request is applied but its answer is lost: the second is then
  not sent.

## Consequences

- **The release package binds to both, its processes and report unchanged.** The bound check has no
  finding, so nothing about the profile had to be recorded as one. Its README gained the pair and what
  differs; the README is part of the content hash, so the package is 1.1.1.
- **The bound check does not see how fresh a read is.** The package's guards count open items through
  `issues.search`. Jira's search index follows a change after seconds, sometimes minutes, so a guard can
  miss an item reopened a moment before. The package's README says so; the profile promises nothing about
  it.
- A walk over GitHub's list while it changes can show an issue twice or miss one. GitHub counts pages.
- The keys of Jira's status categories (`new`, `indeterminate`, `done`, `undefined`) are unverified:
  examples in Atlassian's documentation show others. A key the preset does not know fails the read.
- When GitHub retires API version 2026-03-10 the preset needs a new version.

Open, for the owner:

1. **The licence of Atlassian's OpenAPI document (PSET-2).** It names Apache 2.0 in `info.license`, and a
   reduced copy is vendored on that ground. Its `termsOfService` links the Atlassian Developer Terms, which
   restrict copying except for parts identified as open source. Reading the licence field as that
   identification is not legal advice. If the owner disagrees, the document must not ship in a release.
   Decided by the owner on 2027-01-02: the licence field is taken as the licence, and the document ships
   in 1.8.0.
2. **A reason per record in the connector SDK,** so that a writer can say why it refused a record.
3. **Two sandboxes:** a GitHub organization and a Jira Cloud site, for the record scripts and for
   `trackers.sh` in the weekly job.

## Verified

2027-01-01, as committed with `d7d4b9e`, unless a commit is named.

**Documentation read**, all on 2027-01-01. Some pages were read through a tool that summarizes; the
parameters and fields the code uses were checked against the OpenAPI documents.

GitHub, under `docs.github.com/en`:

- `rest/about-the-rest-api/`: `api-versions`, `breaking-changes`
- `rest/using-the-rest-api/`: `getting-started-with-the-rest-api`, `rate-limits-for-the-rest-api`,
  `best-practices-for-using-the-rest-api`, `using-pagination-in-the-rest-api`,
  `troubleshooting-the-rest-api`
- `rest/issues/`: `issues`, `labels`, `milestones`, `comments`
- `issues/`: `tracking-your-work-with-issues/administering-issues/marking-issues-or-pull-requests-as-a-duplicate`,
  `using-labels-and-milestones-to-track-work/managing-labels`
- the repository `github/rest-api-description`: `api.github.com.2026-03-10.json` (vendored, MIT), the
  undated and the 2022-11-28 descriptions, `README.md`, `LICENSE.md`

Jira:

- `developer.atlassian.com/cloud/jira/platform/`: `swagger-v3.v3.json` (vendored), `search-and-reconcile`,
  `basic-auth-for-rest-apis`, `apis/document/structure`, `rate-limiting`
- `developer.atlassian.com/platform/marketplace/atlassian-developer-terms`
- `go.atlassian.com/adf-json-schema`
- `support.atlassian.com/jira-software-cloud/docs/`: `jql-fields`, `jql-operators`,
  `search-for-issues-using-the-text-field`
- `support.atlassian.com/jira/kb/how-to-search-using-statuscategory-statuscategorychangeddate-function-with-jql`
  and the article on `CommentBodyCharacterLimitExceededException`
- `support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account`
- `support.atlassian.com/jira-cloud-administration/docs/edit-a-projects-details`

**Commands run**

- `node packages/extension-kit/dist/cli.js check examples/packages/release --with code=presets/github-issues
  --with plan=presets/jira-issues`: `ok bound (code=@mandate/github-issues, plan=@mandate/jira-issues)`,
  `preset check: PASS`. The two bindings the package had before pass as well. The test "EXT-7 PSET-14 the
  release package binds to GitHub as code and Jira as plan" holds it. With `issues.close_milestone`
  renamed in the Jira preset for a trial, that test failed and named the missing operation.
- `node apps/api/dist/cli.js validate` over the configuration in the package's README with its changes for
  GitHub and Jira, without the hash: valid, 2 connections, 14 operations, 3 roles.
- `pnpm build`, `pnpm typecheck`, `pnpm lint`: exit 0. Unit tests: `packages/extension-kit` 30, `tooling`
  318, `presets/github-issues` 94, `presets/jira-issues` 116, all passed.
- When the presets were written: `pnpm preset:check <dir> --base HEAD~1` PASS for each after its first
  commit and after its correction, and the end-to-end suite of `apps/api` with both registered, 459 tests
  passed.

**The close of the increment.** 2027-01-02, at commit `6d35c68`:

- `scripts/ci.sh`: ADR 0099 has its three runs, one of which failed on a race in
  `tooling/test/tracker-live.unit.test.ts`, the test of the live tracker run. In the last run, with nothing
  replayed from a cache, everything passed: `presets/github-issues` 95 unit tests, `presets/jira-issues` 116,
  `packages/extension-kit` 30, `tooling` 340, and the 459 end-to-end tests of `apps/api`. `b466c49` fixed the
  race later; `scripts/ci.sh` was not run again after it.
- `scripts/acceptance/trackers.sh gitea`: passed its 8 checks. This increment changed lines of the script that
  all trackers share.
- `scripts/acceptance/trackers.sh github` and `jira`, without their variables: printed
  `skipped: no github sandbox configured` and `skipped: no jira sandbox configured`, exit 0. Nothing else of
  them ran.
- `scripts/acceptance/release.sh`, with Gitea as `code` and OpenProject as `plan`: passed its 15 checks, with
  the package at version 1.1.1.
- `scripts/acceptance/demo.sh` failed three times while its stack started, the third time at `b466c49` (ADR 0099).
  After the push the CI job `demo` passed at `6ddfee2`, as did the whole workflow `CI` (ADR 0099).

**Not run**, up to and including the close

- Any request to GitHub's API or to an Atlassian site.
- `presets/github-issues/scripts/record.mjs` and `presets/jira-issues/scripts/record.mjs`. Only their
  replacement functions and their exit without the variables are tested.
- `scripts/acceptance/trackers.sh github` and `jira` against a live system, by hand or in the weekly
  job, which has not run with them. Both know the two and skip without their variables (secrets, in the job).
- `scripts/acceptance/release.sh` with either preset: it knows neither.
- A process or a report of the release package with GitHub and Jira, not even against a fake.
