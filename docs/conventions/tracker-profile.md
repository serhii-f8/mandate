# Operation profile for tracker presets

A convention for presets that bind an issue tracker (ADR 0078). It fixes the operation IDs, the
argument names and the field names a tracker preset offers, so that a process step or a report can
be written once against `<prefix>.issues.search` and bound to any tracker. The platform does not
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
| `milestones.search` | read | `state`, `fields` | `id`, `title`, `state`, `due_on` |

A `write` has a manifest whose `read_before` is `issues.get_many` or `issues.search` (PSET-6).

## Rules

- **`id`** is what identifies an issue to a person in that tracker within its scope: Gitea's issue
  number, GitLab's `iid`, a Jira key. It is a string in `ids`, because target IDs are strings.
- **Scope is one optional argument, `scope`**, a string in the tracker's own form (`owner/repo`, a
  project ID or key), on every operation. A preset may default it from a parameter (ADR 0067). It
  is an argument and not only a connection setting, because a role's scope constraints work on
  arguments (POL-2).
- **The profile fixes names, not values.** `state` carries the tracker's own values, which the
  preset's README lists. A process or a report takes them as inputs.
- **A preset may offer more** operations, arguments and fields than the profile. It may leave a
  profile operation out.
- **A preset does not use a profile name for something else.** An operation called
  `issues.search` that is not the profile's search is a defect. A field or an argument that has a
  profile name with another meaning (an `id` that is not the profile's `id`) is named in the
  `differs` text.

## What a preset's README says

A tracker preset's README has a section headed `## Tracker profile` with one table row per profile
operation, in the order above. The second cell is exactly one of:

- `conforms`: the operation exists with the profile's risk, and every argument it takes is one of
  the profile's arguments for it, or `scope`;
- `differs: <how>`: the operation exists under this or another ID, is split over several
  operations or covers only part of the profile's, and the text says which names differ and what
  is missing;
- `not offered`: the preset has no such operation.

## Tracker presets

The presets this convention applies to: `gitea-issues`, `gitlab-issues`.

## Limits

- **The declarative binding cannot rename a field or an argument, or translate a value.** A
  tracker whose names differ from the profile conforms only through code operations. An alias in
  the request and response mappings would remove that limit; it is not built (ADR 0078).
- **`gitlab-issues` 1.0 does not conform.** It names a project by the argument `project`, an
  issue by `iid`, and offers `issues.list`, `issues.get` and `issues.set_state`.
- **`gitea-issues` 1.x does not conform.** It takes `owner` and `repo` on every call and uses
  `numbers`, `limit` and the field `number`. Bringing it in line renames arguments, which is a
  breaking change and a 2.0 of that preset.
- **No shipped preset conforms yet.** The profile is what a new tracker preset is written to.
