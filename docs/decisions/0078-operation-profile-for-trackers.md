# ADR 0078: Operation profile for tracker presets

- Status: Accepted
- Date: 2026-12-26

## Context

Mandate owns no business data. Project management in Mandate is presets for the trackers an
organization already uses. A declared process or a report that works over issues (later
increments of the product direction) names operations of a preset. With two tracker presets
shipped, `gitea-issues` and `gitlab-issues`, the same intent already has two spellings:
`issues.search` with `owner`, `repo` and `numbers` in one, `issues.list` with `project` and `iids`
in the other. Anything written over one would have to be rewritten for the other.

The declarative binding cannot rename an argument or a field and cannot translate a value: a
template is a literal, an argument or a record field (`packages/config/src/upstream-schema.ts`),
and the response mapping projects top-level keys. GitLab reads an issue's state as `state` and
writes it as `state_event`, which already forced one code operation in `gitlab-issues`.

## Options considered

1. **A written convention**: operation IDs, argument names and field names for tracker presets,
   checked by a test against what each preset's README declares. Nothing in `core` changes.
2. **An interface in the connector SDK** (`TrackerPreset`) that the loader checks. This puts a
   business domain into the platform and makes every change to the profile an SDK version.
3. **An adapter layer in configuration** that maps a common vocabulary to each preset's names per
   connection. This is the alias the binding lacks, moved to the operator, and it is new behaviour
   of the configuration schema.
4. **No profile**: each process and report names one preset's operations. Simple, and it makes the
   second tracker a rewrite of everything above it.

## Decision

Option 1. The profile is `docs/conventions/tracker-profile.md`: six operations
(`issues.search`, `issues.get_many`, `issues.update_fields`, `issues.set_labels`,
`issues.comment`, `issues.milestones`), one optional `scope` argument, and names without values.
All six are in the namespace `issues`: `operation_prefix` replaces the first segment of an
operation ID (CONN-8), and two tracker presets in one configuration need a prefix each, so a
second namespace with its own `search` would collide under the prefix.
Each tracker preset's README states per operation whether it conforms, differs or does not offer
it, and `tooling/test/tracker-profile.unit.test.ts` compares a `conforms` or `not offered` row
with the preset's `preset.yaml`.

The alias in the declarative binding is not built here. `gitea-issues` 1.x and `gitlab-issues` 1.0
do not conform and say where they differ. A new tracker preset is written to the profile, with
code operations where its names differ.

## Consequences

- A process or a report can name the profile's operations and be bound to any conforming preset.
  Until a conforming preset exists, that is a statement about the future.
- A tracker whose API names differ needs code operations to conform, which is more code to review
  than a mapping. If that cost recurs, the alias in the binding gets its own decision record and
  an SDK minor version.
- Conformance of the shipped presets is a breaking rename of arguments: a 2.0 of each, decided
  separately.
- The profile is a convention. A preset can claim `differs` for every row and still be accepted;
  the test only keeps a `conforms` claim honest.
- Values are not unified. A process that closes issues takes the tracker's own word for "closed"
  as an input.

## Verified

2026-12-26: the profile test fails without the document and passes with it and with the
`## Tracker profile` section in the README of each listed preset.

2026-12-26, acceptance of the tracker presets: the image was built and a configuration binding
`gitea-issues`, `gitlab-issues` and `openproject-work-packages` was validated in it. Unprefixed it
is refused for duplicate operation IDs, as expected. With a prefix per connection it was refused
again, because the profile's first form named the milestone list `milestones.search`, which
becomes the same ID as `issues.search` under a prefix. The profile was changed to one namespace
and the test now checks that every listed preset stays loadable under a prefix.
