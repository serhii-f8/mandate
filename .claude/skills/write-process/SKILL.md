---
name: write-process
description: Use when asked to write a process, a report or a package of them from a requirement (a procedure across one or more business systems, something to run on a schedule, a status view), or to add one to a package under examples/packages/.
---

# Write a process

The procedure is `docs/conventions/write-process.md`; follow it step by step, in order. The rules
the result must meet are `docs/conventions/packages.md` (PKG-1 to PKG-8). Read both before you
write anything.

In this repository:

- The package goes in `examples/packages/<name>/`. Note `git rev-parse HEAD` before you start.
- The kit's command is `node packages/extension-kit/dist/cli.js` after `pnpm build`
  (outside the repository: `npx mandate-kit`). The presets a slot can be bound to are the
  directories under `presets/`.
- Change nothing outside the package's directory: no preset, no file of `packages/`, `apps/`,
  `docs/` or `scripts/`. `git status` must show the package and nothing else. If the requirement
  cannot be met without such a change, stop changing, write the package without it and list the
  gap in the README (PKG-7).
- Do not commit unless you were asked to.
