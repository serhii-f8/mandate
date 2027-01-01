# ADR 0097: The api and worker images are published to GHCR from the release's tag, by a job that runs no script

- Status: Accepted
- Date: 2027-01-01
- Requirements: NFR-20, NFR-9, NFR-18

## Context

A first start built the whole monorepo, and an upgrade built it again. No image was published, so the
production checklist asked for a digest that did not exist. The version stood in several places, and the
image's label was written by hand.

Publishing needs rights that nothing else in CI has: to write packages, and to mint the repository's identity
for a signature. The build installs third-party packages with their install scripts.

## Options considered

Where the images live:

- **GHCR, under the repository's owner.** The workflow's own token may push, so there is no secret to keep,
  and the package is linked to the repository. Chosen.
- **Docker Hub.** The shorter name, and a long-lived token to store and a second account to guard.
- **None: keep building.** Nothing to guard, and every first start and upgrade compiles.

How `arm64` is built:

- **Under emulation, in one job for both platforms.** One build, one digest to attest. Slower. Chosen; the
  time measured is under Verified.
- **On a native runner (`ubuntu-24.04-arm`).** Each platform is a job of its own, and a third merges two
  digests into one manifest. Faster, with more to get wrong. It is the next choice if emulation is too slow.
- **`amd64` only.** Leaves out Macs with Apple silicon and arm servers. The last choice.

What Compose does with the names:

- **`image` and `build`, without `pull_policy`.** Pulls, and builds when it cannot. Chosen.
- **A second Compose file for contributors.** Two files to keep equal.

## Decision

**The workflow `Images`** starts on a pushed tag `v*.*.*`. Started by hand it is a dry run, whatever it is
started on: it has no input that could make it publish.

- `check` has read access only. It compares every place that names the version with the tag, builds both
  targets for `amd64`, and asks the built images for their label and the version their code answers.
- `publish` needs `check`, and has five permissions: `contents: read`, `packages: write`, `id-token: write`,
  `attestations: write`, `artifact-metadata: write`. It runs actions and no `run:` step, and the checkout
  leaves no token behind. The install scripts run inside the BuildKit build, which gets none of these.

**What is published.** `ghcr.io/<owner>/mandate-api` and `mandate-worker`, for `linux/amd64` and
`linux/arm64`, as `<version>`, `<major>.<minor>` and `latest`. Each carries BuildKit's provenance
(`mode=max`) and an SBOM, and a signed attestation that `gh attestation verify` checks. `mode=max` publishes
the values of build arguments; the only one is the version. Pre-releases are not published: the version
check refuses every tag that is not `v` and three numbers.

`latest` is what a first-time reader types. The guides and the Compose file name the version.

**Actions are named by their major tag**, as in the other workflows of the repository. A test holds the list.

**An installation works from a release tag**, so that the Compose file, the configuration and the images are
of one version. On `main` it depends on the version the checkout names:

- After the version was raised and before its tag, the images it names do not exist yet. Compose builds them,
  which is what a contributor wants.
- Between a release's tag and the next raise, they are the published ones. A plain `up` then runs the release and
  not the checkout; such a checkout needs `up --build`.

**`publish` uses no build cache**, neither to read nor to write. BuildKit's cache is unsigned, and runs with fewer
rights can write it. It would be the one input to the signed image that is not the tagged commit or something the
build downloads by itself.

### For the owner

1. **The names.** The workflow takes the owner from the repository. The Compose default, `.env.example`, the
   guides and the changelog write out `serhii-f8`. Another owner means changing those before the first tag.
2. **Making both packages public, once, after the first push.** A new package is private, and until then a
   newcomer's `docker compose up` falls back to a build. It is done in each package's settings. GitHub does
   not let a public package become private again.

## Consequences

- **The workflow has not run.** GitHub offers a start by hand only once the file is on the default branch, so
  the first dry run comes after the merge to `main` and before the tag of 1.7.0. It shows what this machine
  cannot: the time on a runner, and whether its disk (14 GB) holds the two platforms. If `publish` comes near its
  limit of 90 minutes, take the native runner; if that is not available, `amd64` only.
- A dry run does not exercise the login, the push or the attestation. The first tag does.
- Between the push of a tag and the end of the workflow, the tag's Compose file names images that are not
  there.
- The two images are published by two jobs. When one fails, the other is out already, until the failed job is
  run again.
- `latest` goes to the tag pushed last, not to the highest version: a 1.6.x patch tagged after 1.7.0 would
  take it. Should old lines get patches, the workflow needs a rule for that.
- Only the `amd64` images are asked for their version in the workflow. The `arm64` ones come from the same
  sources and build argument.
- The storage record that `artifact-metadata: write` is for exists only for repositories of an organization.
  `actions/attest` skips it here. The permission stays, as the action documents it and a move to an
  organization would need it.
- An action named by a major tag can change under us, in the one job that may publish. Pinning by commit would
  close that and needs something that keeps the pins current; it is open for all workflows together.
- Without a build cache every release compiles everything, for both platforms: 6 min 28 s for the worker image on
  this machine, longer on a runner. The owner may give `publish` its cache back, knowing that whatever may write
  that cache then has a say in the signed image.
- `docker/setup-qemu-action` and `docker/setup-buildx-action` have a cache of their own, on by default, for the
  emulator's image and the buildx binary. It is not the build cache, but it is written by the same runs, so
  `publish` turns both off (`cache-image: false`, `cache-binary: false`) and fetches them on every release.
- The guides clone the last released version and never one before 1.7.0, the first with the demo. So the commit
  that releases a version moves the clone line, and raising the version does not; a test holds this.

## Verified

2026-12-28, from documents:

- **Actions.** The majors `docker/build-push-action@v7`, `docker/metadata-action@v6`, `docker/login-action@v4`,
  `docker/setup-buildx-action@v4`, `docker/setup-qemu-action@v4`. `metadata-action` adds `latest` by default for
  `type=semver`. `actions/attest-build-provenance` is a wrapper on `actions/attest` as of version 4, and new
  implementations should use `actions/attest`. Sources: <https://github.com/docker/build-push-action>,
  <https://github.com/docker/metadata-action>, <https://github.com/actions/attest-build-provenance>.
- **Attestations.** `provenance: mode=max` and `sbom: true` need a push; the local image store cannot hold them
  (<https://docs.docker.com/build/ci/github-actions/attestations/>).
- **Compose.** With `image` and `build` and no `pull_policy`, it "attempts to pull the image first and then
  builds from source if the image isn't found in the registry or platform cache"
  (<https://docs.docker.com/reference/compose-file/build/>).

2026-12-28, by running Compose v2.40.3-desktop.1 with Docker Engine 28.5.2, on `api`, with no image published:

- `docker compose up` printed `error from registry: denied`, went on to build from the checkout, and tagged the
  result `ghcr.io/serhii-f8/mandate-api:1.7.0`. It did not stop, so no `pull_policy` is set. The second start
  neither pulled nor built. `up --build` built without trying to pull.
- `docker compose pull` exits 1 for a tag that is not published, and names `docker compose build` as the way on.
- A name with a digest cannot be built: `build tag cannot contain a digest`. Pinned images start without `--build`.

2027-01-01, from documents and sources:

- The latest releases are still of those majors: build-push 7.4.0, metadata 6.2.0, login 4.8.0, setup-buildx
  4.4.1, setup-qemu 4.4.0, attest 4.2.2. In `metadata-action`'s source a pre-release gets neither
  `<major>.<minor>` nor `latest`, and a ref that is no tag gets no tags at all.
- `actions/attest` takes `subject-name` without a tag, and `subject-digest`; attestations are available to public
  repositories on every plan. Its source skips the storage record when the owner is not an organization.
- <https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility>:
  "Once you make a package public, you cannot make it private again."
- <https://docs.github.com/en/actions/reference/runners/github-hosted-runners>: `ubuntu-24.04-arm` is a standard
  runner, free for public repositories, as `ubuntu-latest` is; both have 4 CPUs and 14 GB of disk.

2027-01-01, by building on this machine (8 CPUs, 35 GB of memory, buildx with BuildKit in a container and an
empty cache, QEMU already registered):

- The worker target for both platforms, with `provenance: mode=max` and the SBOM, written as an OCI archive:
  **6 minutes 28 seconds**, far under the 60 minutes at which another way was to be taken. So both platforms
  stay, under emulation. The compile step took 163 s for `arm64` and 11 s for `amd64`. A runner has half the
  CPUs and was not measured.
- The index holds one image per platform, each labelled `1.7.0`, and for each an SPDX SBOM and an SLSA
  provenance. Each image is 169 MB compressed; the build left 4.8 GB in the builder.
- Both worker images start Node on their platform, load Temporal's native core, and pass
  `release-version.mjs --image`.
- `actionlint` finds nothing in the workflow.

### Not yet verified

As of 2027-01-01 the workflow `Images` has not run, neither by hand nor on a tag. Its dry run is possible once
`images.yml` is on `main`, and is due before the tag of 1.7.0.

Only a release can show these:

- that a plain `up` pulls a published image, and that `docker compose pull` puts it back over a local build;
- `gh attestation verify` against a published image, and whether it needs a registry login for a public package
  (its manual asks for one);
- the `git clone --branch v1.7.0` of the guides.

The api target has not been built or started for `arm64`; only the worker was.
