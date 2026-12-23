# Known issues

## The Overview is one long page

The Overview lists every input and then every output in one scrolling page (about 32
screens at 500 outputs). Search matches names only, not destinations or statuses.

**Workaround:** open **Status**, which shows every pipeline and output as dots on about one
screen; or search by name, use the **Issues** tab, or open the pipeline from the sidebar: its
view shows only its own outputs. Sidebar groups keep the pipeline list short.

## Short CPU spikes from host package inventory checks every 10 min

On GCP Ubuntu hosts, `google-osconfig-agent.service` may periodically run
`apt-get update` / package inventory checks and briefly consume a large fraction
of one vCPU. On a 4-vCPU VM this can show up as a ~25% CPU spike. This is host
maintenance noise, not a restream pipeline failure.

Temporary live-event mitigation, cleared automatically on reboot:

```bash
sudo systemctl stop google-osconfig-agent.service
sudo systemctl mask --runtime google-osconfig-agent.service
```

If Ubuntu Pro APT/ESM jobs are also noisy:

```bash
sudo systemctl mask --runtime apt-news.service esm-cache.service
```

This temporarily affects GCP OS patch/inventory reporting or Ubuntu Pro update
messaging; re-enable after the event or reboot.

## An input outage over 5 s makes shared encodes restart when the input returns

SRS closes an RTMP publisher, a shared encode among them, that sends no data for 5 s. After an input drops for
longer than that, SRS closes the internal publish of each
[shared encode](../2-usage/2-outputs.md#shared-encodes) on that pipeline. Each
encode fails with `Broken pipe` when the input comes back, restarts, and takes its
outputs with it, so every output that reads one records "Shared encode … failed: …
Broken pipe" and reconnects (measured: about 4 s after the input returned).
Everything recovers on its own and other pipelines are unaffected. Outputs that
read the input directly (plain copy, several tracks, or a recipe used by only one
output) are not interrupted on an RTMP input. On an SRT input, SRS 7.0's source also ends
every pull about 10 s after the publisher has gone (not observed on Bunryu). See
[Reliability](4-reliability.md#shared-encodes). Workaround: none needed; the
history records are expected after an input outage.

## A switch from an SRT input is cut mid-GOP

The Switcher republishes the input's packets without a GOP cache, and SRS keeps none for SRT,
so the first frames of a new SRT input after a switch start between keyframes. FFmpeg readers
log decoder errors (for example "non-existing PPS") and show broken picture until the next
keyframe, as long as the encoder's keyframe interval (2 s is typical). RTMP inputs start on
a keyframe. Outputs keep running either way. Workaround: a short keyframe interval on SRT encoders
that are switched. Not measured: a switch between SRT inputs with several audio tracks (the
Switcher probes SRT for 1 s and 500 kB, so a track that starts late can be missed), and whether every
RTMP/SRT reader type survives the swap, which was verified with the outputs' own FFmpeg only.

## An output that starts between two quick switches can keep the other input's format

Switching to an input of another format (same protocol) and back before that input's probe has
succeeded (a few seconds) shows the server no format change, so nothing is restarted. An output
that happened to start in between has the other input's codec headers. Workaround: restart that
output, or wait for the first switch to settle before switching back.

## A standby input of a pipeline with backup on is checked less than the on-air one

The Main and Backup tabs show each input's own probe, bitrate and health verdict, but the SRT
relay's per-link health, relay link alerts and leg history are kept per pipeline, not per input:
they follow the on-air input, so they describe it only, and the SRT details modal
shows the on-air one. A standby input has no keyframe check and no re-probe button, and a
standby input that stops or weakens is shown on its tab only, never as a pipeline alert.
Workaround: switch to the input to see its relay links, or watch its tab's dot.

## A stream can be accepted by SRS and still deliver nothing to readers

SRS can list a stream as publishing at its normal rate while sending **no media to
anything that plays it**: a player gets the handshake and the play status, then
nothing. The publisher itself is healthy. Seen twice:

- 2026-10-25: a [shared encode](../2-usage/2-outputs.md#shared-encodes) ran and wrote
  normally for 25 minutes while every output reading it (several YouTube keys) got no
  data, restarted about every 50 s and was stopped after 5 failed attempts. Pipelines
  started at the same moment with the same settings were fine.
- 2026-11-30: after a full restart of the services, one of ten inputs fed by another
  pipeline's outputs stayed red ("ffprobe did not detect a readable media stream").
  It repeated on every full restart, on a different input each time, and not when the
  publishers alone were restarted.

Bunryu now [finds it and reconnects the publisher](4-reliability.md#streams-srs-receives-but-does-not-serve):
the input shows a `stream-not-served` alert, and its publisher (an RTMP encoder, the relay's
publish of an SRT input, an output feeding the input, a shared encode) is disconnected so
that it publishes again.
Disconnecting the stuck publisher cleared it within 5 s in a test, and readers waiting
on the stream were then served without a restart. Workaround when that does not happen
(an encoder that does not reconnect by itself, or 3 reconnects that did not help): restart the encoder, or the output that feeds the input; for a shared
encode, stop every output of the pipeline, wait about 20 s until the encode stops, then
start them again. The cause is a race in SRS (ossrs/srs#4449):
a new stream's source can be removed from SRS's pool by its cleanup timer before
its publisher has finished publishing, so the publisher and every later player end
up on different sources. SRS 6.0 has it for RTMP and SRT, and the sightings above are
from 6.0. The pinned SRS 7.0 fixes it for RTMP. For SRT it keeps a new source only 3 s,
so an SRT stream is still hit when the `on_publish` hook takes longer than that; the hook
normally answers in 1-2 ms. Only a publish that finds no source in SRS is at risk (after
their publisher and players leave, SRS keeps an RTMP source about 2 minutes and an SRT
one 3 s): every stream after an SRS restart, an encoder going live or coming back after a
break, a shared encode starting. It is more likely when the `on_publish` hook is slow, as
while the server starts.

Measured on 2026-12-23 on a private SRS with the `on_publish` hook delayed, streams stuck
out of 20 per run:

| Hook delay | RTMP, 6.0-r3 | RTMP, 7.0-r0 | SRT, 6.0-r3 | SRT, 7.0-r0 |
| ---------- | -----------: | -----------: | ----------: | ----------: |
| 0 s        |            0 |            0 |           0 |           0 |
| 1.5 s      |           11 |            0 |          12 |           0 |
| 2.5 s      |           16 |            0 |          18 |           0 |
| 4 s        |           20 |            0 |          20 |         6-8 |

On 7.0-r0, RTMP also had none at 6 s, and SRT had none up to 2.9 s and 2 at 3.3 s.

Details in
[the 2026-11-30 report](../../fail-reports/2026-11-30-srs-accepts-publisher-but-serves-no-media.md)
and
[the 2026-10-25 one](../../fail-reports/2026-10-25-shared-encode-unreadable-youtube-outputs-failing.md),
and in
[the design decision](../4-reference/3-design-decisions.md#an-output-that-never-connected-is-reported-as-waiting-for-input-and-restarts-record-the-input-source).

## SRS `srt_to_rtmp` damages audio and video (avoided, not used)

SRS's native `srt_to_rtmp` remuxes an SRT publish into the RTMP layer so it can
be played back over RTMP. Testing on SRS 6.0-r2 found:

- **48 kHz AAC gets wrong frame timestamps**, which breaks the audio (SRS 7.0.192,
  in the pinned release, lists a fix, ossrs/srs#4786; not tested).
- **Video frames are dropped:** about 13 fps instead of 25 for a plain H.264
  stream.
- **Several audio tracks are interleaved** into the one RTMP audio track, so the
  audio is garbled rather than reduced to one track.
- **Non-AAC audio** leaves the RTMP side silent, while SRS logs a warning for
  every audio PES packet (tested with MP2; AC-3 and Opus fail the same codec
  check).

These were not tested again on the pinned SRS 7.0.

**How it's avoided:** `srt_to_rtmp` is turned **off** in `srs.conf`.

- SRT inputs stay in the native SRT/MPEG-TS domain and are pulled back over SRT,
  which keeps every audio track and the original timestamps.
- Wherever RTMP is needed, FFmpeg does the conversion.
- The HLS preview is generated by the app's own FFmpeg, not by SRS's native HLS.
- RTMP inputs are unaffected and are pulled over RTMP.

See [Design decisions](../4-reference/3-design-decisions.md#keep-srss-srt_to_rtmp-off-ffmpeg-converts-srt-inputs).

## SRS logs `SRTS_BROKEN` errors for every SRT play disconnect, including clean ones

The SRS log fills with `srt serve error code=6001(SrtIo)(SRT read or write failed) :
srt play recv thread : ... socket status=SRTS_BROKEN` at a steady background rate.
This is expected noise, not an incident: it fires on **every** teardown of an SRT
play (pull) connection — including the ffprobe media check this app runs when a
publisher connects to an SRT input, and its retries every
`FFPROBE_FAILED_REFRESH_MS` while that probe keeps failing — not just on
genuine connection failures.

Confirmed in SRS 6.0 source (`src/app/srs_app_srt_conn.cpp`,
`src/protocol/srs_protocol_srt.cpp`): `SrsMpegtsSrtConn::cycle()` logs at
`srs_error()` for any non-success return from the play loop, with no branch for
"peer closed cleanly" vs. "connection broke" — and the SRT recv thread treats any
non-timeout `read()` result (including a normal peer disconnect) as a hard error
that propagates up to that log call. `check_error()` just stringifies whatever
`srt_getsockstate()` reports at that instant, and libsrt sets a torn-down read-side
socket to `SRTS_BROKEN` regardless of how gracefully the peer closed.

By its source, SRS 7.0 logs this disconnect as a warning, `srt client disconnect peer.
ret=6001`, instead of an error, and a pull it ends itself because the publisher has gone
as `srt serve error code=6011(SrtSourceDisconnected)`. Neither was observed on Bunryu.

**No client-side fix exists.** SRT socket options like `linger` only affect
how the _closing side_ waits to flush unsent data — since ffprobe is a
receive-only client, they don't change what SRS observes or logs. This was
verified by adding `&linger=1` to the ffprobe pull URL and confirming SRS still
logged `SRTS_BROKEN` on every probe close. Fixing this would require patching
and rebuilding SRS itself.

**Mitigation:** filter `SRTS_BROKEN` / `srt play recv thread` lines out of log
monitoring/alerting rather than treating them as incidents.
