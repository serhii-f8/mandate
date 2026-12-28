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

A guard and the write it guards must be about the same thing. When the guard finds records by one
input (a title) and the write names its target by another (an ID), a requirement ties the two:
read the target by its ID and require the title to be `in` the titles `of` that read. A filter
that matches nothing counts 0, so a guard that is a count of 0 passes on a mistyped name unless
the name is tied to something that exists. A second write that may wait for an approval is
guarded by reads made after the first write, not by the reads before it.

The requirements of the write step itself are asked again, over fresh reads, immediately before its
first write (PRC-15); those of the steps before it are not. A condition that must still hold when
an approved write is sent stands on the write step.

### PKG-2 Every stop is explained

The README lists every way a run of each process can end without completing: each `code` of a
`require`, and each stop code of the platform the process can meet (`requirement_failed`,
`invalid_arguments`, `operation_missing`, `policy_denied`, `read_failed`, `read_truncated`,
`preparation_failed`, `step_not_completed`, `unconfirmed_write`, `wait_timeout`, `expired`, and
cancellation, where they apply). For each: what it means here, at which steps it can happen, what
was already written when it happens, and what a person does next. A process meant for a schedule
also says what is told of a firing that becomes no run (one message a day per reason, to the
channels of the service account's role) and when nobody is told: the role no longer lists the
process, the trigger is gone, or the system was down.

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
write does. The files of the package grant nothing and name no role, service account or approval
rule; the README's snippet shows the ones an installation would write. The snippet loads as
printed once the placeholders it marks (the hash, a connection's URL) are filled in: every key it
refers to, such as a notification a role names, is in it.

### PKG-7 What could not be said is written down

The README ends with `## What this package cannot do`: every place where the requirement asked
for more than the format expresses, with the workaround used or the fact that there is none. A
workaround is any step, input or block that is there because the format could not say the thing
directly. A workaround that is not on the list is a defect. The list also names what a reader
would assume is covered and is not: what a count leaves out (records of another kind, records in
another place), and the days on which a schedule says nothing. An empty list is stated as empty.

### PKG-8 It passes bound

`mandate-kit check <dir> --with <slot>=<preset dir>` ends with `preset check: PASS` for every
binding the README names. `files` ships every file the manifest names. The check does not run a
`test` script that is the check itself, so a binding written into that script proves nothing:
run each binding as a command. A `test` script that chains the check with other commands is
refused. *Checked by the command.*
