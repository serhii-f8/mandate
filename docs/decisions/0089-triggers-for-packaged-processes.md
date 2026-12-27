# ADR 0089: The installation schedules a packaged process on its `presets` entry

- Status: Accepted
- Date: 2026-12-27
- Amends: ADR 0083, ADR 0081

## Context

ADR 0083 decided that a packaged process carries no trigger: a trigger names a service account
and a time, and both belong to the installation. The loader's refusal said "declare it in the
configuration". The configuration had no such place. A trigger exists only on a process under
`processes`, and a packaged process is not there, so a packaged process could be started by a
person and by nothing else. The release package of this phase needs a nightly check.

## Options considered

1. **Let the package carry triggers.** It would name a service account of an installation it has
   never seen, or a placeholder the installation must map: a second binding mechanism for one key.
2. **A top-level `triggers` list in the configuration**, for any process. Two places to schedule a
   process the configuration declares itself, and nothing ties a trigger to the package whose
   pin was reviewed.
3. **`triggers` on the `presets` entry.** Chosen. The entry is already where the installation
   decides everything about a package: the version, the pin, the slots, the prefix.

## Decision

- A `presets` entry takes up to 10 `triggers`: the keys of a process's trigger plus `process`,
  the ID the process has in this installation, after `id_prefix`.
- A trigger may name only a process the entry's package holds. One that names another process,
  or a package without processes, is refused at the entry.
- The process pass receives these triggers beside the process's own and runs one set of checks
  over both (TRG-1). There is no second copy of a check, and the loaded `triggers` map has the
  shape it had: the worker's schedules, the firing and the audit rows read it unchanged.
- A trigger ID is unique across processes and entries; the refusal says where the first is.
- A package still carries no trigger. The refusal now names the entry.
- The configuration schema is 1.6.0: the key is additive.

## Consequences

- A package's processes can run on a schedule without the installation copying them out of the
  package, which would lose the pin.
- Removing the entry's trigger and applying the configuration deletes the schedule, as for any
  trigger (TRG-3).
- A trigger on an entry whose content does not bind is not checked further: the binding's own
  refusals are reported, and the trigger is checked on the next load.

## Verified

- `packages/config/src/package-content.test.ts`, "EXT-7 TRG-1 a presets entry schedules the
  processes its package holds": the loaded trigger, the prefixed ID, every refusal with its path.
- The version gate (`tooling/versioning/semver-gate.mjs`) refused the schema change at 1.5.0 and
  accepts it at 1.6.0.
