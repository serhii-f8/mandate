# ADR 0093: Reports over the installation's own record are a kind of report source

- Status: Accepted
- Date: 2026-12-27

## Context

Whoever answers for an installation is asked what went through it: how many changes in a quarter,
by which operation, how long approval took, how the decisions fell, what was rolled back. The
answers are in the installation's own tables. The audit page shows single events and a filter; it
counts nothing. Reports (ADR 0082) count, draw bars and list rows, but only over what an upstream
read operation returns.

The questions differ between installations (per week or per day, by operation or by requester,
only one process), and the people who ask them want the rows in a spreadsheet.

## Options considered

**Where the numbers come from**

1. A fixed "Activity" page with the charts we choose. Nothing to configure, and every question we
   did not choose is a feature request.
2. Built-in read operations (`mandate.changesets.search`) that a report calls like any other. It
   makes the record a tool of every MCP client whose role grants the operation, puts paging and
   field denial of an operation in front of a table we own, and the grant of an operation is not
   the rule of the audit log.
3. A second kind of report source, `records: changesets | approvals` with a window, computed by
   the report engine that exists. Blocks, conditions, the page and the audit of a view stay as
   they are.

**How they are computed**

1. SQL aggregates per block, generated from the declaration. Fast at any size; a second
   implementation of `where`, `count_by` and "incomplete" beside the one in `core`, to be kept
   equal to it for ever.
2. Rows read into the engine, as upstream records are, with a cap.

**What is read**

1. The audit table. It has every event, in a shape made for reading one event: the facts of one
   change-set are spread over many rows and inside `details`, and retention removes rows (AUD-7).
2. The change-set and approval tables: one row per thing counted, typed columns.

**Who may see it**

1. A new permission, "may view activity reports".
2. The permission of the audit log, `view_audit` (AUD-6).

## Decision

A report source can be `records: changesets` or `records: approvals` with `window: { from, to }`
(RPT-7). It is read as rows from the change-set and approval tables through a port owned by
`core` (`ActivityRecords`) and implemented in `db`; `computeReport` stays pure and treats the
rows as it treats upstream records. The fields are a closed list of columns and values derived
from them. Arguments, item values, comments, display names and file names are not among them, so
a report cannot be used to read what a change contained.

A window is at most 366 days and a source at most 50 000 records, the first by time; beyond that
the report is marked incomplete (RPT-4), as for any source. `avg` joins `count` and `sum`, and
bars over a day or a week are in the order of time, because "time to a decision" and "per week" are
what the questions ask for.

A report with such a source is computed only for a viewer one of whose roles has `view_audit`,
and it is offered on the trusted pages only, never as a tool. The records name who asked and who
decided, which is what the audit log shows; a second permission would be a second way to see the
same thing, with its own mistakes to make. The check is made twice, where reports are listed and
in the runner, so a report that is reached some other way is still refused.

A table of any report can be downloaded as CSV with every row its sources read (RPT-8). The file
is computed by the path of a view, so it holds nothing a view would not show. The text of the
file is written to the response in chunks and never built whole; the records the report read are
in memory while it is computed, as they are for a view, at most 50 000 per source. Nothing is
stored.

## Consequences

- No new tool, no new page and no new permission. One configuration key gains a second shape; the
  configuration schema is 1.6.0 (ADR 0092 for how the gate reads that).
- Migration 0024 adds an index by time to each of the two tables. Both are plain `CREATE INDEX`
  in one transaction: writes to the two tables wait until both are built. On an installation with millions of change-sets,
  upgrade in a quiet hour.
- A report over more than 50 000 change-sets in its window is a lower bound and says so. Narrow
  the window. If installations of that size want exact numbers, aggregates in SQL are the next
  step and can sit behind the same declaration.
- `approval_seconds` is the time to the decision that ended the round, whichever it was. An
  average over it counts rejections and returns unless a `where` on `status` leaves them out.
- The records are read on every view and every download and held in memory meanwhile; nothing is
  cached. The limit of report views per person
  and minute bounds it.
- A change-set removed by retention is no longer counted. The audit log keeps its own rows by its
  own rule.
- **Open for the project owner:** whether `view_audit` is the right gate. A manager who should
  see counts and not the audit log cannot be given this report today. If that is wanted, a role
  key for it can be added without changing a declared report.

## Verified

- Timing, PostgreSQL 17 in a container on a developer laptop, 50 000 change-sets and 100 000
  approval decisions in one window: the change-sets read in about 0.40 s, the decisions in about
  0.13 s, a window of 5 000 change-sets in about 0.04 s. The read is an index-only scan of
  `change_set_created_at_idx` followed by the rows, in pages of 5 000 by key.
- `packages/db/test/integration/activity-records.int.test.ts`: the edges of the window, the
  derived times over one and several approval rounds, the cap.
- `apps/api/test/e2e/reports-activity.e2e.test.ts`: a viewer of the audit log and one who is not;
  a download of 600 rows.
- `scripts/acceptance/reports.sh`: on the composed stack, the report after three prepared
  change-sets counts three, and the file has three lines and the header.
