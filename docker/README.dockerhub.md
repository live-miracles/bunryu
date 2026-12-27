# Bunryu

**Bunryu (分流, "branching flow")** is a self-hosted restreaming server for long
live events. It takes inputs over RTMP, SRT and bonded SRT and forwards each one
to many RTMP/RTMPS/SRT destinations (YouTube, Facebook, Twitch, CDNs), with
watchdogs that restart a failed output without affecting the others.

- Source, issues and full documentation: https://github.com/live-miracles/bunryu
- Website: https://live-miracles.github.io/projects/bunryu/

This image bundles the control plane, SRS, goryu and a pinned
FFmpeg build (linux/amd64). It is the quickest way to try Bunryu; long-running
production servers use the native systemd install.

## Run

```bash
docker run -d --name bunryu --restart unless-stopped \
  -p 8080:8080 -p 1935:1935 -p 10081:10081/udp \
  -v bunryu-data:/data nandisha0/bunryu:latest
docker logs bunryu 2>&1 | grep -A3 "generated the dashboard password"
```

Open `http://localhost:8080`, log in with the password the log shows (printed once, on
the first start), create a pipeline and publish to the URL the dashboard shows. To
choose the password yourself, add `-e BUNRYU_DASHBOARD_PASSWORD='choose-a-long-password'`.

| Port  | Protocol | Purpose                |
| ----- | -------- | ---------------------- |
| 8080  | TCP      | Dashboard and REST API |
| 1935  | TCP      | RTMP input             |
| 10081 | UDP      | SRT input              |

To use another RTMP port, set it in the container too, so the dashboard shows the right
URLs: `-e BUNRYU_RTMP_PORT=<port> -p <port>:<port>`.

Everything persistent (database, config, generated passphrase, diagnostics)
lives in the `/data` volume.

## Tags

- `latest`, `X.Y.Z`, `X.Y`: releases
- `edge`: the current `master` branch

The same images are published as `ghcr.io/live-miracles/bunryu`.
