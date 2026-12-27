# ADR 0092: The semver gate judges a schema that becomes the first of several alternatives additive

- Status: Accepted
- Date: 2026-12-27

## Context

The semver gate (NFR-18) compares the committed configuration schema line by line, each line in
the context of the lines that enclose it. A report source was one shape, a call of a read
operation. Reports over the installation's own record (RPT-7) add a second kind of source, so the
schema of a source became `anyOf` of the old shape and the new one. Every line of the old shape
moved one level down, the gate read each as removed, and it asked for a new major version of the
configuration schema.

The change widens what is accepted: every configuration that was valid stays valid, and the old
shape is in the schema unchanged. The guide's rule for a widening is a minor version. The same
will happen whenever a key that took one shape learns a second.

## Options considered

1. Bump the major version of the configuration schema. It tells every installation its files may
   stop loading, which is false.
2. Avoid `anyOf`: one flat object with `call`, `records` and `window` all optional and the rule
   "exactly one" in code. The published schema would then accept a source with neither, and the
   cap of `max_records`, which differs by kind, would be a changed line anyway.
3. A second list beside `sources` for the new kind. It passes the gate as it is and gives authors
   two lists with one namespace of IDs, for a reason that is the tool's and not theirs.
4. Teach the gate the shape: a schema node that was `S` and is now `{ "anyOf": [S', …] }`.

## Decision

Option 4. Before the line comparison, both reports are parsed when they are JSON. Where a node of
the new report has `anyOf` as its only key, with more than one alternative, and the node at the
same place in the old report had no `anyOf`, the first alternative is read in the node's place.
The comparison then runs as before, so the first alternative is held to every rule the old schema
was held to: a removed or changed line in it is breaking, a constraint added to it is breaking, a
key dropped from its `required` is additive (ADR 0068). Each node read this way counts as one
added line, so the change needs a minor version.

The rule is narrow on purpose:

- the old shape must be the first alternative; in another place the change is judged as before,
  which is breaking;
- `anyOf` must be the node's only key; a constraint beside it applies to the old shape too;
- `oneOf` and `allOf` are not read this way: a value that fits two alternatives of a `oneOf` is
  refused, and `allOf` narrows;
- nothing under `not`, `if` or `oneOf` is read this way: there a wider schema accepts less;
- nothing under `$defs` or `definitions` is read this way: a definition is used wherever a `$ref`
  names it, which may be such a place, and the gate does not follow references;
- nothing under `enum`, `const`, `default` or `examples` is read this way: those hold data;
- a `.d.ts` report is not JSON and is compared as before.

## Consequences

- A key that took one shape can learn a second in a minor version, with the old shape first.
- The gate still sees shapes, not meaning. A consumer that generated a type from the old schema
  gets a union where it had an object; the guide already leaves that case to review, as for a new
  element of an existing `anyOf`.
- The alternatives after the first are not compared with anything: they are new.
- When a report is read this way, both are written again in one form before they are compared.
  The committed reports are written in that form already, so nothing else changes for them.

## Verified

2026-12-27: unit tests in `tooling/test/semver-gate.unit.test.ts` (46 pass) cover the additive
case and its minor bump, a narrowed, changed and removed line inside the first alternative, the
old shape in second place, a constraint beside `anyOf`, `oneOf`, `allOf`, a single alternative,
and a node under `not`, `if` and `oneOf`. Run on the configuration schema of this change, the gate
answers `additive change, bump 1.5.0 -> 1.6.0`; before the rule it answered `breaking change needs
a major bump`.
