# ADR 0085: A configuration load can warn without refusing

- Status: Accepted
- Date: 2026-12-27

## Context

The loader answers a configuration with either the loaded configuration or a list of issues, and an
issue always refuses the load. The versioning rule for a minor release is that a configuration which
loaded before still loads. So a check added in a minor release has had only two choices: stay
silent, or break the rule.

The reviews of 1.5.0 left several things that load and can only go wrong later: a role that lists a
process without granting an operation it calls, a paging declaration that names one argument twice,
a report filter over an input nobody has to give, a `wait_until` that refers to the record it is
waiting for. Each is certain to fail, or to answer something misleading, when it is used. None may
be refused before 2.0.0.

## Options considered

1. **Refuse them now.** Rejected: an installation that runs 1.5.0 with such a configuration would
   not start after an upgrade to 1.6.0.
2. **Log from inside the loader.** The loader has no logger, `mandate validate` would show nothing,
   and a configuration repository's CI could not act on it.
3. **A severity on every issue.** Every reader of `issues` would have to filter, and one that forgot
   would refuse a valid configuration.
4. **A second list on a successful load.** A refused load is unchanged. A successful one carries
   `warnings`, of the shape of an issue (file, path, line, message).

## Decision

Option 4.

- `loadConfigurationSources`, `loadConfigurationDirectory` and `loadConfigurationFiles` answer
  `{ ok: true, configuration, warnings }`. `warnings` is always present and is sorted by file, path
  and message. A warning never changes `ok`, the configuration or its hash.
- A warning is located like an issue, including the rule that a finding inside a preset bound with
  `preset_params` is reported at the connection. Its message never quotes a configuration value.
- `mandate validate` and `mandate-config validate` print each warning as `warning: <location>:
  <message>` before the summary and exit 0. With `--strict`, a load with at least one warning prints
  `Configuration has N warning(s) (--strict)` and exits 1. The other `mandate` commands that load a
  directory print the warnings and go on.
- `api` and `worker` log each warning once when a revision is loaded (`configuration warning`, at
  warn level, with file, path, line and the message) and record the number in the `config.load`
  audit row as `warnings`. A refresh that finds the same revision loads nothing and logs nothing.
- A check added in a minor release is a warning. It may become a refusal only in a major release,
  after the deprecation notice of the versioning guide.

## Consequences

- A warning is not a control. Nothing in the trust path depends on one: each thing warned about is
  still refused, stopped or answered as before when it is used.
- A warning that fires on a shipped example would be noise; a test loads the shipped example
  configurations and pins their warnings.
- The audit row of a load grows by one number. Readers that compare the whole `details` object of
  `config.load` see the new key.
- `LoadResult` is exported by `@mandate/config`, which the extension kit bundles. The committed
  reports cover the two JSON schemas and the declared interfaces of the SDK and the kit; neither
  names `LoadResult`, so the version gate reports no change. The addition is recorded here and in
  the changelog.

## Verified

- `pnpm --filter @mandate/config exec vitest run --project unit`: 805 tests pass, with the two
  holder tests and the two loader tests seen failing before the change.
- `node tooling/versioning/semver-gate.mjs`: no change to the public surface.
