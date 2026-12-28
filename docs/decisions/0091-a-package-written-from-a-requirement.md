# ADR 0091: A package of processes is written from a requirement, by a procedure the kit ships

- Status: Accepted
- Date: 2026-12-27
- Requirements: EXT-4, EXT-5, EXT-7, NFR-19
- Builds on: ADR 0077, ADR 0083, ADR 0089, ADR 0090

## Context

Presets have standards (PSET-1 to PSET-14), a procedure and a check, and an AI coding agent has
written one with them (ADR 0077). Packages of processes and reports (EXT-4) had an example and
nothing else: no rules for what a good one is, no way to check one against the presets it would
be bound to, and no evidence that the format can carry a requirement somebody actually has.

The requirement used as the test, five sentences: no open issue on the milestone in the code
tracker and no open item on the version in the planning tracker; if both hold, close both; each
close approved; every night say whether the release could be closed; show where it stands.

## Options considered

1. **Write the package by hand as a second example.** It would prove that its author, who knows
   the engine, can use the format. It says nothing about the documents.
2. **Have an agent write it with the repository open to it, the design included.** The result
   measures the design's description of the answer.
3. **Have a fresh agent write it from the requirement with the procedure and the kit alone, and a
   second fresh agent review it against the rules and the code.** What the first one has to guess
   and what the second one finds are the findings. Chosen.

## Decision

- **Standards** `docs/conventions/packages.md`, PKG-1 to PKG-8: a write is guarded by a read of
  the same thing in the same run; every stop is explained; nothing of one installation; a slot
  fits every preset of its kind; a number says where it comes from; the README is enough to
  install it and its snippet loads; what could not be said is listed; it passes bound.
- **Procedure** `docs/conventions/write-process.md`, the body of the skill `write-process`;
  the skill `review-package` reads a package against the rules. Both travel with the kit's content
  template (`mandate-kit init --content`), with copies of the guides they refer to.
- **Check** `mandate-kit check --with <slot>=<preset dir>`: the installation's own loader over a
  generated configuration that binds each slot (EXT-5). Not a second implementation of the checks.
- **Reference** `examples/packages/release`, with `scripts/acceptance/release.sh` running it on a
  Gitea and an OpenProject sandbox, weekly in CI.
- A package is accepted when the bound check passes for every binding it names, a review by
  someone who did not write it finds no guard that can pass on wrong data, and its gap list is
  complete. The review is a step of the work, not a formality: both attempts passed the check and
  both had a guard that could pass on wrong data.

## Consequences

What the format cannot say, as the run left it. Each is on the package's own list; the ones marked
*open* are candidates for later work, not commitments.

1. A packaged process could not be scheduled. **Closed** (ADR 0089, EXT-7).
2. A guard that counts records found by a name passed on a name that matches nothing, and nothing
   tied a name to the record an ID names. **Closed** for the tie (ADR 0090). *Open:* the starter
   still gives both the title and the ID; a step cannot pick one record of a list or feed one field
   of a list read into a scalar argument.
3. *Open:* nothing per item. "Comment on every released issue" cannot be written.
4. *Open:* a label cannot be added, only the whole set replaced.
5. *Open:* a check has no result. "Not ready" is a stopped run, which looks like a failure, and
   the message carries the step, not the requirement's code or a count.
6. *Open:* a requirement cannot stand on the read it counts, so a process that only reads ends
   with a read nothing uses.
7. *Open:* no branch and no resume. Two writes in two systems have a half-done state that the
   same process cannot finish.
8. *Open:* a trigger's input is fixed in the configuration, so a schedule follows one release.
9. Guards hold when a write is prepared, not when it is executed after its approval. **Closed**
   since (ADR 0094, PRC-15).
10. A firing that is skipped or refused tells nobody. **Closed** since (ADR 0095, NTF-1).
11. *Open:* the bound check compares literal arguments with the schema only when a step takes no
    reference, and nothing validates the configuration snippet of a README.
12. *Open:* a report states no verdict and combines no two sources.
13. *Open:* `mandate.sdk` cannot say which server version a package needs when the connector SDK
    did not change.
14. *Open, preset:* a milestone record carries no scope, so an OpenProject version shared from
    another project passes the guards and cannot be closed.

The kit no longer runs a `test` script that is the check itself: with the kit installed, the
shipped example started the check without end.

## Verified

- **Attempt 1** (local branch `demo/release-attempt-1`). Bound check PASS for Gitea + OpenProject
  and GitLab + OpenProject; nothing changed outside the package. Review: PKG-1, PKG-2, PKG-7
  failed. The finding that refused it: a milestone title that matches nothing counted as no open
  issue, so the nightly check would have said "could be closed" and the close would have been
  prepared. The author had tried `equals` between a list and a value, could not tell from any
  document whether it holds, and left it out. Twenty-five places where a document made the author
  guess were reported.
- **Between the attempts**: ADR 0090 (`in` with `of`, the warnings), the rules and the procedure
  sharpened (PKG-1, PKG-2, PKG-6, PKG-7, PKG-8; steps 4, 6, 8, 9, 11, 12), the guides completed
  (references inside lists, the order of requirements and skipping, which firings tell nobody).
- **Attempt 2** (local branch `demo/release-attempt-2`). Bound check PASS for both bindings; the
  title is tied to the ID on both sides before the first write and on the planning side before
  the second. Review: no Critical. Corrected by hand afterwards, as a reviewer's pass: the tie on
  the code side before the second write was missing; the snippet lacked `version: 1`; three
  statements about stops were wrong; two limits of OpenProject were not on the list.
- **`scripts/acceptance/release.sh`**, 13 of 13 on its first run at `6be2f8b`: the report shows
  the trackers' own numbers (Gitea 2 open and 1 closed, OpenProject 4 open and 1 closed) and the
  IDs; a title that names nothing stops the close at `code_title_is_not_the_milestone` with no
  change-set; open work stops it at `open_issues`; on the release without open work two
  change-sets, each approved by a second user, close the milestone and then the version, seen
  through each tracker's own API; a rollback of the first while the second stands is refused,
  then both are rolled back in order; the trigger on the `presets` entry started the check as the
  service account and its webhook was told once.
- Not verified: the pair with GitLab as the code tracker beyond the bound check; whether GitLab
  narrows `issues.milestones` by state when IDs are given (one recording, of an open milestone).
