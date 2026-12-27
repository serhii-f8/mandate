# ADR 0090: A requirement can ask whether a value is among the items of a list read

- Status: Accepted
- Date: 2026-12-27
- Requirements: PRC-2, EXT-4

## Context

The first package written from a requirement with the extension kit alone
(`release`, increment 10) closes a milestone in two trackers when no issue on it is open. The
tracker profile finds issues by a milestone's title and closes a milestone by its ID, so the
process takes both as inputs. Its guard was a count of 0 over the issues found by the title.

A review against the code found that a title that matches no milestone also counts 0: a mistyped
or renamed title made the release look clear, every night, and let the close be prepared for a
milestone that still had open issues. Nothing in the format could tie the title to the record the
ID names. `equals` between a list reference and a value loaded without remark and never held,
because a list is not a value; the author had tried it and could not tell.

## Options considered

1. **A `title` argument on `issues.milestones` in the tracker profile.** The process would read
   the milestone by title and take its ID from the read, and the ID input would go. It changes
   the profile and three presets with their recordings, for one case, and leaves the same hole in
   every other pair of name and ID a package meets.
2. **`equals` between a one-item list and a value holds when the item equals the value.** No new
   key. It gives `equals` two meanings and makes a comparison with a list of two silently false.
3. **A second form of `in`: the value is one of a field over the items of an earlier list read.**
   `{ in: <reference>, of: { from: <read step>, items: <field> } }`. One predicate, general, with
   the semantics its name has. Chosen.

## Decision

`in` takes either `values` (a list of literals, as before) or `of` (a field over the items of an
earlier list read). `of` is checked like every reference: the step is before this one, it is a
list read with declared paging, the field is one the read keeps. It holds when the left value,
which is not a list and not `null`, is strictly equal to one of the items; an empty list, a skipped step and a
read of a single record hold nothing.

`equals` and `in` over a list reference (`items`, `targets`) keep loading and now warn that the
requirement never holds (ADR 0085: a check added to an existing key warns).

The package standards gain the rule behind it (PKG-1): a guard and the write it guards are about
the same thing, and a count of 0 must not be reachable through a name that matches nothing.

## Consequences

- The configuration schema grows additively (1.6.0, already open on this branch). A package that
  uses the form needs a server of 1.6.0; `mandate.sdk` cannot say so, because the connector SDK did
  not change, so the package's README says it.
- A requirement still cannot pick one record out of a list or feed one field of a list into a
  scalar argument: the starter still gives both the title and the ID. That gap stays on the list.
- Runs in progress are unaffected: a run carries the definition it started with, and the
  predicate is evaluated in an activity, not in workflow code.

## Verified

- `packages/core/src/process/references.test.ts`: the form holds for a member and for nothing
  else (empty list, skipped step, single record, unknown step, a list on the left, `7` against
  `"7"`); the field is among those the read keeps.
- `packages/config/src/processes.test.ts`: loads; a step not before, a field not requested, both
  or neither of `values` and `of`, and `of` that is not `items` are refused; the two warnings.
- The kit's content template uses the form and passes the bound check against the Gitea, GitLab
  and OpenProject presets.
