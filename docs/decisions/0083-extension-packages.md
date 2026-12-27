# ADR 0083: Extension packages: pinned content, packaged processes and reports, and a kit that installs outside the repository

- Status: Accepted
- Date: 2026-12-27

## Context

A preset is an npm-shaped package that the platform loads from a preset directory. Three things
kept presets from being written and distributed by anyone but the people who maintain this
repository:

- The contract test of a preset needs the configuration loader, the OpenAPI adapter and the shared
  test fakes. None of them could be installed outside the workspace, and the connector SDK was
  private.
- An installation names a package and a version range. Nothing ties it to the bytes it reviewed:
  a package directory that changes on disk under the same version is loaded as before. A preset
  with code runs inside the server, so this is a question of what code the server runs.
- A package could carry operations only. A process or a report written for a kind of system (a
  tracker, a shop) had to be copied into each installation's configuration by hand.

A fourth, smaller problem: a package written for a later SDK was refused with a message about an
unknown key in its manifest instead of the message that names the SDK range.

## Options considered

- **A marketplace or registry run by the project.** Rejected: it is a service to operate and a
  trust decision to make for others. The platform is self-hosted; where packages come from is the
  installation's choice.
- **Signatures on packages.** Rejected for now: it needs keys, their distribution and a policy for
  whose key counts. A content hash pinned in the configuration gives the property that matters
  here (the server loads what was reviewed) without any of that, and the configuration is already
  the reviewed, versioned, audited place.
- **Reuse the lockfile hash of a package manager.** Rejected: presets are installed as directories
  (extracted tarballs, mounted volumes), not through a package manager at run time, and the hash of
  a tarball cannot be recomputed from an extracted directory.
- **Processes and reports that name operation IDs directly.** Rejected: operation IDs depend on the
  installation (`operation_prefix`, which connection). A package would only fit one configuration.
- **Publish every platform package so the template works unchanged outside.** Rejected: it would
  make `config`, `adapters` and `testing` public interfaces with a compatibility promise.
- **Chosen:** pin by a content hash in the configuration; let a package carry processes and
  reports that call through slots the installation binds; ship one kit package that bundles the
  platform's loader and adapter behind a small interface of its own.

## Decision

**SDK range first (EXT-1).** The `mandate.sdk` range of a package is read and checked before the
rest of its `mandate` field is validated. A package written for an SDK this platform does not
provide is refused with `preset_sdk_incompatible`, whatever else its manifest holds.

**Integrity (EXT-2, EXT-3).** A `presets` entry may carry `integrity: sha256-<base64>`. The hash is
computed over the installed package directory: `package.json` and every file under the entries of
its `files` list (without `files`: everything except `node_modules` and directories whose name
starts with a dot), as sorted POSIX paths, each contributing its path, its length and its bytes. A
symbolic link, a pattern in `files`, a path outside the package, more than 5000 files or more than
64 MiB cannot be hashed; neither can an entry of `files` that leads through a linked directory. A
pinned package whose hash differs, or that cannot be hashed, is refused with
`preset_integrity_mismatch`; the configuration does not load, and an applied configuration stays
as it is.

`files` is the author's list, and the loader reads what the manifest names, so the two are tied
together: a pinned package is also refused when the hash leaves out a file the platform loads
from it: the preset file, the spec, a file of processes or reports, or any file in the directory
of its code. A package directory may hold `node_modules`, which the hash never covers and from
which code imports; a pinned package with code and a `node_modules` directory is refused. The
hash is taken first and the code is imported last, so nothing of a refused package runs.

`presets_require_integrity: true` refuses any entry without a pin, and such a package is not
read at all. `mandate preset inspect <package>` prints the hash, or why the package cannot be
pinned, whether it holds code, and what it carries; it does not import the package's code, since
it is the step before trusting it. `mandate validate` and the configuration diff show whether
each preset is pinned and whether it holds code.

**Packaged processes and reports (EXT-4).** The `mandate` field may name a file of processes
(`processes`) and one of reports (`reports`). They have the format of the configuration's keys,
with two differences: a call names its operation through a slot (`call: { slot, operation }`), and
a process carries no trigger. The `presets` entry binds each slot to a connection (`bind`), and the
call becomes the operation ID that connection gives the operation, prefix included. `id_prefix`
puts a prefix before the IDs the package contributes. A package may hold processes and reports
only; it then has no operations and no connection binds it. A package grants nothing: its
processes and reports are checked like the configuration's own and can be used only by a role that
lists them, through that role's grants.

**The kit (EXT-5).** `@mandate/extension-kit` is the one package, with `@mandate/connector-sdk`, that
an extension outside this repository installs. It bundles the configuration loader and the OpenAPI
adapter and exposes its own interface: `loadPreset`, the contract-test helpers, and the command
`mandate-kit` (`init` writes a package from a template, `check` accepts a package or names what
refuses it). No type of `core`, `config` or `adapters` appears in that interface. Its report is
committed and under the semver gate like the SDK's. The bundle ships the licence notices of the
third-party code it contains.

**Publishing (EXT-6).** `@mandate/connector-sdk` and `@mandate/extension-kit` are the only packages
that may be published. A workflow started by hand builds, runs the outside-the-repository proof
and packs; it publishes only when asked to, from `main`, in a second job behind the deployment
environment `npm`. The proof installs third-party packages with their install scripts and holds
no identity; only the publish job may mint the identity npm provenance uses, and it installs
under the workspace's policy that denies dependency build scripts (ADR 0010).

## Consequences

- An installation that pins its presets loads exactly what it reviewed. Updating a package is a
  configuration change with a new hash, visible in the diff and the audit like any other.
- Pinning is opt-in. Without `presets_require_integrity` an unpinned package loads as before, so
  existing configurations are unaffected.
- The hash covers what `files` names. A package whose `files` uses patterns cannot be pinned; its
  author lists directories and files instead, and lists everything the manifest names.
- A preset with code that is used from a checkout (a directory with `node_modules`) cannot be
  pinned there. It can once it is packed and extracted, which is how the image installs presets.
  Code that needs dependencies of its own ships them bundled.
- Imports that leave the package directory (the platform's own `node_modules`, Node's built-ins)
  are not under the pin. They are the platform's, covered by its image.
- A packaged process or report depends on operation names. It fits any preset that offers those
  names, which is what the tracker profile is for; nothing checks a package against a profile
  before it is bound.
- The kit is a second public interface. A change to `loadPreset` or the helpers is an API change
  with a report to update.
- The kit bundles platform code, so a kit release is needed for an extension to test against a new
  loader. The kit and the SDK share the product version.
- Nothing is published by this change. The npm scope `@mandate` must belong to the project before
  the release workflow is used with `publish`.

## Verified

- `packages/config/src/{presets,preset-integrity,package-content}.test.ts`: the SDK range is
  reported before an unknown manifest key; the hash is stable across file order and changes with
  one byte; links, patterns and oversize packages are refused; slots bind through the connection's
  prefix; a role is still needed.
- `apps/api/test/e2e/example-config.e2e.test.ts`: the example package loads pinned beside
  `@mandate/gitea-issues`, and one changed byte is refused.
- A whole-branch review reproduced, before the fix: `preset inspect` importing a package's code;
  a pin that held while `preset.yaml` outside `files` changed; a `files` entry through a linked
  directory hashing a file outside the package; `presets_require_integrity` importing the code
  of an unpinned package; the kit loading a sibling directory of the same package name. Each has
  a test now (`presets.test.ts`, `preset-integrity.test.ts`, `load.test.ts`, `cli.test.ts`,
  `load-preset.test.ts`).
- `tooling/extension-kit/outside.sh`, in a container: both packages pack without a workspace
  range, install in a directory outside the repository, `mandate-kit init` writes a package whose
  contract test passes there, and `mandate-kit check` accepts it and refuses an open input schema.
  Installed platform packages: `connector-sdk` and `extension-kit` only.
- npm 10.9.9 fails to resolve the peers of an exact `vitest` 5.1.1 (reproduced without the kit),
  so the template uses ranges for its development dependencies.
- `scripts/acceptance/packages.sh` on the composed stack against the Gitea sandbox.
