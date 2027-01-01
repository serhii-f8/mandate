# Versioning

This page says what you can rely on when you upgrade, and how breaking changes are announced.
The product follows [semantic versioning](https://semver.org). The current release is 1.7.0; the next is 1.8.0.

## What is versioned

Five things carry a version, and three of them are public interfaces with a written contract.

| Artifact | Version | Where you see it | Public contract |
| --- | --- | --- | --- |
| Product (`api`, `worker`, images) | 1.8.0 | `version` field of `GET /healthz`; image label `org.opencontainers.image.version` | The behaviour this guide describes |
| Connector SDK (`@mandate/connector-sdk`) | 1.6.0 | package version; `CONNECTOR_SDK_VERSION` | `packages/connector-sdk/api-report.d.ts`; the preset format in `packages/config/schema/mandate-preset.v1.json` |
| Extension kit (`@mandate/extension-kit`) | 1.8.0 | package version; `EXTENSION_KIT_VERSION`; `mandate-kit --version` | `packages/extension-kit/api-report.d.ts` |
| Configuration schema | 1.7.0 | `CONFIG_SCHEMA_VERSION`; the `version: 1` line of every YAML file is its major | `packages/config/schema/mandate-config.v1.json` |
| Presets (`@mandate/magento2-catalog`, `@mandate/gitea-issues`, `@mandate/github-issues`, `@mandate/gitlab-issues`, `@mandate/jira-issues`, `@mandate/openproject-work-packages`) | 1.1.0 (`magento2-catalog`), 2.0.0 (`gitea-issues`), 1.0.0 (`github-issues`), 2.0.0 (`gitlab-issues`), 1.0.0 (`jira-issues`), 2.0.0 (`openproject-work-packages`) | package version | Each preset's `mandate.sdk` range |

```bash
curl -fsS "http://localhost:${MANDATE_API_PORT:-8400}/healthz"
```

The answer is `{"ok":true,"version":"1.8.0"}`. The worker answers the same on its health port.

## The rules

- **Patch** (1.0.x): fixes. No change to either public interface.
- **Minor** (1.x.0): additions only. A new optional configuration key, a new export of the SDK, a new
  operation field. A configuration that loaded before still loads, and a preset built for the same
  major still loads.
- **Major** (x.0.0): anything that removes or changes a public name, type, key or meaning. The YAML
  `version` literal changes only with a major version of the configuration schema.

The product version moves with the highest of the other changes in a release.

## Reports and the gate

The contracts are committed as generated files, so a change to them shows up in review:

- `packages/connector-sdk/api-report.d.ts`: every declaration reachable from the SDK entry, with
  comments removed. Its first line names the SDK version.
- `packages/extension-kit/api-report.d.ts`: the same for the extension kit, the interface a preset
  written outside this repository tests against (EXT-5). The kit bundles the loader and the adapter,
  so it is released with the product and carries the product's version.
- `packages/config/schema/mandate-config.v1.json`: the JSON Schema of the root configuration object. It
  carries `x-mandate-schema-version`. Editors can use it for completion and validation: start a YAML file
  with `# yaml-language-server: $schema=...` pointing at it.
- `packages/config/schema/mandate-preset.v1.json`: the preset format, which presets depend on as much as
  on the SDK code. `$defs.presetDocument` is the JSON Schema of a preset file (`preset.yaml`) and
  `$defs.packageJsonMandate` that of the `mandate` block of a preset's `package.json`. It is versioned with
  the connector SDK, so it carries `x-mandate-sdk-version`, and a preset's `mandate.sdk` range covers it.

CI regenerates all four and fails when a file is stale (`--check`). A semver gate then compares each
report with the one at the merge base of the branch and `main` (on `main` itself, with the first parent
of `HEAD`). It compares lines within their context, the chain of enclosing `{` and `[` lines, so a line
that moves from one interface or schema object to another counts as removed and added. It classifies
the change as:

- **breaking** when a line is removed or changed, or when an added line narrows what was accepted
  before: a key added to an existing `required` list; a constraint keyword (`minLength`, `maxLength`,
  `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `pattern`, `format`, `multipleOf`,
  `minItems`, `maxItems`, `uniqueItems`, `minProperties`, `maxProperties`, `const`, `not`, `enum`,
  `additionalProperties`, `type`, `allOf`, `anyOf`, `oneOf`, `$ref`, `items` and similar) added to a
  schema object that already existed; a member without `?` added to an existing interface or type
  literal of the SDK;
- **additive** for any other added line: a new optional key or member, a new value in an existing
  `enum`, a string literal appended to a one-line literal list (the last element of a `readonly [...]`
  tuple or the last member of a `|` union, the rest of the line unchanged), a variant appended to the
  end of a multi-line union type (every existing variant unchanged), a key removed from an existing
  `required` list (the key stays in `properties`; removing the property too, or the whole object, is
  breaking), a schema that becomes the first of several `anyOf` alternatives (the old schema, first
  and no narrower, with `anyOf` the only key of its node and not under `not`, `if`, `oneOf` or a definition), a new
  property schema, a member added to a class, a new export;
- **none** when the report did not move apart from its version.

| Change to a report | Required version change |
| --- | --- |
| none | none, and the version must not go down |
| additive | a higher minor (or major) |
| breaking | a higher major |

The gate is deliberately conservative. A required member added to a context object that the platform
passes to presets, which a preset only reads, is judged breaking too; so is a removal that in fact
widens a schema (dropping `"additionalProperties": false`). When that is wrong, the change still needs
the major bump or a different shape. The gate backs up review, it does not replace it: it sees names
and shapes, not meaning, and a change in what a field means is a breaking change even if the report
does not move. The reverse case is left to review: a new variant of a union type in the SDK, or a new
element of an `anyOf` or `oneOf` list in a schema, is judged additive because it widens what is
accepted, yet for an output type that a preset or a client handles exhaustively (a `switch` over every
variant) it is breaking. Reviewers judge that case and ask for the major bump.

A case of this kind in the SDK is `CallTarget`, which gained `http_multipart` in 1.4.0. A write
adapter that implements `callOnce` must answer `not_sent` for any `target.kind` it does not handle.
One that narrows with `kind === 'http' ? ... : target.tool`, or was compiled against 1.3, would treat
`http_multipart` as `mcp` and could send a request without its file. The bundled adapters refuse
unknown kinds (CONN-9, ADR 0076).

The gate exits 2 when an explicit `--base` does not resolve, or when neither `main` nor `origin/main`
resolves under CI (`CI` set). Outside CI it prints `skipped: no base`.

## Releasing the product

1. The release commit, on `main`: the top heading of `CHANGELOG.md` becomes `## <version>`, and every place
   that names the version agrees. `node tooling/versioning/release-version.mjs --tag v<version>` prints
   `VERSION <version>`, or one line for each place that differs. The same commit moves the line
   `git clone --branch v<version>` in the README, the quick start and the installation guide: it names the
   last released version, the top released heading of `CHANGELOG.md`, and never one before 1.7.0, the first
   release with the demo. Raising the version at the start of a release's work leaves the line alone, because
   the new tag does not exist yet. A test compares the three pages with the changelog.
2. The tag `v<version>` on that commit, pushed. It starts the workflow `Images`, which makes the same
   comparison, builds `api` and `worker` and asks the built images for their version. Only then does it
   publish `ghcr.io/<owner>/mandate-api` and `mandate-worker` as `<version>`, `<major>.<minor>` and
   `latest`.

Started by hand, `Images` is a dry run: it builds everything and publishes nothing. Until the workflow has
finished, the Compose file of the new tag names images that do not exist yet. When one of the two images
fails, "Re-run failed jobs" on that run completes the pair.

## Deprecation

No name is deprecated in 1.0.0. This is the policy for future deprecations. A public name is never
removed without notice:

1. A minor release marks it deprecated. It keeps working, the CHANGELOG and this guide name its
   replacement, and the loader or the SDK warns when it is used.
2. The next major release may remove it.

So code and configuration that run without warnings on the last minor of a major keep working on the
next minor of that major.

The loader's warnings are this mechanism for the configuration (ADR 0085). A minor release adds a
check only as a warning: the configuration still loads, `mandate validate` prints the warning, and
`mandate validate --strict` fails on it. A warning may become an error in the next major release.

## Presets and the SDK range

A preset package declares the SDK range it was built for in its `package.json`:

```json
{ "mandate": { "sdk": "^1.0.0" } }
```

When the configuration loader loads a preset it checks the SDK version of the running platform against
that range. A mismatch is a configuration error, `preset_sdk_incompatible`, and the configuration is
refused before anything runs. A preset with `^1.0.0` loads on every 1.x platform and is refused on 2.0.
A preset that uses a feature added in a minor declares that minor: one that declares `params` needs
SDK 1.1.0 and says `"sdk": "^1.1.0"` (see [Presets](presets.md#parameters)); one that uses
`records_arg`, `action`, `checks` or `lookups` needs SDK 1.2.0 and says `"sdk": "^1.2.0"`; one that uses
`verify_after` needs SDK 1.3.0 and says `"sdk": "^1.3.0"`; one that uses `files` needs SDK 1.4.0 and says
`"sdk": "^1.4.0"`; one that declares `paging` on an operation needs SDK 1.5.0 and says `"sdk": "^1.5.0"`;
one whose `paging` names a `cursor_arg` needs SDK 1.6.0 and says `"sdk": "^1.6.0"`.
Presets before 1.0 declared `^0.6.0`; that range does not match 1.0.0, so a preset you wrote earlier
needs its range changed, and a rebuild, after you upgrade. See [Presets](presets.md).

## Running workflows and upgrades

Change-sets execute as Temporal workflows that may wait days for an approval. A new release must not
break a workflow that started under the old one. Any change to the commands of a deployed workflow type
goes behind a Temporal patch marker, and CI replays every committed workflow history against the new
code, so a change that would break an open execution fails the build. Patch markers are removed only
after every execution that could have passed them has closed. The binding rules are in
[CONTRIBUTING.md](../../CONTRIBUTING.md#temporal-workflow-versioning); for what this means when you
upgrade, see [Upgrading](upgrading.md).

Database migrations are forward-only and run when the `api` starts. Never edit one. To go
back, restore a backup (see [Backup and restore](backup-and-restore.md)).

## Background

- [ADR 0053](../decisions/0053-release-readiness.md): why the reports and the gate exist, and what
  1.0.0 covers.
- [ADR 0006](../decisions/0006-temporal-workflow-versioning.md): the workflow versioning convention.
- [ADR 0097](../decisions/0097-published-images.md): how the images are built and published, and by which rights.
