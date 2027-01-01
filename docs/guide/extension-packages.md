# Extension packages

An extension package adds to an installation without changing the platform: operations for an
upstream system (a preset), processes and reports written for a kind of system, or both. This page
is for two readers: the person who installs a package, and the person who writes one outside the
Mandate repository.

## What a package may hold

| In the package | Declared in `package.json` under `mandate` | What the installation gets |
| --- | --- | --- |
| Operations | `preset` (default `preset.yaml`) | Operations bound to a connection, see [Presets](presets.md) |
| Code operations | `code` | The same, with code that runs inside the server |
| Processes | `processes` | [Processes](processes.md) under the package's IDs |
| Reports | `reports` | [Reports](reports.md) under the package's IDs |

A package grants nothing. Whatever it holds can be used only by a role that the installation's own
configuration grants it to.

## Install a package

Put the package directory where the server reads presets from (`MANDATE_PRESET_DIRS`, see
[Where the platform finds presets](presets.md#where-the-platform-finds-presets)), then look at it:

```bash
pnpm mandate preset inspect @mandate-examples/issue-triage --preset-dir examples/packages
```

The answer names the package and its version, its content hash, whether it holds code, the SDK
range it was written for, and the operations, processes, reports and slots it carries:

```text
package: @mandate-examples/issue-triage
version: 1.0.0
integrity: sha256-…
code: no (declarative)
sdk: ^1.5.0
operations: 0
processes: 1
  triage.defer
reports: 1
  issues.overview
slots to bind: tracker
```

Name it in the configuration:

```yaml
presets:
  - { id: gitea-issues, package: '@mandate/gitea-issues', version: '^2.0.0' }
  - id: triage
    package: '@mandate-examples/issue-triage'
    version: '^1.0.0'
    integrity: sha256-…
    bind: { tracker: gitea }
```

### Pin what you reviewed

`integrity` is the hash of the package's content as it is installed. When the content on disk
gives another hash, the configuration is refused:

```text
presets.yaml:4:5 presets[1].integrity: preset_integrity_mismatch: expected sha256-…; the installed package @mandate-examples/issue-triage 1.0.0 is sha256-…
```

`mandate config apply` refuses the same way, and the configuration that is running stays as it is.
To update a package, review the new version, run `preset inspect` again and change the hash: the
update is then a configuration change like any other, in the diff and in the audit log.

Set `presets_require_integrity: true` at the top level to refuse every `presets` entry without a
pin (`preset_integrity_required`). `mandate validate` prints one line per preset with its version, whether it holds code and
whether it is pinned.

A package with code (`code: yes`) runs inside the server with the server's access. Pin it, and
read its code before you do.

`preset inspect` reads the package and does not run it: the code of a package is imported only
when a configuration that names the package is loaded. With `presets_require_integrity: true` a
package without a pin is not read at all.

The hash covers `package.json` and everything under the entries of its `files` list. A pin is
refused, with `preset_integrity_mismatch`, when it would not stand for what the server loads:

- the content gives another hash;
- `files` holds a pattern (`dist/*.js`), a symbolic link, a path through a linked directory or a
  path outside the package, or the package has more than 5000 files or 64 MiB;
- `files` leaves out something the server loads: the preset file, the spec, a file of processes
  or reports, or a file in the directory of the code;
- the package holds code and a `node_modules` directory. The hash never covers `node_modules`,
  and the code could import from it. Install such a package packed, as the image does
  ([Pack and install](presets.md#pack-and-install)), with its dependencies bundled into its code.

`preset inspect` says so in its `integrity:` line instead of printing a hash.

### Bind the slots

A packaged process or report does not know your operation IDs. It names what it calls through a
slot, and `bind` gives each slot one of your connections:

```yaml
bind: { tracker: gitea }
```

The call `{ slot: tracker, operation: issues.search }` then becomes the operation that the
connection `gitea` gives `issues.search`, with the connection's `operation_prefix` if it has one.
The connection's preset must offer every operation the package names; the loader says which one is
missing. Every slot must be bound.

`id_prefix: acme` puts a prefix before the IDs the package contributes (`acme.triage.defer`), so
one package can be installed twice over two connections.

Then grant it. The process and the report exist, and nobody may use them until a role lists them
and holds a grant for each operation they call:

```yaml
roles:
  - id: issue_manager
    grants:
      - { operation: issues.search, scope: { scope: [acme/website] } }
      - { operation: issues.set_labels, scope: { scope: [acme/website] } }
    processes: [triage.defer]
    reports: [issues.overview]
```

### Schedule a packaged process

A package names no service account and no time, so the installation that binds it says when its
processes run. The entry takes up to 10 `triggers`, each a [trigger](processes.md#start-it-on-a-schedule)
with the process it starts:

```yaml
presets:
  - id: triage
    package: '@mandate-examples/issue-triage'
    version: '^1.0.0'
    bind: { tracker: gitea }
    triggers:
      - id: nightly-defer
        process: triage.defer
        schedule: { cron: '0 2 * * *', timezone: Europe/Berlin }
        as: triage-bot
        input: { scope: acme/website }
```

`process` is the ID the process has here: with `id_prefix: acme` it is `acme.triage.defer`. The
trigger is checked as if the process declared it: the service account exists, its role lists the
process and grants what it calls, the input fits, every write step is `submit: auto`, and the ID
is used by no other trigger.

## Write a package outside the repository

Two packages are all you install: `@mandate/connector-sdk` (the types a preset is written against)
and `@mandate/extension-kit` (the loader, the adapter and the test helpers the platform itself
uses, behind a small interface).

```bash
npx @mandate/extension-kit init my-preset --name @acme/notes
cd my-preset
npm install
npx mandate-kit check .
```

`init` writes a working preset: `preset.yaml`, a vendored spec, recordings, a contract test and
the preset standards (`docs/presets.md`, rules `PSET-1` to `PSET-14`). Change it into yours.

`mandate-kit check` accepts the package or names what refuses it:

| Step | What it checks |
| --- | --- |
| `package` | `name`, `version`, `mandate.sdk` and a `test` script |
| `schemas` | Every object in an input schema is closed and every array is bounded (PSET-4) |
| `contract` | `test/contract.unit.test.ts` exists (PSET-9) |
| `files` | `files` ships everything the manifest and the preset name, and the whole directory of the code: what a pin must cover |
| `load` | The package loads the way the server loads it |
| `typecheck`, `lint`, `test` | The package's own scripts, when it has them |

Its last lines print the hash an installation pins and whether the package holds code.

In a test, `loadPreset` gives you the package as the server sees it:

```ts
import { contractRead, loadPreset, replayRecordings, startFakeUpstream } from '@mandate/extension-kit';

const upstream = await startFakeUpstream();
const loaded = await loadPreset({ presetDir, baseUrl: upstream.url });
if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
const replayed = await replayRecordings(upstream, recordingsDir);
const outcome = await contractRead({
  adapter: loaded.preset.adapter,
  connection: loaded.preset.settings,
  binding: loaded.preset.binding('notes.search'),
  args: { fields: ['id', 'title'] },
});
```

### Processes and reports in a package

Name the files in the manifest:

```json
"mandate": { "sdk": "^1.5.0", "processes": "processes.yaml", "reports": "reports.yaml" }
```

Each file holds `version: 1` and one list, in the format of the configuration's
[`processes`](processes.md) or [`reports`](reports.md), with two differences:

- A call names its operation through a slot: `call: { slot: tracker, operation: issues.search }`.
  The slot names are yours; an installation binds each one.
- A process carries no `triggers`. When a process runs is the installation's decision: it
  declares the schedule on its `presets` entry (see [Schedule a packaged process](#schedule-a-packaged-process)).

A file holds at most 50 processes or reports. A package may hold these files and nothing else; it
then needs no preset file and no contract test. `examples/packages/issue-triage` is such a package,
with one slot. `examples/packages/release` has two, for a release that lives in a code tracker and a
planning tracker: it was written from a five-sentence requirement with the kit and the procedure
alone, and its README ends with what the format could not say.

Start one with `npx @mandate/extension-kit init --content my-package --name @acme/release`. It
writes a process, a report, the package standards (`docs/packages.md`, rules `PKG-1` to
`PKG-8`), the procedure for writing a process from a requirement (`docs/write-process.md`), and copies of the guides the procedure refers to.

`mandate-kit check .` checks the form of the files and says what it did not look at. A package
has no operations of its own, so whether a call exists and takes its arguments depends on what a
slot is bound to. Bind each slot to a preset and the check runs the loader an installation runs:

```bash
npx mandate-kit check . --with code=../gitea-issues --with plan=../openproject-work-packages
npx mandate-kit check . --with code=../github-issues --with plan=../jira-issues
```

The release package passes both unchanged. The check loads the presets and calls no tracker: it says
that the calls fit, not that the tracker answers as the preset expects. The GitHub and Jira presets are
not verified against the live system (ADR 0100).

| Step | What it checks |
| --- | --- |
| `load` | The files have the form of a packaged process and report |
| `bound` | With `--with`: every call names an operation of the preset its slot is bound to; its risk fits the step; the operation takes each argument and none it requires is missing, and a step that takes no reference has its values checked against the input schema (values beside a reference are checked when the step runs); a list reference has declared paging; a report source is a read; and nothing the loader would warn an installation about, such as a requirement that never holds |

The example package bound to `@mandate/openproject-work-packages` is refused at `bound`: work
packages carry no labels, and the check says so before an installation finds out. A `test` script
that is `mandate-kit check` and nothing else is not run by the check; one that chains the check
with other commands is refused, because skipping it would skip them.

## Limits

- A package is not checked against an operation profile before it is bound. A slot fits a
  connection when that connection's preset offers the operation names the package uses.
- Pinning says the content is what was reviewed. It does not say who wrote it; there are no
  signatures.
- The kit loads presets for the OpenAPI adapter only. A preset for an upstream MCP server
  (`adapter: mcp`) is refused at the `load` step of `mandate-kit check`; write and test such a
  preset in a checkout of the platform.
- `@mandate/connector-sdk` and `@mandate/extension-kit` are prepared for publication and are not
  published yet. Until they are, pack them from a checkout: `pnpm build`, then `pnpm pack` in
  `packages/connector-sdk` and `packages/extension-kit`.

## Background

- Requirements `EXT-1` to `EXT-7`: [specification section 5.16](../SPEC.md)
- Rules for a package of processes and reports: [package standards](../conventions/packages.md), [Write a process](../conventions/write-process.md)
- Why it is built this way: [ADR 0083](../decisions/0083-extension-packages.md)
- The versions of the SDK and the kit: [Versioning](versioning.md)
- Operation names for trackers: [tracker profile](../conventions/tracker-profile.md)
