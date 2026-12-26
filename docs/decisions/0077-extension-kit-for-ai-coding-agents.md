# ADR 0077: Extension kit for AI coding agents

- Status: Accepted
- Date: 2026-12-26

## Context

Extending Mandate for one organization mostly means writing a preset: operations, input schemas,
mappings and manifests for a system that organization uses. That work is declarative, has a
template (`examples/preset-template`) and an acceptance test (the contract test, NFR-17), so it is
work an AI coding agent can do and a person can review. What was missing is written rules an agent
can follow, a procedure, and one command that says whether the result is acceptable.

`@mandate/connector-sdk` is private and the template depends on workspace packages
(`@mandate/config`, `@mandate/adapters`, `@mandate/testing`), so today a preset can be built and
tested only inside this repository.

The specification lists "a skills or prompt registry beyond per-operation descriptions" as out of
scope. That line is about what the server offers to AI clients.

## Options considered

1. **A kit inside this repository:** binding standards, agent skills and a check command. The agent
   works in a checkout, in a new directory under `presets/`.
2. **Publish the SDK and the test helpers first** and give extension repositories their own kit.
   This is a distribution project: public packages, a version policy for them, a registry.
3. **A scaffold command in the `mandate` command line.** New behaviour of the server's command line
   for what copying `examples/preset-template` already does.

## Decision

Option 1.

- **Standards** are `docs/conventions/presets.md`, rules `PSET-1` to `PSET-13`, plain Markdown that
  any agent or person can read **(call)**.
- **Skills** are `.claude/skills/write-preset` and `.claude/skills/review-preset`. They are thin
  procedures over the standards, the presets guide and the template; Claude Code skills are the
  first wrapper, not the only possible one **(call)**. They are files for coding agents working on
  the repository. The server does not read or serve them, so the out-of-scope line stands, and
  `docs/SPEC.md` section 8 now says so.
- **The check command** is `pnpm preset:check <preset-dir>`, repository tooling under
  `tooling/extension-kit/`, not part of the `mandate` command line **(call)**. It accepts a preset
  when the package and its input schemas meet the mechanical rules (PSET-1, PSET-4), no file
  outside the package changed against a base commit or in the working tree except
  `pnpm-lock.yaml` (PSET-11; a comparison git cannot make refuses the check, it does not pass it), the package's type-check, lint and
  contract test pass, and `mandate validate` accepts a configuration that binds it. The other rules
  are checked in review.
- **Acceptance** is a demonstration, not an evaluation harness: an agent with only the kit writes
  an OpenAPI-bound preset for a system the repository has not seen, a person edits nothing in the
  package, and the check passes. A failure changes the kit and the demonstration is repeated.
- The shipped presets stay in the image. They do nothing unless a configuration names them.
- Option 2 is deferred to the work on extension packages. Option 3 is not built.

The requirement is NFR-19.

## Consequences

- An agent can add an integration without touching `core`, `api` or `worker`, and the command
  refuses a change that does.
- Nothing outside this repository can use the kit yet.
- Ten of the thirteen rules depend on review. The review skill lists every rule so none is skipped
  silently, but it is a model's reading, not a proof.
- The kit changes no versioned interface (NFR-18) and no behaviour of the server.
- When the standards change, the skills and the check change in the same commit; a test ties the
  rule IDs the skills name to the standards.

## Verified

2026-12-26, by demonstration. A fresh coding agent, given only the requirement in three sentences,
the path of the OpenAPI document and "use the write-preset skill", wrote a preset for GitLab issues
(two reads, an opaque create, an opaque comment, and a code write that closes or reopens an issue).
GitLab was taken because no tracker had been named; its OpenAPI 3 document is public. A second
fresh agent then reviewed the preset with the review-preset skill. Nobody edited either preset by
hand. No call was made to a GitLab instance: the recordings are written from the spec.

| Attempt | `pnpm preset:check` | Outside the package | Review findings | What it changed in the kit |
| --- | --- | --- | --- | --- |
| 1 | PASS (40 tests) | `pnpm-lock.yaml` only | 1: a field list without `maxItems` (PSET-4), which the check let through and the template had too | The check requires a bound on arrays, and PSET-4 accepts unique items of an enum as one. PSET-2 says the reduced spec stays valid OpenAPI and its licence is named. PSET-5 covers a create whose identifier the upstream assigns and text the upstream runs. The skill covers the order of install and test, the scaffolding of a code operation, a credential other than bearer, and not committing. The configuration reference was corrected for `scope_args` and gained the `$` value of `response.items` |
| 2 | PASS (36 tests) | `pnpm-lock.yaml` only | 1: strings bounded by an anchored pattern and no `maxLength` (PSET-4) | Nothing in the check. The reference now says that a body is one template value and that scope is compared strictly |

Setting up the demonstration also found that the check reported "git failed" when the listing of
untracked files passed one mebibyte; that is fixed with a test.

Left open:

- The check does not require `maxLength` on strings, because `presets/gitea-issues` 1.x has strings
  bounded by a pattern only. The rule and the shipped preset disagree until one of them changes.
- The licence of GitLab's OpenAPI document is CC BY-SA 4.0. Whether a file reduced from it may be
  vendored in an Apache-2.0 package is the owner's decision; the preset is not merged.
- The kit gives no guidance on testing an opaque write, has no tool to reduce a large spec, and has
  no rule on a `maximum` for integers.
- A mapping cannot rename a field or translate a value, so a state read as `state` and written as
  `state_event` needed a code operation. That is a limit of the platform, not of the kit.
- Both presets are kept on local branches (`demo/gitlab-issues-attempt-1`, `demo/gitlab-issues`)
  for the owner to keep or discard.
