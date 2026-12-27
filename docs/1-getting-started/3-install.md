# Native install

The native install is the supported way to run Bunryu in production; the
[Docker image](2-docker.md) is for testing and demos. It needs Ubuntu 24.04 or Debian 13 or newer on x86_64 and sets up three systemd services.
Use **Ubuntu 24.04 LTS** for a new server: it is the version CI tests on.
Ubuntu 22.04 and Debian 12 are too old for the Goryu it installs: the installer stops there before changing anything.

| Service          | Purpose                                                                    |
| ---------------- | -------------------------------------------------------------------------- |
| `srs.service`    | Native SRS binary, started as `/usr/local/bin/srs -c /etc/bunryu/srs.conf` |
| `goryu.service`  | SRT server (Goryu), started on UDP port 10081                              |
| `bunryu.service` | Node.js dashboard/API, started from `/opt/bunryu/dist/index.js`            |

The installer downloads the official SRS release binary and a pinned `goryu` binary from the standalone [`live-miracles/goryu`](https://github.com/live-miracles/goryu) GitHub releases.

Startup is ordered so the Node.js control plane is reachable before SRS accepts
publishes. `srs.service` waits for the unauthenticated readiness endpoint
`http://127.0.0.1:8080/api/ready` before starting; this prevents SRS publish
hooks from racing the dashboard/API process during boot. All three units restart
their process 2 s after it exits and never give up (`StartLimitIntervalSec=0`); see
[Reliability](../3-operations/4-reliability.md#watchdogs).

**Production install:**

```bash
sudo apt-get update -q && sudo apt-get install -y -q git  # in case git is not installed
sudo git clone https://github.com/live-miracles/bunryu /opt/bunryu
sudo bash /opt/bunryu/scripts/server-install.sh
```

A fresh install asks for the initial dashboard password (at least 12 characters) and
stores only its hash. For an unattended install, pass it as
`sudo BUNRYU_DASHBOARD_PASSWORD='choose-a-long-password' bash …`; without a terminal
or the variable, the installer stops before changing anything. It never generates or
prints a password. A re-run that keeps the existing database needs none.

**Set server timezone (optional, for readable log timestamps):**

SRS and journald log timestamps in the system's local timezone, which defaults to UTC on most fresh servers. Set it to your local timezone so log times make sense at a glance, e.g. for IST (Asia/Kolkata):

```bash
sudo timedatectl set-timezone Asia/Kolkata
```
List available timezone names with `timedatectl list-timezones`. No reboot is needed, but already-running services may have the old timezone cached in memory, so restart them to apply it to new log lines immediately:

```bash
sudo systemctl restart srs.service bunryu.service goryu.service
```

**Update an installed server:**

```bash
sudo bash /opt/bunryu/scripts/server-install.sh
```
The installer pulls the latest code before anything else and, if the installer
itself changed, restarts itself from the new copy, so one run applies the new
pinned versions, config and units. (An installer older than this behavior pulls
its own replacement halfway through and keeps running the old steps; run it a second
time once to move past it.)

If a release changed the database schema (there are no migrations), the installer
says so after pulling the code, before restarting anything; the running server is
untouched. In a terminal it asks whether to wipe the database (Enter wipes; a backup
copy is kept and pipelines have to be re-created, each with its
[input type](../2-usage/1-publishing.md#input-type)) and stops if you decline; without a
terminal it stops, and you re-run it with `WIPE_DB=y`. A database that still fits is kept without asking. See
[Configuration](../3-operations/3-configuration.md#database-schema-version).

### Install a specific version, or re-run without updating

Check out the version, then run the installer with `SKIP_PULL=y`. It installs what is
checked out in `/opt/bunryu`, with the SRS, Goryu and FFmpeg versions that version pins:

```bash
sudo git -C /opt/bunryu fetch origin --tags
sudo git -C /opt/bunryu checkout <tag or commit>
sudo SKIP_PULL=y bash /opt/bunryu/scripts/server-install.sh
```

On a fixed version, a run without `SKIP_PULL=y` stops instead of updating. To return to
the latest code, run `sudo git -C /opt/bunryu checkout master` and the normal update.
Going to a version with another database schema, older or newer, means wiping the
database, as above. Versions up to v3.3.0 do not know `SKIP_PULL`: from a checked-out tag
their installer stops with `HEAD does not point to a branch`.

**Stop services:**

```bash
sudo bash /opt/bunryu/scripts/server-down.sh
```

Open the dashboard: `http://SERVER_IP:8080` — log in with the password you gave the installer. Forgot it? `sudo bash /opt/bunryu/scripts/server-set-password.sh` sets a new one.

After the first login, set **Settings → Public Host** to the address your
encoders use, so the publish URLs shown in the dashboard are correct. To reach
the dashboard securely from outside, see [Remote access](../3-operations/2-remote-access.md).

## Upgrade from the SRS SRT port (10080)

Goryu is now the only SRT server: SRS takes RTMP only and nothing listens on `10080`.
Do this between events.

1. Before updating, keep what a rollback needs: copy `/var/lib/bunryu/db.sqlite` and
   `/etc/bunryu` somewhere safe (with the services stopped, so the database is whole),
   and note the commit that is installed (`git -C /opt/bunryu rev-parse HEAD`).
2. Update as above.
3. In every SRT encoder, set port `10081` and take the stream ID from the dashboard: the
   stream key alone, or `back_<key>`. An ID such as `#!::r=live/<key>,m=publish` is
   refused.
4. In every output (on this server or another) that pushes SRT to this server, change the
   address to the port and stream ID the dashboard shows. One still on `10080` fails with
   a connection error.
5. Close `10080/udp` in the cloud firewall and any host firewall, and make sure `10081/udp`
   is open to the encoders.

**To roll back**, stop the services (`server-down.sh`), install the noted commit
([Install a specific version](#install-a-specific-version-or-re-run-without-updating) above),
stop the services again, put the saved `db.sqlite` and `/etc/bunryu` back and start them.
Then give the encoders their old port and stream IDs again and reopen `10080/udp`.

## Firewall ports

Default ports from `srs.conf` and `goryu.json`:

| Port  | Protocol | Purpose                                          |
| ----- | -------- | ------------------------------------------------ |
| 1935  | TCP      | RTMP input ([another port](#rtmp-port))          |
| 10081 | UDP      | SRT input (bonded or plain, passphrase required) |
| 8080  | TCP      | Dashboard + API                                  |

Do **not** expose 8080 if the dashboard is served through a tunnel, or 8081 (Goryu
status). The SRS HTTP API (1985) is bound to `127.0.0.1` in `srs.conf`, and SRS's
publish/play hooks go to the app's separate loopback-only hook port (`hook_port`,
default **8082**), so neither can be reached from outside even with a permissive
firewall. The same goes for the port Goryu serves the SRT inputs on (`reader_port`,
**10008/udp**, no passphrase). None of them needs a firewall rule; check with `ss -tulnp`
after install that 1985, 8082 and 10008 listen only on `127.0.0.1`.

### RTMP port

A first install listens on 1935. To choose another port, on the first install or later, run
the installer with it:

```bash
sudo BUNRYU_RTMP_PORT=<port> bash /opt/bunryu/scripts/server-install.sh
```

Updates keep the port the server has, so give it only once. A server installed when the
default was 21935 stays on 21935. The port must be from 1024 to 32767 and not one Bunryu uses
itself (1985, 8080, 8081, 8082). Don't edit `srs.conf` instead: the
[connection limit](../4-reference/3-design-decisions.md#limit-rtmp-connections-per-source-address-with-nftables)
would stay on the old port until the installer runs.

Changing it disconnects every RTMP encoder, so do it between events: open the new port in the
cloud firewall, run the installer, then change the port in every encoder and in every output
that pushes RTMP to this server.

### Allow only your encoders' IPs (recommended)

On a cloud server, open the ingest ports (1935, 10081) only to the public IPs your
encoders publish from, in the provider's firewall (on GCP, a VPC firewall rule with those
source ranges). This is the recommended production setup: SRS's connection limit is shared by every client,
including the server's own FFmpeg processes, and hosts that hold enough
connections open could block encoders from reconnecting. The installer limits each source
address to 200 connections on the RTMP port
([why](../4-reference/3-design-decisions.md#limit-rtmp-connections-per-source-address-with-nftables)),
which stops a single host but not many. The allowlist keeps
everyone else off the ingest ports. Before you turn it on:

- Add every network an encoder publishes from: the venue's line, a backup line and
  each SRT bonding leg. Cellular legs usually change IP, so if you cannot list them,
  leave the SRT port open (it needs the passphrase) and allowlist only the RTMP
  port.
- An encoder that is not on the list gets a refused or timed-out connection, with no
  sign of the cause in the dashboard. Keep the addresses in one rule that the event
  crew knows how to edit, and add a new venue's IP before the event.

## SRS and SRT server config

The repository copies both runtime config files during install:

- `/etc/bunryu/srs.conf`
- `/etc/bunryu/goryu.json`

The app's own `/etc/bunryu/bunryu.json` (the unit sets `BUNRYU_CONFIG` to it) is updated, not replaced: the installer sets only `port` and the file paths, and removes a `dashboard_password` an older version left there. Any other setting you add, such as `trust_proxy` or watchdog values, stays across updates. A file that is not valid JSON is replaced by a new one, with a notice.

SRS only reads its config at startup, and Goryu only reads its
JSON config file at startup.

The repo's `goryu.json` ships a public default SRT passphrase; on first install the
installer generates a random per-server secret and writes it there. On reinstall it
leaves the passphrase exactly as deployed. Goryu rejects a publisher without the
passphrase at the handshake; the dashboard's SRT publish URLs include it. The app's own
FFmpeg processes read the inputs on Goryu's loopback `reader_port`, which needs none.

To replace it with a new random one, use **Reset** under **SRT Passphrase** in
Settings. The button is greyed out, with the reason, while any output is not stopped. Otherwise it writes the
new value to `goryu.json` and shows a banner on every page. Goryu reads the file only at
startup, so reboot the server (or restart the container) afterwards, then update
the SRT URL in every encoder. Until then Goryu and the dashboard keep the old
passphrase. The banner clears when the app starts again.

To set your own or disable it, edit `goryu.json` by hand and restart Goryu and the
app. An empty value (`"passphrase": ""`) disables the passphrase check entirely.

Ingest is further locked down by HTTP hooks handled by the app: SRS's
`on_publish` and Goryu's `publish_hook` reject unknown stream keys, and SRS's `on_play`
rejects any play not from loopback (only the app's own FFmpeg ever pulls streams), so the public
ports are ingest-only. See
[Design decisions](../4-reference/3-design-decisions.md#dont-ban-abusive-ingest-clients-with-fail2ban) for why rejected attempts are logged
but not converted into firewall bans.
