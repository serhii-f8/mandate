# ADR 0086: Report views: every attempt on record, a cut names its size, a missing filter input is refused

- Status: Accepted
- Date: 2026-12-27
- Amends: ADR 0082

## Context

Three things in the reports of 1.5.0 answered less than what happened:

- Only a computed report wrote a `report.viewed` row. A view that was denied for a source, whose
  read failed or that was rate limited left the decision rows of its sources and nothing that says
  "this person tried to see this report and got this code". On the page, an exception thrown by the
  reader or the computation reached the framework's default answer, a 500 with no row at all.
- A block over part of its source said "First records only". Whether that part is 100 records or
  5000 changes how the number is read, and the answer did not carry it.
- A `where` may compare a record field with an input. An input that is not required may be left
  out, and then no record matches: the block showed zero, with `complete: true`.

## Options considered

For the missing input:

1. **Treat a comparison with a missing input as "no filter".** The report then shows more than the
   author wrote, to someone who gave less.
2. **Refuse the report definition at load.** It would refuse configurations that 1.5.0 loads
   (versioning rule for a minor release).
3. **Refuse the view and warn at load.** The view is answered `invalid_arguments`; the loader warns
   (ADR 0085) so the author makes the input required.

For the failure row:

1. **Write it in each caller** (tool pipeline and page controller). Two places to keep in step; the
   page was the one that forgot.
2. **Write it in `runReport`**, which both use.

## Decision

- `runReport` writes one `report.viewed` row for every view. A failed view has outcome `error` and
  details `{ code, source?, reason?, error? }`: the code answered, the source where one is to blame,
  the reason code of a denial or a failed read, and for an unforeseen failure the class name of the
  error. None of these is input, upstream text or an error message (SEC-3). The row of a failure is
  best effort: the answer is a refusal either way.
- One exception: a view over the viewer's own report limit writes no row. That limit exists to
  bound what one person can cause, and a row per refused view would turn it into a way to fill the
  audit log.
- Anything thrown inside a view is caught at the top of `runReport` and answered `unavailable`.
- A block that is not complete carries `read`, the number of records read from its source. A
  complete block does not carry it. The tool's text says `first N records only`, and the widget and
  the page `First N records only.`
- A view that does not give an input which a `where` of the report compares with is refused
  `invalid_arguments`, after the viewer's report limit is counted and before any decision or read.
  The outcome then has no `source`; the page answers 400 `invalid_input`. "Compares with" means
  `equals` and `in`. `present` and `absent` over an input ask whether it was given: they have a
  true answer without it and are computed as before.

## Consequences

- The audit log has more `report.viewed` rows. A reader that counted them as "reports shown" must
  filter on outcome `ok`.
- `read` is a new optional field of the tool's structured answer; the widget's schema accepts it.
  A client that validates the answer strictly against the old shape would refuse it.
- A report with an optional filter input that people used without giving it now refuses the view.
  What it showed before was a zero that was not true.

## Verified

- `packages/upstream` `src/report/run-report.test.ts`: the failure rows, the thrown reader and the
  missing input were each seen failing before the change; 25 tests pass after it.
- `apps/api` `src/reports/report-pages.controller.test.ts`: the page's 503 and 429 answers; each
  was seen failing against a controller with its status codes changed.
