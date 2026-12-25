# Incident: A video gap in the input crashed a shared encode, and a second gap left A/V out of sync

- **Date:** 2026-12-19 (times below are IST, UTC+05:30)
- **Component:** SRT input, shared encode FFmpeg, its two outputs, dashboard
- **Trigger:** Video stopped reaching FFmpeg while audio continued, twice within a minute. The encoder had lost the correct signal on its SDI input.
- **Impact:** Pipeline 8, outputs to YouTube and VdoCipher. They were down for about 30 seconds (14:36:39 to 14:37:09), then had audio and video out of step from 14:37:25 until a manual restart at 15:00:08 (about 23 minutes). No other pipeline logged a failure.

Deployed version: commit `6959613` (package 3.3.0), FFmpeg 7.1.4.

## Summary

The encoder's SDI input for this pipeline lost its 1080p50 signal twice and received 1080i59.94
instead. The encoder is set up for 1080p50, so it sent the audio but no video. The likely reason is
that vMix, the source of that signal, was closed for a moment (not confirmed).

The pipeline's two destination outputs read one shared encode (copy video, one audio track).

1. Video stopped while audio continued. FFmpeg holds audio back for up to 10 s
   (`max_interleave_delta`) while it waits for video, so the shared encode sent nothing to SRS.
2. SRS drops a publisher that sends nothing for 5 s. The broken pipe ended the shared encode,
   and both outputs were restarted.
3. The restarted encode found audio but no usable video for about 18 s, then started cleanly.
4. At 14:37:25 the video timestamps jumped 11.457 s ahead of the audio. This is above FFmpeg's
   10 s `dts_delta_threshold`, so FFmpeg "corrected" it with the one time offset that audio and
   video share. It then flipped that offset on nearly every packet, about 40 times a second,
   and wrote video about 10.8 s out of step with audio.
5. The operator restarted the shared encode by hand, which cleared it.

The crash and restart did not cause the timestamp problem: the second gap did. Without the
crash, the first and longer gap would very likely have left the old process stuck the same way.

## Timeline

| Time (IST)           | Event                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| 12:51                | Input live: bonded SRT, two links, 1280x720 at 25 fps.                                            |
| 14:36:24             | Encoder: 1080p50 lost on SDI input 3; from 14:36:25 it detects 1080i59.94. First gap starts.      |
| 14:36:39             | SRS: `publish timeout 5000ms` on the shared encode's publish.                                     |
| 14:36:41             | Shared encode exits with code 224 (`Broken pipe`); both outputs are restarted.                    |
| 14:36:42 to 14:37:00 | Restarted encode finds no video parameters (`unspecified size`) and exits with code 234.          |
| 14:36:58             | Encoder: 1080p50 is back, for 9 seconds.                                                          |
| 14:37:01 to 14:37:09 | Shared encode and both outputs start again.                                                       |
| 14:37:07             | Encoder: 1080p50 lost again, mostly 1080i59.94. Second gap starts.                                |
| 14:37:21             | Encoder: 1080p50 is back for good.                                                                |
| 14:37:25             | Timestamp discontinuity flood begins on the shared encode: video +11.457 s, audio delta -10.81 s. |
| 14:38:05 to 14:38:10 | Outputs marked recovered, with the flood still running.                                           |
| 15:00:08             | Operator restarts the shared encode (`restarted by user`). 55,560 warnings by then. Flood stops.  |

The problem was first reported as happening around 15:15; the logs put it at the times above.

## Evidence

Shared encode warnings, 14:37 to 15:00 (`ffmpeg-timestamp-warning-summary` and the stderr tail
in `diagnostics-2026-12-19.jsonl`), repeating in pairs:

```text
[vist#0:1/h264 @ 0x...] timestamp discontinuity (stream id=102): 10810700, new offset= -11457251
[aist#0:0/aac @ 0x...] timestamp discontinuity (stream id=101): -10810700, new offset= -646551
```

SRS journal (`journalctl -u 'srs*'`):

```text
14:36:39 serve error code=1011(SocketTimeout) ... rtmp: publish timeout 5000ms, nb_msgs=445141
```

Restarted shared encode, 14:36:42 to 14:37:00:

```text
Could not find codec parameters for stream 1 (Video: h264, none): unspecified size
```

Server side (`health-snapshot`, once a minute):

- The input stayed connected, with no unrecovered packet loss (`recvDropTotal` 0), no UDP drops
  and no input alerts.
- The SRT server forwarded 17,380 to 17,471 packets every minute, gap minutes included, at
  about 3.0 to 3.4 Mbps. The encoder sends at a constant bitrate (`rcMode` CBR), so a steady
  input bitrate does not show that video was in it.

Encoder (AJA Bridge Live, its own log for this channel, read on 2026-12-25):

```text
14:36:24.745 No valid input video format detected
14:36:25.499 Reporting detected input video format for ( width: 1920, height: 1080, scanRate: 59.94, scan: interlaced
14:36:25.499 Video standard changed and the new parameters don't match the parameters configured
```

- The second gap lasted 13.7 s. The encoder set its clock back by 2.3 s in total during it, which
  leaves 11.4 s: the 11.457 s jump that FFmpeg reported.
- The other three SDI inputs on the same card had no signal loss at that time. The encoder's system
  log has no error, and nobody changed its settings that day.

### What is fact, inference and unknown

- **Seen in logs:** the publish timeout, the crash, the missing video parameters after the
  restart, the 11.457 s video jump, and the manual restart.
- **Also seen in logs:** the encoder losing 1080p50 on this input and detecting 1080i59.94, in both
  gaps. The video was therefore missing before it reached Bunryu.
- **Likely, not confirmed:** vMix was closed for a moment. Its signal goes through an AJA Kona card
  and a video mixer to the encoder, and the operator believes that chain gives 1080i59.94 when vMix
  is not running. The wrong format held steady for 30 s, which fits this better than a bad cable.
- **Unknown:** what viewers saw on the platforms was not checked.

## Dashboard

From the deployed code and the health data, not from a screenshot: the output cards showed an
error from 14:36:41 to 14:38:10. After that they looked healthy, and only the "Shared encodes"
row showed a warning, with the raw FFmpeg discontinuity text. It did not say that the outputs
were out of sync or that a restart would fix it.

## Reproduction and fix

Reproduced with the same FFmpeg build (7.1.4) and the app's own command: after a 25 s video gap
the output was silent for 10 s and ended with audio and video 25 s apart. A live SRT input with an
18 s gap, through a shared encode on the test stack (current `master`, SRS 7), gave the same
warning flood; the encode was not dropped by SRS in that run, so the crash itself was not
reproduced live.

Two changes, both on `master`:

- `-max_interleave_delta 1000000` where the video is copied (`src/utils/ffmpeg.ts`): the output is
  silent for 1 s instead of 10 s in a gap, so SRS does not drop it.
- The watchdog restarts an FFmpeg that is provably stuck out of sync (`src/utils/avDesync.ts`),
  about 15 to 20 s after the video returns.

The same warnings also appear when an output is fine, so they do not trigger a restart by
themselves. `-dts_delta_threshold 30` was tried first and dropped: it made that harmless case go out
of sync. The measurements and limits are in
[design decisions](../docs/4-reference/3-design-decisions.md#an-output-is-restarted-for-being-out-of-sync-only-when-a-gap-in-one-stream-proves-it).

## Findings and follow-ups

1. **Encoder logs (done):** the video was lost before the encoder, see above.
   **Signal chain (open, outside this repo):** close vMix when no event is live and see whether the
   encoder detects 1080i59.94. If so, set the Kona card and the mixer output to stay at 1080p50.
2. **Silence in a gap (done, not deployed):** see above. Video encodes and Switchers still hold
   the audio for up to 10 s.
3. **Automatic recovery (done, not deployed):** see above. The
   [2026-10-04 report](2026-10-04-srt-reconnect-av-timestamp-discontinuity-flood.md) decided
   against a restart on the warnings alone, which still holds.
4. **Dashboard (done, not deployed):** the warning says in plain words that audio and video may be
   out of sync and what to restart, and a shared encode's warning also shows on the outputs that
   read it.

## Status

The fix is implemented and tested on `master`, not deployed. The signal chain test in follow-up 1 is open.
