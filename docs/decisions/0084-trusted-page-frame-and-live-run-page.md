# ADR 0084: Trusted pages: one frame that names the user, and a run page that follows the run

- Status: Accepted
- Date: 2026-12-27

## Context

The pages for process runs (UI-8) and reports (UI-9) were added with the least markup that showed
their data. Looking at them beside the older pages showed four things a person using them trips
over:

- The run page listed the steps as lines of text. Which step the run stands at, and whether it
  stopped, had to be read out of the words of every line. A running run was read once: the page
  stayed as it was until it was reloaded, while the change-set page of the same run already follows
  its change-set.
- A report's numbers were shown one under another, each at twice the intended size: the section of
  a block and the element inside it share a class name, so the size was applied twice. The bars were
  the browser's own meter, which differs between browsers and ignores the page's colours.
- No page said who is signed in. An approver with two accounts could not tell from the page which
  one a decision would be recorded for. The audit page was linked only from the start page.
- The approval queue showed the expiry as the raw timestamp of the api.

## Options considered

1. **A new visual identity for the pages.** Rejected: the pages already have one (paper, ink and
   one seal colour), approvers know it, and the widgets share its variables with MCP Apps hosts
   (UI-6). The defects are in the newer pages, not in the identity.
2. **Styles only.** It fixes the report numbers and the bars. It cannot mark the step a run stands
   at, cannot name the user and cannot follow a run, because the markup and the reads are missing.
3. **Finish the newer pages in the existing identity, with the markup and the reads they need.**
   Chosen.

For following a run: a server push would need a new route and a connection per open page. The
pages already poll a change-set with `usePolling`, bounded to 30 minutes. The run page uses the
same schedule and the route it already reads: no new route, no new data in the answer.

For naming the user: the name is already in `GET /api/v1/session`. The frame reads it once per page
load instead of threading it through every page; the cost is one small request.

## Decision

- **Frame (UI-10).** One component renders the frame of every page: product name, the pages, the
  audit link only when the session says `viewAudit`, and the signed-in user. It decides nothing;
  the api enforces every page (SEC-1). A failed session read leaves the frame without a name and
  never starts a login: that stays the page's job, so a login is started once.
- **Run page (UI-8).** The steps are a list on one line with a mark per step: done, skipped, the
  step the run stands at (`aria-current="step"`), stopped, not reached. The mark repeats what the
  words say; no state is carried by colour alone. The status of the run is the head of the sheet,
  with the number of steps done. While the status is `running` the page reads the run again with
  `usePolling`; a failed read keeps what is shown, a lost session starts the login, and after 30
  minutes the page offers to check again.
- **Reports (UI-9).** Numbers that follow each other form one row; the order of the report is
  kept. The bar keeps the `meter` element, for its meaning to assistive technology, and takes its
  colours from the same variables as the rest. This is in the shared view, so the widget changes
  with the page.
- **Approval queue.** The expiry is a `time` element: a date a person reads, the exact time in
  `datetime`.

## Consequences

- Every page load makes one more `GET /api/v1/session`.
- An open page of a running run makes a request every 3 to 10 seconds for at most 30 minutes. The
  route is the one the page already used; it is authorized on every call.
- The requirement UI-10 is new; UI-8 and UI-9 say more than before. No route, no tool, no
  configuration key and no versioned interface changes.
- The screenshots of the run page, the report page and the approval queue in the guide are taken
  from the built pages over sample answers of the page API, not from a composed stack.

## Verified

- `pnpm --filter @mandate/web test` and `pnpm --filter @mandate/widgets test`: the new tests failed
  before the change and pass after it.
- The pages were rendered in Chromium (Playwright 1.65.1) in the light and the dark scheme at 1280
  and 390 CSS pixels wide and looked at.
