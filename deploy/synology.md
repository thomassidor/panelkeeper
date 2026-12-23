# Example: the controller on a Synology NAS

A worked example of [README.md](README.md) on a Synology NAS with DSM 7 and Container Manager
(any x86-64 or ARMv8 model that runs Container Manager). Replace the placeholders:

| Placeholder                       | Example                         |
| --------------------------------- | ------------------------------- |
| `<nas>`                           | `192.168.1.10`                  |
| `<name>`                          | `panelkeeper.home.example.com`  |
| `<lan>`, `<iot>`, `<vpn>` subnets | `192.168.1.0/24`, …             |

You need SSH for a few one-time steps: **Control Panel → Terminal & SNMP → Enable SSH service**,
then `ssh <your-dsm-user>@<nas>`. You can turn SSH off again afterwards.

## 1. Folder and settings

```sh
sudo mkdir -p /volume1/docker/panelkeeper/data
sudo chown 1000:1000 /volume1/docker/panelkeeper/data   # the container runs as uid 1000
```

Make `data/` and give it to uid 1000 _before_ the first start. If Docker makes the folder itself,
root owns it and the controller stops and says that it can't write there. If it still does after
the `chown`, the folder's Synology ACL (the `+` in `ls -l`) is in the way: `sudo synoacltool -del
data`, then `chown` again.

Copy [`docker-compose.yml`](docker-compose.yml) and [`controller.env.example`](controller.env.example)
to `/volume1/docker/panelkeeper/` (File Station works) and rename the second to `controller.env`. In
it, set `PK_PUBLIC_URL=https://<name>` and your time zone. In the compose file, change the volume to
`/volume1/docker/panelkeeper/data:/data`.

## 2. Start it

**Container Manager → Project → Create**: name `panelkeeper`, path `/docker/panelkeeper`, source
_Use existing docker-compose.yml_. Skip the Web Station page. The container is _healthy_ after about
ten seconds. If Container Manager says it _stopped unexpectedly_, read the log
(`sudo docker logs --tail 50 panelkeeper`): `Failed to load …/controller.env` means the file is
missing or has a hidden `.txt` extension.

The same log has the one-time code to choose your password with. Open `https://<name>` for that once
steps 3 to 5 are done; then the **Get started** list there checks them, and
[Getting started](../docs/getting-started.md#4-prepare-the-tablets-software) goes on with the tablet.

## 3. Reverse proxy

**Control Panel → Login Portal → Advanced → Reverse Proxy → Create**:

| Field                                  | Value                               |
| -------------------------------------- | ----------------------------------- |
| Source protocol / hostname / port      | HTTPS / `<name>` / 443              |
| Enable HSTS                            | on                                  |
| Access control profile                 | the LAN-only profile (below)        |
| Destination protocol / hostname / port | HTTP / `localhost` / 8470           |

Type `localhost` and `8470` into the destination fields: the grey values are only placeholders.
Then, in the same dialog, **Custom Header → Create → WebSocket**. Without it tablets enroll but
never come online.

**Access control profile** (**Login Portal → Advanced → Access Control Profile → Create**, before
the rule above). Rules apply top to bottom:

| Source IP or CIDR                   | Allow / Deny |
| ----------------------------------- | ------------ |
| `<lan>`                             | Allow        |
| `<iot>` (the tablets' network)      | Allow        |
| `<vpn>`, if you have one            | Allow        |
| _(empty: matches everything)_       | Deny         |

DSM doesn't accept `all` as a source; an empty field means everything.

If you run `pnpm deploy:controller` ([Your own builds](README.md#your-own-builds)) in a container on
the NAS itself, allow that container's Docker network too (`docker network inspect <network>` shows its
subnet, such as `172.20.0.0/16`). Otherwise the proxy answers its last check, whether the new build
runs, with 403.

With DSM's reverse proxy in front, `PK_TRUST_PROXY=true` must be set; `controller.env.example` has it.

## 4. Certificate

DSM can get a Let's Encrypt certificate itself (**Control Panel → Security → Certificate → Add**),
but only through an HTTP challenge, which needs port 80 open to the internet for that name. For a
name that only exists on your LAN, get one through a DNS-01 challenge instead, for example with
[acme.sh](https://github.com/acmesh-official/acme.sh) and your DNS provider's API, and import it.
A wildcard (`*.home.example.com`) covers any later app on the NAS too.

Then **Control Panel → Security → Certificate → Settings**: set the service `<name>` to that
certificate. DSM may list it with its self-signed default, `synology`: tablets don't trust that
one, so Linux tablets won't connect and Android setup fails.

## 5. DNS and firewall

- In your router's or DNS server's local records: `<name>` → `<nas>`. Tablets then never leave the
  LAN to find the controller, and the name needs no public record.
- Check that the tablets' network uses that DNS server.
- Firewall: allow the tablets' network → `<nas>` TCP 443, and nothing else from it to the NAS.
- Live video: Homey connects to `<nas>` TCP 8554 directly. If the DSM firewall is on, allow 8554
  from Homey's address. Never forward it on the router.

## 6. Updates

Upgrading by hand: **Container Manager → Project → panelkeeper → Action → Build**, or over SSH
`cd /volume1/docker/panelkeeper && sudo docker compose pull && sudo docker compose up -d`.

To follow the image by itself, **Control Panel → Task Scheduler → Create → Scheduled Task →
User-defined script**, user `root`, daily every hour (or every few minutes, for your own builds
pushed with `pnpm deploy:controller`):

```sh
cd /volume1/docker/panelkeeper && docker compose pull -q && docker compose up -d && docker image prune -f
```

`docker compose up -d` only recreates the container when the image is new. Tick _Send run details by
email … only when the script terminates abnormally_ (needs **Control Panel → Notification**), so you
hear when pulls stop working. A private registry needs `sudo docker login <registry>` as root first.

## 7. Backups

Include `/docker/panelkeeper` in a Hyper Backup task. The controller's own daily copies in
`data/backups/` are what to restore from ([README.md](README.md#backups)): a file backup of the live
database can be torn.
