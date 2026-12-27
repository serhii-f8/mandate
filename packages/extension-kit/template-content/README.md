# @example/my-package

A package of processes and reports for Mandate, without code. It holds no
operations of its own: it calls them through the slot `tracker`, which an installation binds to a
connection whose preset follows the tracker profile (`docs/tracker-profile.md`).

Replace the example with your own, following `docs/write-process.md`; the rules it must meet are
in `docs/packages.md`. The formats are in `docs/processes.md` and `docs/reports.md` (copies of the
platform's guides: their links point into the platform's repository).

## Check it

```bash
npm install
npx mandate-kit check .                              # the form of the files
npx mandate-kit check . --with tracker=<preset dir>  # the calls, against a preset
```

## Install it

```yaml
presets:
  - id: my-package
    package: '@example/my-package'
    version: '^1.0.0'
    integrity: sha256-…           # printed by the check
    bind: { tracker: <connection> }
roles:
  - id: <role>
    grants:
      - { operation: issues.search }
      - { operation: issues.milestones }
      - { operation: issues.close_milestone }
    processes: [example.close_when_empty]
    reports: [example.milestone]
```

## What a run can end with

| Code | What it means | Already written | What to do |
| --- | --- | --- | --- |
| `milestone_not_open` | No open milestone has the ID given | Nothing | Check the ID; a closed milestone needs no run |
| `title_is_not_the_milestone` | The title given is not the title of the milestone the ID names | Nothing | Give the title and the ID of one milestone |
| `open_issues` | An issue of the milestone is still open | Nothing | Close or move the issues, start again |

`in` with `of` in a requirement needs a server of version 1.6.0 or later.

## What this package cannot do

Nothing is listed yet.
