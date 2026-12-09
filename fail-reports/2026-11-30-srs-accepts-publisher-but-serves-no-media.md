# Incident: SRS accepted a publisher and its players but delivered no media to them, on about one stream in ten after a full restart

- **Date:** 2026-11-30 (times below are IST, UTC+05:30; the diagnostics file uses UTC)
- **Component:** SRS (RTMP play path of a stream whose publisher is healthy), input probe, input status
- **Trigger:** `server-install.sh` restarted the whole stack on the production VM (14:07). One of the ten loopback inputs (pipeline 11, "Track 5") went red and stayed red. The same state was then reproduced on demand by restarting the three services in the installer's order.
- **Impact:** On the test VM only. One input per restart (pipeline 11, then 15, then 10) showed "ffprobe did not detect a readable media stream" and would have starved any output reading it. The publisher feeding it, its output ffmpeg, ran normally and was not affected, and neither were the other nine inputs.

## Summary

For one stream per full restart, SRS lists the stream as publishing at the normal rate (about 8 Mbps, codecs and age the same as its healthy siblings) but sends **no media to any player**. A player gets the RTMP handshake and `Play.Start`, then nothing: no metadata, no codec headers, no frames. Bunryu's ffprobe times out on every attempt, the input stays red, and the failure persists until the publisher's connection is restarted.

Four full restarts in one afternoon each left one stream stuck (pipelines 11, 15, 10 and 11 again). Sixty simultaneous output restarts with SRS left running produced none. The same symptom, seen once and not understood, is in [the 2026-10-25 report](2026-10-25-shared-encode-unreadable-youtube-outputs-failing.md) (a shared encode that readers could not read). It is not the fault of [2026-11-28](2026-11-28-shared-encode-audio-distortion.md), where the audio went wrong inside an FFmpeg process.

The packet captures and syscall traces show that the hook, the player and the publisher all behave correctly, and that SRS simply does not forward the stream's data to the player's connection.

**Cause (found afterwards in the SRS source, reproduced and fixed in a test):** SRS 6.0 creates a new live source with `stream_die_at_ = 0`, so with no publisher and no player yet it counts as dead at once, and a cleanup tick that runs every 3 s removes it from the pool. If the tick falls between the publisher getting its source and `on_publish()` (the RTMP publish negotiation plus the `on_publish` hook), the publisher keeps working on a source nobody else can find, and every player creates a new empty one. Upstream fixed this in 7.0.127 (ossrs/srs#4449) and 8.x has it. 6.0 never got the backport, including the `v6.0-r3` (6.0.195) the VM runs. See the section "Root cause" below.

Versions on the VM: Bunryu `3db18d3` (the stack was restarted, not reinstalled, after that), SRS 6.0.195 (it identifies itself so in the handshake), FFmpeg 7.1.4.

## Timeline

Pipeline 4 receives the bonded SRT input and ten of its outputs push copies, each with one audio track re-encoded, into loopback RTMP inputs: pipelines 5, 6, 7 and 10 to 16 ("Track 1" to "Track 10").

| Time (IST)          | Event                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 14:07:06            | `server-install.sh` restarts the stack.                                                                                                                                                                                                                                                                                                                                     |
| 14:07:12            | The ten outputs of pipeline 4 start within 1 s, all logging the usual `non-existing PPS 0 referenced` start-up burst.                                                                                                                                                                                                                                                       |
| 14:07:16            | SRS allows pipeline 11's publish (`publish-allowed`, `suppressed: 0`: one publish). It goes live at 14:07:21.                                                                                                                                                                                                                                                               |
| 14:07:37 - 14:14:16 | Nine ffprobe attempts on pipeline 11, every one a timeout after 15 s with empty stderr. The input is red.                                                                                                                                                                                                                                                                   |
| 14:09 - 14:14       | By hand: SRS shows the stream publishing normally; an ffprobe or ffmpeg play hangs and is killed; the same on pipelines 5, 10 and 12 returns in under 1 s. The ffmpeg trace ends at `Sending play command`.                                                                                                                                                                 |
| 14:14:43            | The publisher of pipeline 11 (output `4-6`) is stopped by hand with SIGTERM. Its retry loop restarts it 1 s later, the input goes live at 14:14:51, and a probe succeeds in 311 ms.                                                                                                                                                                                         |
| 14:31:28 - 14:33:08 | Six rounds, each stopping all ten outputs of pipeline 4 at once and letting them restart (SRS and the input left running). A probe of every Track stream after each round: **60 of 60 ok**.                                                                                                                                                                                 |
| 14:33:54            | Round 1 of a **full restart in the installer's order** (stop goryu, srs, bunryu; start bunryu, srs, goryu). 10 of 10 Track streams publish after 18 s. **Pipeline 15 hangs.** State left alone and captured (below).                                                                                                                                                        |
| 14:44:24            | A second full restart. **Pipeline 10 hangs**; its publish was allowed at 14:44:36.0 and its first probe started 0.4 s later (pipeline 11's started 5 s after its publish, so the delay is not what decides it).                                                                                                                                                             |
| 14:44 - 15:00       | The publisher of the stuck pipeline 10 is disconnected through SRS's own API (`DELETE /api/v1/clients/<id>`). Its output ffmpeg reconnects as a new SRS client within 5 s and a probe succeeds in 1.6 s.                                                                                                                                                                    |
| 15:09:04            | A fourth full restart, with ten ffmpeg readers (like outputs) attached to the Track streams 8 s after they publish. **Pipeline 11 hangs.** Its reader had been sent 4 KB; the other nine readers about 31 MB each. The stuck publisher is disconnected through SRS's API; 20 s later the **same, never restarted reader** has been sent 11.6 MB and a fresh probe succeeds. |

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

| Trigger                                                   | Streams | Stuck           |
| --------------------------------------------------------- | ------- | --------------- |
| Install at 14:07                                          | 10      | 1 (pipeline 11) |
| Full restart 14:33                                        | 10      | 1 (pipeline 15) |
| Full restart 14:44                                        | 10      | 1 (pipeline 10) |
| Full restart 15:09, readers attached                      | 10      | 1 (pipeline 11) |
| Stopping all ten publishers at once, 6 times, SRS running | 60      | 0               |

What differs is that a full restart gives SRS new stream objects, all created within a second of each other.

**Recovery.** Stopping the publisher (SIGTERM, retried 1 s later) cleared pipeline 11. Disconnecting pipeline 10's publisher from SRS's API cleared it within 5 s. No gap with no readers was needed. In the fourth restart a reader that was already waiting on the stuck stream (same SRS client, 31 s old, 4,438 bytes sent) was sent 11.6 MB within 20 s of the publisher's disconnect, without being restarted: a reader waits and is served by the next publisher session, so outputs reading the stream need no restart of their own.

## Root cause

**In the SRS 6.0 source** (`srs_app_source.cpp`, read at `v6.0-r3`; `v6.0-r2`, `origin/6.0release` and the `bunryu/6.0` fork have the same lines):

- `SrsLiveSource::SrsLiveSource()` sets `can_publish_ = true` and `stream_die_at_ = 0`.
- `SrsLiveSource::stream_is_dead()` is true when `can_publish_` is true, there are no consumers, `now >= stream_die_at_ + 3 s`, and `now >= stream_die_at_ + hub->cleanup_delay()`, where the hub's delay is the HLS dispose time times 1.1, about 132 s by default and applied even with HLS off. With `stream_die_at_ = 0` all of that holds from the first moment.
- `SrsLiveSourceManager::notify` runs every 3 s and erases every dead source from the pool.
- A publisher gets its source from `fetch_or_create` in `stream_service_cycle`, and only `on_publish()` sets `can_publish_ = false`, after the publish negotiation and the `on_publish` HTTP hook. A tick inside that window removes the source from the pool while the publisher still holds it.
- A player's `fetch_or_create` then finds nothing and creates a new, empty source. SRS sends it `Play.Start`, runs the `on_play` hook, and `consumer_dumps` has no metadata, headers or frames to send. The player waits for ever. The publisher's own source still feeds the statistics, which is why `/api/v1/streams` looked healthy.
- A new publisher session finds the empty source in the pool, publishes into it, and the waiting players are served: exactly what the disconnect test showed.

**Reproduced on a private SRS** (two builds of the same `bunryu/6.0` tree, 6.0.193, differing only in the three constructors that set `stream_die_at_ = 0`; hook server answering `on_publish` after a delay; 20 streams each, SRS listing all 20 as publishing every time):

| `on_publish` hook delay | unpatched stuck | patched stuck |
| ----------------------- | --------------- | ------------- |
| 0 ms                    | 1/20            | 0/20          |
| 1500 ms                 | 10/20           | 0/20          |
| 2500 ms                 | 17/20           | 0/20          |
| 4000 ms                 | 20/20           | 0/20          |

The stuck fraction follows hook delay divided by the 3 s tick, as the mechanism predicts, and a stream is stuck even with an instant hook about one time in twenty. The harness, the patch and the build notes are kept in a local, untracked note (`docs/superpowers/upstream-repro/srs-source-cleanup-race/`).

**Why a full restart makes it common (inferred, not measured):** after the restart Bunryu is busy starting, so its answer to the `on_publish` hook is likely slower than the 2 ms seen at rest, and eleven publishes arrive within a second. A longer window means the tick hits more often. The hook latency at start-up was not recorded.

**What the earlier observations showed, in this light:** the publisher side was healthy because it was; the player was correct because SRS did what it does for an empty source; a restart of the publisher, or a kick, fixed it because the new session reuses the pooled source the players wait on.

- Everything on the publisher side is healthy and the same as for streams that work: its output ffmpeg, its start-up lines, its codec records, its rate in SRS's statistics.
- The player side is correct as far as the protocol goes: the hook is answered and `Play.Start` is sent.
- What is missing is the forwarding of the publisher's data to a consumer of that stream. That is inside SRS, and a new publisher session for the same stream key (new SRS client) is enough to restore it.

## Unknowns

- **How much of the full-restart rate is the slow hook.** Measured later on the VM (11 full restarts, `tcpdump` on port 8082): the `on_publish` round trip is 1-2 ms (15 ms at most, on the first call). At that speed 8 full restarts stuck nothing, so the 4 of 4 above were not reproduced; with the hook delayed to 2.5 s the SRT input was stuck in 3 of 3 restarts (see the next point).
- **Whether SRT inputs are affected.** They are. With the hook delayed to 2.5 s (`tc netem` on loopback port 8082, removed afterwards) the relay's SRT publish of pipeline 4 was stuck after each of 3 full restarts: SRS showed it publishing at 12 Mbps and sent its ten readers 0 bytes, and the outputs' stall watchdog restarts did not help. Disconnecting that publisher through SRS's API cured it (the relay published again within about 6 s and the new session was served; the outputs that had been waiting on the SRT stream did not resume by themselves and came back when their stall watchdog restarted them).
- **Whether a full restart is needed.** It is not: the window exists for any new stream. 2026-10-25 happened without one, with several inputs going live within seconds.
- Whether the SRS log at `trace` would show it: the line `new live source, stream_url=...` and `Live: cleanup die source` would, but reloading the log level with SIGHUP did not take effect and a restart ends the state.

## Findings and follow-ups

1. **A reproduction and a capture recipe** (done). Restart the three services in the installer's order and probe every loopback stream about 15 s after they publish. To capture before recovering: SRS's `/api/v1/streams` and `/api/v1/clients` for the key, ffmpeg's trace of a play, `tcpdump` on loopback port 21935 filtered to the player's own port (found by the player's PID, not by process name) and on port 8082.
2. **Disconnecting the stuck publisher from SRS recovers it** (done, twice, by hand; the second time a reader already waiting on the stream recovered by itself). This works the same for a loopback publisher (its retry loop reconnects) and for an external encoder, provided the encoder reconnects by itself; that was not tested here.
3. **The cause is in SRS 6.0 and has an upstream fix** (done: found, reproduced, fix tested). The fix is one line per source constructor: `stream_die_at_` starts at the current time (ossrs/srs#4449, commit `a3a2fa5ce`, 7.0.127). Applied to three constructors (live, RTC, SRT) it took the stuck count from 48 of 80 to 0 of 80 in the test above.
4. **Ship the fix** (not planned: SRS is not patched; the fix arrives with an SRS upgrade, and Bunryu's recovery in 5 covers the meantime). Options considered: carry the patch on the `bunryu/6.0` fork branch and release it (the fork's release workflow exists; the pin in `scripts/server-install.sh` and the `Dockerfile` move together); ask upstream to backport #4449 to `6.0release` (a request that cites the table above); or move to a 7.x or 8.x SRS, a larger change that is not assessed here. With the fix a new source is kept for about 132 s (the hub's cleanup delay above, not the 3 s constant), which is why the patched build held at a 4 s hook; a publish that took longer than about two minutes to reach `on_publish` could still lose its source, which is not a realistic case.
5. **Detection and recovery in Bunryu** (done, `src/utils/streamServing.ts`): the health poll finds a stream whose readers SRS has sent nothing (two readers of the current publisher session, at least 10 s old, under 64 KB each, while the publisher sends), raises a `stream-not-served` alert on an input, and disconnects the publisher (RTMP or SRT) through SRS so it publishes again, at most once per 10 minutes and 3 times in a row; shared encodes are covered the same way. See [Reliability](../docs/3-operations/4-reliability.md#streams-srs-receives-but-does-not-serve). The 2026-10-25 note's concern that a 20 s gap with no readers might be needed is answered: it is not. On the VM (`2de8461`), with the hook delayed until the reconnect was logged and then back to normal, 3 of 3 full restarts of the SRT input recovered by themselves: `stream-not-served` with `action: kick` 25 s after the publisher went live, the relay publishing again 6 s later, and every Track input live about 75 s after the kick, when the outputs' stall watchdog (95 s after they started) restarted the readers that had been waiting. With the delay left on, the new session was stuck again and the 10-minute interval applied.
6. **Documented** (done): the [known issue](../docs/3-operations/5-known-issues.md#a-stream-can-be-accepted-by-srs-and-still-deliver-nothing-to-readers) covers both occurrences, the cause and the workaround.
7. **Outside this repository:** an upstream backport request for 6.0 (see 4).

## Status

The cause is established and a fix is tested on a private SRS; SRS is not patched, and the fix arrives with an upgrade. The VM still runs the official `v6.0-r3`, so the fault can recur there after any restart that starts many streams at once. Bunryu now detects it and reconnects the stuck publisher, RTMP or SRT, and the VM runs that (`2de8461`). The test scripts used on the VM were temporary and removed.
