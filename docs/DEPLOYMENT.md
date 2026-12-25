# Deployment

Install the server on the machine you want to measure to. The browser app is built in, so there is nothing else to
host. On a network you trust, one install below is all you need. Everything after that is optional.

| Step | Section |
| --- | --- |
| 1. Install | [Docker](#docker), [Docker Compose](#docker-compose), [Podman](#podman-and-quadlet), [Linux binary](#linux-binary) or [Windows](#windows) |
| 2. Let other devices in | [Ports and firewall](#ports-and-firewall) |
| 3. Name it or change limits | [Settings](#settings) |
| 4. Open it to the internet | [HTTPS and sign-in](#https-and-sign-in) |
| 5. Test several servers from one page | [Server catalog](#server-catalog) |
| Something is wrong | [Troubleshooting](#troubleshooting) |

Examples use `meter.example.com` for your host name and `SERVER_IP` for the server's address.

## Docker

```sh
docker run -d --name graphite-meter --restart unless-stopped -p 7246:7246 ghcr.io/zr-jb/graphite-meter:latest
```

Open `http://SERVER_IP:7246`. If port 7246 is taken, change the first number: `-p 8080:7246` serves port 8080.

To **update**, pull the new image, remove the container and run the first command again. The server stores nothing, so
nothing is lost.

```sh
docker pull ghcr.io/zr-jb/graphite-meter:latest
docker rm -f graphite-meter
```

`docker logs graphite-meter` shows the log. A healthy start ends with `ready`. For a setup that never changes on its
own, use a version such as `:X.Y.Z` or an image digest instead of `:latest`.

## Docker Compose

Use Compose if you want the setup in a file, or one of the ready-made files for HTTPS, sign-in, Traefik or several
servers. Remove a container from the previous section first, because both use port 7246.

```sh
git clone https://github.com/zR-JB/graphite-meter.git
cd graphite-meter
docker compose -f container/docker-compose.yml up -d
```

Run every `docker compose` command from this directory. The other files in [`container/`](../container) add one
feature each. Name them after the base file, and pass the same `-f` list to every later command.

| Add this file | For |
| --- | --- |
| `docker-compose.tls.yml` | [HTTPS, HTTP/2 and HTTP/3](#native-tls) |
| `docker-compose.auth.yml` | [Sign-in behind a proxy on the same machine](#sign-in-behind-a-proxy) |
| `docker-compose.traefik.yml` | [Traefik with Let's Encrypt](#traefik) |
| `docker-compose.catalog.yml` | [Several servers](#server-catalog) |
| `docker-compose.build.yml` | [An image built from source](DEVELOPMENT.md#containers-and-releases) |

To update, run `docker compose -f container/docker-compose.yml pull`, then the `up -d` command again. To remove
everything, use `down` in place of `up -d`.

## Podman and Quadlet

For a quick try, the [Docker](#docker) command works with `podman` in place of `docker`. To keep the server running
after a reboot, let systemd manage it with the [Quadlet guide](../container/quadlet/README.md). It also covers HTTPS
with automatic certificates and a [Tailscale sidecar](../container/quadlet/README.md#tailscale-sidecar).

## Linux binary

The binary is static and needs nothing installed. On a Raspberry Pi or another ARM machine, replace `amd64` with
`arm64`.

```sh
curl -fLO https://github.com/zR-JB/graphite-meter/releases/download/v0.16.1/graphite-meter-server_0.16.1_linux_amd64.tar.gz
tar -xzf graphite-meter-server_0.16.1_linux_amd64.tar.gz
./graphite-meter-server_0.16.1_linux_amd64/graphite-meter-server
```

It runs until you press Ctrl+C. [Open the firewall](#ports-and-firewall) if other devices cannot reach it.

### Verify the download

Every release carries a signed attestation. With [GitHub CLI](https://cli.github.com) installed and signed in
(`gh auth login`), this proves that the file came from this project:

```sh
gh release verify-asset v0.16.1 graphite-meter-server_0.16.1_linux_amd64.tar.gz -R zR-JB/graphite-meter
```

`checksums.txt` on the release page only detects a damaged download.

### Run it as a service

1. Install the binary, a user without privileges and an empty settings file.

   ```sh
   sudo install -m 755 graphite-meter-server_0.16.1_linux_amd64/graphite-meter-server /usr/local/bin/
   sudo useradd --system graphite-meter
   sudo install -d /etc/graphite-meter
   sudo touch /etc/graphite-meter/env
   sudo chmod 0600 /etc/graphite-meter/env
   ```

2. Save this as `/etc/systemd/system/graphite-meter.service`.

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

3. Start it and read its log.

   ```sh
   sudo systemctl enable --now graphite-meter
   journalctl -u graphite-meter
   ```

[Settings](#settings) go into `/etc/graphite-meter/env`, one per line. Run `sudo systemctl restart graphite-meter`
after a change. A port below 1024 needs `AmbientCapabilities=CAP_NET_BIND_SERVICE` under `[Service]`.

To update, download the new version, repeat the `install -m 755` line and restart the service. To remove it:

```sh
sudo systemctl disable --now graphite-meter
sudo rm -r /etc/systemd/system/graphite-meter.service /usr/local/bin/graphite-meter-server /etc/graphite-meter
sudo userdel graphite-meter
```

## Windows

Run the [Docker](#docker) command in Docker Desktop, or the [Linux binary](#linux-binary) under WSL2. The
[terminal client](TERMINAL.md#install) runs on Windows directly.

By default, only the Windows machine itself can reach a server under WSL2. To let other devices in on Windows 11:

1. Save this as `%USERPROFILE%\.wslconfig`, run `wsl --shutdown` and start the server again.

   ```ini
   [wsl2]
   networkingMode=mirrored
   ```

2. Open the port in PowerShell as administrator. The long ID stands for WSL.

   ```powershell
   New-NetFirewallHyperVRule -Name GraphiteMeter -DisplayName 'Graphite Meter' -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts 7246 -Action Allow
   ```

## Ports and firewall

| Port | Carries | Needed |
| --- | --- | --- |
| 7246 TCP | HTTP/1.1 without encryption, the page and all tests | Always on. Private networks only |
| 7247 TCP | HTTPS with HTTP/1.1, the page and all tests | With [native TLS](#native-tls) |
| 7248 TCP | HTTPS with HTTP/2, transfers | With native TLS |
| 7249 TCP and UDP | HTTP/3 and WebTransport | With native TLS |

Docker opens its published ports by itself. For Podman and the Linux binary, a firewall on the server must allow them:

```sh
sudo ufw allow 7246/tcp                                                           # Ubuntu, Debian
sudo firewall-cmd --permanent --add-port=7246/tcp && sudo firewall-cmd --reload   # Fedora, RHEL
```

## Settings

Everything works without settings. Each one is an environment variable, and the
[server reference](REFERENCE.md#settings) lists them all. These two help you tell servers apart:

```env
GM_SERVER_NAME=Living room
GM_SERVER_LOCATION=Home
```

| Install | Where settings go |
| --- | --- |
| Docker | `-e GM_SERVER_NAME="Living room"` before the image name, or `--env-file graphite-meter.env` for a file |
| Docker Compose | Under `environment:` in `container/docker-compose.yml` |
| Quadlet | `Environment=` lines in the `.container` file |
| Linux service | `/etc/graphite-meter/env` |

## HTTPS and sign-in

Before you open the server to the internet, encrypt it and require a password. There are two ways to add HTTPS.

| | [Native TLS](#native-tls) | [Reverse proxy](#reverse-proxies) |
| --- | --- | --- |
| Choose it when | You want the most accurate results | You already run nginx, Caddy or Traefik |
| Measures | HTTP/1.1, HTTP/2, HTTP/3 and WebTransport, directly | The path through the proxy, no WebTransport |
| You need | A host name, a certificate and ports 7247 to 7249 | A working HTTPS proxy |

A browser reaches WebTransport on another machine only over HTTPS. The proxy is an extra stop, so its speed and its
buffers become part of the result.

### Native TLS

You need a host name that points to the server and a certificate for it, for example from
[certbot](https://certbot.eff.org). The steps below expect certbot's layout in `/etc/letsencrypt`. With Podman, use
the [TLS Quadlet](../container/quadlet/README.md#native-tls-with-certbot), which gets and renews the certificate for
you.

1. Let the container [read the certificate](#container-user). Without this step the server restarts in a loop and logs
   `permission denied`.

2. Create a password hash. Enter a password twice and copy the line that starts with `$argon2id$`.

   ```sh
   docker run --rm -it ghcr.io/zr-jb/graphite-meter:latest hash-password
   ```

3. Save the hash. Keep the single quotes, because the line contains `$` signs.

   ```sh
   sudo install -d /etc/graphite-meter
   echo 'PASTE_THE_HASH_HERE' | sudo tee /etc/graphite-meter/auth-password-hash
   sudo chown 65532:65532 /etc/graphite-meter/auth-password-hash
   sudo chmod 0400 /etc/graphite-meter/auth-password-hash
   ```

4. Save this as `graphite-meter.env` and replace `meter.example.com` everywhere.

   ```env
   GM_H1_TLS_ADDR=:7247
   GM_H2_ADDR=:7248
   GM_H3_ADDR=:7249
   GM_TLS_CERT=/etc/letsencrypt/live/meter.example.com/fullchain.pem
   GM_TLS_KEY=/etc/letsencrypt/live/meter.example.com/privkey.pem
   GM_ADVERTISED_NATIVE_ENDPOINTS=http1-tls,http2,http3
   GM_AUTH_MODE=password
   GM_AUTH_PUBLIC_URL=https://meter.example.com:7247
   GM_AUTH_PASSWORD_HASH_FILE=/etc/graphite-meter/auth-password-hash
   ```

5. Start the server. Remove the container from the quick start first with `docker rm -f graphite-meter`.

   ```sh
   docker run -d --name graphite-meter --restart unless-stopped \
     -p 7247:7247 -p 7248:7248 -p 7249:7249 -p 7249:7249/udp \
     -v /etc/letsencrypt:/etc/letsencrypt:ro -v /etc/graphite-meter:/etc/graphite-meter:ro \
     --env-file graphite-meter.env ghcr.io/zr-jb/graphite-meter:latest
   ```

6. Open `https://meter.example.com:7247` and sign in.

For the [Linux service](#run-it-as-a-service), put the same lines in `/etc/graphite-meter/env`, create the hash with
`graphite-meter-server hash-password` and use `graphite-meter` in place of `65532` in both permission steps.

The server loads a renewed certificate by itself and keeps the old one if a renewal is incomplete. HTTP/3 beyond about
1 Gbit/s may need larger [UDP buffers](#udp-buffers).

#### With Compose, without sign-in

On a private network, the TLS file adds the same listeners. It reads your host name, the certificate's directory
name under `live/` and the certificate tree from these variables:

```sh
export GM_PUBLIC_HOST=meter.example.com GM_CERT_NAME=meter.example.com GM_CERTIFICATE_TREE=/etc/letsencrypt
docker compose -f container/docker-compose.yml -f container/docker-compose.tls.yml up -d
```

### Container user

The image runs as user and group `65532` and writes nothing. It can read a certificate or a secret only if you allow
it.

For a certificate from certbot, this opens the two directories above it and this one certificate, nothing else. Set
the name in the first line. Check after the first renewal that the new key is still readable.

```sh
export GM_CERT_NAME=meter.example.com GM_CERTIFICATE_TREE=/etc/letsencrypt
(
  set -eu
  cd "${GM_CERTIFICATE_TREE:?}"
  sudo chgrp 65532 live archive "live/$GM_CERT_NAME" "archive/$GM_CERT_NAME"
  sudo chmod g+x live archive "live/$GM_CERT_NAME" "archive/$GM_CERT_NAME"
  sudo chgrp 65532 "live/$GM_CERT_NAME/privkey.pem" "live/$GM_CERT_NAME/fullchain.pem"
  sudo chmod g+r "live/$GM_CERT_NAME/privkey.pem" "live/$GM_CERT_NAME/fullchain.pem"
)
```

For a secret file use `sudo chown 65532:65532 FILE && sudo chmod 0400 FILE`.

With rootless Podman, the TLS and Tailscale Quadlets map your own user to the image's with
`UserNS=keep-id:uid=65532,gid=65532`, so your files need no change. A rootful Quadlet needs the same access as Docker.

## Authentication

Sign-in is off by default. Once on, it covers everything: the page, the tests and discovery. Sign-in always needs
HTTPS.

| `GM_AUTH_MODE` | Who can sign in |
| --- | --- |
| `off` | No sign-in. |
| `password` | Anyone with the one operator password. |
| `oidc` | Members of allowed groups at an OpenID Connect provider such as Authelia. |
| `hybrid` | Both. The password still works while the provider is down. |

[Native TLS](#native-tls) above and [sign-in behind a proxy](#sign-in-behind-a-proxy) below give complete password
setups. These rules apply to both:

- `GM_AUTH_PUBLIC_URL` is the exact address people open, with the scheme and any port, without a path and without
  `:443`.
- `GM_ADVERTISED_NATIVE_ENDPOINTS` must leave out unencrypted HTTP. Use `http1-tls,http2,http3` for native TLS and
  `none` together with `GM_PUBLIC_ORIGINS=self` behind a proxy. The server refuses to start otherwise and says why.
- Every advertised address must use the host name of `GM_AUTH_PUBLIC_URL`. Ports may differ.

**OIDC.** Register a confidential client at the provider with the authorization code flow, PKCE S256,
`client_secret_basic`, the scopes `openid profile groups` and this redirect address: `GM_AUTH_PUBLIC_URL` followed
by `/auth/oidc/callback`. Then set:

```env
GM_AUTH_MODE=oidc
GM_AUTH_OIDC_ISSUER=https://auth.example.com
GM_AUTH_OIDC_CLIENT_ID=graphite-meter
GM_AUTH_OIDC_CLIENT_SECRET_FILE=/etc/graphite-meter/auth-oidc-client-secret
GM_AUTH_OIDC_ALLOWED_GROUPS=meter-users
```

In `oidc` mode the server starts only when it can reach the provider. `hybrid` also needs the password hash and
keeps trying in the background.

**Terminal client.** It shows a short code, and you approve it in the browser. The client never sees the password.
It receives a grant that allows measuring only, stays in memory and ends when you sign out. See
[sign-in](TERMINAL.md#sign-in).

Session length and attempt limits are in the [reference](REFERENCE.md#sign-in-limits).

## Reverse proxies

The proxy handles HTTPS and forwards plain HTTP/1.1 to port 7246. The server needs three settings to hand out the
proxy's address and to believe what the proxy says about its clients:

```env
GM_ADVERTISED_NATIVE_ENDPOINTS=none
GM_PUBLIC_ORIGINS=self
GM_TRUSTED_PROXIES=172.30.0.2/32
```

`GM_TRUSTED_PROXIES` is the proxy's address **as the server sees it**, which depends on where both run:

| Proxy | Server | Trust |
| --- | --- | --- |
| Container on the same network | Container | The proxy container's address. Give it a fixed one |
| On the host | Docker with a published port | The Docker network's gateway, such as `172.17.0.1/32` for `docker run` |
| On the host | Rootless Podman with a published port | The host's own LAN address, not `127.0.0.1` |
| On the host | Linux binary, or a container with host networking | `127.0.0.1/32` |

Not sure? Set `GM_VERBOSE=1`, open the page through the proxy and read the address in a log line such as
`GET /login from 172.17.0.1`. Trust that one address, never a whole network.

Only the proxy should reach port 7246, so publish it as `127.0.0.1:7246:7246`, or not at all when the proxy runs on
the same container network. WebTransport cannot pass through a proxy. To offer it as well, add
[native TLS](#native-listeners).

### nginx

Add this to your HTTPS configuration and check it with `nginx -t`. `graphite-meter` is the container's name on a
shared network. For a proxy on the host, use `127.0.0.1:7246`.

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
        proxy_buffer_size 128k;
        proxy_buffers 4 128k;
        client_body_buffer_size 128k;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        client_max_body_size 0;

        location = /upload {
            proxy_pass http://graphite_meter;
            tcp_nodelay off;
        }
    }
}
```

Without buffering, nginx still moves data through one buffer at a time. The 128 KB sizes replace defaults of 4 to
16 KB and cut nginx's CPU time per transferred byte to less than half. For uploads, `tcp_nodelay off` lets nginx pass
on several packets at once instead of each one as it arrives. Keep it out of the other paths, where it would delay
latency probes.

**Nginx Proxy Manager:** enable WebSockets, disable caching and paste the complete `location /` block under
Advanced. `upstream` and `map` are not allowed there, so change three lines: both `proxy_pass` lines to
`proxy_pass http://graphite-meter:7246;` with your server's address, and `proxy_set_header Connection $http_connection;`.
Do not use a Custom Location for `/` instead: it leaves out `X-Forwarded-Host`, which sign-in needs.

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

The [Traefik file](../container/docker-compose.traefik.yml) runs Traefik beside the server and gets a Let's Encrypt
certificate. It needs ports 80 and 443 and a host name that points to this machine.

1. In `container/docker-compose.traefik.yml`, replace `meter.example.com` and `admin@example.com`. Let's Encrypt
   refuses the example address.

2. Start both files.

   ```sh
   docker compose -f container/docker-compose.yml -f container/docker-compose.traefik.yml up -d
   ```

3. For sign-in, follow [the next section](#sign-in-behind-a-proxy) and put `docker-compose.auth.yml` between the two
   files. Traefik then replaces the gateway as the trusted proxy.

The file already lifts the read timeout for long uploads and closes idle upstream connections after 10 s. Keep
clients out of `forwardedHeaders.trustedIPs` and leave `insecure` off, so that Traefik replaces forwarding headers
it cannot trust.

### Sign-in behind a proxy

The [sign-in file](../container/docker-compose.auth.yml) is for a proxy on the same machine. It needs Compose 2.24.4
or newer. It publishes port 7246 on `127.0.0.1` only and trusts the network's gateway, so never add public ports to
it.

1. Create and save a password hash with steps 2 and 3 of [native TLS](#native-tls).
2. In `container/docker-compose.auth.yml`, set `GM_AUTH_PUBLIC_URL` to the proxy's address, such as
   `https://meter.example.com`.
3. Point the proxy at `127.0.0.1:7246` and start both files.

   ```sh
   docker compose -f container/docker-compose.yml -f container/docker-compose.auth.yml up -d
   ```

4. Open the proxy's address. It should lead to the sign-in page. A `403` when you sign in means that the server does
   not trust the proxy's address. The log and the [table above](#reverse-proxies) help you find the right one.

### Proxy requirements

The examples above meet these. Check them for any other proxy.

- **Client address.** Set `X-Real-IP` to the address the proxy accepted the connection from. If `X-Forwarded-For` is
  present, it must end in the same address. `Forwarded` is ignored.
- **Public address.** Keep `Host` and overwrite `X-Forwarded-Proto` and `X-Forwarded-Host`.
- **Trust.** List only the proxy in `GM_TRUSTED_PROXIES`. Without it, all clients share the proxy's limits and
  sign-in fails.
- **No buffering.** Turn off request and response buffering, caching, compression, body size limits and bandwidth
  limits. `/upload/progress` must stream.
- **WebSockets.** Allow upgrades on `/ws/ping` and `/ws/progress`.
- **Timeouts.** Close idle upstream connections before the server does after 15 s.
- **One backend.** Send every route to the same server and use its own sign-in instead of `forward_auth`.
- **Logs.** Hide the query of `/auth/oidc/callback` and the `lease=` value on both WebSocket paths. Whoever has a
  live lease can measure as that client.

## Server catalog

A catalog lets one page test several servers. People choose up to four at a time, and their browsers connect to each
one directly. The servers never talk to each other. Every server runs the normal image with its own settings, and
only the one whose page you open needs the catalog.

The short form is a list of addresses without paths:

```env
GM_SERVER_CATALOG=["https://fra.example.net","https://ams.example.net"]
```

The long form in a file adds IDs, names and a default selection. Point `GM_SERVER_CATALOG_FILE` to its absolute path
and restart. `self` is the server that holds the catalog.

```json
{
  "defaultSelection": ["self", "frankfurt"],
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

`additionalOrigins` is only for transfer addresses on another host name. The
[reference](REFERENCE.md#server-catalog) has every rule.

With Compose, copy [the example](../container/server-catalog.example.json), edit it and add the catalog file to your
usual ones:

```sh
cp container/server-catalog.example.json container/server-catalog.json
docker compose -f container/docker-compose.yml -f container/docker-compose.catalog.yml up -d
```

Good to know:

- **HTTPS pages need HTTPS servers.** Browsers block plain HTTP from an HTTPS page. The terminal client does not.
- **Servers on a private network** may need the browser's permission for local network access, which Chrome only
  offers to HTTPS pages. In Chromium, use DNS names for separate IPv6 servers.
- **Protected servers** need HTTPS on both ends. Choose **Sign in** beside the server in Settings and approve only
  if the eight-character codes match. Reloading the page or signing out ends the approval.
- **Changing an ID or address** drops it from saved selections, so people have to select it again.
- **Proxies** must keep the page's connection policy and the `Authorization` header.
- **If one server fails**, the test [continues with the others](MEASUREMENTS.md#coordinated-servers).
- **In the terminal**, `--server` takes the [IDs](TERMINAL.md#several-servers).

## Advanced

### Native listeners

The server has four listeners, all sharing one certificate and key. A listener with an empty address is off, except
for `GM_H1_ADDR`, which is required.

| Setting | Serves |
| --- | --- |
| `GM_H1_ADDR` | The page, discovery, WebSockets and transfers over plain HTTP/1.1 |
| `GM_H1_TLS_ADDR` | The same over HTTPS |
| `GM_H2_ADDR` | Probes, transfers, leases and upload control over HTTP/2 |
| `GM_H3_ADDR` | The same over HTTP/3, plus WebTransport. Needs TCP and UDP on the same port |

The server assumes that clients reach HTTP/2 and HTTP/3 on the page's host name and the listener's own port. If you
publish them elsewhere, for example with `-p 8448:7248`, set `GM_H2_PUBLIC_ORIGIN` or `GM_H3_PUBLIC_ORIGIN` to the
address clients use. The HTTP/1.1 listeners follow the address in the request by themselves.

### Advertised measurement paths

Clients learn from `/preflight` where they can measure. It lists the native listeners by protocol and any negotiated
origins, usually proxies, where the browser and the proxy agree on the HTTP version.

- `GM_ADVERTISED_NATIVE_ENDPOINTS` selects the native listeners. Leaving one out hides it but does not turn it off.
- `GM_H*_PUBLIC_ORIGIN` overrides a listener's address. Match its scheme. Without one, the HTTP/1.1 listener that
  answers `/preflight` is advertised at the address the client used, unless a proxy forwarded the request.
- `GM_PUBLIC_ORIGINS` adds negotiated origins for throughput and latency. Use the
  [throughput-only or latency-only settings](REFERENCE.md#public-addresses) to split them. `self` means the origin
  that answered discovery. Only a latency-only origin can overlap a native endpoint.
- Pages on HTTPS need HTTPS paths.

Browser uploads use the discovery origin for checkpoints and finalization. Progress runs over `/ws/progress` when
discovery confirmed HTTP/1.1 and offered WebSocket on that origin, otherwise `/upload/progress`. WebTransport
carries progress in its own session.

### Health check

The image checks itself: Docker runs `healthcheck` every 30 s, and every second during startup. It passes when the
plain HTTP listener answers `/probe` within 2 s. Compose can wait for `service_healthy` or change the interval.

```yaml
services:
  graphite-meter:
    healthcheck:
      interval: 60s
```

The command reads the environment, not the flags of a running server. If you change `GM_H1_ADDR`, set it as a
variable. Outside a container, load the same settings first, or it checks port 7246.

For your own Podman unit, set the check explicitly. The image has no shell, so use a JSON array.

```ini
[Container]
HealthCmd=["/graphite-meter","healthcheck"]
HealthInterval=30s
```

### UDP buffers

HTTP/3 asks for 7 MiB of socket buffer per direction. Small Linux limits can drop bursts above about 1 Gbit/s, and
the server logs a `udp` warning. Raise the limits on the host, for containers too. This also keeps them after a
reboot:

```sh
printf 'net.core.rmem_max=7500000\nnet.core.wmem_max=7500000\n' | sudo tee /etc/sysctl.d/90-graphite-meter.conf
sudo sysctl --system
```

### TCP on lossy links

Linux's usual congestion control, CUBIC, slows down at every lost packet. If your clients come over Wi-Fi, mobile
or long-distance links that lose packets, downloads can be far faster with BBR: with 1 % loss and 40 ms ping it
filled a 100 Mbit/s line where CUBIC reached 20 Mbit/s. BBR takes a larger share from other connections on the same
line, so Graphite Meter leaves the choice to you.

Check that `sysctl net.ipv4.tcp_allowed_congestion_control` on the server lists `bbr`, set `GM_TCP_CONGESTION=bbr`
or `--tcp-congestion bbr` and restart. The server applies it to its TCP listeners and accepted sockets. If the
kernel rejects it, startup fails. Clear the setting to restore the host policy.

Check the algorithm on active transfers with `ss -tin 'sport = :7246'` in the server's network
namespace, adjusting the port as needed. Compare throughput, queued data, loaded latency and the
effect on competing flows. Record the algorithm with the results. A proxy terminating TCP controls
its own client connections. Upload senders and QUIC connections choose their own congestion control.

## Troubleshooting

Read the server's log first: `docker logs graphite-meter`, or `journalctl -u graphite-meter` for the Linux service.
It names the setting that stopped a start.

| Symptom | What to do |
| --- | --- |
| The page does not open from another device | Use the server's address, not `localhost`. Open the [firewall](#ports-and-firewall). |
| `port is already allocated` or `address in use` | Another program or an earlier container uses the port. Remove it or [choose another port](#docker). |
| The container keeps restarting | For `permission denied`, give it access to the [certificate or secret](#container-user). |
| The page opens but tests fail | Check that ports 7247 to 7249 are published and open, and that the certificate names the host. |
| Results are slower than expected | Try a cable instead of Wi-Fi, compare the [terminal client](TERMINAL.md), bypass the proxy and check the CPU on both ends. With rootless Podman try `Network=host`. |
| Downloads are slow on a link that loses packets | Try [BBR](#tcp-on-lossy-links). |
| A figure shows a dash | There was [not enough data](MEASUREMENTS.md#reading-a-result). |
| Sign-in fails behind a proxy | Check the [trusted address](#reverse-proxies) and `GM_AUTH_PUBLIC_URL`. |
| Uploads fail or stall behind a proxy | Check buffering, size limits and timeouts in the [proxy requirements](#proxy-requirements). |
| WebTransport is unavailable | It needs HTTPS, a trusted certificate, browser support and port 7249 open for TCP and UDP. |
| WebTransport is paused after eight failed handshakes | Check whether UDP is blocked, then wait up to 5 min or reload. |
| A server in the catalog is unavailable | Check HTTPS, local network permission and IPv6 names in the [catalog](#server-catalog). |
| Connections are refused | Look for `admission` in the log. Check the trusted proxy and `GM_MAX_CONNECTIONS_PER_CLIENT`. |
| A terminal test on the server's own machine stalls | Rootless Podman's port forwarder gives one busy connection all its time. Use `--network=host`. |
| The log says that plain HTTP downloads will cost more CPU | Other programs of the server's user, often rootless Podman's `pasta`, use up its pipe memory. Run the server as another user or set `fs.pipe-user-pages-soft=0`. |
