# Security review

This page is the security assessment of Bunryu for reviewers. It states what the system
exposes and what protects it, then lists the points a review is likely to raise, each
with the reason it is accepted, what limits the risk and when to revisit it. The controls
themselves are described in [Security](1-security.md); this page links to them instead of
repeating them.

Scope: the Node.js control plane (REST API and dashboard), its use of SRS, the Goryu SRT
server and FFmpeg, and the native installer, which is the supported production deployment.
Version 3.1.0, reviewed November 2026.

Out of scope: the Docker image (`Dockerfile`, `compose.yaml`, `docker/`). It is for
testing, demos and development, not production ([Docker](../1-getting-started/2-docker.md)),
and does not get the native install's service users and systemd hardening. Its
defaults, such as publishing the dashboard port on every interface, are not findings.

## System and trust boundaries

| Listener                        | Exposure                                                                                                           | Protection                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Dashboard and API, `8080/tcp`   | Not opened by the installer. Meant to be reached through a zero-trust tunnel ([Remote access](2-remote-access.md)) | Tunnel identity check, then the dashboard password and a session cookie      |
| RTMP ingest, `1935/tcp`         | Reachable by encoders; the recommended setup allows only their IPs in the cloud firewall                           | Per-pipeline stream key checked by SRS's `on_publish` hook; playback refused |
| SRT ingest, `10081/udp`         | Reachable by encoders; allowlisted like RTMP where the encoders' IPs are fixed                                     | Passphrase checked at the handshake, then the same stream key check          |
| Goryu's readers, `10008/udp`    | Loopback only                                                                                                      | Goryu binds it to `127.0.0.1`; no passphrase                                 |
| SRS HTTP API, `1985/tcp`        | Loopback only                                                                                                      | Bound to `127.0.0.1` in `srs.conf`                                           |
| SRS and Goryu hooks, `8082/tcp` | Loopback only                                                                                                      | Bound to `127.0.0.1`; a separate listener from the dashboard                 |
| Goryu status, `8081/tcp`        | Loopback only                                                                                                      | Goryu binds it to `127.0.0.1`; read by the app only                          |

Outbound connections: one FFmpeg per output to the destinations the operator configures,
and, if set up, one HTTPS report a minute to Key Vault.

What an attacker would want, in order of value: the stream keys and destination URLs
(a destination URL can contain a platform's own stream key, which lets someone broadcast
as the organisation), the SRT passphrase, the dashboard password, and the ability to
interrupt a live stream.

| Actor                                            | What they can reach                                   | Main limit                                                                                        |
| ------------------------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Internet scanner                                 | Ingest ports, and the dashboard port if it is exposed | Unknown keys and apps are refused before any stream starts; login is rate limited                 |
| Publisher with a valid key                       | One pipeline's input                                  | The key only authorises publishing to its own pipeline; the public ports cannot play streams back |
| Holder of the dashboard password                 | Everything in the dashboard                           | One role by design (see the first point below)                                                    |
| Compromised media component (SRS, Goryu, FFmpeg) | The service user's files                              | See the installer point below                                                                     |

## Controls in place

| Area                | Control                                                                                                                                                                                                                                                                                                                                                                       | Detail                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Authentication      | scrypt password hash (the password is never stored in a file), 12-character minimum when set or changed, 7-day sessions stored as SHA-256 hashes, revoked on password change and logout                                                                                                                                                                                       | [Security](1-security.md#authentication)     |
| Brute force         | 5 failures a minute per client (IPv6 grouped by /64), then a 5-minute block; scrypt runs off the event loop                                                                                                                                                                                                                                                                   | [Security](1-security.md)                    |
| Cross-site requests | `SameSite=Strict` cookie, JSON-only bodies, and a browser-declared cross-site write is refused                                                                                                                                                                                                                                                                                | [Security](1-security.md)                    |
| Browser hardening   | A Content-Security-Policy that runs only the dashboard's own scripts; frame, sniffing, referrer, device-feature and cross-origin-embedding headers; HSTS over TLS; API answers are `no-store`; the dashboard escapes everything it renders                                                                                                                                    | [Security](1-security.md)                    |
| Input validation    | Bounded names, URLs and counts; destination schemes limited to `rtmp`, `rtmps` and `srt`; arguments passed to FFmpeg as an argument list, never through a shell                                                                                                                                                                                                               | [Security](1-security.md)                    |
| Outbound policy     | Destinations are not restricted; an unlikely address and a restream loop are marked on the output card. The Key Vault link refuses link-local and unspecified addresses, by what the host resolves to                                                                                                                                                                         | [Security](1-security.md)                    |
| Process isolation   | FFmpeg gets a minimal environment; the three services run as an unprivileged user; the application tree is root-owned                                                                                                                                                                                                                                                         | [Security](1-security.md)                    |
| Ingest              | Per-server random SRT passphrase, per-pipeline stream keys of 128 random bits, publish and play hooks; a valid key is accepted over both protocols, but only the [input type](../2-usage/1-publishing.md#input-type) is read, non-default RTMP port                                                                                                                           | [Security](1-security.md)                    |
| Media files         | Signed-in users only; a file name cannot leave the [media folder](../2-usage/3-media.md), symlinks and hidden files are not served, an upload is at most 32 MiB a request and refused at 95% disk use; ffprobe, the preview and a pipeline's video input (the Switcher) open a video with the `file` protocol only, and the video input names a plain file name of the folder | `src/services/media.ts`                      |
| Data access         | One embedded SQLite database; every query is parameterised and the only dynamic SQL is a column list built from constants                                                                                                                                                                                                                                                     | `src/db/index.ts`                            |
| Secrets at rest     | No secret has a default on a production install; the database is mode 600 and the configuration directory mode 750                                                                                                                                                                                                                                                            | [Install](../1-getting-started/3-install.md) |
| Supply chain        | SRS, Goryu and FFmpeg pinned with SHA-256 checks; FFmpeg is [our own build](../4-reference/3-design-decisions.md#our-own-ffmpeg-build-sends-youtube-larger-rtmp-chunks) of the upstream source with one small patch; `npm ci` with integrity hashes; Dependabot for npm, GitHub Actions and the Docker base images; CodeQL; every GitHub Action pinned to a commit            | `.github/`                                   |
| Resilience          | A malformed request, a failed output or an uncaught error does not stop the server; restart and watchdog loops are bounded                                                                                                                                                                                                                                                    | [Reliability](4-reliability.md)              |

Unauthenticated routes are `/api/ready` (a bare `{"ok":true}`), `/api/auth/login`, the
login page and the static dashboard files, which contain no secrets. Every other `/api`
route, and the HLS previews, require a session.

## Points a review may raise

### One shared password, no accounts, roles or MFA

The dashboard has a single password and every signed-in user can do everything. This is
intended for a small crew running one live event, where per-user accounts would add
a user store to maintain and a way to lock the team out mid-event. The identity layer is
the zero-trust tunnel, which provides per-person authentication, MFA and audit; the
password is a second factor behind it. Sessions can be revoked all at once by
changing the password. Revisit if the dashboard must be operated by people with different
privileges.

### The application does not terminate TLS

The server listens on plain HTTP. TLS is provided by the tunnel or reverse proxy in front
of it, and the session cookie gets `Secure` and HSTS is sent when the request arrived over
TLS. A direct exposure of port 8080 without a proxy would send the password in clear text,
which is why the installer does not open it and the documentation says to keep it closed.

### The Content-Security-Policy allows inline style attributes

The dashboard runs only its own script files: the policy refuses inline script, inline
event handlers and `eval`, and any other origin for scripts, API calls or media, and a test
fails the build if an inline handler or script reappears in the pages or in the markup the
dashboard builds. Inline `style` attributes stay allowed (`style-src-attr`), because the
markup sets a few and a style cannot run script; `blob:` is allowed only for the preview
player's media and worker. Every value from the server is still escaped before it reaches
HTML, so the policy is a second line of defence, not the only one.

### Defaults in the repository

`npm run dev` seeds a fresh development database with the password `admin`, and
`goryu.json` ships a public SRT passphrase. They exist so a first run from a checkout works without
setup, and the password can be changed straight away in Settings. Neither reaches a
production system:

- The installer refuses to run without a dashboard password you supply, and never
  generates, prints or defaults one. The Docker image, which the review does not cover and
  which is for trying Bunryu, generates a random password and prints it once in the container
  log when none is supplied.
- The installer replaces the SRT passphrase with a per-server random value.
- A production start that still has the public or an empty passphrase logs a warning.

### Ingest over RTMP is not encrypted and its only credential is the stream key

RTMP carries the key and the video in clear text, as the protocol does. Each pipeline has
its own key, an unknown key or an app other than `live` is refused before anything is
forwarded. For links that cross an untrusted network the same input accepts SRT, which is
encrypted with a per-server passphrase checked at the handshake. The RTMP port is the
standard 1935 unless the operator sets another; the port is not a protection, as a scan finds any.

A pipeline with backup on takes a second name for its backup encoder, `back_<key>`, with the
same secret and the same handling: refused unless the pipeline has backup on, retired by
deleting the pipeline as below, and masked in the dashboard except for the `back_` prefix.
Its Switcher stream, `swch_<key>`, is accepted only from this host
([below](#with-backup-on-the-switcher-stream-is-accepted-from-loopback-not-from-the-switcher-alone)).

A valid key is accepted over RTMP and SRT whatever the input's type. A publisher on the other
protocol is ignored: it stays connected and uses incoming bandwidth, but nothing reads its stream, it
cannot disturb the one on air or an output, and the dashboard and the pipeline log show it with its
address when known. An SRT encoder also needs the passphrase; an RTMP one gets in with the key alone
on an input set to SRT, so a passphrase does not keep such publishers off the server.

A leaked key is retired by [replacing its pipeline](../2-usage/1-publishing.md#the-stream-key):
a key never changes, and works until its pipeline is deleted. Nothing reads it
from then on, and new connections with it are refused as an unknown key and
listed in the rejected publishers. Whoever still publishes with it stays
connected, using incoming bandwidth, until it drops by itself ([known issues](5-known-issues.md));
restarting its server (`srs.service` for RTMP, `goryu.service` for SRT) ends it, and every other
live stream of that server with it. A key belongs
to one pipeline and goes away with it; a pipeline created later gets a new random key, never
a deleted one's. Deleting is refused while the pipeline's outputs run, so the operator
chooses the moment, and the encoder has to be given the new pipeline's key. The recommended setup also
accepts publishes only from the encoders' IPs ([Denial of service](#denial-of-service)).

### RTMPS output certificates are not verified

FFmpeg's default for `rtmps://` destinations is not to verify the server certificate, and
Bunryu keeps that default. The risk is an attacker on the network path between the server
and a streaming platform who presents their own certificate and reads the stream key. It is
accepted for three reasons:

- Outputs leave from a server in a data centre, so the attacker needs a position on the
  provider or platform side of the path (a BGP or DNS hijack, a compromised network
  provider), not on a venue's network.
- Most destinations in use are plain `rtmp://`, which sends the stream key in clear text
  to anyone on the same path without any certificate. Verifying RTMPS alone would not
  change what such an attacker can obtain; moving a destination to `rtmps://` where the
  platform offers it protects more than verification would.
- A verification failure (a platform's certificate chain change, an outdated CA bundle,
  how the pinned static FFmpeg finds certificates) stops a live output, which is the worse
  failure in the middle of an event.

The output environment already passes `SSL_CERT_FILE` and `SSL_CERT_DIR`, so verification
can be switched on later. Revisit if outputs move mostly to RTMPS, or when verification
has been tested against the platforms in use. See [Design decisions](../4-reference/3-design-decisions.md#give-up-on-a-blocked-rtmprtmps-destination-with-an-output--rw_timeout).

### The server connects to destinations an operator types in

An output URL makes the server open a connection, so a stolen session could aim it at
internal hosts, this server's own ports or a link-local address (cloud metadata). This is
accepted and only marked on the output's card. The connection speaks RTMP or SRT, not HTTP, and
only FFmpeg's own error text comes back, so it cannot be used to read the content of internal
services; it can tell whether a port is open. Private LAN addresses were always allowed, because
pushing to a venue encoder or a local media server is a real use. Key Vault reports are
HTTPS requests that carry a token, so their link still refuses link-local and unspecified
addresses, judged by what the name resolves to when it is saved, and redirects are refused.

### SRT listener outputs accept connections

An output whose SRT URL has `mode=listener` does not connect out: FFmpeg opens a UDP port
on the server and sends the pipeline's stream to whoever connects to it, with no stream
key and with no passphrase unless the URL sets `passphrase=`. It is allowed because some
receivers can only call in, such as a decoder that runs only as an SRT caller. Only a
signed-in operator can create one, and the port is reachable only where the host or cloud
firewall opens it; the [documented firewall ports](../1-getting-started/3-install.md#firewall-ports)
include none for outputs. An operator who opens such a port should set a passphrase in
the URL. Revisit if listener outputs are used on hosts with an open firewall.

### Secrets visible to a signed-in user and in the logs

The dashboard shows publish URLs and the SRT passphrase to any signed-in user, because
configuring an encoder needs them (they are masked by default and revealed for a few
seconds). Logs, the output History and the diagnostics files keep FFmpeg's error text
as it is, including destination URLs. This is deliberate: a redacted log cannot explain
why an output failed during an incident. The logs are private to the server and to its
operators, are rotated and size-capped, and the documentation says to redact before
copying any of them elsewhere. They leave the server in two ways: in the report sent to Key
Vault, where destinations are only an HMAC hash and error text is redacted, and in a diagnostic
report, which is not redacted.

### A diagnostic report takes unredacted logs off the server

Any signed-in user can download a [diagnostic report](../4-reference/1-api.md#diagnostic-report), so
that developers can explain a failure without SSH access. It holds the diagnostics, the
journals, the pipelines and outputs with their stream keys and destination URLs, and the
process list with FFmpeg's command lines. It is not redacted for the same reason the logs are
not. Most of it is what a signed-in user can already see; new to them are the complete journals
and the host's processes and sockets.

What limits the risk: the state is an explicit list of fields, never a copy of the database, so
the password hash, the sessions and the Key Vault secret stay out, as do the config files,
process environments and core dumps. The filename ends in `CONTAINS-SECRETS`, the
[documentation](1-security.md) says to send it privately and what to change if one leaks, and
each download is recorded in the diagnostics. The temporary folder is readable by the service user
only and is deleted when the download ends. Revisit if signed-in users stop being equally
trusted.

### Secrets in process arguments

An FFmpeg process receives the input URL and the destination URL as arguments (the Switcher of an
SRT pipeline and an SRT destination include the SRT passphrase), so any local account on the host can read them from
the process list. There is no way to pass them through an option file or environment
variable to FFmpeg's network protocols without losing the URL-based configuration, and the
server is meant to be a dedicated machine with no untrusted local users. The installer
also passes the SRT passphrase to short-lived helper commands, for
seconds. The dashboard password only ever travels in the environment, never in arguments.

### SRT streams can be read by any process on this host

Goryu serves SRT inputs on `127.0.0.1:10008` without a passphrase, so a local process that
knows a stream key can read that input. It is not reachable from outside, and the public
SRT port takes publishers only. SRS, for RTMP, likewise allows playback from this host only.

### With backup on, the Switcher stream is accepted from loopback, not from the Switcher alone

With backup on, the process that copies the on-air input (the Switcher, an FFmpeg of the
dashboard's user) publishes it over loopback as `swch_<key>`, and the pipeline's outputs read that
stream. The publish hooks of SRS and Goryu accept the name only from this host and only while the
pipeline has backup on. A hook gets the connection's address and nothing else, so it cannot tell the
Switcher from any other publisher on this host, such as an output that restreams into this server on
`localhost`. An outside encoder is refused. Such a local publisher can take the name while no
Switcher is publishing it. This limitation is accepted.

What such a publisher can do is what the holder of any stream key can do: feed that one pipeline.
The key is shown only in the dashboard behind its login, and outside encoders need the passphrase.
While another publisher holds the name, the Switcher fails and the pipeline shows a
`switcher-failing` error.
Restream loop detection treats `back_<key>` and `swch_<key>` as the pipeline's own, so an output
of the same pipeline pointed at them is marked on its card; an output of another pipeline competes
with the Switcher for the name. The Switcher's command line has the stream key in it, as every
output's does. Revisit if the Switcher needs a credential of its own (a second key, or a source port
the hook checks).

### The dashboard and FFmpeg share one user

SRS and Goryu parse traffic from the internet before any stream key is checked, so they
run as their own user, `bunryu-media`, which can read only their two configuration files.
Their units hide the data directory, drop every capability, allow only ordinary system
calls, refuse memory that is both writable and executable and make the rest of the system
read-only. The dashboard and the FFmpeg processes it starts run as `bunryu`, which owns
the database. FFmpeg parses the media a publisher sends, but only after SRS has accepted
its stream key. The dashboard's unit has `NoNewPrivileges`, `ProtectSystem=full`,
`PrivateTmp` and write access limited to the data and configuration directories;
restricting it further would need testing with every FFmpeg path. The service user can
also read the system journal, which is how the dashboard shows the three services' logs.

### The installer runs as root and trusts what it fetches

The installer is run by an administrator. It installs Node.js from the NodeSource
repository, updates the application from the repository's default branch (unless run with
`SKIP_PULL=y`, which installs the checked-out version) and installs the
npm dependencies. In the configuration and data directories, which the service user owns,
root only creates the two directories; every file inside is read, written and given its mode
as the service user. A link that user plants there therefore reaches nothing it could not
already write. The media binaries are fetched at pinned versions and verified by
SHA-256, and `npm ci` runs with install scripts disabled apart from the one native module the
application needs. The remaining trust is in the project's own repository and in the
NodeSource script, the same trust a package-manager install of any server software places
in its source.

### The login limit is per client address

The five-failure limit is keyed on the client address. Behind a proxy with
`trust_proxy` unset, everyone shares the proxy's address and a few mistyped passwords
lock the dashboard for five minutes. This is the safer failure: a guessing flood cannot
be spread across spoofed headers, and ingest and the running outputs are not affected.
The remote-access guide sets `trust_proxy` for the tunnel. Even then the forwarded
address is used only on a connection from loopback, where the tunnel runs, so a client
that reaches the port directly cannot choose its own address with an `X-Forwarded-For`
header, and a forwarded value that is not an IP address is ignored.

A process that is already running on the server can connect from loopback and send a new
forwarded address with each attempt, so with `trust_proxy` set the limit does not apply to
it. This is accepted: it needs code running on the host (a compromised SRS or Goryu, say),
and at the rate scrypt allows, a long random password cannot be guessed anyway; a password
of that kind is the control here. A second, shared limit for every forwarded login was
considered and rejected, because such a process could use it to lock everyone using the
tunnel out of the login page.

### Sessions last seven days and have no idle timeout

A session is valid for seven days from login so an operator is not signed out during a
multi-day event. Sessions are stored only as hashes, are revoked by logout and by a
password change, and the cookie is `HttpOnly` and `SameSite=Strict`.

### A signed-in user can upload files and fill the disk

An operator uploads videos of any size, and the server does not check their content before FFmpeg
and ffprobe parse them, as the service user. The extension is checked, the folder is never served
as web content (downloads are attachments), and a file is opened with the `file` protocol only,
so a playlist saved as a video cannot make the server fetch a network address. Uploads stop at
95% disk use so the database and outputs keep their space; files copied over SSH and an
unfinished upload also count. There is no per-file or folder quota.

### The database is not encrypted

The SQLite database holds the stream keys, destination URLs and the password hash. It
is readable only by the service user and root. Encryption at rest is the job of the
host's disk encryption, which cloud virtual machines provide by default; an application-level key
would have to be stored on the same machine.

### Recordings are kept unencrypted on the server

An operator can have a pipeline [recorded](../2-usage/4-recording.md) into the media folder
beside the database, which the service user owns and SRS and Goryu cannot read. The files hold
what was streamed and are not encrypted or deleted by themselves; the disk encryption of the
host applies, as for the database. A pipeline's name is part of the file name, with path
separators and a leading dot replaced. Recording stops at 95% disk use, so it cannot fill the
disk under the database.

### Denial of service

SRS's connection cap (1000) on the ingest ports is shared by every
client, including the server's own FFmpeg processes on loopback. Idle connections that never
publish count against it (SRS closes one after about 30 s, and the host can open it again).
So that one host cannot fill it and stop encoders and outputs from reconnecting, the native
install limits each source address to 200 connections on the RTMP port
([the design decision](../4-reference/3-design-decisions.md#limit-rtmp-connections-per-source-address-with-nftables)).
This does not stop an attack from many addresses, does not cover the SRT ports, and is absent
in Docker. The recommended production setup still opens the ingest ports only to the encoders'
IPs in the cloud firewall
([Install](../1-getting-started/3-install.md#firewall-ports)). Banning addresses from
the logs with fail2ban is not used; see
[the design decision](../4-reference/3-design-decisions.md#dont-ban-abusive-ingest-clients-with-fail2ban). For a large
or high-risk event, put a provider DDoS layer or an ingest edge in front of the origin.

The limit is not a ban: an address is refused only while it holds 200 open connections, and
is accepted again as soon as some close, so there is nothing to unban. If an encoder seems to
be refused by it, the **Refused RTMP connections** section of Server Logs names the address,
and on the host:

```bash
sudo ss -tn state established '( sport = :1935 )'    # who holds RTMP connections
sudo nft list set inet bunryu rtmp_sources           # addresses the limit is counting
sudo nft delete table inet bunryu                    # lift the limit now
```

Deleting the table does not interrupt streams. The limit comes back the next time SRS starts
(a reboot or an update). To load it without restarting SRS, which would drop every stream, run
`sudo nft -D rtmp_port=1935 -f /opt/bunryu/rtmp-limit.nft`. Use the server's own RTMP port in
these commands if it is not 1935.

The other unauthenticated surfaces are bounded. A flood of refused publishes is counted
in a fixed-size structure and logged once a minute per key, with the stream name cut to
128 characters; allowed publishes are logged once every 10 seconds per pipeline, so a
publisher that reconnects in a loop cannot flood the logs either. Login attempts are rate limited and their hashing does not block the
event loop. Request bodies are capped at 1 MB, an upload chunk at 32 MiB. The dashboard is sized for about ten
clients; authenticated API calls are not rate limited because the users are the operators.
The heaviest one, the diagnostic report, runs one at a time and at the lowest CPU priority.

### Third-party components

The application has three runtime npm dependencies (Express, compression and
better-sqlite3), and `npm audit --omit=dev` reports no known vulnerabilities. The dashboard
ships one vendored library, hls.js, which only parses playlists produced by the
application's own FFmpeg on the same origin. SRS is an official static build, so it
receives no distribution patches; it is updated by changing the pinned version in the
installer. The pins are listed in [Install](../1-getting-started/3-install.md).
