# Deployment

The server embeds the browser app. For a trusted LAN use [one container](#one-container),
[Compose](#docker-compose), [Podman](#podman-and-quadlet) or a [Linux binary](#without-docker).
[Windows](#on-windows) hosts can use Docker Desktop or WSL2. For public access configure
[authentication](#authentication) with [native TLS](#native-tls) or an [HTTPS proxy](#reverse-proxies).

Pin `:X.Y.Z` or an image digest for reproducibility. See the [server reference](REFERENCE.md) for settings
and limits. Paths under `container/` start at the repository root.

## One container

```sh
docker run -d --name graphite-meter --restart unless-stopped -p 7246:7246 ghcr.io/zr-jb/graphite-meter:latest
```

Open <http://localhost:7246> or `http://SERVER_IP:7246`. The default is HTTP/1.1 and WebSocket without
sign-in. For another port change the first number, as in `-p 8080:7246`.

## Without Docker

[Linux releases](https://github.com/zR-JB/graphite-meter/releases/latest) include the image's static server
and license notices. Replace `X.Y.Z` with the version and `amd64` with `arm64` if needed.

```sh
curl -fLO https://github.com/zR-JB/graphite-meter/releases/download/vX.Y.Z/graphite-meter-server_X.Y.Z_linux_amd64.tar.gz
gh release verify-asset vX.Y.Z graphite-meter-server_X.Y.Z_linux_amd64.tar.gz -R zR-JB/graphite-meter
tar -xzf graphite-meter-server_X.Y.Z_linux_amd64.tar.gz
./graphite-meter-server_X.Y.Z_linux_amd64/graphite-meter-server
```

Use [GitHub CLI](https://cli.github.com) after `gh auth login` to verify the immutable release attestation.
`sha256sum --check --ignore-missing checksums.txt` detects corruption but cannot authenticate files obtained
together. The server binds all addresses. It uses system CA roots for OIDC.

For systemd, install the binary and create an unprivileged user and settings file.

```sh
sudo install -m 755 graphite-meter-server_X.Y.Z_linux_amd64/graphite-meter-server /usr/local/bin/
sudo useradd --system graphite-meter
sudo install -d /etc/graphite-meter && sudo touch /etc/graphite-meter/env
sudo chmod 0600 /etc/graphite-meter/env
```

Save `/etc/systemd/system/graphite-meter.service` and put `GM_*` settings in `/etc/graphite-meter/env`.
The file can be empty.

```ini
[Unit]
Description=Graphite Meter
Wants=network-online.target
After=network-online.target

[Service]
User=graphite-meter
EnvironmentFile=/etc/graphite-meter/env
ExecStart=/usr/local/bin/graphite-meter-server
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Run `sudo systemctl enable --now graphite-meter` and inspect `journalctl -u graphite-meter`. Grant the
service read access to required keys and secrets. Ports below 1024 may require
`AmbientCapabilities=CAP_NET_BIND_SERVICE`. Check [UDP buffers](#udp-buffers) for fast HTTP/3 links.

### On Windows

Run the image with Docker Desktop or the Linux binary under WSL2. The [terminal client](TERMINAL.md#install)
runs natively on Windows.

## Docker Compose

The base file pulls the published image.

```sh
git clone https://github.com/zR-JB/graphite-meter.git
cd graphite-meter
docker compose -f container/docker-compose.yml up -d
```

### Native TLS

Supply a Let's Encrypt-style tree with `live/` symlinks into `archive/`. The overlay mounts it read-only
and publishes TCP 7247–7249 and UDP 7249.

```sh
export GM_PUBLIC_HOST=meter.example.com GM_CERT_NAME=meter.example.com GM_CERTIFICATE_TREE=/etc/letsencrypt
docker compose -f container/docker-compose.yml -f container/docker-compose.tls.yml up -d
```

These variables configure Compose. Grant the [container user](#container-user) key access.
The [TLS Quadlet](../container/quadlet/README.md#native-tls-with-certbot) automates ECDSA issuance
and renewal via Cloudflare DNS-01.

### Authentication overlay

The [authentication overlay](../container/docker-compose.auth.yml) needs Compose 2.24.4 or newer. It
assumes a host HTTPS proxy, publishes 7246 on `127.0.0.1` and trusts the gateway. Never add public ports
to this setup. Loopback and IPv6 clients can arrive from that same trusted address.

1. Save one [password hash](#authentication) line to `/etc/graphite-meter/auth-password-hash`, readable
   by the [container user](#container-user).
2. Edit the overlay's public URL and secret path.
3. Configure [proxy forwarding](#proxy-requirements) and start both files.

```sh
docker compose -f container/docker-compose.yml -f container/docker-compose.auth.yml up -d
```

### Build from source

```sh
docker compose -f container/docker-compose.yml -f container/docker-compose.build.yml up --build -d  # image
mise run server-build && rust/target/release/graphite-meter-server                                # binary
```

Free port 7246 first. Build the image on amd64 or use published images on arm64. Local binary builds
have unreviewed notices and must not be redistributed.

### Container user

The image runs as `65532:65532` and writes nothing. Grant read access only to required keys and secrets.

- For Docker and native TLS grant directory traversal and access to this certificate only. Use the
  [overlay variables](#native-tls) and ensure the key stays readable across renewals.

  ```sh
  (
    set -eu
    cd "${GM_CERTIFICATE_TREE:?}"
    sudo chgrp 65532 live archive "live/$GM_CERT_NAME" "archive/$GM_CERT_NAME"
    sudo chmod g+x live archive "live/$GM_CERT_NAME" "archive/$GM_CERT_NAME"
    sudo chgrp 65532 "live/$GM_CERT_NAME/privkey.pem" "live/$GM_CERT_NAME/fullchain.pem"
    sudo chmod g+r "live/$GM_CERT_NAME/privkey.pem" "live/$GM_CERT_NAME/fullchain.pem"
  )
  ```

- For Docker secret files use `sudo chown 65532:65532 FILE && sudo chmod 0400 FILE`.
- TLS and Tailscale Quadlets map your user with `UserNS=keep-id:uid=65532,gid=65532`. Podman secrets
  can be world-readable inside the container. A rootful Quadlet mounting root-owned keys needs the
  same read access as Docker.

### Health check

`healthcheck` reads the environment, so set the listener there if overriding its default. It requires a
clear `/probe` response within 2 s. Docker checks every 30 s, every second during startup. Compose can
wait for `service_healthy` or change the interval.

```yaml
services:
  graphite-meter:
    healthcheck:
      interval: 60s
```

For Podman set the Quadlet check explicitly. The image has no shell, so use a JSON array.

```ini
[Container]
HealthCmd=["/graphite-meter","healthcheck"]
HealthInterval=30s
```

## Native listeners

Clear HTTP/1.1 is required. Both HTTP/1.1 listeners serve the UI, discovery, WebSockets and measurements.
HTTP/2 and HTTP/3 serve probes, transfers, leases and upload control. HTTP/3 also serves WebTransport and
requires both TCP and UDP on the same port. Remote browser WebTransport requires HTTPS.

Set listener addresses to enable TLS. All share one certificate and key. The server reloads a valid replacement
automatically and keeps the previous pair during incomplete renewals.

```env
GM_H1_TLS_ADDR=:7247
GM_H2_ADDR=:7248
GM_H3_ADDR=:7249
GM_TLS_CERT=/etc/letsencrypt/live/meter.example.com/fullchain.pem
GM_TLS_KEY=/etc/letsencrypt/live/meter.example.com/privkey.pem
GM_H1_TLS_PUBLIC_ORIGIN=https://meter.example.com:7247
GM_H2_PUBLIC_ORIGIN=https://meter.example.com:7248
GM_H3_PUBLIC_ORIGIN=https://meter.example.com:7249
```

### Advertised measurement paths

`/preflight` advertises enabled native listeners by protocol and negotiated origins (usually proxies).
Use `GM_ADVERTISED_NATIVE_ENDPOINTS` to select native listeners and `GM_H*_PUBLIC_ORIGIN` to override
their public address. Without one, the HTTP/1.1 listener that answers `/preflight` is advertised at the
address the client used, unless a proxy forwarded the request. Match each scheme. For negotiated origins set
`GM_PUBLIC_ORIGINS` for both roles or the [role-specific variables](REFERENCE.md#settings). `self` means the
discovery origin. Only a latency-only origin can overlap a native endpoint. Use HTTPS paths from HTTPS pages.

Browser uploads use the discovery origin for checkpoints and finalization. Progress runs over
`/ws/progress` when discovery confirmed HTTP/1.1 and offered WebSocket on that origin, otherwise
`/upload/progress`. WebTransport carries progress in its own session.

## Reverse proxies

A proxy can accept HTTP/2 or HTTP/3 and forward HTTP/1.1. Advertise the proxy as a negotiated origin.
This example trusts one proxy container at a fixed address.

```env
GM_ADVERTISED_NATIVE_ENDPOINTS=none
GM_PUBLIC_ORIGINS=self
GM_TRUSTED_PROXIES=172.30.0.2/32
```

Trust only the proxy's address as seen by the server. It identifies clients and the HTTPS origin.
Avoid shared gateway addresses. Disabling advertisement leaves listeners running. Publish no backend
ports for proxy-only access. WebTransport requires a direct HTTP/3 endpoint because a TCP proxy cannot
carry it.

### nginx

Merge the upstream, map and location into your HTTPS configuration. Follow the
[proxy requirements](#proxy-requirements), including log redaction.

```nginx
upstream graphite_meter {
    server graphite-meter:7246;
    keepalive 32;
    keepalive_timeout 10s;
}

map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';
}

server {
    location / {
        proxy_pass http://graphite_meter;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $http_host;

        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        client_max_body_size 0;
    }
}
```

In Nginx Proxy Manager enable WebSockets, disable caching and paste the complete `location /` block under
Advanced. Use `proxy_set_header Connection $http_connection;` there because `map` requires HTTP context.
Skip the `/` Custom Location so the default `$host` forwarding cannot strip a nonstandard port.
Verify with `nginx -t`.

### Caddy

```caddyfile
meter.example {
    reverse_proxy graphite-meter:7246 {
        header_up X-Real-IP {remote_host}
        transport http {
            keepalive 10s
        }
    }
}
```

### Traefik

The [Traefik v3 overlay](../container/docker-compose.traefik.yml) terminates Let's Encrypt TLS.

```sh
docker compose -f container/docker-compose.yml -f container/docker-compose.traefik.yml up -d
```

The overlay disables the request read timeout for long uploads and sets a 10 s upstream idle timeout.
With sign-in, stack `docker-compose.auth.yml` first. Traefik replaces the gateway as trusted proxy.
Keep clients out of `forwardedHeaders.trustedIPs` and leave `insecure` off so Traefik replaces untrusted
forwarding headers. WebSocket `wss` counts as HTTPS.

### Proxy requirements

- Set `GM_TRUSTED_PROXIES` to proxy peers only. Otherwise clients share the proxy's limits and proxied
  HTTPS sign-in fails. Preserve `Host` and overwrite `X-Forwarded-Proto` and `X-Forwarded-Host`.
- Replace `X-Real-IP` with the connection peer. If present, `X-Forwarded-For` must end in that same IP.
  Graphite Meter ignores `Forwarded`.
- Keep all routes on one backend. Use Graphite Meter authentication without `forward_auth`.
- Redact the `/auth/oidc/callback` query and `lease=` on `/ws/ping` and `/ws/progress` from logs.
  A live lease grants its holder the original client's measurement access.
- Allow WebSocket upgrades on both paths. Stream `/upload/progress` without buffering, caching, compression
  or transformation. Disable upload buffering, size and bandwidth limits on measurement routes.
- Expire upstream connections before the server's 15 s idle limit.

## Authentication

Authentication is off by default. When enabled, it covers the UI, discovery, probes, transfers, progress,
WebSockets and WebTransport. Password mode needs one hash source. OIDC needs an issuer, a client ID, one secret
source and at least one allowed group. Hybrid needs both and keeps the password usable while the provider is down.

```sh
docker run --rm -it ghcr.io/zr-jb/graphite-meter:latest hash-password   # or: graphite-meter-server hash-password
```

Set `GM_AUTH_PUBLIC_URL` to the canonical HTTPS origin. Register a confidential authorization-code client
with redirect URI `${GM_AUTH_PUBLIC_URL}/auth/oidc/callback`, PKCE S256, `client_secret_basic` and scopes
`openid profile groups`. OIDC mode refuses to start until issuer discovery
succeeds, and hybrid retries it in the background.

Advertised origins must use the authentication hostname, but their ports may differ. Clear HTTP/1.1 cannot be
advertised. The default `GM_ADVERTISED_NATIVE_ENDPOINTS=all` includes it, so behind a proxy set `none` with
`GM_PUBLIC_ORIGINS=self`. For native TLS list only enabled secure listeners, such as `http1-tls,http2,http3`.

Sessions, device cookies and rate limits are listed under [sign-in limits](REFERENCE.md#sign-in-limits).

The [terminal client](TERMINAL.md#sign-in) never sees the operator password. An operator approves its short code in
the browser, and the client receives an in-memory, measurement-only grant bound to that login and HTTPS origin.
Sign-out revokes the grant.

## Server catalog

Clients connect directly to one to four servers. The default is the page's own server.
Peers never exchange catalogs or credentials. Set `GM_SERVER_CATALOG` inline or `GM_SERVER_CATALOG_FILE`
to an absolute, preferably read-only path and restart. Supply origins without paths.

```sh
export GM_SERVER_CATALOG='["https://fra.example.net","https://ams.example.net"]'
```

Each server supplies its own name, location and paths through `/preflight`. Use the
[object form](REFERENCE.md#server-catalog) for IDs, defaults and extra hosts.

```json
{
  "defaultSelection": ["self"],
  "servers": [
    { "id": "frankfurt", "url": "https://fra.example.net", "name": "Frankfurt" },
    {
      "id": "amsterdam",
      "url": "https://ams.example.net",
      "name": "Amsterdam",
      "additionalOrigins": ["https://transfer.ams.example.net:8443"]
    }
  ]
}
```

For Compose save [the example](../container/server-catalog.example.json) as `container/server-catalog.json`
and add [the catalog overlay](../container/docker-compose.catalog.yml).

- Keep the page's connection policy, streaming and `Authorization` headers intact through proxies.
  Discovery cannot authorize unrelated hosts. Protected servers accept grants only on their own hostname.
- Browsers remember ID and origin together. If either changes, select again. A failed server leaves
  [survivors running](MEASUREMENTS.md#coordinated-servers). The terminal accepts repeated [`--server`](TERMINAL.md#flags).
- HTTPS pages block remote clear HTTP. Protected peers need HTTPS at both ends. For private or loopback
  peers allow local-network access. Chrome requires a secure page. Use DNS for separate IPv6 origins in
  Chromium. The terminal accepts literals and has no mixed-content rule.
- In Settings use **Sign in** for protected peers. Approve only matching eight-character codes.
  The in-memory grant is bound to the peer, requesting origin and login. Reloading requires approval
  again. Signing out revokes it.

## Podman and Quadlet

See [Quadlet](../container/quadlet/README.md) and its [Tailscale sidecar](../container/quadlet/README.md#tailscale-sidecar).
Rootless networking may cap throughput. `Network=host` removes network isolation, so apply host firewall policy.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Page unreachable | Use the server IP and allow TCP 7246. |
| Page loads but tests fail | Match scheme, published native listener ports and certificate hostname. |
| A terminal test on the server's own machine stalls | Rootless Podman's port forwarder gives one busy connection all its time. Run the server with `--network=host`. |
| WebTransport unavailable | Check HTTPS, browser support, certificate trust, HTTP/3 advertisement and TCP/UDP reachability. |
| WebTransport paused after eight failed handshakes | Check UDP filtering, then wait up to 5 min or reload. |
| Private peer unavailable | Check HTTPS, local-network permission and IPv6 naming in the [catalog](#server-catalog). |
| Connections refused | Check `admission` logs, trusted proxy configuration and `GM_MAX_CONNECTIONS_PER_CLIENT`. |
| Upload fails behind proxy | Check [proxy requirements](#proxy-requirements) and timeouts. |
| The server logs that plain HTTP downloads will cost more CPU | Other programs of the server's user, often rootless Podman's `pasta`, use up its pipe memory. Run the server as another user or set `fs.pipe-user-pages-soft=0`. |
| Low throughput | Compare the terminal client on a direct listener. Check CPU, Wi-Fi and container networking. |
| Missing figures | Check [stage evidence](MEASUREMENTS.md#reading-a-result). |

### TCP on lossy links

Linux normally chooses the congestion control algorithm. To compare download performance on a
lossy path, check `sysctl net.ipv4.tcp_allowed_congestion_control` on the server. If it lists
`bbr`, try `GM_TCP_CONGESTION=bbr` or `--tcp-congestion bbr` and restart. The server applies the
setting to its TCP listeners and accepted sockets. If the kernel rejects the listener setting,
startup fails. Clear the setting and restart to restore the host policy.

Check the algorithm on active transfers with `ss -tin 'sport = :7246'` in the server's network
namespace, adjusting the port as needed. Compare throughput, queued data, loaded latency and the
effect on competing flows. Record the algorithm with the results. A proxy terminating TCP controls
its own client connections. Upload senders and QUIC connections choose their own congestion control.

### UDP buffers

HTTP/3 requests 7 MiB per direction across sockets, at least 2 MiB per socket. Small kernel limits can
drop bursts above about 1 Gbit/s. If you see the `udp` buffer warning, raise the Linux host caps for
both native and container deployments. Persist both keys under `/etc/sysctl.d/`.

```sh
sudo sysctl --write net.core.rmem_max=7500000 net.core.wmem_max=7500000
```
