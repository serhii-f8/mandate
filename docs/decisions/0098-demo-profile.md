# ADR 0098: The demo is a second Compose file with a real tracker, two people, and a token a person enters

- Status: Accepted
- Date: 2027-01-01
- Requirements: NFR-21, NFR-9, NFR-20, SEC-1, SEC-3, APR-2

## Context

A newcomer who started the stack found an empty queue beside a connection to `shop.example.test`. Seeing one
approved change needed a Magento installation, Node on the host and three configuration files. One command
should start something a request, an approval and a rollback can be seen in. It must not become a way to run
Mandate with fewer checks.

## Options considered

What the demo writes to:

- **A fake upstream inside the stack.** Nothing to add. It shows a toy, and the change is visible nowhere a
  person recognises.
- **Gitea.** One small container with a page of its own, where the approved change is seen. The preset, the
  example process and the report already run on it, and it needs no account anywhere. Chosen.
- **Magento.** The walk-through for bulk updates stays; it is too heavy for a first try.

How the demo is switched on:

- **A Compose profile in the main file.** One file less to name. It puts demo services and demo configuration
  into the file a production installation starts from.
- **A second file, `compose.demo.yaml`.** Chosen.

Who enters Gitea's token into Mandate:

- **The seed.** One step less for the reader. A container cannot log in as a person does, because the issuer is
  `localhost`, so it would need a second way in, or the database and the master key.
- **A person, on the credential page.** Chosen. It is also the first thing the demo shows.

How many people:

- **One who asks and approves.** Quicker to show, and not the product.
- **Two.** `alice` asks, `dave` approves. Chosen.

## Decision

`docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml up -d --wait` starts the demo.

- **The project is `mandate-demo`**, so its containers and volumes are not those of a plain `docker compose up`.
  The file names it, and every command we write down repeats it as `-p mandate-demo`, which a test checks.
  The published ports are the same; the two do not run side by side without the port variables.
- **`gitea`** has the version and settings of the sandbox in `deploy/sandbox/gitea`; a test ties them. Its links
  always name `http://localhost:<port>` (`PUBLIC_URL_DETECTION: never`). By default Gitea uses the host of each
  request, and what Mandate reads would link to `http://gitea:3000`, which no browser on the machine can open.
- **`demo-gitea-admin`** runs once from the same image on the same volume and creates the administrator when it is
  missing. Gitea offers that on its command line only.
- **`demo-seed`** runs once from the `api` image, so that nothing more is pulled. It has Gitea's address, user
  and password, and no Docker socket, no credential of Mandate and no database address.
  - At the first start it runs the sandbox's seed, unchanged, with a token it deletes again. Then it issues the
    token `mandate-demo` with the one scope the preset needs, `write:issue`, and prints it as its last line.
  - At a later start it finds that token, prints no secret and leaves Gitea's data alone. The sandbox's seed
    puts some issues back and refuses others it finds renamed. Run at every start, it would undo what a person did
    in the demo, or keep the stack from starting. The token is issued only after a complete seed, so its presence
    says that the seed is done.
  - `DEMO_NEW_TOKEN=1` replaces a token whose log is gone.
- **It has `pull_policy: never` and no `build`.** It runs what `api` pulled or built. A `build` of its own under
  the same tag makes two builds race for one name.
- **`worker` waits for `demo-seed`**, so a failed seed fails `up`, where a person sees it.
- **The configuration is `deploy/demo/config`**, mounted in place of `deploy/config`. It has one connection,
  `demo`; `requester`, whose every write waits for the role `approver`; `approver`; and `integration_admin`, for the
  credential and the audit page. The process and the report are copies of the examples, because a directory is
  mounted whole and a link out of it would not resolve; a test keeps them equal. The realm also puts `alice` among
  the approvers. She still cannot approve what she asked for (APR-2).
- **`MANDATE_DEMO=1`** is set on `api`. It changes what is said and allows nothing (NFR-21).

## Consequences

- `COMPOSE_PROJECT_NAME`, from the shell or `.env`, wins over the `name` in the file, and the backup guide has
  operators set it. A demo command typed without `-p` in such a checkout runs on that installation: `up` recreates
  its `api` and `worker` as a demo, and `down -v` deletes its database and audit archive. `-p` prevents it.
- The token stands in the log of `demo-seed` until the container is removed. It is a token for a made-up tracker
  that listens on `127.0.0.1`. Whoever can read the log can already read the administrator's password in the
  Compose configuration.
- A container created anew (after a change of its image or settings) has an empty log. The token is then replaced,
  which ends the old one, and entered again.
- A run stopped between issuing the token and printing it leaves a token nobody has seen. `DEMO_NEW_TOKEN=1` is the
  way on here too.
- A token replacement that fails after the old token was deleted, or a `mandate-demo` token deleted in Gitea's own
  page, makes the next start run the sandbox's seed again.
- `down -v` is the way back to the seeded data.
- The administrator's password is set when the administrator is created. Changing
  `MANDATE_DEMO_GITEA_PASSWORD` later makes the seed fail with HTTP 401.
- The Gitea sandbox uses the same default port, 4391. Beside it the demo needs `MANDATE_GITEA_PORT`.
- `docker compose up --wait` for a one-shot alone (`up --wait demo-seed`) exits 1 although the service exited 0.
  Compose accepts an exited service under `--wait` when another service waits for its completion, as `worker` does.
- `deploy/demo/config` lets the connection reach a private address. It is not a start for production.

## Verified

2027-01-01, with Docker Compose v2.40.3-desktop.1 and Docker Engine 28.5.2 on Linux (WSL 2), `amd64`:

- **Merge.** `config` of the two files, without `-p`, shows the file's own `name: mandate-demo`, and
  `deploy/demo/config` as the only mount at `/etc/mandate/config` of `api` and of `worker`, although both services
  come from an included file. The environment of `demo-seed` is `GITEA_URL`, `GITEA_USER` and `GITEA_PASSWORD`; the
  container adds what the image sets: `PATH`, `NODE_VERSION`, `YARN_VERSION` and `NODE_ENV`.
- **The project name.** With `COMPOSE_PROJECT_NAME=prod`, `config` without `-p` shows `name: prod` and the volumes
  `prod_postgres-data`, `prod_audit-archive` and `prod_demo-gitea-data`. With `-p mandate-demo` and the same
  variable it shows `name: mandate-demo` and the three volumes under that name.
- **The administrator.** A second container of the image on the volume creates it while Gitea runs, and Gitea
  accepts the login at once. A second run changes nothing. No `post_start` hook was needed.
- **Tokens.** Gitea 28.3.0 lists, creates (201) and deletes (204, by name) tokens at
  `/api/v1/users/mandate-admin/tokens` with basic authentication. A missing name is 404, a name in use 400.
- **The start.** `up -d --wait` returns 0 with the five one-shots exited. So does a second one, which leaves the
  token as it is. With a wrong password for Gitea it returns 1 and names `demo-seed`, and `worker` does not start.
- **Two builds of one tag.** With `build` on `demo-seed` too, `up --build` failed:
  `image "ghcr.io/serhii-f8/mandate-api:1.7.0": already exists`. With `pull_policy: never` and no `build` it works
  with `--build`, without it when no image is published, and, tried with a registry on this machine, when one is.
- **The credential.** Entered as `carol` through the credential page's API, it is stored and the connection test
  passes. After `DEMO_NEW_TOKEN=1` the test fails, as the old token has ended.
- **SEC-3.** The administrator's password is in no service's log, and the token only in that of `demo-seed`.
- **`arm64`.** `docker buildx imagetools inspect` lists `linux/arm64` for every third-party image of the demo:
  `gitea/gitea:28.3.0`, `postgres:17`, `quay.io/keycloak/keycloak:26.8.2`, `temporalio/server:1.32.2`,
  `temporalio/admin-tools:1.32.2`, `axllent/mailpit:v1.29.0` and `node:22-bookworm-slim`. Of ours, which are not
  published, the worker was built for `arm64` on this machine (ADR 0097) and the api was not.
- **The walk.** 2027-01-01, `scripts/acceptance/demo.sh` from a fresh clone, on WSL 2 on Windows with Docker
  Desktop, other containers running beside it: `up -d --wait` returned after **44 s**, every image on the machine and
  api and worker built just before (the limit is 300 s). `alice` asked for `wontfix` on the two open issues of milestone
  1.1, was refused as their approver, `dave` approved, Gitea had the labels, and the rollback put the old ones back.
  `issues.set_labels` gives every issue of a call the same complete set of labels. The two issues carry different ones, so the
  request is two change-sets, and two approvals.
- **Without the credential** the connection test answers `preset code failed` and not that the credential is
  missing, because the preset's search is code. The credential page shows that none is stored.

- **The close of the increment.** 2027-01-01, on the same machine, at commit `05bcc7c`:
  - `scripts/ci.sh` passed, run in a container: once with Turborepo's cache and once with `TURBO_FORCE=true`, so
    that no result was a replayed one. 26 unit tests are skipped without a live sandbox: 17 of `gitea-issues` and
    9 of `magento2-catalog`. `scripts/secret-scan.sh` found no leak.
  - `scripts/acceptance/demo.sh` passed its 14 checks. `up -d --wait` returned after **44 s** again, 5 s for a second
    `up`, and 49 s for `down -v` and a new start. The images came from the build cache.
  - `process.sh`, `phase-9.sh` (all four groups) and `phase-1.sh` passed: the main Compose file still starts and
    restarts, and carries an approved change, without the demo file.
  - `phase-10.sh` **failed**. Its `docs-install` and `docs-lint` passed; the install block of `installation.md`
    starts the images built from the clone. `docs-attach-magento` failed while it installed the Magento sandbox:
    Composer refuses `predis/predis`, which Mage-OS 4.0.0 requires, because of security advisories. That is not
    worked around. The sections `role`, `bulk`, `backup` and `rollback` need the sandbox and did not run.
  - Not run: `phase-3.sh` and `phase-4.sh`, for the same Magento sandbox. Nor were the other scripts that start the
    changed Compose file: `phase-2.sh`, `phase-5.sh` to `phase-8.sh`, `restart.sh`, `triggers.sh`, `reports.sh`,
    `packages.sh`, `trackers.sh` and `release.sh`.
  - The branch has not been pushed. CI, with its new job `demo`, has never run on this increment.

### By hand

Times of `up -d --wait`, every third-party image already on the machine:

| Run | Time |
| --- | --- |
| First start with `--build`, dependencies in the build cache | 1 min 56 s |
| First start, our images pulled from a registry on the same machine | 54 s |
| First start, our images on the machine | 44 s |
| Second start | 5 s |

Not run:

- the quick start on a machine that never had the repository, with every image downloaded;
- Docker Desktop on a Mac, or any `arm64` machine;
- the CI job `demo` on a runner: the image downloads fall inside its timed `up`, so its time is not known;
- a start with the published images (none is published yet);
- the walk from a request to an approval and a rollback in a browser (the script uses the pages' API), and the
  look of the demo line on the pages;
- Claude Code as the client, end to end, with its login in a browser;
- Claude or ChatGPT through a tunnel.

For the walk by hand at the real tag: a machine that has built this branch holds images under the release names,
`ghcr.io/serhii-f8/mandate-api:1.7.0` and `ghcr.io/serhii-f8/mandate-worker:1.7.0`, and a plain `up` runs those
without pulling. Start with `docker image rm` of both, or with `docker compose pull`.
