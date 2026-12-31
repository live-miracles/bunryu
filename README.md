<img src="public/logo.png" alt="Bunryu logo" width="96" align="right">

# Bunryu

_Bunryu (分流, "branching flow"): one live stream, many destinations._

[![CI](https://github.com/live-miracles/bunryu/actions/workflows/ci.yml/badge.svg)](https://github.com/live-miracles/bunryu/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Website](https://img.shields.io/badge/website-live--miracles.github.io-blue.svg)](https://live-miracles.github.io/projects/bunryu/)

**Self-hosted restreaming server built for reliability, for live events that run for many hours.** Take inputs over RTMP, SRT and bonded SRT, and forward each one to many RTMP/RTMPS/SRT destinations (YouTube, Facebook, Twitch, CDNs) from one Linux server. Watchdogs restart a failed output without affecting the others.

**Who it's for:** teams that run many live inputs and need each one forwarded to many destinations for hours, on a server they control. **Who it isn't for:** viewers' playback (no player, WebRTC or HLS delivery), hardware encoding, ARM or Windows hosts, or a hosted multistreaming service with accounts and billing ([when not to use it](docs/1-getting-started/5-comparison.md#when-not-to-use-bunryu)).

Built on official [SRS](https://github.com/ossrs/srs) for RTMP ingest, [`goryu`](https://github.com/live-miracles/goryu) for SRT ingest (plain and bonded), and FFmpeg for outputs, with a Node.js + TypeScript control plane, web dashboard and REST API.

| [Install](docs/1-getting-started/3-install.md) | [Try with Docker](docs/1-getting-started/2-docker.md) | [Documentation](docs/README.md) |
| ---------------------------------------------- | ----------------------------------------------------- | ------------------------------- |

![Bunryu walkthrough: add a group, create a pipeline in it, publish a stream to it, preview the live input, add three destinations, start them, fold a group, then open the Overview with host charts and every input and output](.github/assets/how-it-works.gif)

_How it works in under a minute: a group, one input, three destinations, then the Overview. The control plane, SRS and FFmpeg are real; the destinations are local test receivers, not live platforms. The previews on this page play an excerpt of [Sintel](https://durian.blender.org/) (© Blender Foundation, [CC BY 3.0](https://durian.blender.org/sharing/)), cropped and re-encoded._

![Bunryu dashboard: pipelines in groups, and one with its live preview and six running outputs](.github/assets/pipeline-view.jpg)

## Features

- [Ingest](docs/2-usage/1-publishing.md) over RTMP, SRT and bonded SRT, with stream-key authorization and passphrase-protected SRT.
- [Forward](docs/2-usage/2-outputs.md) each input to many RTMP, RTMPS or SRT destinations: no fixed limit, tested with 50 inputs and 500 outputs per server. Copy-mode (passthrough) outputs cost almost no CPU.
- [Transcode](docs/2-usage/2-outputs.md#video-encoding) a few outputs to 720p, 1080p or a rotated vertical feed for Shorts/Reels, and [select audio tracks](docs/2-usage/2-outputs.md#audio) per output, including multi-track SRT outputs. Outputs that need the same encode [share one FFmpeg](docs/2-usage/2-outputs.md#shared-encodes), so ten 720p outputs cost one encode, not ten.
- [Record](docs/2-usage/4-recording.md) what a pipeline sends into files on the server, without re-encoding.
- Watch everything in a live dashboard: HLS preview, ffprobe media details, bitrates, host and per-process CPU/RAM/network charts, and copy-ready publish URLs, and it stays readable with 50 inputs and 500 outputs ([measured](docs/1-getting-started/4-sizing.md#the-dashboard-at-the-supported-ceiling)).
- Stay reliable through long events: [watchdogs, isolated outputs, safe restarts and post-incident evidence](#built-for-reliability).

![Overview page with host charts and per-process resources](.github/assets/overview.jpg)

![The dashboard with 50 inputs and 500 outputs: pipelines in five groups; two inputs drop, and the totals, the affected pipelines and the Issues tab show it](.github/assets/dashboard-problems.gif)

_50 inputs and 500 outputs in one dashboard. The control plane, SRS and inputs are real; the outputs are simulated, so no FFmpeg load is shown ([details](docs/1-getting-started/4-sizing.md#the-dashboard-at-the-supported-ceiling))._

## Built for reliability

A live event can't be restarted. Bunryu assumes something will go wrong (a destination stalls, an encoder drops, a process runs out of memory) and is built so the failure stays small, fixes itself where that is safe, and is explained afterwards.

![A publisher disconnects and returns: the dashboard flags the six affected outputs, then they recover on their own](.github/assets/outage-recovery.gif)

_Main Stage's encoder drops for a few seconds. The other pipelines keep running, and the affected outputs restart by themselves when the input returns. The control plane, SRS and FFmpeg are real; the destinations are local test receivers._

- **Isolated:** each output is its own FFmpeg process. A frozen, refusing or non-reading destination, a dropped input or a crashed FFmpeg doesn't touch the other outputs or pipelines.
- **Bounded recovery:** [watchdogs](docs/3-operations/4-reliability.md) restart stuck outputs with limits, so a bad destination can't cause a restart storm.
- **Safe startup:** SRS accepts publishes only once the control plane is ready, and a service restart or host reboot comes back from SQLite without manual steps.
- **Accurate state:** inputs and outputs don't stay "running" in the dashboard after a disconnect, crash or restart.
- **Evidence:** per-output History, rotated diagnostics, and [incident write-ups](fail-reports/README.md) of real failures and their fixes.
- **Small and boring:** no media code of our own. SRS, libsrt and FFmpeg do the media work, and the control plane is about 12,000 lines of TypeScript; it costs some efficiency ([why](docs/1-getting-started/5-comparison.md#design-approach)).

These paths are exercised with fault-injection scenarios (a frozen destination, one that never reads, one that refuses connections, output churn, a publisher outage, an SRS crash, a CPU-saturated host and a soak with 50 healthy outputs). No software can promise that nothing fails: see [Known issues](docs/3-operations/5-known-issues.md) and the [supported capacity](docs/1-getting-started/1-introduction.md#capacity-and-limits) for what Bunryu does not cover.

## Quick start

Try it with Docker (for testing and demos, not production):

```bash
docker run -d --name bunryu --platform linux/amd64 \
  -p 8080:8080 -p 1935:1935 -p 10081:10081/udp \
  -v bunryu-data:/data ghcr.io/live-miracles/bunryu
docker logs bunryu 2>&1 | grep -A3 "generated the dashboard password"
```

Open `http://localhost:8080`, log in with the password the log shows (or set your own with `-e BUNRYU_DASHBOARD_PASSWORD='…'` on the first start), create a pipeline and publish to the URL the dashboard shows. No camera? [Publish a test card](docs/2-usage/1-publishing.md#without-a-camera-file-or-destination) with FFmpeg.

Install on a server (Ubuntu 24.04 or Debian 13 or newer, x86_64, systemd; Ubuntu 24.04 LTS recommended), the supported setup for production:

```bash
sudo git clone https://github.com/live-miracles/bunryu /opt/bunryu
sudo BUNRYU_DASHBOARD_PASSWORD='choose-a-long-password' bash /opt/bunryu/scripts/server-install.sh
```

The installer needs the initial dashboard password on a fresh install and never prints one. See [Native install](docs/1-getting-started/3-install.md) for firewall ports, updates and the SRT passphrase, and [Remote access](docs/3-operations/2-remote-access.md) for reaching the dashboard securely.

## Documentation

- **Getting started:** [Introduction](docs/1-getting-started/1-introduction.md) · [Docker](docs/1-getting-started/2-docker.md) · [Native install](docs/1-getting-started/3-install.md) · [Comparison with alternatives](docs/1-getting-started/5-comparison.md)
- **Usage:** [Publishing](docs/2-usage/1-publishing.md) · [Outputs](docs/2-usage/2-outputs.md) · [Media](docs/2-usage/3-media.md)
- **Operations:** [Security](docs/3-operations/1-security.md) · [Remote access](docs/3-operations/2-remote-access.md) · [Configuration](docs/3-operations/3-configuration.md) · [Reliability](docs/3-operations/4-reliability.md) · [Known issues](docs/3-operations/5-known-issues.md)
- **Reference:** [REST API](docs/4-reference/1-api.md) · [Development](docs/4-reference/2-development.md)

## Help

Ask questions and share ideas in [Discussions](https://github.com/live-miracles/bunryu/discussions). Report bugs as [issues](https://github.com/live-miracles/bunryu/issues/new/choose).

## License

[MIT](LICENSE). SRS, goryu and FFmpeg are separate projects under their own licenses.
