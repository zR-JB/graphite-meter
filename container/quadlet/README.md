# Podman Quadlet

Quadlet turns the `.container` files here into systemd services, so the server starts at boot and restarts after a
failure. You need Podman 4.4 or newer and this repository:

```sh
git clone https://github.com/zR-JB/graphite-meter.git
cd graphite-meter
```

| Setup | Use it for |
| --- | --- |
| [The published image](#the-published-image) | One port on a private network, or behind a reverse proxy |
| [Native TLS with certbot](#native-tls-with-certbot) | HTTPS, HTTP/2, HTTP/3 and WebTransport with a certificate that renews itself |
| [Tailscale sidecar](#tailscale-sidecar) | A server that only your tailnet can reach |

Install one of the first two, not both: they use the same service name. The
[deployment guide](../../docs/DEPLOYMENT.md) explains settings, sign-in and reverse proxies.

## The published image

```sh
mkdir -p ~/.config/containers/systemd
cp container/quadlet/graphite-meter.container ~/.config/containers/systemd/
loginctl enable-linger "$USER"      # keep it running after you log out
systemctl --user daemon-reload
systemctl --user start graphite-meter.service
```

Open `http://SERVER_IP:7246`. If other devices cannot reach it,
[open the firewall](../../docs/DEPLOYMENT.md#ports-and-firewall). Do not run `systemctl enable`. The unit already
starts at boot, and systemd refuses to enable generated units.

```sh
systemctl --user status graphite-meter.service --no-pager    # is it running?
journalctl --user -u graphite-meter.service -f               # follow the log
```

- **Settings:** edit `~/.config/containers/systemd/graphite-meter.container`, then run
  `systemctl --user daemon-reload` and `systemctl --user restart graphite-meter.service`.
- **Update:** run `podman pull ghcr.io/zr-jb/graphite-meter:latest`, then restart the service. To automate it,
  uncomment `AutoUpdate=registry` and run `systemctl --user enable --now podman-auto-update.timer`.
- **Remove:** stop the service, delete the `.container` file and run `systemctl --user daemon-reload`.
- **Speed:** rootless networking can limit throughput on fast links. If so, uncomment `Network=host`. The container
  then uses the host's network directly, so rely on the host's firewall.
- **System service:** copy the unit to `/etc/containers/systemd/` and use `sudo systemctl` without `--user`.

### Sign-in

These steps are for a reverse proxy with HTTPS on the same host. Without a proxy, use the
[TLS setup](#sign-in-without-a-proxy) below.

1. Create the password hash and store it as a Podman secret. Keep the single quotes.

   ```sh
   podman run --rm -it ghcr.io/zr-jb/graphite-meter:latest hash-password
   printf '%s' 'PASTE_THE_HASH_HERE' | podman secret create gm-auth-password-hash -
   ```

2. In the unit, uncomment the lines from `GM_AUTH_MODE=password` to `Secret=gm-auth-password-hash` and set
   `GM_AUTH_PUBLIC_URL` to the proxy's address, without a path or `:443`.

3. Let only the proxy in. Choose one:
   - Uncomment `Network=host`, comment out `PublishPort=` and set `GM_H1_ADDR=127.0.0.1:7246`. Keep
     `GM_TRUSTED_PROXIES=127.0.0.1/32`.
   - Set `PublishPort=127.0.0.1:7246:7246`. The server then sees the proxy at the host's own LAN address, so put
     that in `GM_TRUSTED_PROXIES`, for example `192.168.1.20/32`. With `127.0.0.1/32`, sign-in fails with `403`.

4. Reload and restart as under **Settings**, then open the proxy's address.

For OIDC or hybrid sign-in, uncomment that block too and add its secret:

```sh
printf '%s' 'OIDC_CLIENT_SECRET' | podman secret create gm-auth-oidc-client-secret -
```

## Native TLS with certbot

`graphite-meter-tls/` holds three units. `certbot-bootstrap` issues a Let's Encrypt certificate once over the
Cloudflare DNS-01 challenge, `certbot-renew` keeps it fresh, and `graphite-meter` serves every native listener
with it on the host's network. You need a public hostname, an API token that may edit its Cloudflare zone
(`Zone:DNS:Edit`, see the [certbot plugin](https://certbot-dns-cloudflare.readthedocs.io/en/stable/#credentials)),
and TCP 7247 to 7249 plus UDP 7249 open. The DNS record must be DNS only (gray cloud), because Cloudflare's proxy
does not pass these ports.

Quadlet discovers units recursively and the units reference their siblings by relative path, so install the whole
directory and keep the populated files in the installed copy, not in the checkout:

```sh
install -d -m 700 ~/.config/containers/systemd
cp -r container/quadlet/graphite-meter-tls ~/.config/containers/systemd/
cd ~/.config/containers/systemd/graphite-meter-tls
mkdir -p letsencrypt log
cp secrets/cloudflare.ini.example secrets/cloudflare.ini
chmod 600 secrets/cloudflare.ini
$EDITOR secrets/cloudflare.ini graphite-meter.env   # change every hostname-derived line together
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user start certbot-bootstrap.service
systemctl --user start certbot-renew.service graphite-meter.service
```

Verify with `systemctl --user status certbot-bootstrap certbot-renew graphite-meter`,
`podman exec graphite-meter-certbot-renew certbot certificates` and `curl -v https://HOST:7247/`.
`curl --http3-only -v https://HOST:7249/probe` checks HTTP/3 from a capable curl.

`certbot-bootstrap` uses a stable `--cert-name` with `--keep-until-expiring`, so restarting it reuses the lineage.
`certbot-renew` runs `certbot renew` at start and every 12 hours and updates the `live/` symlinks atomically. The
server reloads the certificate and key itself, so there is no deploy hook. To test renewal against Let's Encrypt's
staging environment without using up rate limits, run:

```sh
podman exec graphite-meter-certbot-renew certbot renew --dry-run --dns-cloudflare-credentials /run/secrets/cloudflare.ini
```

`graphite-meter.env` advertises only the TLS listeners, so 7246/tcp can stay closed, and with `Network=host` there is
no `PublishPort=`. To change the hostname, stop all three units, update the env file, and either keep the old
certificate lineage or delete it with `certbot delete --cert-name OLD_NAME`. Never edit `letsencrypt/renewal`, `live`
or `archive` by hand.

### Sign-in without a proxy

Create the secret as in step 1 of [sign-in](#sign-in). In the installed copy, add these lines to `graphite-meter.env`:

```env
GM_AUTH_MODE=password
GM_AUTH_PUBLIC_URL=https://meter.example.com:7247
GM_AUTH_PASSWORD_HASH_FILE=/run/secrets/gm-auth-password-hash
```

Add this line under `[Container]` in `graphite-meter.container`, then reload and restart the service:

```ini
Secret=gm-auth-password-hash,type=mount
```

## Tailscale sidecar

`tailscale-sidecar/` runs the image inside a Tailscale container's network namespace. The sidecar owns the tailnet
identity and the HTTPS certificate, nothing is published on the host, and the listeners take the standard web ports
instead of 7246 to 7249.

| Traffic                  | Listener   |
| ------------------------ | ---------- |
| HTTP/1.1 clear           | `80/tcp`   |
| HTTP/1.1 TLS, UI and WSS | `443/tcp`  |
| HTTP/2 measurement       | `8443/tcp` |
| HTTP/3 bootstrap         | `8444/tcp` |
| HTTP/3 measurement       | `8444/udp` |

You need Linux with `/dev/net/tun`, systemd, a recent Podman, tailnet HTTPS certificates and policy access to those
ports. Set `TS_AUTHKEY`, `TS_HOSTNAME` and `TS_CERT_DOMAIN` in the Tailscale env file, put the same certificate
domain in the Graphite Meter env file in place of `graphite-meter.example-tailnet.ts.net`, and adjust or drop the
example tag to match the tailnet policy. Populated `.env` files are ignored by Git.

```sh
cd container/quadlet/tailscale-sidecar
cp graphite-meter-tailnet.env.example graphite-meter-tailnet.env
cp graphite-meter-tailnet-tailscale.env.example graphite-meter-tailnet-tailscale.env
chmod 600 graphite-meter-tailnet*.env
$EDITOR graphite-meter-tailnet*.env
install -d -m 700 ~/.config/containers/systemd
install -m 644 *.container *.volume ~/.config/containers/systemd/
install -m 600 graphite-meter-tailnet*.env ~/.config/containers/systemd/
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user start graphite-meter-tailnet-tailscale.service
```

Starting the sidecar starts Graphite Meter after the certificate check. `podman port graphite-meter-tailnet` must
print nothing. From another tailnet device, `curl -v https://HOST/preflight`,
`curl -v --http2 https://HOST:8443/probe` and `curl -v --http3-only https://HOST:8444/probe` exercise the three TLS
listeners. Results include the tunnel's path and overhead, so they are not a physical link's capacity
([measurement definitions](../../docs/MEASUREMENTS.md)).
