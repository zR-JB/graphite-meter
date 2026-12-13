# CI and release control plane

Workflow YAML owns events, jobs, permissions and environments; `mise` owns pinned tools and project commands.
Standard-library, type-checked Python in this directory owns trust decisions, GitHub JSON validation and artifact
verification. `publish.sh` holds the Skopeo registry writes and `release.py publish` the GitHub Release;
`test_release_transaction.py` runs both against a stateful fake GitHub, Docker and Skopeo, and `fixtures.py` fakes
the GitHub API and the checked-out commit and writes release files as the builds export them, so trust tests run the
real commands.

```sh
mise run workflow-check    # jactionlint, zizmor, workflow_policy.py with the tool pins
mise run pipeline-test     # ty type check, control-plane, API schema and legal tests
```

## CI

`Gate` is the only required status check. A pull request that changes only documentation (`.github/ci-paths.yml`)
runs the checks job alone. A draft also runs Rust checks if it changes code, and no more; its Gate fails until it is
marked ready for review, which runs the rest. Every push to main runs every job.
Ready client-only changes still run Linux Rust checks, the production server build and both browsers. They skip
cross-platform builds, native link checks and release staging. Changes confined to browser styles, views and UI
also skip shaped links. Other code changes run the full suite.

| Job | Runs |
|---|---|
| Checks | workflow policy, tooling tests, Gitleaks, the browser client's checks |
| Rust checks | `rust-check`, then release PGO training's transfers with its debug builds (`pgo.py --check`) |
| Delayed-link download gate | `delayed-downloads` |
| Rust target checks | `check_git_sources --verify`, `rust-check-targets` |
| Rust checks on Windows | the client, net and legal crates' tests |
| E2E server | the image's amd64 server alone, so the browser tests need not wait for both images |
| Build server image | `build-image.sh` with the ci profile (no LTO or PGO), one architecture after the other, each its own OCI archive; both images verified with `scripts/verify-container.sh`, the arm64 one under QEMU |
| Build client | one runner per TUI platform builds its archive in the pinned builder with the ci profile, as a release request does; the amd64 client runs out of its archive |
| Run client on Windows arm64 | the Windows arm64 client out of its archive, on GitHub's arm64 Windows runner |
| Release staging | `assets.py stage`, which joins the two OCI archives into the image, and `assets.py check` on the image, the server archives and the client archives, as a release does |
| Browser E2E | One job per browser for application tests followed by isolated performance tests. Chrome also checks HTTP/3, WebTransport and session close codes. When selected, a separate runner for each browser shapes loopback for network tests. |

`mise run ci` runs CI's check, secret-scan, target, delayed-download and browser gates locally, but not the image,
archive, Windows or release-staging jobs; the policy fails if one of its steps has no CI job. A new push to a pull
request cancels its run in progress; a push to main lets it finish and replaces only an older pending one, so main runs
at most two at a time; re-run only main's head, since a re-run older run takes the newest one's pending place. Cargo
caches are keyed by job, toolchain and `Cargo.lock`, and a new `Cargo.lock` starts from the job's last build on the
same toolchain. Only main's CI runs write caches; a pull request restores main's and saves none, so the repository's
10 GB never fills with one copy per pull request. A pull request with a new `Cargo.lock` restores main's Cargo caches
by prefix. The E2E server job carries its Cargo target directory the same way; its build copies it in from
`.server-target`. The mise toolchain caches are keyed by `mise.lock` and the installed tools, so a task edit in
`mise.toml` keeps them. The target checks' Ubuntu cross compilers install from `.deb`s cached per runner image
(`scripts/ci/apt-cached.sh`), so a stalled Ubuntu mirror matters only on a cold cache; the Firefox jobs take
the image's own `certutil`.
Setup installs the Rust release that `rust/rust-toolchain.toml` pins, with `--no-self-update`, and refuses it
unless rustup installed it from the channel manifest whose SHA-256 `mise.toml` pins as `rust_manifest_sha256`.
`rust-check` checks the locked crates and the Cargo forks' advisory verdicts against the RustSec database it
fetches, and CI checks the client packages against the registry's advisories, so a new advisory fails every pull
request that runs the code checks. The daily Advisories workflow also checks the lockfiles when no code has changed.
`rust-deny-fetch` retries a failed fetch twice and never falls back to an older copy. Pull requests and pushes test
the browsers `mise.toml` pins. Use `mise run browser-bump` to move the pins to the latest stable Chrome for Testing and
Firefox. Every Tuesday at 06:17 UTC, the same CI workflow runs all jobs against the current Firefox and Chrome for
Testing Betas, including the full browser matrix. Run CI manually to test the current Betas on demand. Beta runs
have their own concurrency group. PR and push runs keep the pinned browsers, and only the pinned push run can
authorize a release.

## Releases

```sh
gh workflow run release-request.yml --ref main -f tag=v1.2.3 -f mode=publish
```

A stable release publishes the image as `X.Y.Z`, moves `X.Y` and `latest`, and creates a GitHub Release with eight
assets: the server archives for Linux amd64 and arm64, the client archives for Linux and Windows amd64 and arm64, one
third-party source archive for every shipped build, and `checksums.txt`. Each archive holds the executable, `LICENSE`,
`COPYRIGHT`, its build's `THIRD_PARTY_NOTICES.txt` and the `SOURCE.txt` that names the source archive. The Release's
notes open with the source notice and the image's `X.Y.Z@sha256:` reference. A prerelease takes a
`vX.Y.Z-{alpha,beta,rc}.N` tag and `-f sha=<main head>`, or `-f pr=N -f sha=<PR head>` to build an open same-repository
PR; it publishes only the image of that version, such as `X.Y.Z-rc.N`, which no alias follows.
`mode=validate` stops before any write. Approve the `ghcr-release` deployment when the Release run asks.

A PR that changes the wire protocol, the API, configuration or saved data incompatibly carries the `breaking change`
label. The release notes list those PRs under their own heading (`.github/release.yml`), and a stable request is
refused unless it raises the minor version (the major from 1.0) over the latest release when one was merged since.

1. Untrusted build. `release-request.yml` runs from main with `contents: read`, no secrets and no caches; dispatched
   from another ref, its first step fails and nothing builds. Only `release.py prepare` in *Validate request* sees
   the inputs, which GitHub also renders into the run title (`v1.2.3 · publish · main`), and the token, with which,
   for a stable request, it lists the PRs labelled `breaking change` since the latest release and requires a PR
   prerelease's commit to be the head of an open PR of this repository. Then, in parallel, one *Build server image*
   job per server platform runs `build-image.sh` from main or, for a PR, from the exact commit BuildKit fetches
   without a token, and one *Build client* job per TUI platform runs `tui-package` and, on amd64, the client; a
   prerelease's client jobs skip their builds. Each job's builder starts empty. Before its reviewed builds a builder
   trains a PGO profile for the architecture it builds on loopback transfers, amd64 natively and arm64 under QEMU's
   user mode (`scripts/pgo.py`); Windows amd64 uses amd64's and Windows arm64 none. *Assemble request* runs
   `assets.py stage`, which joins the two images' OCI archives into the one archive a multi-platform build exports,
   packages each architecture's server out of it, so no second build makes it, copies the client archives and merges
   every build's part of the source offer into one archive. Only a stable release, built from main, exports file
   trees; every job uploads only the regular files `assets.py upload` named and moved into one directory, so no link
   a build wrote reaches an upload. No job runs past a failure.
2. Trusted verification. `release.yml` runs main's tooling on `workflow_run` for main dispatches only and never executes
   the requested source; its run is named after the request's run number. It binds `request.json` to the run title, the
   owner, the first attempt, exactly the jobs `release.py` names, each once and successful, and the one bounded artifact
   *Assemble request* wrote. It verifies the image, the archives and the source offer as data, and requires every main
   CI job and CodeQL for a release of main or, for a PR prerelease, an open PR containing current main with identical
   `.github`, `.githooks`, `scripts` and mise trees, its newest CI Gate and CodeQL check. A stable tag that already has
   a published Release must carry exactly its assets. Publish mode also requires `ghcr-release` to have reviewers and
   main-only deployments.
3. Approved publication. One `ghcr-release` job holds the only write credentials. It rechecks the handoff digests
   and all trust above and pushes the verified digest to its exact version tag. For a stable release it publishes the
   GitHub Release and points `X.Y` and `latest` at the highest published releases, which also repairs aliases a
   cancelled run left behind.

The default `GITHUB_TOKEN` has no write scope in any workflow. Handoffs are retained 35 days to cover the approval
window; the recheck fails closed. A prerelease image names the repository in `SOURCE.txt` and the built commit in its
`revision` label; that commit's lockfiles pin the third-party source it was built from.

Each image archive requests `--provenance mode=max`; builds keep BuildKit's insecure entitlements disabled. The
Dockerfile may not select a custom frontend, pins its base images by digest and installs exact apt package versions only
from one snapshot.debian.org timestamp; `toolchain-sync` keeps its image literals equal to `mise.toml`'s. Verification
requires one runnable `linux/amd64` and `linux/arm64` manifest, each with one linked SLSA provenance statement whose
source is the release commit and whose Dockerfile and target are `container/Dockerfile` and `server`; each image's
server and notices must be the reviewed build its source offer names, its server must have the SHA-256 of the executable
in that architecture's server archive, its config may hold only the exposed ports, the release labels, the health check
and running `/graphite-meter` from `/` as `65532:65532` with only `PATH` set, and nothing may carry `UNREVIEWED
DEVELOPMENT BUILD`. Verification reads the archive as data and checks every blob the index reaches against its
descriptor's size and digest; Skopeo runs only to publish. The untrusted build writes the provenance, so it shows which
source was built but does not authenticate it. Build arguments carry no secrets because max provenance records them.

### Owner setup

1. Actions, General: workflow permissions *Read repository contents and packages*; artifact retention at least
   35 days; if actions are allow-listed, add `actions/create-github-app-token`.
2. Environment `ghcr-release`: required reviewer = owner; deployment branches = selected branch `main` only, no
   tags. Its secrets and variables are the only release credentials; define none at repository level.
3. `GHCR_TOKEN` (environment secret): a classic personal access token of the owner with only `write:packages`
   (clear the preselected `repo`), with an expiry and a rotation reminder. GHCR accepts no App or fine-grained token.
4. Release App: a GitHub App owned by the owner, webhook off, repository permission *Contents: read and write*
   only, installed on this repository only. Store its client ID as environment variable `RELEASE_APP_CLIENT_ID` and a
   private key as environment secret `RELEASE_APP_PRIVATE_KEY`.
5. GHCR package, Manage Actions access: give this repository *Read*, not *Write* or *Admin*, so no workflow token
   can push images.
6. Rulesets: tags `refs/tags/v*` restrict creation, update and deletion with the Release App as the only bypass
   actor; `main` requires pull requests, the `Gate` and CodeQL checks and blocks force pushes and deletion.
7. Releases: enable release immutability.

## Workflow policy

`jactionlint` (`.github/jactionlint.yaml`) checks workflow syntax, expressions and parallel steps, plus its default
security and policy rules. `zizmor` (`.github/zizmor.yml`) requires full-SHA action pins, non-persisted checkout
credentials and no dangerous triggers other than the reviewed `workflow_run`. `workflow_policy.py` holds the project's
own trust rules, and `test_workflow_policy.py` breaks a copy of the repository once per rule: pinned runner images,
secrets only in the approved publish job, release identity only from the run context, no development build anywhere
CI or a release reaches (`--development` or `scripts.build`), a code owner for every dependency manifest, lockfile,
toolchain pin, Cargo configuration and build script, and a Dependabot entry for every `Cargo.lock` and `bun.lock`.

When adding an external action, review it and its composite dependencies, allow it in repository settings, pin the SHA
with a version comment for Dependabot and run the checks above.

## Pre-commit

The hook refuses commits to `main` and whitespace errors, and scans the index with the pinned Gitleaks.
`precommit.py` selects the mise checks for the staged paths, counting both sides of a rename: `api/`, `mise.toml`
and `mise.lock` select the full `check`; `.github/`, `.githooks/`, `scripts/`, `container/` and `legal/` select
`workflow-check` and `pipeline-test`; `client/` and the sign-in assets it generates (`rust/server/src/auth/assets/`)
select `client-ci`. CI runs the Rust checks. The checks run on the exact staged tree in a disposable worktree, which
installs the client's frozen dependencies only for the client's checks.
