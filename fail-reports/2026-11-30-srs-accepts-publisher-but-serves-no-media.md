# Incident: SRS accepted a publisher and its players but delivered no media to them, on about one stream in ten after a full restart

- **Date:** 2026-11-30 (times below are IST, UTC+05:30; the diagnostics file uses UTC)
- **Component:** SRS (RTMP play path of a stream whose publisher is healthy), input probe, input status
- **Trigger:** `server-install.sh` restarted the whole stack on the production VM (14:07). One of the ten loopback inputs (pipeline 11, "Track 5") went red and stayed red. The same state was then reproduced on demand by restarting the three services in the installer's order.
- **Impact:** On the test VM only. One input per restart (pipeline 11, then 15, then 10) showed "ffprobe did not detect a readable media stream" and would have starved any output reading it. The publisher feeding it, its output ffmpeg, ran normally and was not affected, and neither were the other nine inputs.

## Summary

For one stream per full restart, SRS lists the stream as publishing at the normal rate (about 8 Mbps, codecs and age the same as its healthy siblings) but sends **no media to any player**. A player gets the RTMP handshake and `Play.Start`, then nothing: no metadata, no codec headers, no frames. Bunryu's ffprobe times out on every attempt, the input stays red, and the failure persists until the publisher's connection is restarted.

Four full restarts in one afternoon each left one stream stuck (pipelines 11, 15, 10 and 11 again). Sixty simultaneous output restarts with SRS left running produced none. The same symptom, seen once and not understood, is in [the 2026-10-25 report](2026-10-25-shared-encode-unreadable-youtube-outputs-failing.md) (a shared encode that readers could not read). It is not the fault of [2026-11-28](2026-11-28-shared-encode-audio-distortion.md), where the audio went wrong inside an FFmpeg process.

The packet captures and syscall traces show that the hook, the player and the publisher all behave correctly, and that SRS simply does not forward the stream's data to the player's connection. The cause inside SRS is not established.

Versions on the VM: Bunryu `3db18d3` (the stack was restarted, not reinstalled, after that), SRS 6.0.195 (it identifies itself so in the handshake), FFmpeg 7.1.4.

## Timeline

Pipeline 4 receives the bonded SRT input and ten of its outputs push copies, each with one audio track re-encoded, into loopback RTMP inputs: pipelines 5, 6, 7 and 10 to 16 ("Track 1" to "Track 10").

| Time (IST) | Event |
|---|---|
| 14:07:06 | `server-install.sh` restarts the stack. |
| 14:07:12 | The ten outputs of pipeline 4 start within 1 s, all logging the usual `non-existing PPS 0 referenced` start-up burst. |
| 14:07:16 | SRS allows pipeline 11's publish (`publish-allowed`, `suppressed: 0`: one publish). It goes live at 14:07:21. |
| 14:07:37 - 14:14:16 | Nine ffprobe attempts on pipeline 11, every one a timeout after 15 s with empty stderr. The input is red. |
| 14:09 - 14:14 | By hand: SRS shows the stream publishing normally; an ffprobe or ffmpeg play hangs and is killed; the same on pipelines 5, 10 and 12 returns in under 1 s. The ffmpeg trace ends at `Sending play command`. |
| 14:14:43 | The publisher of pipeline 11 (output `4-6`) is stopped by hand with SIGTERM. Its retry loop restarts it 1 s later, the input goes live at 14:14:51, and a probe succeeds in 311 ms. |
| 14:31:28 - 14:33:08 | Six rounds, each stopping all ten outputs of pipeline 4 at once and letting them restart (SRS and the input left running). A probe of every Track stream after each round: **60 of 60 ok**. |
| 14:33:54 | Round 1 of a **full restart in the installer's order** (stop goryu, srs, bunryu; start bunryu, srs, goryu). 10 of 10 Track streams publish after 18 s. **Pipeline 15 hangs.** State left alone and captured (below). |
| 14:44:24 | A second full restart. **Pipeline 10 hangs**; its publish was allowed at 14:44:36.0 and its first probe started 0.4 s later (pipeline 11's started 5 s after its publish, so the delay is not what decides it). |
| 14:44 - 15:00 | The publisher of the stuck pipeline 10 is disconnected through SRS's own API (`DELETE /api/v1/clients/<id>`). Its output ffmpeg reconnects as a new SRS client within 5 s and a probe succeeds in 1.6 s. |
| 15:09:04 | A fourth full restart, with ten ffmpeg readers (like outputs) attached to the Track streams 8 s after they publish. **Pipeline 11 hangs.** Its reader had been sent 4 KB; the other nine readers about 31 MB each. The stuck publisher is disconnected through SRS's API; 20 s later the **same, never restarted reader** has been sent 11.6 MB and a fresh probe succeeds. |

## Evidence

From `/var/lib/bunryu/diagnostics/diagnostics-2026-11-30.jsonl` (`publish-allowed`, `input-transition`, `media-probe-failed`, `ffmpeg-input-info`, `ffmpeg-exited`), the `bunryu` and `srs` journals, SRS's HTTP API on the VM, and captures taken on the VM with `tcpdump` and `strace`.

**The publisher is healthy and SRS knows it.**

- `/api/v1/streams` for the stuck pipeline 15 and the healthy pipeline 12, same minute: publishing, 28,865 and 28,924 frames, the same video (H.264 Main 1920x1080) and audio (AAC) records, the publisher alive 594 s on both, 584 and 586 MB received.
- The output ffmpeg feeding the stuck pipeline 11 (`4-6`) used about 7% CPU, logged nothing after its start-up burst, and its `ffmpeg-input-info` (ten AAC streams at 48 kHz stereo, H.264 Main, the same stream mapping) is identical to the healthy outputs'. It was not reading its input any differently.

**The hook is fine.**

- A capture of loopback port 8082 during a play of the stuck stream: SRS sends `POST /api/srs/on_play` and the control plane answers `{"code":0}` 2 ms later, the same as for a healthy stream. (An early `strace` suggested SRS never read the answer. That was an artefact of how split `read` lines were filtered.)

**SRS accepts the play and sends no media.**

- A capture of the player's own connection to SRS. The handshake, `connect`, `createStream` and `play` exchange is the same for both streams up to the `Play.Start` status. On the healthy stream SRS then sends about 49 KB bursts: 71 packets and 3.49 MB in 3 s. On the stuck stream it sends **nothing more**: 6 packets and 4,438 bytes in total, all control messages.
- `/api/v1/clients` agrees: a player attached to the stuck stream shows `send_bytes: 4438` while the stream receives 8 Mbps.
- ffmpeg at `-loglevel trace` stops at `Sending play command`; ffprobe is killed at its timeout with empty output.
- Syscalls of SRS's main thread (`strace` on accept, connect, read, write) show the player accepted, the hook called and answered, and no sign of a queue backlog: every socket queue was empty (SRS was idle, not blocked).

**Reproduction.**

| Trigger | Streams | Stuck |
|---|---|---|
| Install at 14:07 | 10 | 1 (pipeline 11) |
| Full restart 14:33 | 10 | 1 (pipeline 15) |
| Full restart 14:44 | 10 | 1 (pipeline 10) |
| Full restart 15:09, readers attached | 10 | 1 (pipeline 11) |
| Stopping all ten publishers at once, 6 times, SRS running | 60 | 0 |

What differs is that a full restart gives SRS new stream objects, all created within a second of each other.

**Recovery.** Stopping the publisher (SIGTERM, retried 1 s later) cleared pipeline 11. Disconnecting pipeline 10's publisher from SRS's API cleared it within 5 s. No gap with no readers was needed. In the fourth restart a reader that was already waiting on the stuck stream (same SRS client, 31 s old, 4,438 bytes sent) was sent 11.6 MB within 20 s of the publisher's disconnect, without being restarted: a reader waits and is served by the next publisher session, so outputs reading the stream need no restart of their own.

## Why SRS is the source

- Everything on the publisher side is healthy and the same as for streams that work: its output ffmpeg, its start-up lines, its codec records, its rate in SRS's statistics.
- The player side is correct as far as the protocol goes: the hook is answered and `Play.Start` is sent.
- What is missing is the forwarding of the publisher's data to a consumer of that stream. That is inside SRS, and a new publisher session for the same stream key (new SRS client) is enough to restore it.

## Unknowns

- **What state inside SRS this is.** A guess, not tested: the publisher and the players end up attached to different internal source objects for the same stream, so the players wait on a source that never receives data. The SRS source is in `../srs`; it has not been read for this yet, and whether SRS 8.x has fixed it is not checked.
- **Whether it only affects RTMP publishes.** All three stuck streams here, and the shared encode of 2026-10-25, were RTMP publishes by a local ffmpeg. Pipeline 4's own input, an SRT publish from the relay restarted the same way, was read normally by its ten outputs after every restart (not probed separately in the two test restarts).
- **Whether it needs a full restart.** 2026-10-25 happened without one, but with several inputs going live within seconds.
- **Why one stream in ten.** The delay between publish and first probe was 0.4 s once and 5 s once, so that does not decide it, and no other difference between the stuck and the healthy streams was found.
- Whether the SRS log at `trace` would show it: reloading the log level with SIGHUP did not take effect, and restarting SRS would have ended the state.

## Findings and follow-ups

1. **A reproduction and a capture recipe** (done). Restart the three services in the installer's order and probe every loopback stream about 15 s after they publish. To capture before recovering: SRS's `/api/v1/streams` and `/api/v1/clients` for the key, ffmpeg's trace of a play, `tcpdump` on loopback port 21935 filtered to the player's own port (found by the player's PID, not by process name) and on port 8082.
2. **Disconnecting the stuck publisher from SRS recovers it** (done, twice, by hand; the second time a reader already waiting on the stream recovered by itself). This works the same for a loopback publisher (its retry loop reconnects) and for an external encoder, provided the encoder reconnects by itself; that was not tested here.
3. **No detection or recovery in Bunryu** (open). The input shows as red, but the red says only that ffprobe failed, and nothing recovers it. The 2026-10-25 note asked to "revisit when the fault happens again and the records show where the bad state is": it is in SRS, and a plain publisher disconnect cures it, so the design held back there (a 20 s gap with no readers) is not needed.
4. **Read SRS for the cause** (open): the stream-source handling in `../srs` and in 8.x, to confirm or refute the two-source guess.
5. **Documented** (done): the [known issue](../docs/3-operations/5-known-issues.md#a-stream-can-be-accepted-by-srs-and-still-deliver-nothing-to-readers) now covers both occurrences and the workaround.
6. **Outside this repository:** an SRS issue, once the cause or a minimal reproduction is clear.

## Status

The cause is open. Evidence, reproduction, a recovery by hand and the known-issue entry are done. Nothing in Bunryu detects or recovers this yet. The VM has `3db18d3` and the two commits since (the restart rule for codec-header changes, `0aa07d8`) are not deployed there. The test scripts used were temporary and removed from the VM.
