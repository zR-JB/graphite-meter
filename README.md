<div align="center">

<img src="client/public/favicon.svg" width="64" alt="">

# Graphite Meter

A speed test you host yourself. One container or one binary, for the browser and the terminal.

[![CI](https://img.shields.io/github/actions/workflow/status/zR-JB/graphite-meter/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white)](https://github.com/zR-JB/graphite-meter/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/zR-JB/graphite-meter?label=release&logo=github)](https://github.com/zR-JB/graphite-meter/releases/latest)
[![Image](https://img.shields.io/badge/ghcr.io-zr--jb%2Fgraphite--meter-2496ED?logo=docker&logoColor=white)](https://github.com/zR-JB/graphite-meter/pkgs/container/graphite-meter)
[![License](https://img.shields.io/github/license/zR-JB/graphite-meter?label=license)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
  <img src="docs/assets/hero-light.png" width="100%" alt="A simulated desktop result of 9.35 Gbit/s down and 9.40 Gbit/s up, with 0.4 ms idle latency and 1.3 ms added under load. A simulated phone test shows 1196 Mbit/s down and 2.7 ms idle latency.">
</picture>

<sub>Browser app 0.16.1 in Chrome on a desktop and a phone. Both tests are simulated.</sub>

</div>

Graphite Meter measures the connection between your device and a machine you choose. Run the server on that machine,
open its page on another device and press **Start test**.

- **At home:** run it on a home server or Raspberry Pi to test Wi-Fi, cables, switches and VPNs.
- **On a rented server:** run it on a VPS to test your internet connection to that location.
- **Between machines:** use the terminal client where there is no browser.

It measures download, upload and latency, and how much latency rises while the connection is busy. That rise is what
makes calls and games stutter during a big download. The server is one small program without a database, and it
keeps no results.

## Quick start

You need [Docker](https://docs.docker.com/get-started/get-docker/) on the machine that will be the server.

1. Start the server.

   ```sh
   docker run -d --name graphite-meter --restart unless-stopped -p 7246:7246 ghcr.io/zr-jb/graphite-meter:latest
   ```

2. Open `http://SERVER_IP:7246` on another device. On Linux, `hostname -I` prints the server's addresses.
   `http://localhost:7246` on the server itself also works, but it never touches your network.

3. Press **Start test**. With the default settings, a test takes up to about 26 seconds. You can
   [make it shorter or longer](#changing-the-test).

To remove it again, run `docker rm -f graphite-meter`.

> [!IMPORTANT]
> This setup has no sign-in and no encryption, so anyone who can reach the port can run tests and use your
> bandwidth. Keep it on a network you trust. Before you open it to the internet, set up
> [HTTPS and sign-in](docs/DEPLOYMENT.md#https-and-sign-in).

No Docker? Use [Podman](docs/DEPLOYMENT.md#podman-and-quadlet), a [Linux binary](docs/DEPLOYMENT.md#linux-binary) or
[Windows](docs/DEPLOYMENT.md#windows). If the page does not open, see
[troubleshooting](docs/DEPLOYMENT.md#troubleshooting).

## Reading the result

| Figure | What it tells you |
| --- | --- |
| **Download**, **Upload** | How fast data moves to and from your device. |
| **Idle latency** | The round trip to the server and back while nothing else is going on. |
| **Added latency** | How much longer the round trip takes during a transfer. Close to zero is best. |
| **Jitter** | How much the round trip varies from one reply to the next. |
| **Timeouts** | Latency probes that got no reply in time. |

A dash means there was not enough data, never zero. [Measurements](docs/MEASUREMENTS.md) explains every figure.

## Changing the test

- **Length:** pick **Short**, **Medium**, **Long** or **Custom** below the dial.
- **Stages:** switch **Latency**, **Download** and **Upload** on or off beside **Start test**.
- **Both directions at once:** turn on **Settings → Duration → Show bidirectional stage**.
- **Past results:** turn on **Settings → History → Save results in this browser**. It keeps the newest 2,000 on your
  device.
- **Several servers:** list up to 32 on one page and test up to four together with a
  [server catalog](docs/DEPLOYMENT.md#server-catalog).

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/phones-dark.png">
  <img src="docs/assets/phones-light.png" width="700" alt="Two phone screens show Settings with three test servers and History with four simulated results.">
</picture>

<sub>Browser app 0.16.1 in Chrome on a phone. The history shows simulated tests.</sub>

</div>

## Terminal client

The same test without a browser, for servers, SSH sessions and scripts. On Linux:

```sh
curl -fL https://github.com/zR-JB/graphite-meter/releases/download/v0.16.1/graphite-meter-client_0.16.1_linux_amd64.tar.gz | tar -xz
./graphite-meter-client_0.16.1_linux_amd64/graphite-meter-client --url http://SERVER_IP:7246
```

On a Raspberry Pi or another ARM machine, replace `amd64` with `arm64`. Add `--report` to run one test, print the
result and exit. The [terminal guide](docs/TERMINAL.md) covers Windows, keys, flags and exit codes.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/terminal-dark.png">
  <img src="docs/assets/terminal-light.png" width="100%" alt="The terminal client shows a simulated result of 2.35 Gbit/s each way, 0.4 ms idle latency, 2.7 ms added under download load and 2.8 ms under upload load.">
</picture>

<sub>Terminal client 0.16.1 showing a simulated test.</sub>

</div>

## Documentation

| I want to | Read |
| --- | --- |
| Install, update or remove the server | [Deployment](docs/DEPLOYMENT.md) |
| Add HTTPS, a password or a reverse proxy | [HTTPS and sign-in](docs/DEPLOYMENT.md#https-and-sign-in) |
| Measure HTTP/2, HTTP/3 or WebTransport | [Native TLS](docs/DEPLOYMENT.md#native-tls) |
| Fix a problem | [Troubleshooting](docs/DEPLOYMENT.md#troubleshooting) |
| Look up a setting, limit or log line | [Server reference](docs/REFERENCE.md) |
| Use the terminal client | [Terminal client](docs/TERMINAL.md) |
| Know exactly how a figure is calculated | [Measurements](docs/MEASUREMENTS.md) |
| Build, change or release the code | [Development](docs/DEVELOPMENT.md) |
| Write a client | [Discovery](api/discovery.md), [upload](api/upload.md) and [wire](api/wire.md) contracts |

## License

Copyright 2026 zR-JB, [AGPL-3.0-or-later](LICENSE). See [COPYRIGHT](COPYRIGHT).
Releases include third-party source and notices. Find the notices in the browser’s legal view, in the
archives or under `/usr/share/licenses/graphite-meter/` in the image.
