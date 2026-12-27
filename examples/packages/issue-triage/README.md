# @mandate-examples/issue-triage

An extension package without code (EXT-4): one process and one report for an issue tracker. It
contains no operations of its own. It names the operations it needs through the slot `tracker`,
and the installation binds that slot to a connection whose preset follows the
[tracker profile](../../../docs/conventions/tracker-profile.md).

| File | What it carries |
| --- | --- |
| `processes.yaml` | `triage.defer`: marks the open issues still labelled `triage` as `bug` and `wontfix`, in one reviewed change-set |
| `reports.yaml` | `issues.overview`: the issues of a repository by state and by label, and those waiting for triage |

## Install it

Put the directory where the server reads presets from (`MANDATE_PRESET_DIRS`), then name it in the
configuration next to the tracker's own preset:

```yaml
presets:
  - { id: gitea-issues, package: '@mandate/gitea-issues', version: '^1.1.0' }
  - id: triage
    package: '@mandate-examples/issue-triage'
    version: '^1.0.0'
    integrity: sha256-…          # printed by: mandate preset inspect @mandate-examples/issue-triage
    bind: { tracker: gitea }     # the slot → a connection of this installation
connections:
  - { id: gitea, adapter: openapi, base_url: https://gitea.example.com/api/v1, credential_ref: gitea-token, preset: gitea-issues }
roles:
  - id: issue_manager
    grants:
      - { operation: issues.search, scope: { owner: [acme], repo: [website] } }
      - { operation: issues.get_many, scope: { owner: [acme], repo: [website] } }
      - { operation: issues.set_labels, scope: { owner: [acme], repo: [website] } }
    approval: { required: always, steps: [{ role: content_lead }] }
    processes: [triage.defer]
    reports: [issues.overview]
```

A package grants nothing. The process and the report exist once the package is installed, but only
a role that lists them may use them, and each call they make is checked against that role's grants
like any other call.

`scripts/acceptance/packages.sh` installs exactly this directory against the Gitea sandbox.
