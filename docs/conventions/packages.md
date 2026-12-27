# Package standards

Binding for every package of processes and reports (EXT-4): the ones under `examples/packages/`
and the ones written for an installation. They are written for people and for AI coding agents
alike (NFR-19). A package of this kind holds `processes.yaml`, `reports.yaml` or both, and no
operations of its own: it calls operations through slots, and an installation binds each slot to
one of its connections.

`mandate-kit check <dir> --with <slot>=<preset dir>` checks the part marked *checked by the
command*. The others are checked in review, rule by rule. The formats are explained in
[Processes](../guide/processes.md) and [Reports](../guide/reports.md); the operations a tracker
slot may call are in the [tracker profile](tracker-profile.md). How to write a package step by
step is in [Write a process](write-process.md).

## Rules

### PKG-1 A write is guarded

Every write step has a `require` that stops the run when the write would be wrong, or the README
says in one sentence why none is needed. A guard reads the state it guards in the same run, in a
step before the write: a process never writes on what somebody said was true.

### PKG-2 Every stop is explained

The README lists every way a run of each process can end without completing: each `code` of a
`require`, and each stop code of the platform the process can meet (`step_not_completed`,
`policy_denied`, `read_truncated`, `read_failed`, `wait_timeout`, `unconfirmed_write`, `expired`
where they apply). For each: what it means here, what was already written when it happens, and
what a person does next.

### PKG-3 Nothing of one installation

No literal names a thing only one installation has: a project, a repository, a person, a URL, a
custom field, a label that is not part of the requirement. Such a value is an input. A label or a
state the requirement itself names is a literal and the README says so.

### PKG-4 A slot fits every preset of its kind

A slot that stands for an issue tracker calls only operations, arguments and record fields of the
tracker profile, so that any conforming preset can be bound to it. The README names, for each
slot, the operations it calls. A slot that needs more than a profile gives says which preset it
was written for. *That each call exists and takes its arguments is checked by the command, for
each binding given.*

### PKG-5 A number says where it comes from

In a report, the title or the description of every number, group and table says which source it
counts and under which condition. Two numbers that a reader will add up or compare come from the
same read. A source sets `max_records`, and the README says what the report shows when the source
holds more.

### PKG-6 The README is enough to install it

The README holds: what each process and report does in one line; the `presets` entry with `bind`
and, where a process is meant to run on a schedule, `triggers`; the grants a role needs, as a
snippet; what a person approves and what executes without approval; and what a rollback of each
write does. The package grants nothing and names no role, service account or approval rule.

### PKG-7 What could not be said is written down

The README ends with `## What this package cannot do`: every place where the requirement asked
for more than the format expresses, with the workaround used or the fact that there is none. A
workaround that is not on the list is a defect. An empty list is stated as empty.

### PKG-8 It passes bound

`mandate-kit check <dir> --with <slot>=<preset dir>` ends with `preset check: PASS` for every
binding the README names, and `package.json` has it as its `test` script for one of them or runs
the unbound check. `files` ships every file the manifest names. *Checked by the command.*
