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
output) are not interrupted on an RTMP input; on an SRT input they reconnect too,
because [Goryu ends their pulls](4-reliability.md#shared-encodes). Workaround: none needed;
the history records are expected after an input outage.

## Limits of the one SRT server

- **No fallback SRT port.** Goryu is the only SRT server, so while it is down no SRT input
  works. RTMP keeps running; an encoder that can do RTMP can use the same key, accepted
  10 s after the SRT server stopped answering.
- **An SRT encoder on a replaced key stays connected.** After a key is regenerated or a
  pipeline deleted, Goryu cannot be told to disconnect it: it looks healthy on the encoder
  until it drops by itself, then it is refused. Nothing reads its stream. An RTMP encoder
  is disconnected at once. Workaround: restart the encoder with the new URL.
- **A passphrase reset needs Bunryu restarted.** Restart `bunryu.service`, which takes Goryu
  along (or reboot). If Goryu restarts alone it runs the new passphrase while the app keeps
  the old one, and SRT Switchers fail with `Input/output error`.
- **An automatic switch from a dead SRT input takes about 13 s** and may restart outputs: the
  old Switcher's FFmpeg, blocked in its read, takes 5 s to end. A copy output keeps its
  FFmpeg if the destination accepts the gap, but a shared encode is restarted, because SRS
  cuts its publish after 5 s. An SRT encoder that dies without closing takes about 5 s more,
  which can pass Goryu's 10 s wait for a publisher and restart the outputs too (calculated,
  not observed).

## A switch from an SRT input is cut mid-GOP

The Switcher republishes the input's packets without a GOP cache, and Goryu keeps none,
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

The Main and Backup tabs show each input's own probe, bitrate and health verdict, but the SRT per-link health, SRT link alerts and leg history are kept per pipeline, not per input:
they follow the on-air input, so they describe it only, and the SRT details modal
shows the on-air one. A standby input has no keyframe check and no re-probe button, and a
standby input that stops or weakens is shown on its tab only, never as a pipeline alert.
Workaround: switch to the input to see its SRT links, or watch its tab's dot.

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
start them again. The cause is a race in SRS (ossrs/srs#4449), which the pinned SRS has
fixed except for an SRT input while its publish hook is slow, as while the server starts
([what is still at risk](../4-reference/3-design-decisions.md#a-stream-srs-receives-but-does-not-serve-is-found-from-srss-byte-counts-and-its-publisher-reconnected)).

Details in
[the 2026-11-30 report](../../fail-reports/2026-11-30-srs-accepts-publisher-but-serves-no-media.md)
and
[the 2026-10-25 one](../../fail-reports/2026-10-25-shared-encode-unreadable-youtube-outputs-failing.md),
and in
[the design decision](../4-reference/3-design-decisions.md#a-stream-srs-receives-but-does-not-serve-is-found-from-srss-byte-counts-and-its-publisher-reconnected).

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

**How it's avoided:** SRT inputs never reach SRS, which has no SRT server configured.

- Goryu serves them as they came, over SRT,
  which keeps every audio track and the original timestamps.
- Wherever RTMP is needed, FFmpeg does the conversion.
- The HLS preview is generated by the app's own FFmpeg, not by SRS's native HLS.
- RTMP inputs are unaffected and are pulled over RTMP.

See [Design decisions](../4-reference/3-design-decisions.md#keep-srss-srt_to_rtmp-off-ffmpeg-converts-srt-inputs).
