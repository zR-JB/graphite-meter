# Terminal client

Run `graphite-meter-client` interactively or use `--report` for scripts. Both modes use the same
[measurement rules](MEASUREMENTS.md#client-differences) on up to four servers.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/terminal-dark.png">
  <img src="assets/terminal-light.png" width="100%" alt="The terminal client after a completed test: 2.35 Gbit/s each way, 0.4 ms idle latency, 2.7 ms added under download load and 2.8 ms under upload load">
</picture>

</div>

## Install

Run these in a directory of your choice, with `arm64` for `amd64` if needed. Each
[release](https://github.com/zR-JB/graphite-meter/releases/latest) holds a static Linux binary and a Windows one.
[Verify the archive](DEPLOYMENT.md#without-docker) with
`gh release verify-asset vX.Y.Z FILE -R zR-JB/graphite-meter`.

Linux

```sh
curl -fLO https://github.com/zR-JB/graphite-meter/releases/download/v0.14.14/graphite-meter-client_0.14.14_linux_amd64.tar.gz
tar -xzf graphite-meter-client_0.14.14_linux_amd64.tar.gz
./graphite-meter-client_0.14.14_linux_amd64/graphite-meter-client --url http://192.168.1.20:7246
```

Windows PowerShell

```powershell
curl.exe -fLO https://github.com/zR-JB/graphite-meter/releases/download/v0.14.14/graphite-meter-client_0.14.14_windows_amd64.zip
Expand-Archive graphite-meter-client_0.14.14_windows_amd64.zip -DestinationPath .
.\graphite-meter-client_0.14.14_windows_amd64\graphite-meter-client.exe --url http://192.168.1.20:7246
```

For a [Windows server](DEPLOYMENT.md#on-windows) use Docker Desktop or WSL2. See
[Development](DEVELOPMENT.md#commands) for source builds.

## The server address

Pass `--url` or enter the server address when prompted. The client uses only the origin of a pasted URL.
Without a scheme it chooses HTTP for loopback, private or link-local IPs, single-label names and names ending
in `.localhost`, `.local`, `.lan`, `.home.arpa` or `.internal`. Otherwise it chooses HTTPS, with no HTTP fallback.

**Remember this server** (Tab on the address card) saves only the address. Turn it off to delete the file.

| System  | File                                                                             |
| ------- | -------------------------------------------------------------------------------- |
| Linux   | `$XDG_CONFIG_HOME/graphite-meter/server`, else `~/.config/graphite-meter/server` |
| Windows | `%APPDATA%\graphite-meter\server`                                                |

## Sign-in

For a [protected server](DEPLOYMENT.md#authentication), press Enter or **o** to open its approval page.
Sign in and approve within two minutes only if the codes match. The client receives an in-memory
measurement grant bound to the server's HTTPS origin. It never sees the password. Signing out revokes the grant.

Approval requires verified HTTPS. HTTP and `--insecure` block sign-in. Report mode returns status 1
if any selected server requires sign-in.

## Flags

Durations take units such as `800ms`, `4s` or `1m30s`. Boolean flags accept `true`, `false`, `1` or `0`
(`--skip-loaded-latency=false`).

| Flag | Default | Values |
| --- | --- | --- |
| `--url` | Remembered server | Catalog origin. Required in report mode without a saved address. |
| `--server` | Catalog default | Repeat for up to four server IDs. |
| `--stages` | `latency,download,upload` | Comma-separated, in fixed run order of `latency`, `download`, `upload`, `bidirectional`. Aliases are `ping`, `down`, `up`, `bidi`. |
| `--latency-duration` | `4s` | 1 s to 24 h, within each server's limit. |
| `--download-duration`, `--upload-duration`, `--bidirectional-duration` | `10s` each | Same limits. |
| `--warmup` | `800ms` | 0–4 s before each stage, extended to ten RTTs up to 4 s. |
| `--throughput-origin`, `--latency-origin` | `auto` | Discovered origin. |
| `--throughput-protocol` | `auto` | `http1`, `http2` or `http3` on negotiated origins. |
| `--throughput-transport` | `auto` | `fetch-stream` or `webtransport`. |
| `--latency-transport` | `auto` | `websocket` or `webtransport`. |
| `--ping`, `--loaded-ping` | `reply-driven` idle, `medium` loaded | `reply-driven`, `fast` (80 ms), `medium` (250 ms), `slow` (600 ms) or 80 ms–15 s. |
| `--skip-loaded-latency` | `true` | Skip probes during transfers when idle latency is off. |
| `--auto-streams` | `6` | HTTP/1.1 streams per direction, 1–14. |
| `--streams` | `0` | Exact count per server and direction, 1–14. Zero selects automatic. |
| `--insecure` | `false` | Disable certificate verification. Blocks sign-in. |
| `--report` | `false` | Run once. Automatic when stdout is redirected. |
| `--version`, `--legal`, `--help` | | Print version, notices or usage and exit. |

The command line enables probes during transfers when the Latency stage is selected or
`--skip-loaded-latency=false`. To measure loaded latency during a download without an idle stage, run

```sh
graphite-meter-client --url https://meter.example.net --stages download --skip-loaded-latency=false --report
```

## Console

Press **Enter** to start and **?** for all keys. Click a transfer result or scroll over the gauge
to choose its reading. Hold Shift to select text. **Next test** changes leave the displayed result intact.
On exit the console prints the latest report.

The console starts with the command-line choices. In Settings, **Latency during transfers** controls
loaded probes independently of the **Latency** stage. Enable both to see added latency.

| Where | Keys | Action |
| --- | --- | --- |
| Console | Enter, Space, r | Start or rerun. During a test use Esc, Space or r to stop. |
| Console | 1, 2, 3, 4 | Toggle a visible stage. Enable Bidirectional in Settings with Space. |
| Console | ← →, l, v | Cycle transfer results, change the displayed latency server, recheck the server. |
| Console | s, d, ? | Settings, Details, Keys. Esc closes the panel. |
| Settings | ↑ ↓ or k j or Tab, ← → | Move focus, change a value. |
| Settings | Enter, Space, r | Edit a duration or open a row, toggle a switch, start or stop. |
| Server list | ↑ ↓, Space, Enter, Esc | Move, select, apply, cancel. |
| Editing | ← →, Home, End, Enter, Esc | Move, jump, apply, cancel. |
| Details | ↑ ↓, PgUp, PgDn, Home, End | Scroll by line, page or to either end. |
| Anywhere | q, Ctrl+C | Quit. While editing, q inserts text. A second Ctrl+C quits immediately. |

## Report mode

Report mode writes stage names to stderr and a report to stdout at terminal width (100 columns for a file
or pipe). Other servers can continue when a selected server fails.

| Status | Meaning                                                                         |
| ------ | ------------------------------------------------------------------------------- |
| 0      | The test completed, or the console quit before any test.                        |
| 1      | The test ended Partial, Incomplete, Stopped or Failed, or an error such as "Sign-in required" occurred. |
| 2      | The flags or arguments were invalid, or report mode had no server address.      |
| 130    | SIGINT (ctrl+c) stopped the test.                                               |
| 141    | On Unix, the report was written into a closed pipe.                             |
| 143    | SIGTERM, or closing the Windows console, stopped the test.                      |

A signal during a test still allows a report. Before Start, the client reports cancellation on stderr.
A second signal exits immediately. A signal after completion leaves the status unchanged.

## Environment

| Variable | Effect |
| --- | --- |
| `HTTPS_PROXY`, `HTTP_PROXY` | HTTP, HTTPS, SOCKS5 or SOCKS5H proxy URL with optional credentials. Lowercase names work. `ALL_PROXY` is ignored. |
| `NO_PROXY` | Comma-separated names, IPs, CIDRs or `host:port` entries. `example.com` includes subdomains, `.example.com` only subdomains, `*` all hosts. Loopback and localhost always bypass proxies. |
| `SSL_CERT_FILE`, `SSL_CERT_DIR` | On Linux replace the system bundle or certificate directories independently. Separate directories as in `PATH`. On Windows either variable replaces system certificates. |
| `NO_COLOR` | Disable color. Terminals retain bold text. |
| `CLICOLOR_FORCE`, `FORCE_COLOR` | Force color even for pipes or `TERM=dumb`. |
| `COLORTERM`, `TERM` | Select 16, 256 or 24-bit color. `screen` and `tmux` use 256 colors. |

Invalid proxy settings fail affected requests and identify the variable. HTTP/3 and WebTransport always
connect directly over UDP.
