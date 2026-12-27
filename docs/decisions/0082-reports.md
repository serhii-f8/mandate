# ADR 0082: Reports: declared read-only views computed as the viewer

- Status: Accepted
- Date: 2026-12-27

## Context

People who run projects and releases want to see state: the open issues of a milestone, what is
waiting for a release. Mandate holds none of that data and must not start to: it is a write layer
in front of the systems that hold it. What it has is read operations that already answer such
questions one call at a time, each authorized per role, scope and field.

A view over those reads must not become a second way in. It may not show a field its viewer's role
denies or a record outside the role's scope, it may not present a number as complete when the read
behind it was cut, and one page view may not cause unbounded upstream calls. The trusted UI is
small on purpose (no third-party code, a strict content security policy, widgets that do no I/O),
and a "dashboard" feature must not change that.

## Options considered

1. **Declared reports, one generic view.** A report names read operations as its sources and
   picks blocks from a closed set (a number, bars, a table). The server computes it on request as
   the viewer. Limited forms; every existing rule keeps holding.
2. **Components supplied by an extension.** A package ships React views. That is third-party
   code in the trusted UI and breaks the content security policy and the widget I/O ban.
3. **Hand the data to an external tool** (Grafana, Metabase). Rich charts and no UI work, but the
   tool reads with one credential, so per-viewer grants are lost unless it re-implements them, and
   nothing shows in the chat.
4. **Store snapshots** to show trends. Mandate would hold business data, with a retention rule
   and a second place where a denied field could end up.

## Decision

Option 1.

- **A report is configuration.** `reports` declares an ID, a title, an input schema, up to 5
  sources and up to 12 blocks. A source is one read operation with arguments of literals and
  `{ input: <name> }` and a record limit (`max_records`, at most 5000). A block is a `stat` (a
  count, or the sum of a numeric field), `bars` (a count per value of a field) or a `table`, each
  over one source, with an optional `where` of the predicates a process uses. There is no
  expression language, no join between sources and no custom component. Adding a report changes
  no code in `api`, `web` or `widgets`.
- **Seeing a report is granted like starting a process.** A role lists the reports it may see
  (`reports`), and the view also needs a grant on every operation the sources read. A report the
  caller's role does not list is, for that caller, a name that does not exist.
- **A report runs as its viewer through the call path of a tool call** (ADR 0079). Each source is
  authorized with the viewer's identity and its real arguments: grant, scope, denied fields,
  `calls_per_minute`, one audited decision each. All sources are authorized before anything is
  read. A report therefore shows nothing its viewer could not read with the operation's tool.
- **All or nothing.** A source that is denied or fails answers the whole report with a code and
  no part of it. A report with a silent hole reads as a smaller number, which is worse than no
  report.
- **Incomplete is said.** A source that declares paging is walked until an empty page or its
  record limit; one that declares `paging: none` is one call; one that declares nothing is one
  call that is always marked incomplete, because nothing says it was the whole list. A block
  over a source that was cut carries `complete: false`, and so does the report; the text, the
  widget and the page all say so.
- **A number is never too high.** A source whose upstream names a total above what was read is
  incomplete. A page equal to the page before it (an upstream that ignores the page argument)
  fails the report instead of being counted again.
- **A view is bounded.** No source is read for more than 100 pages in one view, and a caller may
  view `rate_limits.reports_user_per_minute` reports a minute (default 30), by the tool and the
  page together. With 5 sources that is at most 500 upstream calls per view.
- **Nothing is stored.** The records live for the request. The audit keeps that the report was
  viewed (`report.viewed`, with the number of sources and whether it was complete), never its
  input and never what it showed.
- **Upstream values are text.** Labels and cells have control and format characters removed and
  are cut to 100 characters; a mapping is shown as `(object)`. The view renders text nodes only.
- **One view, two places.** A report is a read-only tool named by its ID, linked to a third
  widget bundle (`report`), and a trusted page (`/app/reports/<id>`) with a form generated from
  the input schema. Both render the same component from the same answer.
- **The page computes with a POST.** The input goes in the body under the CSRF check, so it never
  appears in an address that a proxy or a browser history keeps. A page view spends the user's
  MCP endpoint budget (`rate_limits.mcp_user_per_minute`) like a call of the tool, each source
  the role's `calls_per_minute`, and each view the caller's report limit.

## Consequences

- The forms are few. A trend, a join of two systems or a drill-down cannot be declared. Trends
  need stored snapshots, which is a decision of its own (option 4).
- A report costs upstream calls every time it is opened: up to `max_records / page_size` calls per
  source. The limits above bound it; there is no cache, because a cache would be stored business
  data with its own authorization problem.
- A source must be an HTTP read or a code read. An operation bound to an upstream MCP tool has no
  item shape; the loader refuses it as a source.
- A source at page size 50 holds at most 5000 records in 100 pages; an operation with a smaller
  page size gives a report over fewer records, marked incomplete.
- A field the upstream leaves out counts as absent in a `where`; a mistyped field name in a
  source that does not name its fields as a literal list is therefore not caught by the loader.
- Bars are `<meter>` elements, not a chart library: the bundle stays small and loads nothing.
- The widget bundle list has a third entry; an installation that serves widgets from its own
  directory needs `report.html` there, or the report tool answers text only (MCP-6).
- Configuration schema: `reports` at the top level and on a role are additive (1.5.0).

## Verified

2026-12-27, in Docker: `pnpm lint`, `pnpm typecheck` and the unit tests of every package pass;
`reports.e2e.test.ts` (18 tests: tool and pages against PostgreSQL and a fake upstream) passes;
`scripts/acceptance/reports.sh` on the composed stack against the Gitea sandbox passes, with the
report's numbers compared with what Gitea answers directly.
