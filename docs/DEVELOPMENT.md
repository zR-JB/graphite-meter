# Development

## Setup

You need Linux or WSL2, Git, Bash, jq, OpenSSL, [rustup](https://rustup.rs) and
[mise](https://mise.jdx.dev/installing-mise.html). Mise installs the other pinned tools and rustup supplies Rust.

The repository also pins mise itself, as `mise_version` in `mise.toml`. With another version, everything installs
and builds, but `mise run setup` and `mise run doctor` end with `toolchain mismatch: mise`. To match it, run
`mise self-update VERSION`. If a package manager installed your mise, use the official installer instead:

```sh
curl -fsSL https://mise.run | MISE_VERSION=vVERSION sh
```

Then set up the checkout. Each Git worktree needs its own `mise run setup`.

```sh
git clone https://github.com/zR-JB/graphite-meter.git
cd graphite-meter
mise trust          # allow this repository's mise.toml
mise run setup      # tools, dependencies and the Git hook, then a version check
mise run dev        # development build on http://localhost:7246
mise run tui        # terminal client, which asks for the server
```

Arguments after `--` go to the program, for example `mise run dev -- --h1-addr :8080` or
`mise run tui -- --url http://localhost:7246`.

## Commands

| Command | Purpose |
| --- | --- |
| `mise run check` | Developer gate. The commit hook checks staged paths. |
| `mise run rust-check` | Format, dependency policy, lints, unit and socket tests. |
| `mise run client-ci` | Browser types, formatting, lints and unit tests. |
| `mise run e2e-server` | Build the test server with production browser assets. |
| `mise run e2e` | Run browser and network suites against that binary. |
| `mise run ci` | Developer gate, secret scan and browser tests. |
| `mise run server-build` | Build `rust/target/release/graphite-meter-server`. |
| `mise run tui-build` | Build `rust/target/release/graphite-meter-client`. |

`dev`, `tui` and `e2e-server` use the `ci` profile and report `development`. Release-profile builds use
`VERSION` or `GM_CLIENT_REVISION` (short Git revision by default). These local builds contain unreviewed
license notices and must not be distributed. Run `mise tasks` for the full list.

### Browser tests

Install the pinned Chrome for Testing (`BUN_CHROME_PATH`), or Firefox (`GM_E2E_BROWSER=firefox`,
`GM_FIREFOX_PATH` and `certutil`). Firefox skips Chrome DevTools and engine-neutral tests. Run
`mise run e2e-server` before `mise run e2e`.

- Application tests use a local catalog, three public peers and one protected peer. Use `mise run bench-ui`
  for frame budgets on a quiet machine.
- Files under `e2e/network` each shape the loopback of a private network namespace and mostly run beside the rest.
  Install `unshare`, `ip`, `ethtool` and `tc`.
- Each run has its own folder under `client/test-results/webview` and `client/test-results/servers`.
  The runner keeps server logs on failure or cancellation.
  `GM_WEBVIEW_DEBUG=1` forwards Chrome stderr.

To rerun a subset from the repository root, use a test name filter.

```sh
cd client && GM_E2E_SERVER_BIN=../rust/target/ci/graphite-meter-server \
  bun run e2e bun test ./e2e --no-orphans --timeout=60000 -t "History"
```

### Diagnostics

`mise run bench-ui` measures Chrome frame delivery. `mise run bench-session` checks resource retention
across repeated tests. See [UI options](../client/bench/ui.bench.ts) and
[session options](../client/bench/session.bench.ts) for `GM_PERF_*` controls.

The [shared-link diagnostic](../client/bench/field-reliability.bench.ts) records outcomes and queues in
`/tmp/graphite-reliability.jsonl`. Run it only in a private network namespace because it changes loopback.

```sh
cd client
GM_E2E_NETWORK=1 BUN_CHROME_ARGS=--no-sandbox GM_DIAG_SERVERS=4 GM_DIAG_TARGET=protocol:http1 GM_DIAG_VARY=1 \
  unshare -rn bash -ec 'ip link set lo up mtu 1500; ethtool -K lo tso off gso off gro off tx-udp-segmentation off tx-gso-list off; \
    bun run e2e bun test ./bench/field-reliability.bench.ts --no-orphans --timeout=300000'
```

The baseline is 30/8 Mbit/s, 100 ms RTT and 0.3 % loss each way. `GM_DIAG_VARY=1` briefly changes it to
5/1 Mbit/s and 1.5 % loss during download. The diagnostic records failures for comparison.

| `GM_DIAG_` suffixes | Controls |
| --- | --- |
| `SERVERS`, `REPEATS`, `STAGE_MS`, `STREAMS`, `LABEL` | Server count (1–4), repetitions, duration, stream count and output label. |
| `CLIENT`, `NATIVE_BIN` | Set `GM_DIAG_CLIENT=native` for the terminal. Default binary is `rust/target/ci/graphite-meter-client`. |
| `TARGET`, `LATENCY` | Throughput and latency paths. Set `GM_DIAG_LATENCY=transport:websocket` to replace WebTransport. |
| `DOWN_MBPS`, `UP_MBPS`, `RTT_MS`, `LOSS`, `UP_QUEUE_PACKETS` | Baseline rates, RTT, loss percentage and steady shared uplink queue limit. |
| `SHARED` | `0` gives each server its own link. Only the first varies. |
| `UDP_OUTAGE_MS`, `UDP_OUTAGE_SERVER`, `UDP_OUTAGE_PHASE` | Drop UDP during download or `startup`. Servers count from 1, default last, 0 for all. |
| `QUEUE`, `INTERVALS` | Set to `1` for per-second queue snapshots or receiver boundaries. |

For manual HTTPS and HTTP/3 tests put certificates in untracked `.dev-certs/`. Compute the leaf SPKI pin
for Chromium with OpenSSL.

```sh
openssl x509 -in .dev-certs/localhost.pem -pubkey -noout | openssl pkey -pubin -outform der \
  | openssl dgst -sha256 -binary | openssl enc -base64
```

`mise run codeql` uses the [bundle](https://github.com/github/codeql-action/releases) pinned by `vars.codeql`.
It checks `CODEQL`, `codeql` on `PATH` and `~/.local/share/codeql-bundle` in order.

## Layout

The Rust server embeds the TypeScript browser app. Each client owns a measurement engine following
[shared definitions](MEASUREMENTS.md) and [wire contracts](../api/discovery.md). One coordinator schedules
all selected servers. Each server participant owns its connections, credentials and receiver state.

### Rust workspace

| Crate              | Role                                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| `proto`            | Contracts without IO: routes, wire records, strict JSON, discovery and catalog types, origins, durations, PKCE and the flag parser. |
| `net`              | OS and network glue: the pinned runtime pool, UDP sizing and `SO_REUSEPORT`, dialing, proxies, the trust store, the aws-lc-rs crypto provider and QUIC settings. |
| `http3`            | HTTP/3 and WebTransport over the Noq fork, for both roles.                                               |
| `server`, `client` | The two binaries.                                                                                        |
| `legal`            | Notice embedding for the build scripts and the `--legal` printer.                                        |
| `testkit`, `e2e`   | Tests only: TLS identities, a delay and fault relay, and the client against the in-process server.       |

| Build variable                   | Meaning                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GM_ENGINE_VERSION`              | The version the binaries report. The build tasks set it, and plain `cargo build` leaves `0.0.0-dev`. |
| `GM_LEGAL_DIR`                   | Reviewed notices to embed; without it a build embeds none and `--legal` refuses.                     |
| `GM_ASSET_DIR`                   | The browser app the server embeds; reviewed builds take it from the legal directory.                 |
| `CC_<target>`, `CFLAGS_<target>` | musl cross compilers; flags a caller sets replace `.cargo/config.toml`'s `-DMI_DEFAULT_ALLOW_THP=0`. |

The workspace pins exact revisions of the [Noq](https://github.com/zR-JB/noq) and [h2](https://github.com/zR-JB/h2)
forks, and [`legal/rust-forks.json`](../legal/rust-forks.json) records each commit's purpose. The only TLS
and QUIC crypto provider is aws-lc-rs. First-party crates forbid `unsafe`.

Pinned Rust transfer workers yield to latency probes on Linux. HTTP/3 endpoints share a UDP port with
`SO_REUSEPORT` and route by connection ID to preserve migration. See [server resources](REFERENCE.md#resources)
for connection floors and buffer limits. Resident memory can exceed the protocol buffer budget.

Release builds use fat LTO and one codegen unit. Container builds train [PGO](../scripts/pgo.py) per
architecture on loopback, except for Windows arm64. Static musl builds use mimalloc with transparent huge
pages disabled.

### Browser client

Run Bun commands from `client/`. `bun run format` formats sources. `bun run lint` checks formatting,
lint rules and the embedded sign-in assets. `bun run check` checks types and runs the auth tests.
`bun test src --parallel` runs the browser-source tests. `bun run build` checks the client, bundles
workers before the app and writes hashed assets and compressed variants. `bun run build:auth`
regenerates the embedded sign-in pages and favicon.
`src/main.tsx` mounts `src/app/app.ts`.

| Under `src/` | Responsibility |
| --- | --- |
| `lib`, `protocol` | DOM primitives, signals, decoders, wire and worker messages. |
| `engine` | Network, lanes, workers, measurement and schedule. No DOM. |
| `app` | Preferences, run state, History and application wiring. |
| `view`, `ui`, `styles` | Formatting, views, shared controls and tokens. |

Preserve existing data and links when changing the shell.

- Local storage uses `graphite-meter:v1` and `graphite-meter:server-selection:v1`.
- IndexedDB `graphite-meter` version 4 uses [schema 6](MEASUREMENTS.md#saved-history) and the
  `graphite-meter-history` BroadcastChannel.
- Hash routes use `endpoint` for Details. `build.ts` checks the shell for CSP hashes, the Trusted Types
  policy and app mount.

## Containers and releases

On amd64 with Docker or Podman, use `mise run container-build` and `mise run container-smoke`. The build includes
PGO training and takes several minutes. Use the published images on arm64. To run a source build with Compose:

```sh
docker compose -f container/docker-compose.yml -f container/docker-compose.build.yml up --build -d
```

`mise run tui-package VERSION` packages terminal archives. Server archives use the image executable.
See [license reviews](../legal/README.md) and [release controls](../scripts/ci/README.md).
Leave tag creation to the release workflow.

Before release, run `mise run screenshots vX.Y.Z` and merge the updated images, captions and
`docs/assets/screenshots.json`. The same task updates the version in the guides' download commands. The browser and
terminal render simulated runs. Stable releases require
`python3 scripts/ci/screenshots.py check vX.Y.Z` to pass.

## Toolchain pins

Dependabot checks Cargo (including transitive crates) on Mondays. It can open one routine Cargo
group and two separate groups for the allocator and manual notices. On weekdays it checks GitHub Actions,
Traefik and direct Bun packages, with one open version PR per ecosystem. An action used in several
directories updates together. The two-day cooldown and these limits apply to version updates.
Security updates follow GitHub's separate schedule and limits.

On a failed Dependabot Cargo PR, **Cargo license review** compares the packaged notices against the
approved files and posts the diff on the PR. To request a fresh preview, run that workflow on main
with the PR number. The repository owner can check the acceptance box after reading the diff. The App
then commits just the review record to that same PR and CI runs again. Merge separately once green.
A new head or an edited diff invalidates the box. Clearing it does not revert an accepted review.

Inline review is limited to lockfile-only updates with matching declared licenses, file sets and
unambiguous existing reviews. New crates, manual notices, changes to license selection and ambiguous
diffs need manual review. Both jobs use main's code and read the lockfile and checksum-verified crate
archives as data. They never run PR code, build scripts or CI artifacts.

If a Cargo update unexpectedly adds Windows import libraries, inspect the dependents with
`cargo tree --locked --target x86_64-pc-windows-gnu -i windows-targets` in `rust/`. A targeted update can
switch unrelated crates to an older locked `windows-sys`. Run `cargo update --offline -p windows-sys@0.52.0`
when that is the older version, check the diff and rerun `python3 -m scripts.legal.check_rust_reviews` from
the repository root. Review any new libraries that the build still needs.

Every day at 05:21 UTC **Upstream updates** requests a scan of the Bun runtime, Python, Rust, mise and its tools,
the browser lockfile, browsers, fonts, builder images and fork bases. Tool pins have no fixed cooldown
and wait for matching runtime images. The separate browser lockfile check reports transitive drift
after 48 hours. It does not open a PR.
The scheduled run on main opens one tool PR at a time. Its table links target releases and source
comparisons where available. Highlights are short excerpts from the target releases, so check the
links for intervening versions and migration instructions. The next scan after merge picks up any
waiting updates. Closing a batch declines that exact patch. The job never overwrites a branch, approves
or merges. A manual run only saves patches.

To start CI automatically, install a private GitHub App only on this repository with **Contents** and
**Pull requests** set to read and write. Disable webhooks. Restrict the `tool-updates` environment to
the `main` branch, add the App's private key as environment secret `UPDATES_APP_PRIVATE_KEY`, then set
environment variable `UPDATES_APP_CLIENT_ID` to its client ID. Use a separate App from the release job.
The scheduled publisher and the owner-confirmed review job request short-lived repository tokens.
Only the publisher can write PRs with its App token. A configured App failure stops publication.
With no client ID, only the publisher can fall back to GitHub’s token. A maintainer must then select
**Approve workflows to run** on the PR.

Rust upgrades pair the compiler, minimum version, channel manifest and builder. The job carries the notice
sources forward only if both toolchains ship identical standard-library notices, the musl build script matches
and all pinned native notices still match byte for byte. Release packaging checks the linked inputs and
platform fingerprints as usual. Changes to notices or the mise bootstrap require a maintainer.

Download the **tool-updates** artifact or run `python3 scripts/ci/updates.py --patches` with mise and
authenticated GitHub CLI access to create a fresh `tool-updates/` directory. The job reports prepared
`-review.patch` files as warnings and leaves them for a maintainer. Failed lookups, patch errors and
outdated pins without a patch still fail the check. The batch (`tools.patch`) and each review
patch apply independently to the checked revision. Inspect the patch, apply it with e.g.
`git apply tool-updates/rust-review.patch`, review the changed notices and run `mise run check`.
After reviewing new fork commits, update `reviewedThrough` in `legal/rust-forks.json`.

| Pin                              | Owner                                                   | Consumers                                 |
| -------------------------------- | ------------------------------------------------------- | ----------------------------------------- |
| Bun, Python, standalone checkers | `mise.toml` `[tools]`                                   | Local tasks, CI, commit hook              |
| Tool downloads                   | `mise.lock`                                             | Exact artifacts and checksums             |
| Rust                             | `rust/rust-toolchain.toml`, `vars.rust_manifest_sha256` | rustup, the image builder                 |
| mise bootstrap, Buildx           | `vars.mise_version`, `vars.buildx_version`              | The SHA-pinned CI actions                 |
| Chrome for Testing, Firefox      | `vars.browser_*`                                        | CI install and identity check             |
| llvm-mingw                       | `vars.llvm_mingw`, `vars.llvm_mingw_sha256`             | Windows arm64 client                      |
| CodeQL bundle                    | `vars.codeql`                                           | `mise run codeql`                         |
| Container images                 | `vars.image_*`                                          | Image build, verification and publication |
| Rust dependencies                | `rust/Cargo.toml`, `rust/Cargo.lock`                    | Cargo, `cargo deny`                       |
| Browser dependencies             | `client/package.json`, `client/bun.lock`                | Frozen Bun installs                       |
| External GitHub Actions          | Their `uses:` SHA                                       | Immutable workflow refs                   |

To change a pin, edit its owner, then run `mise lock`, `mise run toolchain-sync`, `mise run setup` and
`mise run check`. `mise run toolchain-sync` updates the Dockerfile, mise bootstrap and workflow literals, and
`mise run workflow-check` rejects drift. Python tooling uses the pinned interpreter and the standard library only.
