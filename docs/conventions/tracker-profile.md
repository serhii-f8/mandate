# Operation profile for tracker presets

A convention for presets that bind an issue tracker (ADR 0078). It fixes the operation IDs, the
argument names and the field names a tracker preset offers, so that a process step or a report can
be written once against `<prefix>.search` and bound to any tracker. The platform does not
enforce it: `core` knows nothing about trackers. A test compares what each preset's README says
about the profile with the preset's own operations.

The profile is in addition to the [rules for presets](presets.md), which bind every preset.

## Operations

| Operation | Risk | Arguments | Fields of a record |
| --- | --- | --- | --- |
| `issues.search` | read | `q`, `state`, `labels`, `milestone`, `page`, `page_size`, `fields`, `ids` | `id`, `title`, `state`, `labels`, `milestone`, `assignees`, `updated_at`, `url` |
| `issues.get_many` | read | `ids`, `fields` | as `issues.search`, plus `body` |
| `issues.update_fields` | write | `ids`, `changes` (`title`, `state`, `milestone`) | |
| `issues.set_labels` | write | `ids`, `labels` | |
| `issues.comment` | write_opaque | `id`, `body` | |
| `issues.milestones` | read | `state`, `fields` | `id`, `title`, `state`, `due_on` |

A `write` has a manifest whose `read_before` is `issues.get_many` or `issues.search` (PSET-6).

## Rules

- **One namespace, `issues`.** A connection's `operation_prefix` replaces the first segment of
  every operation ID (`issues.search` bound with the prefix `gt` is `gt.search`), so two tracker
  presets in one configuration each get a prefix, and a process names `<prefix>.search`. Two
  operations that differ only in their first segment would become one ID under a prefix and the
  preset would not load; that is why the list of milestones is `issues.milestones`. A tracker
  preset keeps what follows the first segment unique among all its operations.

- **`id`** is what identifies an issue to a person in that tracker within its scope: Gitea's issue
  number, GitLab's `iid`, a Jira key. It is a string in `ids` and in the `id` argument of
  `issues.comment`, because target IDs are strings; in a record it has the tracker's own type.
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

The presets this convention applies to: `gitea-issues`, `gitlab-issues`,
`openproject-work-packages`. The last is the first written to the profile and conforms on every
operation it offers.

## Limits

- **The declarative binding cannot rename a field or an argument, or translate a value.** A
  tracker whose names differ from the profile conforms only through code operations. An alias in
  the request and response mappings would remove that limit; it is not built (ADR 0078).
- **`gitlab-issues` 1.0 does not conform.** It names a project by the argument `project`, an
  issue by `iid`, and offers `issues.list`, `issues.get` and `issues.set_state`.
- **`gitea-issues` 1.x does not conform.** It takes `owner` and `repo` on every call and uses
  `numbers`, `limit` and the field `number`. Bringing it in line renames arguments, which is a
  breaking change and a 2.0 of that preset.
- **A code operation gets no base URL**, so a preset whose tracker gives no web link in its
  answers cannot build `url`.
