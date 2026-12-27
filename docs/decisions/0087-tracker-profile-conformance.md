# ADR 0087: The tracker profile is proven by a suite, and its presets move to it as 2.0.0

- Status: Accepted
- Date: 2026-12-27
- Amends: ADR 0078

## Context

ADR 0078 fixed operation and argument names for presets that bind an issue tracker, so that a
process or a report could be written once and bound to any of them. After 1.5.0 one of the three
tracker presets conformed, and the shipped example package (`examples/packages/issue-triage`)
worked against Gitea only. Four things stood in the way of a package that runs on every tracker:

- Conformance was a table in each README, compared with `preset.yaml` by name only. Nothing ran.
- A record's `id` had the tracker's own type, a number in all three presets, while `ids` takes
  strings. A process step that hands the `id` values of a read to a write (`ids: { from: ... }`)
  passes them unchanged, so the write's schema refused them.
- The profile fixed names, not values, so a package had to know each tracker's word for "open".
- The profile did not say how a read pages, and only one preset declared it; a read that does not
  declare its paging cannot feed a process step or a report (PRC-5).

## Options considered

1. **Leave the profile as a naming convention** and write one package per tracker. Nothing
   breaks; the promise of ADR 0078 stays unkept and every package is written three times.
2. **Bring the presets to the profile as a major version of each, and prove it with a suite.**
   Chosen. Operation and argument names of `gitea-issues` and `gitlab-issues` change one day
   after 1.5.0; one upgrade note lists them.
3. **The same, keeping the old names as aliases.** Both load, the tool list an AI client sees
   doubles, and two contracts stay alive for presets with no known users.
4. **Translate in the platform** (an alias or a value map in the declarative binding). It would
   let a declarative preset conform without code; it is a change to `core` and the configuration
   schema for something three code operations already do. Not built; the limit stays in the
   profile document.

## Decision

- The profile gains `issues.close_milestone`; `issues.milestones` gains `ids`, `open`, `page` and
  `page_size`; `open`, a boolean, is an argument of the two list reads and a field of every issue
  and milestone record; `id` is a string in records too; `issues.search` pages by `page` and
  `page_size` and every other list read declares its paging; a write selects by `ids` only and
  takes its values in `changes`: `changes.labels` of `issues.set_labels` is the complete set, and
  `issues.close_milestone` takes `changes: { open: false }`.
- The values stay in `changes` because the loader takes a manifest's values from one required
  object argument (`values_arg`) or from `records_arg`. The first draft of this decision gave
  `issues.set_labels` a bare `labels` and `issues.close_milestone` no value at all; neither
  loads. A manifest with fixed values, or with a value taken from an argument that is not an
  object, would allow it. That is a change to the configuration schema and to how `core` builds
  a change-set, for an argument a process step writes once; it is not made.
- `@mandate/extension-kit` exports `trackerProfileFindings` and `trackerProfileContract`, with
  `profileOperationsOf` to read the operations of a loaded configuration. `KitOperation` gains the
  optional members `inputSchema`, `paging` and `maxItems`, which the suite reads. The kit moves to
  1.6.0, and the product version with it, because the two are one number.
- The suite throws; it does not register tests. The kit then needs no test framework, and a
  preset's contract test calls it inside a test of its own.
- The suite checks shape, not meaning: risk, argument names and types, the paging declaration and
  the page against the answer limit, the `read_before` of a write, and the types of `id` and
  `open` in one record per read. That `open` is true for exactly the open states of a tracker is
  a case of each preset's contract test.
- PSET-14: a preset that says `conforms` calls the suite in its contract test.
- `gitea-issues`, `gitlab-issues` and `openproject-work-packages` each become 2.0.0.

## Consequences

- A configuration that names an operation or argument of `gitea-issues` 1.x or `gitlab-issues`
  1.0 does not load with their 2.0.0. The platform's promise that a configuration which loaded
  still loads on a minor release holds for the platform; a preset is a package with its own major
  version, and a configuration pins it (`version: ^1.0.0` keeps resolving to nothing newer).
  The presets ship in the repository, so an installation that takes a new image gets 2.0.0 and
  must follow the upgrade note.
- `openproject-work-packages` changes the type of a field (`id`), which a report that compares
  it with a number would notice.
- A new tracker preset has a test to pass instead of a table to fill in.
- An author who built a `KitOperation` by hand is unaffected: the new members are optional.

## Verified

- A probe preset with `labels` as a top-level array and `manifest.values_arg: labels` is refused:
  `manifest.values_arg: must name a top-level object property of input_schema`; one with `ids`
  only: `manifest: must declare exactly one of values_arg and records_arg`
  (`packages/config/src/manifest.ts`). Two agents writing two presets reported it independently.

- The suite run against the unchanged `gitea-issues` 1.1.0 fails with 25 findings (the arguments
  `owner`, `repo`, `numbers`, `number`, `limit`, `with_labels`, `changes`, `comment`; paging by
  `limit`; no paging on `issues.get_many`; no `id`, no `open` in a record).
- `node tooling/versioning/semver-gate.mjs` judges the kit's report "additive change, bump
  1.5.0 -> 1.6.0"; with `inputSchema` required it judged the change breaking.
