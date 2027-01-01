# Docker

Docker is the quickest way to try Bunryu. The image is for testing, demos
and development; it is not a supported production deployment. Production servers
use the [native install](3-install.md), which runs SRS and Goryu as a separate,
restricted user under systemd. The image runs on a laptop or a test machine; it does
not get that hardening and the [security review](../3-operations/6-security-review.md)
does not cover it.

## Quick start

Run the published image (the latest release; `:edge` is the newest `master`):

```bash
docker run -d --name bunryu --platform linux/amd64 --restart unless-stopped \
  -p 8080:8080 -p 1935:1935 -p 10081:10081/udp \
  -v bunryu-data:/data ghcr.io/live-miracles/bunryu
docker logs bunryu 2>&1 | grep -A3 "generated the dashboard password"
```

Open `http://localhost:8080`, log in with the password the log shows, create a
pipeline and [publish](../2-usage/1-publishing.md) to it. To choose the password
yourself, add `-e BUNRYU_DASHBOARD_PASSWORD='choose-a-long-password'` on the first start
(see [Secrets](#details)). To upgrade, `docker pull ghcr.io/live-miracles/bunryu`, then
remove the container and run it again; the data stays in the volume.

No camera or local FFmpeg? Run the image's own FFmpeg as a test source
(create the pipeline with the input type **RTMP**; `<stream-key>` is from its panel; stop it with Ctrl+C):

```bash
docker exec bunryu ffmpeg -re -f lavfi -i testsrc2=size=1280x720:rate=30 \
  -f lavfi -i sine=frequency=440 \
  -c:v libx264 -preset veryfast -b:v 2500k -pix_fmt yuv420p -g 60 \
  -c:a aac -b:a 128k \
  -f flv rtmp://localhost:1935/live/<stream-key>
```

The image is x86_64 only. On Apple Silicon Macs and other ARM hosts it runs
emulated, which is for trying and developing only; run production on Linux x86_64
(see [Details](#details)).

## Details

The image bundles the control plane, SRS, goryu and the same
pinned FFmpeg build as the native installer (x86_64 only). On an ARM host such
as an Apple Silicon Mac, `compose.yaml` makes Docker emulate it (with plain
`docker build` and `docker run`, add `--platform linux/amd64`); that is slower, so
use it only to try or develop Bunryu. See
[why there is no ARM image](../4-reference/3-design-decisions.md#the-docker-image-is-x86_64-only-arm-hosts-run-it-emulated-for-development).
One container runs
all three processes under a small supervisor (`docker/entrypoint.sh`) that
keeps the native startup order: SRS starts only after `/api/ready` answers,
each process is restarted 2 s after it exits, and every start and exit is
logged with its status. That includes a failure only an operator can fix, such as a
database of another schema version: the control plane logs why on every restart and SRS
and Goryu wait. After an upgrade that changes the schema, start over with an empty volume
(`docker compose down -v`).

To build the image from a clone instead, for example to try a change:

```bash
git clone https://github.com/live-miracles/bunryu
cd bunryu
docker compose up -d                 # build and start (compose.yaml)
docker compose logs -f bunryu        # all three processes log here
docker compose down                  # stop; data stays in the volume
```

`compose.yaml` takes `BUNRYU_DASHBOARD_PASSWORD` and `BUNRYU_RTMP_PORT` from the
environment, for example `BUNRYU_DASHBOARD_PASSWORD='choose-a-long-password' docker compose up -d`.

- **Data**: everything persistent is in the `/data` volume: `db.sqlite`,
  `bunryu.json`, the generated `srs.conf` / `goryu.json`, the
  [media folder](../2-usage/3-media.md), HLS previews and diagnostics. On every start the SRS and Goryu configs are
  refreshed from the image and keep their SRT passphrase, like a reinstall;
  `bunryu.json` keeps any setting you added and gets only the port and paths
  set.
- **Secrets**: on the first start (an empty `/data` volume) the dashboard password is
  `BUNRYU_DASHBOARD_PASSWORD` if you set it (at least 12 characters, otherwise the
  container stops with an error). If you don't, the container generates a random one and
  prints it once in its log; it is not written to a file, so a later start does not show
  it again. Only its hash is stored, in the database. Change it in **Settings → Change
  Password**, or if it is lost, see
  [Authentication](../3-operations/1-security.md#authentication). A password you
  set yourself is never logged. The container also generates a random SRT passphrase.
- **Public host**: set **Settings → Public Host** to the address encoders use,
  so the dashboard's publish URLs are correct.
- **RTMP port**: 1935. For another one, start with `BUNRYU_RTMP_PORT=<port> docker compose up -d`
  (or put the variable in `.env`, so later starts keep it), or with
  `docker run -e BUNRYU_RTMP_PORT=<port> -p <port>:<port> …`. The published port and the
  variable must be the same, or the dashboard's publish URLs are wrong. Editing
  `/data/srs.conf` has no effect: it is written again on every start.
- **Limitations**: the dashboard's SRS/Goryu/app log viewers read journald, so
  they are empty in Docker; use `docker logs bunryu`. A diagnostic report
  lacks those logs too, and the system parts whose command the image does not have; its
  manifest lists what is missing. The version panel
  shows the commit as `unknown`. Goryu needs UDP port 10081
  published as above. The image can't raise the kernel's UDP buffer ceiling;
  see [UDP buffer ceiling](../3-operations/3-configuration.md#udp-buffer-ceiling).
