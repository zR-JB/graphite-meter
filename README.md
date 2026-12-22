<div align="center">

<img src="client/public/favicon.svg" width="64" alt="">

# Graphite Meter

A self-hosted speed and latency test, in one container or one binary, for the browser and the terminal.

[![CI](https://img.shields.io/github/actions/workflow/status/zR-JB/graphite-meter/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white)](https://github.com/zR-JB/graphite-meter/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/zR-JB/graphite-meter?label=release&logo=github)](https://github.com/zR-JB/graphite-meter/releases/latest)
[![Image](https://img.shields.io/badge/ghcr.io-zr--jb%2Fgraphite--meter-2496ED?logo=docker&logoColor=white)](https://github.com/zR-JB/graphite-meter/pkgs/container/graphite-meter)
[![License](https://img.shields.io/github/license/zR-JB/graphite-meter?label=license)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
  <img src="docs/assets/hero-light.png" width="100%" alt="A desktop result of 9.35 Gbit/s down and 9.40 Gbit/s up, with 0.4 ms idle latency and 1.3 ms added under load. A phone in front shows 1196 Mbit/s down and 2.7 ms idle latency.">
</picture>

<sub>Browser app 0.14.14 in Chrome on a desktop and a phone.</sub>

</div>

Measure one to four servers on a shared schedule. The client counts downloads and the server counts uploads
as bytes arrive. Compare idle and loaded latency to see how much a busy link adds. Missing results show a dash.

The server embeds the browser app and stores no results. It supports HTTP/1.1, HTTP/2, HTTP/3 and WebTransport
for transfers, and WebSocket or WebTransport for latency.

## Quick start

```sh
docker run -d --name graphite-meter --restart unless-stopped -p 7246:7246 ghcr.io/zr-jb/graphite-meter:latest
```

Open `http://SERVER_IP:7246` on a trusted network. This starts HTTP/1.1 with sign-in off. For public access,
[configure authentication](docs/DEPLOYMENT.md#authentication). Use [native TLS](docs/DEPLOYMENT.md#native-listeners)
to measure HTTP/2, HTTP/3 or WebTransport directly. A [reverse proxy](docs/DEPLOYMENT.md#reverse-proxies)
adds a second hop and can buffer uploads.

## Running a test

Select **Start test** to measure idle latency, download and upload. Choose a **Duration** preset or **Custom**
to set warmup and stage times. Under **Settings → Duration**, enable **Bidirectional stage** to test both
directions at once.

**Latency** under **Test stages** measures idle round trips. **Settings → Latency probes → Latency during
transfers** measures them under load. Enable both to see [added latency](docs/MEASUREMENTS.md#reading-a-result).

## Terminal

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/terminal-dark.png">
  <img src="docs/assets/terminal-light.png" width="100%" alt="The terminal client after a completed test: 2.35 Gbit/s each way, 0.4 ms idle latency, 2.7 ms added under download load and 2.8 ms under upload load">
</picture>

<sub>Terminal client 0.14.14.</sub>

</div>

The same test, readings and definitions without a browser. On Linux, fetch the static binary and start it:

```sh
curl -fL https://github.com/zR-JB/graphite-meter/releases/download/v0.14.14/graphite-meter-client_0.14.14_linux_amd64.tar.gz | tar -xz
./graphite-meter-client_0.14.14_linux_amd64/graphite-meter-client --url http://SERVER_IP:7246
```

[Other downloads](https://github.com/zR-JB/graphite-meter/releases/latest) cover Windows and arm64. Add
`--report` for a single test that prints its result and exits, and `--server` up to four times to measure
[several servers](docs/TERMINAL.md#flags) at once.

## Settings and History

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/phones-dark.png">
  <img src="docs/assets/phones-light.png" width="700" alt="Two phone screens show Settings with three test servers and History with four results.">
</picture>

<sub>Browser app 0.14.14 in Chrome on a phone.</sub>

</div>

Turn on **Save results in this browser** in Settings to keep up to 2,000 results locally. History includes
sampled charts for the combined result and readings and failures for each server.

## Documentation

- [Deployment](docs/DEPLOYMENT.md) covers containers, Linux binaries, TLS, proxies, sign-in and server catalogs.
- [Server reference](docs/REFERENCE.md) lists flags, environment variables, limits and logs.
- [Terminal client](docs/TERMINAL.md) covers installation, controls, report mode and exit codes.
- [Measurement definitions](docs/MEASUREMENTS.md) explains how both clients calculate results.
- [Development](docs/DEVELOPMENT.md) covers setup, builds, tests and releases.

## License

Copyright 2026 zR-JB, [AGPL-3.0-or-later](LICENSE). See [COPYRIGHT](COPYRIGHT).
Releases include third-party source and notices. Find the notices in the browser’s legal view, in the
archives or under `/usr/share/licenses/graphite-meter/` in the image.
