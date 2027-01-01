# Production hardening

The shipped Compose file is a development stack: fake passwords, a development Keycloak, plain HTTP on
localhost. Work through this checklist before real users or real data reach it. The values come from
`.env.example`; the full list of variables is in the [Configuration reference](configuration.md).

## 1. Replace every development secret

- Every value that starts with `dev-only-` must change: `MANDATE_WEB_CLIENT_SECRET`,
  `POSTGRES_SUPERUSER_PASSWORD`, `MANDATE_DB_PASSWORD`, `TEMPORAL_DB_PASSWORD`, `KEYCLOAK_DB_PASSWORD`,
  `KEYCLOAK_ADMIN_PASSWORD`. Use long random values.
- `MANDATE_MASTER_KEYS` (credential vault) and `MANDATE_TEMPORAL_KEYS` (workflow payloads) ship with fake keys.
  Generate real ones:

  ```bash
  openssl rand -base64 32
  ```

  Each entry is `<id>:<that value>`, for example `1:<value>`. Keep these keys outside the repository and
  back them up separately from the database: without them credentials and workflow history cannot be
  read.
- `/readyz` of `api` and `worker` must not answer `development_secrets`. While it does, the process still
  runs on a shipped secret, and its log names the variables at start (see
  [Operations](operations.md#health-and-readiness)). The check covers only what these two processes hold:
  their database password, both key lists and the web client secret. It cannot see the Keycloak
  administrator's password, the PostgreSQL superuser's password or the passwords of the Temporal and
  Keycloak databases: check those by hand.
- Keep `.env` out of version control and readable by the deploying account only. Backups never contain
  it.

## 2. Close the CI service account

The bootstrap creates a Keycloak service-account client for the repository's acceptance scripts, `mandate-sa-ci`. Production does
not need it. Set the variable to empty:

```
MANDATE_KEYCLOAK_SERVICE_ACCOUNTS=
```

An empty value creates no service-account client. Set it to a list of client IDs only for service
accounts you actually use (see [Service accounts](service-accounts.md)). If the stack already ran with
the default, the client exists in the realm: delete it in the Keycloak administration console.

## 3. Keycloak in production mode

The shipped Compose runs Keycloak with `start-dev`. For production run Keycloak in production mode,
with TLS, a real hostname and its own database credentials, following Keycloak's server guide. Then:

- Set `MANDATE_KEYCLOAK_PUBLIC_URL` to the public HTTPS URL. The access tokens' issuer is derived from it
  (`OIDC_ISSUER`).
- Keep dynamic client registration off: `MANDATE_DCR=off`. Anonymous registration lets any client create
  an OAuth client. Clients such as Claude identify themselves with client ID metadata documents from
  the domains in `MANDATE_CIMD_CLIENT_DOMAINS`; leave that list at the domains you intend to admit. Remove
  `localhost,127.0.0.1` from `MANDATE_CIMD_EXTRA_DOMAINS` and `MANDATE_DCR_REDIRECT_HOSTS`.
- Delete the development users (alice, bob, carol, dave) and map your own groups with `role_mapping`.

## 4. TLS, hostname and the reverse proxy

Put a reverse proxy with TLS in front of the `api`. Then set:

| Variable | Value |
| --- | --- |
| `MANDATE_PUBLIC_URL` | The public origin, for example `https://mandate.example.com` |
| `MANDATE_MCP_RESOURCE` | `<public origin>/mcp`; the audience of access tokens |
| `API_ALLOWED_HOSTS` | The host names clients use, comma-separated; requests with another `Host` or `Origin` are refused |
| `MANDATE_TRUST_PROXY` | `1` behind one proxy; the number of proxy hops you run, never more |

`MANDATE_TRUST_PROXY` decides how far `X-Forwarded-For` is trusted when the api works out the client
address for rate limits. A value higher than your real hop count lets a client choose the address the
limiter sees. Publish the ports of PostgreSQL, Temporal and the metrics endpoints to nobody; Compose binds
the published ports to `127.0.0.1` for this reason.

Give the proxy a request body limit for `POST /api/v1/files` a little above `files.max_bytes` (for
nginx, `client_max_body_size` in a `location /api/v1/files` block), so an oversized or chunked upload
is refused at the edge before the api reads it.

## 5. Rate limits

Defaults are 300 requests per minute per user, 600 per service account and 60 per client address for
unauthenticated requests. Tune them in the `rate_limits` configuration block and per service account with
`rate_limit_per_minute`. See the [Configuration reference](configuration.md).

## 6. Mail and notifications

Mailpit is a development mail sink. Point `MANDATE_SMTP_URL` at a real relay and set `MANDATE_MAIL_FROM`.
Webhook URLs are credentials: enter them on the credential page, never in configuration.

## 7. Backups and the audit archive

- Schedule the backup in [Backup and restore](backup-and-restore.md) and test a restore.
- If you set `audit.retention_days`, set `MANDATE_AUDIT_ARCHIVE_DIR` to a writable absolute path on a volume
  that is backed up. Retention refuses to run without it.

## 8. Monitoring

Scrape the metrics endpoints, collect the JSON logs, and export traces. See [Operations](operations.md).
Alert on `/readyz` failing and on change-sets stuck waiting.

## 9. Pin images by digest

Tags move. Pin every image in your Compose file by digest so a restart cannot pull something you have not
reviewed. List the images, resolve each tag, and write `image: name:tag@sha256:...`:

```bash
docker compose config --images
docker buildx imagetools inspect postgres:17
```

Each release from 1.7.0 on publishes the `api` and `worker` images for `linux/amd64` and `linux/arm64`.
Resolve both; the line `Digest:` at the top is the one to pin:

```bash
docker buildx imagetools inspect ghcr.io/serhii-f8/mandate-api:<version>
docker buildx imagetools inspect ghcr.io/serhii-f8/mandate-worker:<version>
```

Check that a workflow of the project's owner built what you are about to run. The command needs the GitHub
CLI, logged in, and fails when there is no valid signed attestation for the digest:

```bash
gh attestation verify oci://ghcr.io/serhii-f8/mandate-api@sha256:<digest> --owner serhii-f8
gh attestation verify oci://ghcr.io/serhii-f8/mandate-worker@sha256:<digest> --owner serhii-f8
```

`--repo serhii-f8/mandate` in place of `--owner` accepts this repository only. Then set both in `.env`:

```bash
MANDATE_IMAGE_API=ghcr.io/serhii-f8/mandate-api:<version>@sha256:<digest>
MANDATE_IMAGE_WORKER=ghcr.io/serhii-f8/mandate-worker:<version>@sha256:<digest>
```

Start with `docker compose up -d --wait`, without `--build`: a name with a digest cannot be built, and
Docker refuses it. If you change the source, build the two images once in your pipeline, push them to
your own registry and name them here by digest in the same way. Update digests deliberately, as part of
an upgrade (see [Upgrading](upgrading.md)).

## 10. Restrict who may do what

- Give `view_audit` and `manage_credentials` only to roles that need them.
- Keep `approval.allow_widget` at `false` for roles whose approvals should happen on the trusted page.
- Review the roles with `config explain` before each `config apply` (see
  [Roles and approvals](roles-and-approvals.md)).
