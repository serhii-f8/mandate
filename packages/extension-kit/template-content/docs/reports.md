# Reports

A report is a read-only view of your systems: how many issues are open, which are waiting for
triage, what a release still holds. You declare it in the configuration. Mandate computes it when
somebody opens it, as that person, from read operations their role already grants, and stores
nothing of what it read.

This page shows how to declare a report, who sees it, and what it shows when something is denied
or cut short.

## Declare a report

```yaml
version: 1
reports:
  - id: issues.overview
    title: Issues of a repository
    input_schema:
      type: object
      additionalProperties: false
      required: [scope]
      properties:
        scope: { type: string }
    sources:
      - id: issues
        call: issues.search
        args: { scope: { input: scope }, fields: [id, open, labels] }
        max_records: 2000
    blocks:
      - stat:
          title: Open issues
          source: issues
          count: true
          where: [{ equals: [{ record: open }, { value: true }] }]
      - bars: { title: Issues by label, source: issues, count_by: labels }
      - table: { title: All issues, source: issues, columns: [id, open] }
```

The full example is `examples/reports/open-issues.yaml`.

### Sources

A source is one read operation. Its arguments are literals and `{ input: <name> }`, where the name
is a required property of the report's `input_schema`. A report has at most 5 sources.

How much a source reads depends on what the operation declares:

| The operation declares | The source reads | Complete |
| --- | --- | --- |
| `paging: { page_arg, page_size_arg }` | page after page until an empty page | yes, unless it reached `max_records` |
| `paging: { cursor_arg, page_size_arg }` | page after page, each asked for with the cursor the one before it answered, until a page answers none | yes, unless it reached `max_records` |
| `paging: none` | one call | yes, unless the upstream cut the answer |
| no `paging` | one call | never: nothing says it was the whole list |

`max_records` is 5000 unless you set it lower, and never more. A source that has more keeps the
first `max_records` and marks everything computed from it as incomplete. So does a source whose
upstream says there are more records than it returned, and a source that needs more than 100
pages. A tracker read by page number that answers the same page twice fails the report
(`read_failed`, `paging_ignored`): its operation declares paging the tracker does not do. Two pages
count as the same only when the records of the page differ from one another, so a source that asks for
`fields: [open]` alone, to count, is read to its end. A tracker read by cursor fails the report the same
way when it answers a cursor that was already sent, or five empty pages in a row with a cursor each.

The operation must be an HTTP read or a code read. An operation bound to a tool of an upstream MCP
server cannot be a source; the loader refuses it.

### Blocks

A block shows one source. A report has at most 12 blocks.

| Block | Shows | Keys |
| --- | --- | --- |
| `stat` | one number | `count: true`, `sum: <field>` or `avg: <field>` (records whose field is not a number are left out and counted; an average says over how many records it is, and over none it is shown as no number) |
| `bars` | the number of records per value of a field | `count_by: <field>`; at most 50 bars, largest first, the rest summed as "other". Over a day or a week of the installation's own record: in the order of time, the latest 50 |
| `table` | the records as rows | `columns: [<field>, ...]`, at most 20; at most 500 rows are shown, and the page offers every row [as a file](#download-a-table) |

Every block takes `title`, `source` and an optional `where`: a list of conditions that must all
hold for a record to count. A condition is one of `present`, `absent`, `equals` and `in`, over
`{ record: <field> }` (a field of the record) and `{ input: <name> }`:

```yaml
where:
  - { equals: [{ record: state }, { value: open }] }
  - { in: { record: priority }, values: [high, urgent] }
  - { present: { record: milestone } }
```

An input that an `equals` or `in` condition compares with should be `required` in the report's
`input_schema`. A view that does not give it is refused (`invalid_arguments`): compared with
nothing, no record would match and the report would show a zero that looks like an answer. The
loader warns about such a condition over an input that is not required. `present` and `absent`
over an input ask whether it was given, so they work with an optional input.

A field with a list value (labels) counts once per value in `bars` and is shown comma-separated
in a table. A missing or empty value is `(none)` in `bars`. There is no condition for "the list
contains"; filter with the operation's own argument in a second source instead, as the example
does for the label `triage`.

When a source names its fields with a literal list (the operation's `fields_arg`), the loader
checks that every field a block uses is among them.

## Report on what went through Mandate

A source can read the installation's own record instead of an upstream system: the change-sets
that were prepared, or the approval decisions that were made, in a window of time.

```yaml
reports:
  - id: activity.overview
    title: Activity of a period
    input_schema:
      type: object
      additionalProperties: false
      required: [from, to]
      properties:
        from: { type: string, maxLength: 40 }
        to: { type: string, maxLength: 40 }
    sources:
      - { id: changes, records: changesets, window: { from: { input: from }, to: { input: to } } }
      - { id: decisions, records: approvals, window: { from: { input: from }, to: { input: to } } }
    blocks:
      - stat: { title: Changes, source: changes, count: true }
      - stat: { title: Seconds to a decision, source: changes, avg: approval_seconds }
      - bars: { title: Changes per week, source: changes, count_by: created_week }
      - bars: { title: Decisions by outcome, source: decisions, count_by: decision }
```

The full example is `examples/reports/activity.yaml`.

`window` is `from` (included) to `to` (not included). Each is a date, `2026-01-01`, which is the
start of that day in UTC, or an instant with its offset, `2026-01-01T09:00:00+01:00`; a literal
or an `{ input: <name> }` that the input schema requires. A window is at most 366 days. A view
whose input gives no date, a day or an hour that does not exist, an empty window or a longer one
is refused (`invalid_input`).

`max_records` is 50 000 unless you set it lower. A window that holds more keeps the first by time
and the report says it is incomplete. Narrow the window for an exact number.

The fields are fixed. A block that names another is refused when the configuration loads.

| `records: changesets` | Meaning |
| --- | --- |
| `id`, `operation`, `connection`, `requester`, `client_id`, `action` | What was prepared, by whom (the subject), through which client |
| `status`, `error_code` | Where it stands now |
| `items`, `items_written`, `items_failed` | Its counts |
| `process` | The process, when the change-set is a step of a run |
| `created_at`, `created_day`, `created_week` | When it was prepared; the day in UTC; the ISO week (`2026-W53`) |
| `submitted_at`, `decided_at`, `approval_seconds` | The last approval round: when it was submitted, when the decision that ended it was made (its last approval, a rejection or a return), and the seconds between. Absent while the round is open, after it ran out, and when the change-set was started without approval |
| `execution_started_at` | When it began to execute |
| `rolled_back` | `true` when its status is `rolled_back` |

| `records: approvals` | Meaning |
| --- | --- |
| `changeset_id`, `operation` | What was decided on |
| `round`, `step`, `role` | Where in the approval |
| `approver`, `decision`, `channel` | Who decided (the subject), how, and where: on the page or in the widget |
| `items` | The number of items decided on |
| `ts`, `day`, `week` | When |

No field is an argument, an item's value, a comment or a file name: such a report says what was
done and by whom, not what a change contained.

**Who sees it.** These records name who asked for a change and who decided, as the audit log does.
So a role must list the report **and** have `view_audit: true`. The report is on the trusted
pages only; it is never a tool of an MCP client. A role that lists it without `view_audit` loads
with a warning and does not see it. Reading these records calls no operation, so it needs no
grant and spends no `calls_per_minute`.

## Download a table

Under every table that has rows the page offers **Download CSV**. The file holds every record
the table matches, not only the 500 rows on the page, for the input the report on the page was
computed with. It is computed again for the download, by the same rules as a view, so it holds
nothing the page would not show; a refusal is said beside the table and no file is saved.

The file is UTF-8 with a byte order mark, opens in a spreadsheet, and guards every cell against
being read as a formula. When its source was cut, the page says so and the last line of the file
says how many records were read. The widget in an MCP client has no download.

## Who sees a report

A role lists the reports it may see:

```yaml
roles:
  - id: issue_reader
    grants:
      - { operation: issues.search, scope: { scope: [acme/website] } }
    reports: [issues.overview]
```

Seeing a report needs both: the role lists it, and the role grants every operation its sources
read. A person with such a role finds the report

- as a read-only tool named by its ID (`issues.overview`) in their MCP client, shown as a widget
  where the client renders widgets and as text everywhere;
- under **Reports** on the trusted pages (`/app/reports`), with a form for its input.

![A report on its page: the form of its input, four numbers, bars by label and a table](images/report.png)

For anyone else the report does not exist: it is not listed, and calling it answers as an unknown
tool.

## What a report may show

A report runs as the person who opens it. Each source is authorized like a call of the operation's
tool by that person, with the real arguments: the grant, its scope, the fields it denies and the
role's `calls_per_minute`. So a report never shows what its viewer could not read with the tool.

A report is shown whole or not at all:

| What happened | The tool answers | The page answers |
| --- | --- | --- |
| A source is denied (scope, a denied field, no grant) | error `policy_denied`, the source and the reason code | 403 `policy_denied` |
| A source could not be read | error `read_failed`, the source and a code | 502 `read_failed` |
| The input makes invalid arguments for a source, or lacks an input a `where` compares with | error `invalid_arguments` | 400 `invalid_input` |
| The report could not be computed or audited | error `unavailable` | 503 with `Retry-After` |
| The role's `calls_per_minute` or the viewer's report limit is used up | error `rate_limited` | 429 with `Retry-After` |

An answer that is not the report carries a code and nothing of the report.

A report that is over part of a source says so: `complete: false` on the block and on the report,
and on the block `read`, the number of records that part is. The text says "first 5000 records
only", and the widget and the page show the same notice. Treat such a number as a lower bound.

## What is kept

Nothing a report reads is stored; it is computed again every time it is opened. The audit log
keeps, for each view, one decision for the report, one decision per source and one `report.viewed`
row. A download writes `report.exported` in its place, with the table and the number of rows.
For a computed report the row has the number of sources and whether the report was complete.
For a view that was refused or failed it has the outcome `error` with the code, the source where
one is to blame, and for an unexpected failure the class of the error. A view over the viewer's own
report limit writes no row. No row holds the input or anything the report showed.

Because nothing is stored, a report over an upstream system cannot show a trend over time. A
report over [what went through Mandate](#report-on-what-went-through-mandate) can: those records
are the installation's own.

## Cost and limits

Opening a report calls the upstream system: one call per page of every source. Keep `max_records`
as low as the question allows, and prefer the operation's own filters to a `where`.

| Limit | Default | What it bounds |
| --- | --- | --- |
| `rate_limits.reports_user_per_minute` | 30 | Report views per person and minute, by the tool and the page together |
| 100 pages per source | fixed | Upstream calls of one source in one view |
| The role's `calls_per_minute` | none | Each source counts once, like a call of its operation |
| `rate_limits.mcp_user_per_minute` | 300 | A view on the page counts like a call of the tool |

## Prove it

`bash scripts/acceptance/reports.sh` runs the example on the composed stack against the Gitea
sandbox and compares the report's numbers with what Gitea answers directly. It then prepares
three changes, opens `examples/reports/activity.yaml` as a viewer of the audit log, and checks
the count and the downloaded file against the database.

## See also

- [Configuration](configuration.md#reports): every key.
- [Processes](processes.md): the same references and conditions, for steps that write.

## Background

- [Specification](../SPEC.md), section 5.15: requirements `RPT-1` to `RPT-8`, and `UI-9`.
- [ADR 0082](../decisions/0082-reports.md): why a report is declared and computed as its viewer.
- [ADR 0093](../decisions/0093-reports-over-the-installations-record.md): why the installation's own record is a kind of source, and who may see it.
- [`examples/reports/open-issues.yaml`](../../examples/reports/open-issues.yaml): the example of this page in full.
- [`examples/reports/activity.yaml`](../../examples/reports/activity.yaml): a report over the installation's own record.
