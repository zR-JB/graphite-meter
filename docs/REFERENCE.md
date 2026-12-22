# Server reference

See [Deployment](DEPLOYMENT.md) for examples and [Terminal](TERMINAL.md#flags) for client flags.

## Commands

Run `/graphite-meter` in the image or `graphite-meter-server` from an archive or source build.

| Command                | Effect                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `version`, `--version` | Print the version.                                                                                  |
| `hash-password`        | Read a password twice on stdin (1 to 1024 bytes, hidden on a terminal) and print its Argon2id hash. |
| `healthcheck`          | Exit 0 when the clear listener answers `/probe` within 2 s; otherwise log why and exit 1.           |
| `--legal`              | Print the project and dependency license notices.                                                   |
| `--help`               | Print every flag with its variable and default, then the variables without a flag.                  |

## Settings

Flags override the environment. _Env only_ settings have no corresponding flag. Addresses take `:port`
or `host:port`, durations need units (`90s`, `5m`, `2h`) and booleans accept `true`, `false`, `1` or `0`.
Invalid settings stop startup with status 1.

| Environment                             | Flag                                   | Default          | Meaning                                                                                |
| --------------------------------------- | -------------------------------------- | ---------------- | -------------------------------------------------------------------------------------- |
| `GM_H1_ADDR`                            | `--h1-addr`                            | `:7246`          | Clear HTTP/1.1 listen address; required.                                               |
| `GM_H1_TLS_ADDR`                        | `--h1-tls-addr`                        | empty            | HTTPS HTTP/1.1 address; empty disables.                                                |
| `GM_H2_ADDR`                            | `--h2-addr`                            | empty            | HTTP/2 TLS address; empty disables.                                                    |
| `GM_H3_ADDR`                            | `--h3-addr`                            | empty            | HTTP/3 UDP and bootstrap TCP address; empty disables.                                  |
| `GM_TCP_CONGESTION`                     | `--tcp-congestion`                     | empty            | [Linux TCP congestion control](DEPLOYMENT.md#tcp-on-lossy-links) for server listeners. Empty keeps the host policy. |
| `GM_TLS_CERT` / `GM_TLS_KEY`            | `--tls-cert` / `--tls-key`             | empty            | PEM paths; required when any TLS listener is enabled. The certificate must be current and name the host of each TLS listener's `GM_H*_PUBLIC_ORIGIN` that is set. |
| `GM_H1_PUBLIC_ORIGIN`                   | `--h1-public-origin`                   | empty            | Public `http://` origin of the clear listener.                                         |
| `GM_H1_TLS_PUBLIC_ORIGIN`               | `--h1-tls-public-origin`               | empty            | Public `https://` origin of the HTTPS HTTP/1.1 listener.                               |
| `GM_H2_PUBLIC_ORIGIN`                   | `--h2-public-origin`                   | empty            | Public `https://` origin of the HTTP/2 listener.                                       |
| `GM_H3_PUBLIC_ORIGIN`                   | `--h3-public-origin`                   | empty            | Public `https://` origin of the HTTP/3 listener.                                       |
| `GM_ADVERTISED_NATIVE_ENDPOINTS`        | `--advertised-native-endpoints`        | `all`            | `all`, `none` or a subset of `http1-clear,http1-tls,http2,http3`.                      |
| `GM_PUBLIC_ORIGINS`                     | `--public-origins`                     | empty            | Negotiated origins (or `self`) for throughput and latency.                             |
| `GM_PUBLIC_THROUGHPUT_ORIGINS`          | `--public-throughput-origins`          | empty            | Negotiated throughput-only origins (or `self`).                                        |
| `GM_PUBLIC_LATENCY_ORIGINS`             | `--public-latency-origins`             | empty            | WebSocket latency-only origins (or `self`).                                            |
| `GM_SERVER_NAME`                        | `--name`                               | `graphite-meter` | Name in `/preflight` and clients; at most 256 bytes, no control characters.            |
| `GM_SERVER_LOCATION`                    | `--location`                           | empty            | Location label, with the same limits.                                                  |
| `GM_RESULT_HISTORY_DEFAULT`             | `--result-history-default`             | `false`          | Default for saving browser results on this device.                            |
| `GM_VERBOSE`                            | `--verbose`                            | `false`          | Log every request with the address it arrived from, each QUIC connection's start and end, throughput every second, admission counters every 30 s and sign-in debug lines. |
| `GM_MAX_ACTIVE_MEASUREMENTS`            | `--max-active-measurements`            | `256`            | Measurements running at once: downloads, uploads, latency connections and WebTransport sessions. |
| `GM_MAX_ACTIVE_MEASUREMENTS_PER_CLIENT` | `--max-active-measurements-per-client` | `32`             | Measurements per client identity, including those its [leases](../api/discovery.md#the-lease) reserve; one lease reserves at most this many. |
| `GM_MAX_ACTIVE_SESSIONS`                | `--max-active-sessions`                | `64`             | WebTransport sessions, which also count as measurements.                               |
| `GM_MAX_SESSIONS_PER_CLIENT`            | `--max-sessions-per-client`            | `8`              | WebTransport sessions per client identity; one lease reserves at most this many.       |
| `GM_MAX_BUFFER_BYTES`                   | `--max-buffer-bytes`                   | `8589934592`     | Bytes of HTTP/2 and QUIC connection buffers ([resources](#resources)).                 |
| `GM_MAX_CONNECTIONS`                    | `--max-connections`                    | `4096`           | Concurrent TCP and QUIC connections.                                                   |
| `GM_MAX_CONNECTIONS_PER_CLIENT`         | `--max-connections-per-client`         | `64`             | Connections per direct client; a trusted proxy counts only toward `GM_MAX_CONNECTIONS`. |
| `GM_MAX_OPERATION_DURATION`             | `--max-operation-duration`             | `6m`             | Longest HTTP download or upload and longest latency connection; unset or empty, at least `GM_MAX_STAGE_DURATION` plus 1 minute. |
| `GM_MAX_SESSION_DURATION`               | `--max-session-duration`               | `2h`             | Longest WebTransport download or upload session; unset or empty, at least the operation lifetime. |
| `GM_MAX_STAGE_DURATION`                 | `--max-stage-duration`                 | `5m`             | Longest stage clients may plan, `1s` to `24h`; sent in `/preflight`.                   |
| `GM_TRUSTED_PROXIES`                    | _env only_                             | empty            | Proxy CIDRs allowed to supply `X-Real-IP`, `X-Forwarded-Proto` and `X-Forwarded-Host`. |
| `GM_AUTH_MODE`                          | `--auth-mode`                          | `off`            | `off`, `password`, `oidc` or `hybrid`.                                                 |
| `GM_AUTH_PUBLIC_URL`                    | `--auth-public-url`                    | empty            | Canonical HTTPS UI origin, no path or `:443`.                                          |
| `GM_AUTH_PASSWORD_HASH`                 | _env only_                             | empty            | Inline Argon2id PHC hash; prefer the file.                                             |
| `GM_AUTH_PASSWORD_HASH_FILE`            | `--auth-password-hash-file`            | empty            | File with one Argon2id PHC hash in the form `hash-password` prints.                    |
| `GM_AUTH_OIDC_ISSUER`                   | `--auth-oidc-issuer`                   | empty            | HTTPS issuer URL.                                                                      |
| `GM_AUTH_OIDC_CLIENT_ID`                | `--auth-oidc-client-id`                | empty            | Confidential client ID.                                                                |
| `GM_AUTH_OIDC_CLIENT_SECRET`            | _env only_                             | empty            | Inline client secret; prefer the file.                                                 |
| `GM_AUTH_OIDC_CLIENT_SECRET_FILE`       | `--auth-oidc-client-secret-file`       | empty            | File with the client secret.                                                           |
| `GM_AUTH_OIDC_ALLOWED_GROUPS`           | `--auth-oidc-allowed-groups`           | empty            | Groups allowed to sign in, comma-separated and case-sensitive; required for OIDC.      |
| `GM_AUTH_OIDC_PROVIDER_NAME`            | `--auth-oidc-provider-name`            | `Authelia`       | Sign-in page label, at most 64 bytes.                                                  |
| `GM_SERVER_CATALOG`                     | _env only_                             | empty            | [Server catalog](#server-catalog) JSON.                                                |
| `GM_SERVER_CATALOG_FILE`                | _env only_                             | empty            | Absolute catalog file path without `..`; exclusive with the inline form.               |
| `TZ`                                    | _env only_                             | UTC              | IANA zone name for [log times](#logs), from zone data built into the release.          |
| `TOKIO_WORKER_THREADS`                  | _env only_                             | one per CPU      | Runtime worker threads ([resources](#resources)).                                      |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` | _env only_                             | empty            | Proxy for OIDC requests, read as the [terminal client](TERMINAL.md#environment) reads them. |
| `SSL_CERT_FILE`, `SSL_CERT_DIR`         | _env only_                             | the system's     | CA roots for OIDC requests. `SSL_CERT_FILE` replaces the system bundle and `SSL_CERT_DIR`, a `:`-separated list, the system directories; each one unset keeps the system's. |

- Listener addresses must differ except for port 0 (automatic). Advertise at least one throughput path.
  Set `GM_H*_PUBLIC_ORIGIN` when a listener's public host or port differs from the requested host and listener
  port. Direct HTTP/1.1 follows the requested port by itself. Publish HTTP/3 on the same TCP and UDP port.
- Limits must be positive. Per-client limits cannot exceed global limits, sessions cannot exceed
  measurements and session lifetime must cover operation lifetime.
- Authentication settings require a matching mode. Choose one source per secret. Password hashes must use
  Argon2id `v=19` with `m=19456,t=2,p=1`, 16-byte salt and 32-byte output.
- `GM_TRUSTED_PROXIES` rejects `0.0.0.0/0` and `::/0`. A trusted peer must supply one `X-Real-IP` matching
  the final `X-Forwarded-For` address if present. Invalid forwarding blocks unauthenticated measurements
  (HTTP 400) and sign-in. See [proxy requirements](DEPLOYMENT.md#proxy-requirements).
- The browser's [History choice](MEASUREMENTS.md#saved-history) overrides `GM_RESULT_HISTORY_DEFAULT`.

### Admission

The server limits concurrency without throttling bandwidth. Protect public installations with authentication
or a trusted proxy or firewall.

Measurements and upload receivers count per login or grant. A subject shares twice that limit, and all
password logins share one subject. Anonymous clients and connections count by IPv4 address or IPv6 /64.
IPv6 /56 and /48 prefixes share twice and four times the limit respectively.

Idle QUIC connections receive `GOAWAY` after 20 s and expire after 30 s. Keep-alive pings can extend this
to 60 s.

## Sign-in limits

HTTPS sessions last eight hours, up to 8 per subject and 1,024 overall. Each address (same IPv6 grouping)
gets 5 password attempts, 10 OIDC exchanges, 10 OIDC starts and 10 approval pages per minute.

After 60 wrong passwords in one minute, unknown devices cannot try again until the count drops.
A successful password sign-in sets a signed 30-day device cookie. Known devices bypass the shared
ceiling but retain address limits. Changing the password hash invalidates all device cookies.

## Server catalog

`GM_SERVER_CATALOG` takes inline JSON and `GM_SERVER_CATALOG_FILE` an absolute path; the
[deployment guide](DEPLOYMENT.md#server-catalog) has examples. Either form is a list of origins or an object:

| Field               | Rule                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------- |
| `servers`           | Holds up to 31 entries besides the synthesized `self`, which you omit. IDs and origins must be unique. |
| `id`                | Has 1 to 64 ASCII letters, digits, `.`, `_` or `-`.                                     |
| `url`               | Is an HTTP(S) origin of at most 2048 bytes with no credentials, path, query or fragment. |
| `name`, `location`  | Are fallbacks of at most 256 UTF-8 bytes without control characters; discovery supplies current values. |
| `additionalOrigins` | Lists up to 32 exact origins on other hosts; ports on the entry's own hostname need none. |
| `defaultSelection`  | Names one to four existing IDs; omitted means `self`, and empty is invalid.             |

The raw configuration is limited to 64 KiB. The normalized catalog adds this server's own entry and is limited to
48 KiB. Unknown fields are refused. In the list form, IDs derive from the canonical origin, so reordering keeps them
and changing an origin creates a new one.

## Resources

The HTTP/2 and QUIC buffer budget must cover all allowed connections at the larger enabled floor (1.5 MiB
for HTTP/2, about 0.5 MiB for QUIC, zero for HTTP/1.1), QUIC endpoint buffers and a 256 KiB download block.
With HTTP/2, 4,096 connections need just over 6 GiB. For a smaller host try `GM_MAX_BUFFER_BYTES=1073741824`
and `GM_MAX_CONNECTIONS=512`. Startup reports limits that fit.

The default is one transfer worker per CPU plus up to two base Tokio workers. `TOKIO_WORKER_THREADS`
overrides both. Linux transfer workers run five nice steps lower to yield to probes and other services.

## Logs

The server writes one event per line to stderr.

```text
2026-10-06T14:31:02Z INFO  server:    ready
2026-10-06T14:31:09Z WARN  tls:       certificate expires in 3 days; renew it (transport::tls)
```

Levels are `DEBUG`, `INFO`, `WARN` and `ERROR`. Warnings and errors include the module. Repeated peer
failures are summarized once a minute, connection limit refusals once per client per minute.
Terminals with `TERM` set to anything except `dumb` get color and separate help lines. Nonempty
`NO_COLOR` takes precedence over `FORCE_COLOR`. A value of `0` disables either override.

`TZ` accepts bundled IANA zones such as `Europe/Berlin`. Invalid zones, POSIX rules and paths prevent
startup. Logs use the local UTC offset. Cookies, HTTP dates and certificates stay in UTC.
