# Operation profile for tracker presets

A convention for presets that bind an issue tracker (ADR 0078). It fixes the operation IDs, the
argument names and the field names a tracker preset offers, so that a process step or a report can
be written once against `<prefix>.search` and bound to any tracker. The platform does not
enforce it: `core` knows nothing about trackers. A preset that states the profile proves it in its
contract test, with the suite of the extension kit (ADR 0087, [PSET-14](presets.md)), and a test
compares what each preset's README says about the profile with the preset's own operations.

The profile is in addition to the [rules for presets](presets.md), which bind every preset.

## Operations

| Operation | Risk | Arguments | Fields of a record |
| --- | --- | --- | --- |
| `issues.search` | read | `q`, `state`, `open`, `labels`, `milestone`, `page` (or cursor), `page_size`, `fields`, `ids` | `id`, `title`, `state`, `open`, `labels`, `milestone`, `assignees`, `updated_at`, `url` |
| `issues.get_many` | read | `ids`, `fields` | as `issues.search`, plus `body` |
| `issues.update_fields` | write | `ids`, `changes` (`title`, `state`, `milestone`) | |
| `issues.set_labels` | write | `ids`, `changes` (`labels`) | |
| `issues.comment` | write_opaque | `id`, `body` | |
| `issues.milestones` | read | `state`, `open`, `ids`, `fields`, `page` (or cursor), `page_size` | `id`, `title`, `state`, `open`, `due_on` |
| `issues.close_milestone` | write | `ids`, `changes` (`open`) | |

A `write` on issues has a manifest whose `read_before` is `issues.get_many` or `issues.search`
(PSET-6); that of `issues.close_milestone` is `issues.milestones`.

## Rules

- **One namespace, `issues`.** A connection's `operation_prefix` replaces the first segment of
  every operation ID (`issues.search` bound with the prefix `gt` is `gt.search`), so two tracker
  presets in one configuration each get a prefix, and a process names `<prefix>.search`. Two
  operations that differ only in their first segment would become one ID under a prefix and the
  preset would not load; that is why the list of milestones is `issues.milestones`. A tracker
  preset keeps what follows the first segment unique among all its operations.

- **`id`** is what identifies an issue to a person in that tracker within its scope: Gitea's issue
  number, GitLab's `iid`, a Jira key. It is a string everywhere: in `ids`, in the `id` argument of
  `issues.comment` and in every record, also where the tracker's own value is a number. The `id`
  values of a read can then be handed to `ids` as they are, which is how a process step selects
  what a write changes. The same holds for the `id` of a milestone.
- **`open`** is a boolean. As an argument of `issues.search` and `issues.milestones` it selects
  the open ones (`true`) or the closed ones (`false`); left out, both are answered. As a field it
  is in every record of `issues.search`, `issues.get_many` and `issues.milestones`. The preset
  maps it to the tracker's states and its README says how. `state` stays beside it, with the
  tracker's own values. A process or a report written to the profile filters and counts by `open`
  and never names a state.
- **Paging.** `issues.search` declares `paging` and pages by `page` and `page_size`, or by
  `cursor` and `page_size` ([processes](../guide/processes.md)), and its page is no larger than one
  answer may hold (`response.max_items`). Every other list read declares `paging` too: one of the
  two forms, or `none` when the tracker answers the whole list at once. A read that does not say
  how it pages cannot feed a process step or a report. `cursor` is the alternative to `page`, for a
  tracker that names the next page by a string: an operation takes one of the two, never both, and
  a README does not list the other under `without`.
- **A write takes its values in `changes`**, a required object with the keys the table names. A
  manifest takes the values of a change-set from one object argument (`values_arg`), so a value
  cannot be an argument of its own and cannot be implied by the operation's name.
- **`changes.labels` of `issues.set_labels`** is the complete set of labels the issues have
  afterwards, not labels to add.
- **`issues.close_milestone`** sets each milestone in `ids` (1 to 20) to the tracker's closed
  state. `changes` is `{ open: false }`, and `false` is the only value the schema allows. Its
  manifest shows `open` before and after, verifies after, and rolls back by reopening a milestone
  that was open before; one that was closed already has no change and stays closed. A tracker
  with more than two states says in its README what a rollback restores. A preset may leave the
  operation out.
- **A write selects by `ids` only.** A selector beyond `ids` on a write (all issues with a label,
  say) is not a profile argument; a process reads first and hands the `id` values on.
- **`labels` of `issues.search`** finds the issues that carry all of the names. A name the
  tracker does not know finds nothing; a preset does not pass on a tracker's habit of dropping an
  unknown name and answering everything.
- **`milestone`** is the milestone's title, as an argument and as a field, or null for none. A
  tracker that allows several milestones on one issue must not show such an issue as having none:
  the README says what the preset does with it. `openproject-work-packages` returns the list of
  titles for such a work package, so a caller of a conforming preset can still meet a list here.
- **`body`** of `issues.comment` is the comment's text, a string.
- **`url`** is the issue's page for a person. A preset leaves it out when the tracker's API gives
  no such link.
- **`ids` on `issues.search`** may be left out when `issues.get_many` is offered.
- **Scope is one optional argument, `scope`**, a string in the tracker's own form (`owner/repo`, a
  project ID or key), on every operation. A preset may default it from a parameter (ADR 0067). It
  is an argument and not only a connection setting, because a role's scope constraints work on
  arguments (POL-2). A write with a manifest may require it: the manifest's scope check fails
  closed on a missing argument.
- **The profile fixes names, not values.** `state` carries the tracker's own values, which the
  preset's README lists. A process or a report takes them as inputs.
- **A preset may offer more operations and fields** than the profile, and may leave a profile
  operation out. An operation that takes an argument the profile does not have for it `differs`:
  a caller written to the profile would not know to send it.
- **A preset does not use a profile name for something else.** An operation called
  `issues.search` that is not the profile's search is a defect. A field or an argument that has a
  profile name with another meaning (an `id` that is not the profile's `id`) is named in the
  `differs` text.

## What a preset's README says

A tracker preset's README has a section headed `## Tracker profile` with one table row per profile
operation, in the order above. The second cell is exactly one of:

- `conforms`: the operation exists with the profile's risk, every argument it takes is one of the
  profile's arguments for it, or `scope`, and every argument and field it offers has the profile's
  meaning;
- `conforms, without: <names>`: the same, and the listed profile arguments and fields are not
  offered, because the tracker has no such thing. A caller that needs one of them cannot use this
  preset for it;
- `differs: <how>`: the operation exists under this or another ID, is split over several
  operations or covers only part of the profile's, and the text says which names differ and what
  is missing;
- `not offered`: the preset has no such operation.

## Tracker presets

The presets this convention applies to: `gitea-issues`, `github-issues`,
`gitlab-issues`, `jira-issues`, `openproject-work-packages`. Each conforms on every operation it
offers and proves it with the suite below: `github-issues` and `jira-issues` from their 1.0.0, the
others from their 2.0.0.

## The suite

`@mandate/extension-kit` exports `trackerProfileContract(input)`, which throws with one line per
difference, and `trackerProfileFindings(input)`, which returns them. The input is the preset's
operations (those of `loadPreset`, or `profileOperationsOf(configuration, connection)` for a
configuration loaded with `@mandate/config`), one record per read operation as the preset answered
it for a recording, read with `id` and `open` among its fields, and the prefix when the preset is
bound under one. For every operation with a profile name the suite checks the risk; that each
argument is one of the profile's for it, or `scope`, with the profile's type; that the arguments
every call sends are there (`fields` on a read, `ids` on `get_many` and on a write, `changes` on a
write, `id` and `body` on a comment) and that nothing else but `scope` is required; the paging
declaration and the page against the answer limit; the manifest's `read_before` of a write; and
that the record's `id` is a string, its `open` a boolean, its `labels`, when it has them, a list
of names and its `milestone` a title or null. It does not check what a value means:
that `open` is true for exactly the open states is a case of the preset's own contract test.

## Limits

- **The declarative binding cannot rename a field or an argument, or translate a value.** A
  tracker whose names differ from the profile conforms only through code operations. An alias in
  the request and response mappings would remove that limit; it is not built (ADR 0078).
- **`gitea-issues` 1.x and `gitlab-issues` 1.0 do not conform.** Their 2.0.0 renames operations
  and arguments; [upgrading](../guide/upgrading.md) lists each old name with the new one.
- **A code operation gets no base URL**, so a preset whose tracker gives no web link in its
  answers cannot build `url`.
