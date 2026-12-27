# Preset standards

Binding for every package under `presets/` and for every preset written for an installation. They
are written for people and for AI coding agents alike (NFR-19, [ADR 0077](../decisions/0077-extension-kit-for-ai-coding-agents.md)).

`pnpm preset:check <preset-dir> --base <commit>` checks the parts marked *checked by the command*,
comparing with the commit the work started from. The others are
checked in review, rule by rule. How each mechanism works is explained in
[Presets](../guide/presets.md) and the [Configuration reference](../guide/configuration.md); read
the key there before you use it.

## Rules

### PSET-1 Package

One directory per preset, `presets/<system>-<area>/`. Its `package.json` has a `name`,
`"private": true`, the scripts `typecheck`, `lint` and `test`, and a `mandate` field whose `sdk`
is the lowest range that covers the features the preset uses
([The `mandate` field](../guide/presets.md#the-mandate-field)). *The fields and scripts are checked
by the command; whether the range is the lowest is not.*

A preset written in a repository of its own follows the same rules with two differences: its
directory is the repository, and `"private": true` and the `typecheck` and `lint` scripts are its
author's choice. There the command is `mandate-kit check`
(`@mandate/extension-kit`), which replaces the rule about changes outside the preset directory
with one about `files` shipping everything the manifest names.

### PSET-2 Vendored spec

The OpenAPI document is a file in `spec/`, reduced to the paths the preset uses. It is never
fetched when the preset is loaded or run. The reduced file is still a valid OpenAPI 3 document:
the loader checks it, so keep what the format requires (a `description` on every response, for
example). Remove `servers`, examples and links to the vendor's documentation. The README names the
licence of the upstream document; when that licence is not Apache-2.0 or more permissive, the
person who accepts the preset decides whether the file may be vendored, and the report says so.

### PSET-3 Declarative first

An operation is a mapping in `preset.yaml`. A code operation is allowed only when no mapping can
express the call, and the preset's README says why
([Code operations](../guide/presets.md#code-operations)).

### PSET-4 Closed input schemas

Every object in an `input_schema` sets `additionalProperties: false`. Strings have a `maxLength`,
unless an `enum` or a `const` bounds them. Arrays have a `maxItems`, unless they set
`uniqueItems: true` over items with an `enum`, which bounds them as well; a list of field names is
such an array. The schema is what refuses a bad call before anything reaches the upstream. *The
`additionalProperties` part and the bound on arrays are checked by the command; the bound on
strings is not.*

### PSET-5 Risk

`risk` states what the call can do: `read`, `write`, `write_opaque` or `destructive`
([`operations`](../guide/configuration.md#operations)). A write that cannot be shown as a diff or
undone is `write_opaque`, never `write`. A create whose identifier the upstream assigns is
`write_opaque`: there is no record to read before it and no inverse. A call that removes data is
`destructive`. When the upstream runs text it is sent (commands in a comment, formulas, templates),
the risk covers what that text can do: refuse it in the input schema or in code, or state in the
README what a caller can trigger.

### PSET-6 Manifests

A `write` has a manifest with `read_before`, `batch_size`, `max_targets` and `rollback`
([Manifests](../guide/presets.md#manifests)). A create is bound to an endpoint that refuses an
existing identifier, not to an upsert.

### PSET-7 No secrets

No credential, token, cookie, real host name or customer data in `preset.yaml`, the spec, the
recordings, the tests or the README. Example hosts end in `.example.test`. A recording made
against a sandbox may name the sandbox's own host (`gitlab-sandbox`), never an address of the
machine, an email address or a link to a third party: the record script removes those and says so. The contract test
asserts it with `recordingsFreeOf`.

### PSET-8 Upstream content is data

Titles and descriptions are written by the preset's author. Nothing read from the upstream is used
as an instruction, a tool description, an operation name or a request path (SEC-5).

### PSET-9 Contract test

`test/contract.unit.test.ts` loads the preset the way the api does and replays at least one
recording per operation; every write has a forward case (NFR-17,
[Recordings and contract tests](../guide/presets.md#recordings-and-contract-tests)). The README
says whether the recordings come from a sandbox or were written from the spec. *That the file
exists is checked by the command; what it tests is not.*

### PSET-10 Code modules

A code module is self-contained, calls the upstream only through `ctx.http.send`, builds every
request from `records`, and makes each record write safe to repeat (NFR-2). A writer that reads
the record again before it writes compares the scope of what it read with the call's scope
arguments and sends nothing when they differ; it never takes a path or a scope from that answer.
A rollback restores the same thing the diff showed. Where a value is a name the upstream can give
to two things, the writer refuses an ambiguous name rather than pick one, and the README states
under what cannot be rolled back that the value is restored by name: a rollback record holds the
previous values of the changed fields only, so it cannot carry the previous identifier.

### PSET-11 Stay in the package

A preset changes no file outside its own directory, except `pnpm-lock.yaml`. A preset that seems
to need a change in `core`, `api`, `worker`, the connector SDK or the configuration schema is
stopped and reported; the platform lacks something, and that is a separate change with its own
decision record. *Checked by the command, for files git tracks or lists as untracked; a file
that git ignores is not seen.*

### PSET-12 README

The README lists every operation with its risk, the parameters with their defaults, and what
cannot be rolled back.

### PSET-13 A preset grants nothing

A preset defines no role and no approval rule. A sample grant belongs in the README, for the
person who writes the installation's roles.

### PSET-14 A stated profile is proven

A preset whose README says `conforms` for an operation of the
[tracker profile](tracker-profile.md) calls `trackerProfileContract` of `@mandate/extension-kit` in
its contract test, with its loaded operations and one record per read operation taken from a
recording. A preset that cannot pass says `differs` and how. *That the README and the contract
test agree is checked by a test in `tooling`; the suite itself runs with the contract test, which
the command already requires.*
