# Write a process

How to write a package of processes and reports from a requirement. It is the procedure of the
skill `write-process` and ships with `@mandate/extension-kit` (`mandate-kit init --content`), so
that it can be followed outside this repository. The rules the result must meet are the
[package standards](packages.md) (PKG-1 to PKG-8).

You change nothing outside the package's directory. If the requirement needs something the
format cannot say, you do not extend the platform, a preset or the kit: you write the package
without it and put the gap on the list (PKG-7).

## Before you write

1. **Read the formats**: [processes](../guide/processes.md) (steps, references, `require`,
   waits, triggers), [reports](../guide/reports.md) (sources, blocks) and, when a slot stands for
   an issue tracker, the [tracker profile](tracker-profile.md). In a package made by
   `mandate-kit init --content` they are in `docs/`. Do not rely on what you remember of them.
2. **Write the requirement down as steps**, in a table, before any YAML:

   | # | What must be known or done | System (slot) | Operation | Stops the run when |
   | --- | --- | --- | --- | --- |

   One row per read and per write. A sentence of the requirement that fits no row is a gap; note
   it now.
3. **Decide the slots.** One slot per system the requirement names, named for its role in the
   requirement (`code`, `plan`), not for a product. Two systems of the same kind are two slots.
4. **Decide the inputs.** Everything that differs between two uses of the process is an input
   (PKG-3). An argument can be taken only from an input the schema requires.
5. **Split by what a run means.** A process that only reads and one that writes are two
   processes, even when they share steps: a person starts the first to learn something and the
   second to change something. A view of where things stand is a report, not a process.

## Write

6. **Start the package**: `mandate-kit init --content <dir> --name <package>`, or copy an existing
   content package. Keep `mandate.sdk` at the lowest range that covers what you use.
7. **Write the reads first**, each asking only for the `fields` later steps refer to. A step that
   takes the items or the count of a read needs a read whose operation declares paging; the check
   says when it does not.
8. **Write the guards**: a `require` with a `code` of your own on the first step that must not run
   when the condition fails (PKG-1). Name the code for what is wrong (`open_issues`), not for the
   step.
9. **Write the writes**, each its own step and so its own change-set, in the order a person would
   want them undone in reverse. Use `submit: auto` when the process is meant to run on a
   schedule: a scheduled run has nobody to submit a write.
10. **Write the report** with one source per question, `max_records` on each, and titles that say
    what is counted (PKG-5).
11. **A schedule is not yours to set.** A package carries no trigger. Put the `triggers` entry an
    installation would add to its `presets` entry in the README (PKG-6).

## Check

12. **Run the bound check** for every preset a slot is meant for:

    ```bash
    npx mandate-kit check . --with <slot>=<preset dir> [--with <slot>=<preset dir>]
    ```

    Fix what it names until the last line is `preset check: PASS`. A finding you cannot fix
    without changing a preset or the platform is a gap: take the step out, and list it.
13. **Read each process as a run that fails.** For every step ask: if this stops here, what was
    already written, and does the README say so (PKG-2)? A process with two writes has a state
    in which one is done and the other is not.

## Write the README

14. In this order: what the package holds; install (the `presets` entry, `bind`, `triggers`, the
    grants); each process with its inputs, what is approved and every stop (PKG-2); each report
    with where its numbers come from (PKG-5); rollback; `## What this package cannot do` (PKG-7).

## Report

End with: the table of step 2 as it finally stands; the output of the bound check for each
binding; the gap list; and anything you were asked for and did not do. Do not commit unless you
were asked to.
