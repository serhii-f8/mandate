# @example/my-preset

A preset package for [Mandate](https://github.com/): curated operations for one upstream system,
written and tested outside the Mandate repository.

## What is here

| File | Purpose |
| --- | --- |
| `preset.yaml` | The operations: their input schemas, how they map to the upstream API, the write manifests |
| `spec/` | The vendored OpenAPI description the operations are checked against |
| `test/contract.unit.test.ts` | The contract test: the preset loads as the server loads it, and sends the recorded requests |
| `test/recordings/` | Recorded requests and responses of the upstream, without secrets |
| `docs/presets.md` | The preset standards (rules `PSET-1` to `PSET-14`) this package is held to |
| `docs/tracker-profile.md` | The operation names a preset for an issue tracker offers, if yours is one |

## Work on it

```sh
npm install
npm test
npx mandate-kit check .
```

`mandate-kit check` accepts the package or names what refuses it. Its last lines print the content
hash (`integrity`) an installation pins and whether the package contains code.

## Install it

Put the package in a directory the server reads presets from (`MANDATE_PRESET_DIRS`) and name it in
the configuration:

```yaml
presets:
  - { id: notes, package: '@example/my-preset', version: '^0.1.0', integrity: 'sha256-…' }
connections:
  - { id: notes, adapter: openapi, base_url: https://notes.example.com, credential_ref: notes-token, preset: notes }
```

`mandate preset inspect @example/my-preset` prints the hash to pin.
