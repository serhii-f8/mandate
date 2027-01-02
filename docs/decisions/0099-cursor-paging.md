# ADR 0099: A read may declare that it pages by a cursor, and answers the next one beside its items

- Status: Accepted
- Date: 2027-01-01
- Requirements: PRC-5, PRC-12, PRC-15, RPT-4, PSET-14, NFR-18
- Amends: ADR 0080

## Context

A process and a report read a list to its end, so that neither acts on part of it as if it were all
(PRC-5, RPT-4). `paging` knew two ways to get there: `none`, and a page number with a page size. Both
walks end on an empty page.

GitHub and Jira do not fit. Jira Cloud's current search has no page number: each answer carries a token
for the next page. GitHub's issue list has page numbers, but it mixes pull requests in. A page that
holds only pull requests is empty once they are left out, and would end the walk before the list does.

## Options considered

| | What | Trade-off |
| --- | --- | --- |
| A. Hide the cursor in code | The preset's code walks from the start to page N for each page asked | No platform change. Quadratic; breaks at the code runner's 60 seconds; GitHub's pages of pull requests still end the walk early |
| **B. A cursor form of `paging`** | The read answers its items and an opaque next cursor; the walker hands it back until there is none | An additive change to the SDK, the schema and both walkers. Fits GitHub, Jira and most modern APIs. Chosen |
| C. The search endpoints of GitHub and Jira with page numbers | Where they exist | Jira Cloud's current search has none. GitHub's is capped at 1000 results and rate limited separately |

## Decision

**The declaration.** `paging` has a third form, `{ cursor_arg, page_size_arg, page_size }`. `cursor_arg`
names an optional string argument of the operation: the first page is asked for without it. A form with
both `page_arg` and `cursor_arg` is refused.

**The answer.** An operation mapped to HTTP says where the next cursor is with `response.next_cursor`, a
dotted path like `items` and `total`. A code operation returns `nextCursor` beside its `items`. No cursor
means that there is no further page. The cursor is opaque to the platform.

**The walk.** A process step, its guard and a report source share one walk. The first page is asked for
without a cursor, also when the arguments hold one; the walk ends at the page that answers none. It fails
`paging_ignored` when a page answers a cursor that was already sent in this walk, or when five empty
pages in a row each answer a next cursor. Equal pages do not stop it, as they stop a walk by page number:
short pages are normal by cursor, and two of one record look alike when no field asked for tells them
apart. A page that was cut short ends it as before, whatever cursor it answers: the records cut off are
not behind that cursor. A run keeps its limit of 5000 records. A report source may take 100 pages
whatever its `max_records`, because pages by cursor may be short or empty before the end; by page number
the limit is still derived from `max_records`.

A walk by cursor that ends below the largest total the upstream named is not the whole list: a step and its
guard stop `read_truncated` (code `total_not_reached`), a report source is incomplete. That is what a
mistyped `response.next_cursor` looks like, whose every walk ends after one page. It helps only where the
operation maps a `total`; without one such a walk still looks complete.

A step's walk has no page limit of its own. The record limit and the stop at five empty pages bound it: at
worst four empty pages before each page of one record, about 25,000 calls. A walk whose cursors never end
is therefore always stopped, as failed or as incomplete. So many calls may not fit the 15 minutes of one
attempt; the step is then read again from its first page until the run expires.

**What the loader checks.** The checks of the page form apply, with the same messages and `cursor_arg` in
place of `page_arg`. New ones:

- `cursor_arg` must be an optional string argument.
- An HTTP mapping that pages by cursor needs `response.next_cursor`. Without it every walk would end
  after one page and look complete.
- For the same reason an MCP-backed operation cannot page by cursor: its answer has no place for one.
- `response.next_cursor` on an operation that does not page by cursor is a warning: it is not read.

A read that pages by cursor is a list read: a `value` reference and a `wait_until` refuse it, as they
refuse the page form.

**Versions.** The connector SDK is 1.6.0 and the configuration schema 1.7.0, both additive. A preset that
declares the form says `"sdk": "^1.6.0"`.

**The extension kit** tells a cursor in `cursorPaging`, a member of its own, and leaves `paging` absent. A
third variant of the published type `ProfilePaging` would break code that reads `pageArg` of whatever is
not `none`, and the semver gate refuses it.

## Consequences

- A configuration and a preset that loaded before load unchanged.
- **A manifest selector cannot use a read that pages by cursor.** The selector has page keys of its own
  (`page_arg`, `page_size_arg`), independent of `paging`, and its walk counts pages. It is not changed.
  The loader refuses a selector bound to an operation with cursor paging.
- **A direct call** of such a read answers `next_cursor` in its structured data while there is a further
  page, and a fixed text that names the argument to set. For a page that was cut short the text says only
  to narrow the request: the records cut off are not behind the cursor. The cursor is upstream data: it is not in that
  text, the log or the audit (SEC-5). The JSON block that repeats the structured data holds it too (MCP-4).
- A next cursor that cannot be handed back fails the read `invalid_response`: an object, a negative or
  inexact number, a string over 2048 characters or with a control character, and from code also what JSON
  cannot hold (`NaN`, an infinity, a function). Taken for "no cursor", it
  would end a walk early. `null` and `''` are "no cursor"; a whole number is answered as its digits.
- A binding carries the path of the next cursor only when its operation declares the form (for a code
  operation the fixed name `nextCursor`), so no other read looks for one.
- A create or delete whose `read_before` answers a next cursor fails `incomplete_read`, as one shorter
  than its total does (CS-7, ADR 0071): the record may be on a later page. It is not walked.
  A lookup page (OPS-7) and a verification read (EXE-12) that answer a next cursor are incomplete by the
  same rule, for an update too.
- Code that handles `OperationPaging` must tell three forms apart; `isCursorPaging` does.
- The JSON Schema of the configuration describes `upstream` as an open value, so `next_cursor` does not
  appear in it. The loader checks the key.

## Verified

2027-01-01, as committed with `cebf95f` and `dfb39de`, against a fake upstream; no live system was called:

- `pnpm --filter @mandate/upstream test`: 342 tests passed. The walk of a step and of a report source:
  the cursors sent, the end, a cursor that comes back at once or later, four and five empty pages, pages
  that look alike, a cut page that answers a cursor, the record and page limits. The tests of the
  page-number walk are unchanged and pass.
- `pnpm --filter @mandate/worker test:int`: 31 files, 386 tests passed, the replay of every committed
  workflow history among them. `cursor-paging.int.test.ts` reads an operation mapped with
  `response.next_cursor` through the production reader and adapter. A process wrote every record of three
  pages, the second of them empty. Its guard found a record that had appeared behind an empty first page,
  and nothing was written. A report over the same read was complete.
- The unit suites of `packages/testing` (368), `packages/config` (871), `packages/extension-kit` (29) and
  `tooling` (315) passed.
- `pnpm build`, `pnpm typecheck`, `pnpm lint`: exit 0. `node tooling/versioning/api-report.mjs <name> --check`
  for the four reports: current. `node tooling/versioning/semver-gate.mjs`: all four changes additive.

**The close of the increment.** 2027-01-02, at commit `6d35c68`, on WSL 2 with Docker Desktop:

- `scripts/ci.sh`, run in a container, three times:
  - With Turborepo's cache: passed. Lint, type-check, build and unit tests were replayed from the cache;
    the integration and end-to-end tests ran.
  - With `TURBO_FORCE=true`, so that nothing is replayed: **failed** at the unit tests. All 340 tests of
    `tooling` passed, but Vitest caught an unhandled `write EPIPE` from `tooling/test/tracker-live.unit.test.ts`.
    Its helper wrote to the standard input of a script that may already have ended, and did not handle
    that error. The steps after the unit tests did not run.
  - With `TURBO_FORCE=true` again, nothing changed: passed. Among the unit tests: `packages/core` 703,
    `packages/adapters` 490, `packages/upstream` 345, `packages/config` 871, `packages/testing` 372, `apps/api`
    1010, `apps/worker` 160, `tooling` 340. Integration tests: `apps/worker` 386, the replay of
    every committed workflow history among them, `packages/db` 443, `packages/adapters` 35. End-to-end tests of
    `apps/api`: 459. 26 unit tests are skipped without a live sandbox: 17 of `gitea-issues` and 9 of `magento2-catalog`.
  - That test file alone, 20 more times: no failure.
  - The race was fixed after these runs, in `b466c49`: the helper ignores `EPIPE` and no other error, and a test
    that showed `write EPIPE` before the fix holds it. After it the file passed 10 of 10 runs and the `tooling`
    suite its 341 tests. `scripts/ci.sh` was not run again, with or without the cache, after `b466c49`.
- `scripts/secret-scan.sh`: no leak found.
- `scripts/acceptance/process.sh` (12 checks), `reports.sh` (14) and `packages.sh` (8), against the Gitea
  sandbox: passed. Gitea's preset pages by number, so these show that the older walk still works. They do not
  exercise a cursor.
- `scripts/acceptance/demo.sh` **failed, three times**: twice at `6d35c68` and once at `b466c49`, the third
  time with no other test of this project running, but with the containers of other projects up. It has not
  passed on this increment. Each time the images were built (`demo-built`) and `demo-up` failed: Gitea did not
  become healthy in the time its health check allows, about two minutes, and the checks after it did not run.
  Gitea's log stops each time where it opens its new SQLite database.
  - The likely cause is this machine's slow disk; that is not proven. PostgreSQL in the same stack needed 21 s,
    23 s and 22 s to sync one checkpoint. The same Gitea image alone, without Mandate, was healthy after 93 s on
    a disk volume and after 3 s in memory, one run each. In this increment only the product version changed in
    the demo's Compose files.
  - For comparison, `demo.sh` was not run today at a commit of 1.7.0. The CI job `demo` has not run on these commits.

Not run: a walk by cursor against a live system, GitHub and Jira included (ADR 0100), and the acceptance scripts
not named here or in ADR 0100.

**After the push (2027-01-02).** `feat/phase-3` was pushed at `6ddfee2` and the workflow `CI` ran on it on
GitHub: all eleven jobs that a push starts passed, among them `lint, type-check, build, tests` (the first full
run after `b466c49`) and `demo acceptance (NFR-21)`, which ran `scripts/acceptance/demo.sh` in under four
minutes. So the demo works at this commit, and its three failures above belong to the machine they ran on.
The two jobs that only a schedule or a hand starts were skipped: the weekly tracker run and the release
package run. Nothing has run against GitHub or Jira.
