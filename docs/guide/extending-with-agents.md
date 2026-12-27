# Extending Mandate with a coding agent

Most of what an organization adds to Mandate is a preset: the operations for one of its systems.
A preset is declarative, has a template and has an acceptance test, so an AI coding agent can
write it and you can check the result. This page shows how. It assumes you have read
[Presets](presets.md).

## What the kit is

The repository carries three things for this work:

- **Standards.** The binding rules for a preset, `PSET-1` to `PSET-14`, in
  `docs/conventions/presets.md`. They are plain text for people and agents alike.
- **Skills.** Two procedures for Claude Code in `.claude/skills/`: `write-preset` takes an agent
  from an OpenAPI document to a finished preset, `review-preset` goes through every rule and
  reports findings without changing a file. Another agent can follow the same two files.
- **A check.** `pnpm preset:check <preset-dir>` accepts a preset or names what refuses it.

The agent works in a checkout of this repository, in a new directory under `presets/`.

## What you give the agent

- The OpenAPI document of the system, as a file.
- The operations you want, in your own words: what people should be able to look up and change.
- Which of them change data.

You do not give it a credential. A preset never holds one; you enter it on the credential page
when you bind the preset to a connection.

## What the agent does

With Claude Code, ask for the integration and name the skill, for example: "Use the write-preset
skill to add a preset for our ticket system; the spec is in `~/tickets.openapi.json`; we need
search, changing the status and adding a comment."

It copies `examples/preset-template`, reduces the spec, writes the contract test and recordings
first, then the operations, then the README, and runs the check until it passes. When it has no
sandbox to record from, it writes the recordings from the spec and says so in the README.

## What you check before you install it

1. Run the check yourself, after `pnpm build`:

   ```bash
   pnpm preset:check presets/<system>-<area> --base <commit>
   ```

   `<commit>` is the commit the work started from. Without `--base` the check compares with
   `main`; when the base is the current commit it says so, because then only uncommitted changes
   are compared.

   The last line is `preset check: PASS` or `preset check: FAIL`. It checks the package and the
   input schemas, that no file outside the package changed except `pnpm-lock.yaml`, the package's
   type-check, lint and contract test, and that `mandate validate` accepts a configuration that
   binds the preset.
2. Have a second agent review it ("Use the review-preset skill on `presets/<system>-<area>`") and
   read its thirteen lines.
3. Read the preset's README yourself: every operation with its risk, and what cannot be rolled
   back. Check that nothing that changes data is marked `read`.
4. Bind it to a connection and grant its operations in your roles, as [Presets](presets.md)
   describes. The preset grants nothing by itself.

## Limits

- The kit works inside a checkout of this repository only.
- The check covers the mechanical part of three of the thirteen rules: the package fields, closed
  objects in input schemas, and changes outside the package. Everything else depends on the review
  and on you.
- Recordings written from a spec show that the preset sends what the spec describes, not that the
  real system answers that way. Record against a test instance before you rely on a write.
- A preset with a code operation is code you install. Read it like any other code that will run
  in your `api` and `worker`.
- If the agent reports that the platform cannot express a call, that is a finding about the
  platform. Do not let it change files outside the package to get around it.

## Background

- [Preset standards](../conventions/presets.md): the rules the skills and the check enforce.
- [ADR 0077](../decisions/0077-extension-kit-for-ai-coding-agents.md): why the kit lives inside the
  repository and what its check covers.
