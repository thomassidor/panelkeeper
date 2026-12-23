# Running the controller

The controller is one Docker container, `ghcr.io/thomassidor/panelkeeper` (amd64 and arm64). There
are two ready-made Compose files:

| | For | Guide |
| --- | --- | --- |
| [`https/`](https) | A machine with nothing on port 443 yet: HTTPS is included | [docs/getting-started.md](../docs/getting-started.md), steps 1 to 3 |
| [`docker-compose.yml`](docker-compose.yml) | A machine with a reverse proxy of your own | This page; [synology.md](synology.md) for a Synology NAS |

Both need a machine on your LAN that runs Docker, and **a name with a publicly trusted HTTPS
certificate**, which the first one gets for you. The rest of this page is about the second; settings,
network, upgrading and backups are the same for both.

## 1. Settings

In a folder of its own, put the two files, and make the data folder, which the container (uid 1000)
must be able to write:

```sh
mkdir panelkeeper && cd panelkeeper
curl -fsSLO https://raw.githubusercontent.com/thomassidor/panelkeeper/main/deploy/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/thomassidor/panelkeeper/main/deploy/controller.env.example -o controller.env
mkdir -p data && sudo chown 1000:1000 data
```

In `controller.env`, set `PK_PUBLIC_URL` to the `https://` address the controller will have, and
`PK_TIMEZONE` to yours. Then give your proxy that name ([HTTPS](#https)).

## 2. Start it

```sh
docker compose up -d
docker compose logs panelkeeper
```

After about ten seconds the container is _healthy_, and the log shows a one-time code. Open the
address, enter the code and choose the admin password. There must be no certificate warning.

If it stops instead, its log says why: every setting that is missing or wrong, or that `data/` isn't
writable.

## 3. Check it

The **Get started** list on the **Panels** page checks the whole way a tablet comes in: the name, the
certificate, the proxy and its WebSockets. Then go on with
[step 4 of Getting started](../docs/getting-started.md#4-prepare-the-tablets-software).

To try the controller without a tablet: **Panels → Add a panel → Linux tablet**, a name, set
**Tablets that may use it** to `3` under **More options**, **Show the command**, and under **Building
the installer from a checkout instead?** copy the `PK_ENROLLMENT_TOKEN`. In a checkout of the repo,
`pnpm sim --controller <PK_PUBLIC_URL> --count 3 --platform linux --enroll <token>` starts three
simulated tablets.

## HTTPS

Tablets, browsers and Homey reach the controller at `PK_PUBLIC_URL`. A reverse proxy serves that
name over HTTPS and passes everything to `127.0.0.1:8470`, **WebSockets included**: tablets keep a
WebSocket open to the controller, and without the `Upgrade` and `Connection` headers they enroll
but never come online.

The certificate must be **publicly trusted** (Let's Encrypt, for example), not self-signed or from a
CA of your own. Android only trusts the system's CAs while it sets itself up from the QR code, and
the Linux tablets don't know your CA either. The name doesn't need to be public: a Let's Encrypt
certificate proved with a DNS-01 challenge works for a name that only resolves on your LAN, such as
`panelkeeper.home.example.com`, and so does a wildcard certificate.

[Caddy](https://caddyserver.com/) does WebSockets and Let's Encrypt by itself. For a name in public
DNS (a record pointing at a private address is fine for a DNS-01 challenge, which needs one of
Caddy's DNS plugins):

```
panelkeeper.example.com {
	reverse_proxy 127.0.0.1:8470
}
```

nginx, with a certificate you already have:

```nginx
# In the http block:
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 443 ssl;
    server_name panelkeeper.example.com;
    ssl_certificate     /etc/ssl/panelkeeper/fullchain.pem;
    ssl_certificate_key /etc/ssl/panelkeeper/privkey.pem;
    client_max_body_size 512m;  # uploaded updates

    location / {
        proxy_pass http://127.0.0.1:8470;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 1h;      # live screens and event streams stay open
        proxy_buffering off;
    }
}
```

Behind a proxy that sets `X-Forwarded-For`, set `PK_TRUST_PROXY=true`, so the audit log shows the
real client addresses and one client's wrong passwords can't hold up everyone's login. `true` trusts
one proxy; with two in a row (say, a tunnel and then the NAS's proxy), set `2`. The controller logs
a warning when requests carry the header but the setting is off.

## Network

- Tablets need to reach the proxy's HTTPS port. If they are on an IoT network of their own, allow
  that and nothing else from it to the controller's machine.
- Homey connects straight to the container's RTSP port, 8554, for live video, at the host name in
  `PK_PUBLIC_URL`. So that name must lead to the Docker host itself (not only to a proxy on
  another machine), and the port number must be the same inside and outside the container. That
  video isn't encrypted: allow 8554 only from Homey, in your firewall or with `PK_RTSP_ALLOW`
  set to Homey's address (the controller hangs up on everyone else and logs their address, which
  shows what it sees if Docker hides the real one).
- **Never make 8470 or 8554 reachable from the internet.** Use a VPN to manage the controller from
  away ([SECURITY.md](../SECURITY.md)).

## Settings reference

| Variable                 | Default              | What it does                                                                                  |
| ------------------------ | -------------------- | --------------------------------------------------------------------------------------------- |
| `PK_PUBLIC_URL`          | required             | The `https://` address tablets, browsers and Homey use                                        |
| `PK_ARTIFACT_PUBLIC_KEY` | the first command's  | `ed25519:<base64>`: the public key updates must be signed with. Without it, the first [tablet command](../docs/updates.md) sets it |
| `PK_ADMIN_PASSWORD_HASH` | chosen in the browser | scrypt hash of the admin password, to keep it in the settings (`hash-password` makes it)     |
| `PK_TIMEZONE`            | `UTC`                | Time zone new tablets get (IANA name); each tablet's can be changed later                     |
| `PK_LOCATION`            | none                 | Where new tablets are, for brightness that follows the sun: `52.5, 13.4` (latitude, longitude); each tablet's can be changed later |
| `PK_TRUST_PROXY`         | `false`              | Take client addresses from `X-Forwarded-For`: `true` (one proxy), a number of proxies, or their addresses. Only behind a proxy |
| `PK_RTSP_PORT`           | off                  | Port for live video (RTSP); set in the compose file                                           |
| `PK_RTSP_ALLOW`          | anyone               | Who may connect to the RTSP port: IP addresses and ranges, e.g. `192.168.1.20, 10.0.0.0/8`    |
| `PK_PORT`                | `8470`               | HTTP port inside the container                                                                |
| `PK_HOST`                | `0.0.0.0`            | Address to listen on                                                                          |
| `PK_DATA_DIR`            | `/data` in the image | Database, uploaded updates, backups                                                           |
| `PK_LOG_LEVEL`           | `info`               | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent`                                |
| `PK_TABLET_TOOL_IMAGE`   | this version's       | The image in the admin page's tablet commands, for your own build of it ([tools/tablets](../tools/tablets)) |
| `PK_ALLOW_INSECURE_HTTP` | `false`              | Allow an `http://` `PK_PUBLIC_URL`. Development only: release builds of the tablets refuse it |

Read by the scripts in the repo, not by the controller:

| Variable                               | Used by                                             | What it does                                                                                     |
| -------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `PK_SIGNING_KEY`                       | `release:*`, `update:tablets`, `demo`, agent builds | Your update signing key (default `secrets/signing.key`)                                          |
| `PK_UPDATE_PUBLIC_KEY`                 | Linux agent build                                   | Build with this public key instead of the signing key's                                          |
| `PK_DEPLOY_IMAGE`                      | `deploy:controller`                                 | Where your own builds go ([below](#your-own-builds)); also read from `deploy/local.env`          |
| `PK_CONTROLLER_URL`                    | `deploy:controller`, `update:tablets`               | Your controller's address; also read from `deploy/local.env`                                     |
| `PK_LOCAL_ENV`                         | `deploy:*`, `update:tablets`                        | The settings file to read instead of `deploy/local.env`, e.g. in a private repo of your own      |
| `PK_DEMO_DEVICES`, `PK_DEMO_PASSWORD`  | `demo`                                              | Number of simulated tablets (default 3) and the admin password (default `panelkeeper`)           |

## Upgrading

Read [CHANGELOG.md](../CHANGELOG.md) first, then:

```sh
docker compose pull && docker compose up -d
```

The controller restarts: tablets reconnect within seconds, and you log in again (sessions are kept
in memory). The `:0.5` tag follows the 0.5.x releases; change it in the compose file for a new minor
version. An installation from before 0.5 needs no other change: a password hash and an update key in
its settings stay in force.

## The admin password

**Settings → Admin password** changes it. If you forgot it:

```sh
docker compose exec panelkeeper forget-password
docker compose restart panelkeeper
docker compose logs panelkeeper      # a new one-time code
```

**In the settings instead.** With `PK_ADMIN_PASSWORD_HASH` in `controller.env`, that password counts
and the browser can't change it. `docker compose exec panelkeeper hash-password` asks for a password
and prints the line; `docker compose up -d` applies it (`restart` doesn't read the file again). Remove
the line to go over to the browser: the next start shows a one-time code.

A hash from an earlier release keeps working. One that starts with `scrypt:32768:8:1:` is easier to
guess than one made now, and a later release stops reading those that start with `$argon2id$`: choose
the password again to replace either.

## Backups

The controller writes a consistent copy of its database to `data/backups/panelkeeper-<date>.db` at
start-up and every 24 hours, and keeps the last seven. Back up the folder with the compose file, the
settings and `data/` with whatever you use.
[Getting started](../docs/getting-started.md#back-it-up-and-restore-it) says how to restore it; without
the `https` Compose file, also run `sudo chown -R 1000:1000 data`.

Your update signing keys are not on the controller, and need a backup of their own
([docs/updates.md](../docs/updates.md)).

## Your own builds

To run a controller built from your checkout instead of a release, build the image yourself
(`docker build -t panelkeeper .` in the repo root, or the `build:` line in the compose file).
`pnpm deploy:controller` automates that for a controller that pulls its image from a registry:

1. In `deploy/local.env` (gitignored): `PK_DEPLOY_IMAGE=<registry>/<name>` and
   `PK_CONTROLLER_URL=<PK_PUBLIC_URL>`. Point the compose file's `image:` at
   `<registry>/<name>:latest`, and have the controller's machine pull it regularly
   (`docker compose pull -q && docker compose up -d` every few minutes, or Watchtower).
2. Sign Docker in to the registry once (`docker login <registry>`). For `ghcr.io` the command uses
   the GitHub CLI's sign-in instead, which needs the `write:packages` scope
   (`gh auth refresh -h github.com -s write:packages`).
3. `pnpm deploy:controller` builds what is in your folder, committed or not, tries it once, pushes it
   as `:<build>`, makes that `:latest` in the registry, and waits until the controller's `/healthz`
   reports the new build. It builds for `linux/amd64`; for a Raspberry Pi or another ARM machine add
   `--platform linux/arm64`. `--rollback <build>` puts an earlier build back; `--dry-run` pushes
   nothing; `--image` and `--controller` override `deploy/local.env`.
   Docker may run on another machine (`DOCKER_HOST`, or a container with the host's Docker socket
   mounted), also on the controller's own: the trial run is checked from inside its own container,
   and the local `:latest` is left to the scheduled pull.

To keep your settings out of this checkout altogether, for example in a private repo that has this
one as a git submodule, set `PK_LOCAL_ENV` to that file's path, and `PK_SIGNING_KEY` to your key
(the API token is kept next to it).
