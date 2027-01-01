# Mandate

**Let people change business systems from an AI client, without trusting the model.**

[![CI](https://github.com/serhii-f8/mandate/actions/workflows/ci.yml/badge.svg)](https://github.com/serhii-f8/mandate/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
![Version 1.6.0](https://img.shields.io/badge/version-1.6.0-informational.svg)

Mandate is a self-hosted, open-source [MCP](https://modelcontextprotocol.io) server
that sits between AI clients such as Claude or ChatGPT and your company's systems. It decides who
may run which operation, turns every write into a reviewable change-set, waits for a person to
approve exactly that change-set, executes it durably, and records everything.

![A prepared change-set: every record with its value before and after](docs/guide/images/preview.png)

## Why

Connecting an AI client directly to a business system means handing it a token and hoping. The
model picks the tool, writes the arguments, and the write happens. Nobody reviewed it, nobody can
say exactly what changed, and nothing can undo it.

This server keeps the convenience and removes the hoping:

- **The model only translates.** It turns a request into a tool call. Permission checks, diffs,
  approval screens and execution are deterministic server code with no model in the path.
- **People approve a fixed artifact.** A write is prepared as an immutable change-set identified
  by a content hash. An approval applies to that hash and nothing else.
- **Credentials stay on the platform.** The AI client never holds a token for a business system.
- **Everything is on record.** An append-only, hash-chained audit log says who asked, who
  approved and what was written.

## How it works

```
 AI client                 Mandate                                 Business system
 ─────────                 ───────                                 ───────────────
 "Update the meta    ──►   1. verify login and role
  titles of all            2. read current values        ◄──────   Magento, Gitea,
  Acme products"           3. store diff as change-set             any REST API,
                     ◄──      (nothing written yet)                any MCP server
 preview + link
                           4. a person approves that
 submit              ──►      exact change-set
                           5. durable workflow writes     ──────►
 result              ◄──      in batches, audits each step
                           6. rollback to recorded values ──────►  (if asked)
```

## Features

**Access control**
- OAuth 2.1 / OIDC login through Keycloak; roles mapped from groups.
- Default deny: an operation that is not granted is not even listed to the client.
- Grants constrain arguments (for example one brand only) and hide fields (for example cost).
- Service accounts for automation; their writes are still approved by people.

**Safe writes**
- Change-sets with a per-record diff, exclusion of records, CSV and XLSX export.
- Approval rules by record threshold and role, multi-step chains, no self-approval.
- Rollback to the values recorded before the write.

**Processes and reports**
- Declared processes: a fixed sequence of read, write and wait steps. Every write step is still its
  own change-set with its own approval, and a process can start on a schedule.
- Declared reports: read-only numbers, bars and tables computed on request as the viewer, under the
  same policy as a tool call. Nothing a report reads is stored.

**Reliable execution**
- One Temporal workflow per change-set: survives restarts, retries with fencing, writes in batches.
- Opaque calls are sent at most once.

**Connect anything**
- Attach any REST API from its OpenAPI document, or any MCP server, without code.
- Pinned MCP tools: when an upstream changes a tool, calls stop until a person reviews it.
- Curated presets add preview, batching and rollback. Magento 2 catalog, Gitea issues, GitLab
  issues and OpenProject work packages ship in the repository, with a template for your own.
- Extension packages: a preset can be written and tested outside this repository with
  `@mandate/extension-kit`, pinned to a content hash, and may carry processes and reports.

**Operations and security**
- Encrypted credential vault, egress limited to declared hosts, rate limits that fail closed.
- Health endpoints, OpenTelemetry traces, Prometheus metrics, structured logs.
- Configuration as code: YAML files applied as audited revisions, with `diff` and `explain`.
- Backup and restore scripts, forward-only migrations, multiple instances of each process.

## Screenshots

| | |
| --- | --- |
| **Approval queue**<br/>![Approval queue](docs/guide/images/approvals.png) | **What the approver sees**<br/>![Approval view](docs/guide/images/approval.png) |
| **Decision**<br/>![Decision panel](docs/guide/images/decision.png) | **Result with rollback**<br/>![Result](docs/guide/images/result.png) |
| **Audit log**<br/>![Audit log](docs/guide/images/audit.png) | **Credential page**<br/>![Credentials](docs/guide/images/credentials.png) |
| **A process run**<br/>![Process run](docs/guide/images/process-run.png) | **A report**<br/>![Report](docs/guide/images/report.png) |

The same change-set and approval views are delivered as in-chat widgets to clients that support
MCP Apps. Other clients get text and a link to the page.

## Use cases

- **Bulk content changes in an online shop**: hundreds of products, reviewed and approved, with rollback.
- **Issue triage in a tracker**: label, close and comment in batches.
- **Read access for support staff**: one lookup operation, sensitive fields removed.
- **An existing MCP server behind approval**: choose its tools, pin them, add roles.
- **Automation that still needs a person**: a nightly job proposes, a person approves.
- **A repeatable procedure**: a release or a triage round as a declared process, step by step.
- **Numbers without a data copy**: a report over the tracker or the catalog, computed when opened.
- **One controlled entry point**: one endpoint, one login, one audit log for every AI client.

Each is described in [Use cases](docs/guide/use-cases.md).

## Quickstart

You need Docker with Compose v2, 4 CPU cores and 8 GB of RAM.

```bash
git clone --branch v1.7.0 https://github.com/serhii-f8/mandate.git
cd mandate
docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml up -d --wait
```

This starts a demo: Mandate beside a small Gitea with sample issues. Open

- <http://localhost:8400/app/>, the pages of Mandate. `alice` asks for changes, `dave` approves them and
  `carol` enters the tracker's credential, each with the password `dev-only-password`;
- <http://localhost:4391>, the tracker.

Continue with the [quick start](docs/guide/quickstart.md): enter the credential, connect Claude Code on the
same machine, ask for a change, approve it, and roll it back. It also says what to do when a port is taken.

Every secret of the demo is a development fake. To install Mandate without the demo see
[Installation](docs/guide/installation.md), and before real use
[Production hardening](docs/guide/production.md). The guide's longer walkthrough is
[your first bulk update](docs/guide/first-bulk-update.md) in a Magento shop.

## Documentation

| Understand | Install and try | Run it |
| --- | --- | --- |
| [Architecture](docs/guide/architecture.md) | [Quick start](docs/guide/quickstart.md) and [installation](docs/guide/installation.md) | [Configuration reference](docs/guide/configuration.md) |
| [Using the server](docs/guide/usage.md) | [Connecting Magento](docs/guide/connecting-magento.md) | [Production hardening](docs/guide/production.md) |
| [Use cases](docs/guide/use-cases.md) | [Roles and approvals](docs/guide/roles-and-approvals.md) | [Operations](docs/guide/operations.md) |
| [Presets](docs/guide/presets.md) | [Your first bulk update](docs/guide/first-bulk-update.md) | [Backup and restore](docs/guide/backup-and-restore.md) |
| [MCP upstreams](docs/guide/mcp-upstreams.md) | [Service accounts](docs/guide/service-accounts.md) | [Upgrading](docs/guide/upgrading.md) and [versioning](docs/guide/versioning.md) |
| [Processes](docs/guide/processes.md) | [Reports](docs/guide/reports.md) | [Extension packages](docs/guide/extension-packages.md) |

The full index is in the [guide](docs/guide/README.md). A complete commented configuration is in
[examples/](examples/README.md).

## Technology

TypeScript on Node 22 · NestJS · official MCP TypeScript SDK · Temporal · PostgreSQL with Drizzle ·
Keycloak · React and Vite · Docker Compose. Two processes (`api`, `worker`) from one pnpm monorepo.

## Contributing

Contributions are welcome: new presets, adapters, documentation and fixes. Start with
[CONTRIBUTING.md](CONTRIBUTING.md) for the setup, the test layout and the commit rules, and read the
[code of conduct](CODE_OF_CONDUCT.md). A new preset needs no change to the server: copy
[examples/preset-template](examples/preset-template/README.md).

Report vulnerabilities privately as described in the [security policy](SECURITY.md).

## Background

- [Technical specification](docs/SPEC.md): every requirement with its identifier.
- [Decision records](docs/decisions/README.md): why each technical choice was made.
- [Changelog](CHANGELOG.md).

## Licence

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
