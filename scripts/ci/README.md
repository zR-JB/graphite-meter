# CI and release control plane

Workflows set permissions and run pinned `mise` tasks. Python verifies sources and artifacts.
Only `publish.sh` writes to the registry and `release.py publish` to GitHub Releases.
`test_release_transaction.py` runs both against simulated services.

```sh
mise run workflow-check    # arbitre, zizmor, workflow_policy.py with the tool pins
mise run pipeline-test     # ty type check, control-plane, API schema and legal tests
```

## CI

`Gate` requires all selected jobs. Main runs every job. On pull requests,
[the path filters](../../.github/ci-paths.yml) select work across the entire diff.

| Job | Runs | On pull requests |
|---|---|---|
| Checks | workflow policy, tooling tests, Gitleaks, `client-ci`, `rust-check`, PGO training's transfers (`pgo.py --check`) | always; documentation alone skips client and Rust |
| Client tests on Windows | the client and net crates' tests | code outside `client/` |
| Browser E2E | `e2e-server`, then `e2e`, once per browser | code |
| Release packages | the fork pins; every image and archive of a release with the ci profile (no LTO or PGO), run, staged and verified | build, dependency, packaging and workflow changes |

`mise run ci` runs the checks, secret scan and browser tests locally.

A failed browser or Rust test runs once more and reports as flaky if it then passes. New pushes cancel
superseded PR runs. Main keeps its active run and only the newest pending run. Rerun only the head of main to
avoid displacing it. Only main writes caches, and Cargo caches hold dependencies only.

Setup verifies the pinned Rust channel manifest. Advisories checks the live RustSec and browser registry
databases daily and when a lockfile changes, outside `Gate`. Use `mise run browser-bump` to refresh stable
browser pins. Scheduled Tuesday and manual runs test both betas in a separate concurrency group. Only the
pinned main push can authorize a release.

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
   CI job and CodeQL for a release of main (waiting up to 15 minutes if CI or CodeQL for that exact commit is still
   running, and failing immediately if main advances or a check fails) or, for a PR prerelease, an open PR containing
   current main with identical `.github`, `.githooks`, `scripts` and mise trees, its newest CI Gate and CodeQL check. A stable tag that already has
   a published Release must carry exactly its assets. Publish mode also requires `ghcr-release` to have reviewers and
   main-only deployments.
3. Approved publication. One `ghcr-release` job holds the only release credentials. It rechecks the handoff digests
   and all trust above and pushes the verified digest to its exact version tag. For a stable release it publishes the
   GitHub Release and points `X.Y` and `latest` at the highest published releases, which also repairs aliases a
   cancelled run left behind.

The release workflows give `GITHUB_TOKEN` no write scope. Handoffs are retained 35 days to cover the approval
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

The separate **Upstream updates** workflow needs **Allow GitHub Actions to create and approve pull requests**
for automatic proposals. Leave the default token read-only. Only the scheduled proposal job on main requests
contents and pull request write permissions. It applies the run's patches to a temporary Git index, checks
the file list and creates branches and PRs. It never checks out or runs the proposed changes.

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

`arbitre` (`.github/arbitre.yaml`) checks workflow syntax, expressions and parallel steps, plus its default
security and policy rules. `zizmor` (`.github/zizmor.yml`) requires full-SHA action pins, non-persisted checkout
credentials and no dangerous triggers other than the reviewed `workflow_run`. `workflow_policy.py` holds the project's
own rules, and `test_workflow_policy.py` breaks a copy of the repository once per rule: pinned runner images, secrets
only in the approved publish job, release identity only from the run context, and actions never side by side.

When adding an external action, review it and its composite dependencies, allow it in repository settings, pin the SHA
with a version comment for Dependabot and run the checks above.

## Pre-commit

The hook refuses commits to `main` and whitespace errors, and scans the index with the pinned Gitleaks.
`precommit.py` selects the mise checks for the staged paths, counting both sides of a rename: `.github/`,
`.githooks/`, `scripts/`, `container/` and `legal/` select `workflow-check` and `pipeline-test`; `client/` and the
sign-in assets it generates (`rust/server/src/auth/assets/`) select `client-ci`; `api/` and the mise files select all
three. They run at once. CI runs the Rust checks. The checks run on the exact staged tree in a disposable worktree, which
installs the client's frozen dependencies only for the client's checks.
