---
name: review-preset
description: Use when asked to review a preset package in presets/, or before a new or changed preset is committed.
---

# Review a preset

You read; you change no file. The rules are in `docs/conventions/presets.md`. The mechanisms they
refer to are explained in `docs/guide/presets.md` and `docs/guide/configuration.md`.

## Steps

1. Run `pnpm preset:check presets/<dir> --base <commit>` (after `pnpm build`) and keep its full
   output. `<commit>` is the commit the preset's work started from; without `--base` the check
   compares with `main`. A failed check is the first finding; go on with the review anyway. A
   passed check settles only the mechanical part of PSET-1, PSET-4 and PSET-11.
2. Go through every rule below, in order. For each, look at the files named and decide: passed, or
   a finding.
3. Report as described at the end.

## The rules

| Rule | Look at | Ask |
| --- | --- | --- |
| PSET-1 | `package.json` | Is `mandate.sdk` the lowest range that covers the features used, not simply the newest? |
| PSET-2 | `spec/`, `preset.yaml` | Is the spec a file, reduced to the paths used? Does anything fetch a spec? |
| PSET-3 | `preset.yaml`, `src/` | Could a code operation have been a mapping? Does the README say why not? |
| PSET-4 | every `input_schema` | Beyond what the check proves: do strings have `maxLength`, arrays `maxItems`, field lists an `enum`? |
| PSET-5 | every `risk` | Is anything that changes data marked `read`? Is a write that cannot be undone marked `write` instead of `write_opaque`? Is a removal `destructive`? |
| PSET-6 | every `manifest` | `read_before`, `batch_size`, `max_targets`, `rollback` present? Is a create bound to an endpoint that refuses an existing identifier? |
| PSET-7 | `preset.yaml`, `spec/`, `test/`, README | Any token, cookie, real host or real customer data? Does the contract test assert `recordingsFreeOf`? |
| PSET-8 | titles, descriptions, `src/` | Is any text from the upstream used as a description, a name, a path or an instruction? |
| PSET-9 | `test/contract.unit.test.ts`, `test/recordings/` | One recording per operation? A forward case for every write? Does the README say how the recordings were made? |
| PSET-10 | `src/` | Only `ctx.http.send`? Requests built from `records`? Each record write safe to repeat? |
| PSET-11 | `git status`, `git diff main...HEAD --stat` | Anything changed outside the package besides `pnpm-lock.yaml`? |
| PSET-12 | README | Every operation with its risk, the parameters, what cannot be rolled back? |
| PSET-13 | `preset.yaml`, README | Does the preset try to define a role or an approval rule? |
| PSET-14 | README `## Tracker profile`, `test/contract.unit.test.ts` | Does a README that says `conforms` have a contract test that calls `trackerProfileContract` with a record taken from a recording? Is there a case that shows `open` true for an open state and false for a closed one? |

## Report

- The output of `pnpm preset:check`.
- One line per rule, all thirteen: `PSET-n passed`, or `PSET-n finding: <file>:<line> <what is
  wrong and what the rule requires>`. A rule you could not judge is `PSET-n not judged: <why>`,
  never left out.
- Nothing else. Do not fix what you find.
