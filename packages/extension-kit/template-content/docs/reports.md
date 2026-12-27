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
| `paging: none` | one call | yes, unless the upstream cut the answer |
| no `paging` | one call | never: nothing says it was the whole list |

`max_records` is 5000 unless you set it lower, and never more. A source that has more keeps the
first `max_records` and marks everything computed from it as incomplete. So does a source whose
upstream says there are more records than it returned, and a source that needs more than 100
pages. A tracker that answers the same page twice fails the report (`read_failed`,
`paging_ignored`): its operation declares paging the tracker does not do. Two pages count as
the same only when the records of the page differ from one another, so a source that asks for
`fields: [open]` alone, to count, is read to its end.

The operation must be an HTTP read or a code read. An operation bound to a tool of an upstream MCP
server cannot be a source; the loader refuses it.

### Blocks

A block shows one source. A report has at most 12 blocks.

| Block | Shows | Keys |
| --- | --- | --- |
| `stat` | one number | `count: true`, or `sum: <field>` (records whose field is not a number are left out and counted) |
| `bars` | the number of records per value of a field | `count_by: <field>`; at most 50 bars, largest first, the rest summed as "other" |
| `table` | the records as rows | `columns: [<field>, ...]`, at most 20; at most 500 rows |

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
row. For a computed report the row has the number of sources and whether the report was complete.
For a view that was refused or failed it has the outcome `error` with the code, the source where
one is to blame, and for an unexpected failure the class of the error. A view over the viewer's own
report limit writes no row. No row holds the input or anything the report showed.

Because nothing is stored, a report cannot show a trend over time.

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
sandbox and compares the report's numbers with what Gitea answers directly.

## See also

- [Configuration](configuration.md#reports): every key.
- [Processes](processes.md): the same references and conditions, for steps that write.

## Background

- [Specification](../SPEC.md), section 5.15: requirements `RPT-1` to `RPT-6`, and `UI-9`.
- [ADR 0082](../decisions/0082-reports.md): why a report is declared and computed as its viewer.
- [`examples/reports/open-issues.yaml`](../../examples/reports/open-issues.yaml): the example of this page in full.
