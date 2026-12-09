# Incident: 4K YouTube outputs exited five times after about 30 s of blocked writes; YouTube stopped reading

- **Context:** a test of a 4K stream to YouTube, started 2026-12-05 12:48. From 2026-12-06 14:20 a 1080p stream to YouTube ran alongside it on the same server. Figures below are up to 2026-12-08 11:56.
- **Dates:** 2026-12-06 to 2026-12-08 (times below are IST, UTC+05:30; the diagnostics file uses UTC)
- **Component:** output FFmpeg (copy video) to an RTMP destination
- **Trigger:** The destination, `a.rtmp.youtube.com`, stopped accepting data on one connection for about 30 s, each time. FFmpeg's own error line confirms this for every exit except the first, whose error line was lost.
- **Impact:** Five exits, each on one 4K output: nothing was sent to YouTube for about 30 s, then the output reconnected in under 1 s. One 1080p output also exited once, for a different reason: YouTube closed the connection. Whether viewers saw a stall or a broken stream on YouTube was not checked. The other outputs, the inputs, the relay, SRS and the host were not affected.

## Summary

The 4K outputs (pipeline 1, about 20 Mbps each) each ran for 21 to 25 h and then exited with code 146 (`ETIMEDOUT`, -110):

| Output | Exit (IST)          | Ran before it |
| ------ | ------------------- | ------------- |
| 1-1    | 2026-12-06 10:50:00 | 22 h 02 m     |
| 1-1    | 2026-12-07 08:10:21 | 21 h 20 m     |
| 1-2    | 2026-12-07 11:46:06 | 22 h 03 m     |
| 1-1    | 2026-12-08 08:42:22 | 24 h 32 m     |
| 1-2    | 2026-12-08 08:55:15 | 21 h 09 m     |

Every RTMP output carries `-rw_timeout 10000000`, which ends an RTMP destination that stops reading mid-stream after about 30 s with `Connection timed out` ([reliability: blocked destinations](../docs/3-operations/4-reliability.md)). The libsrt flood pushed the first exit's error line out of the stderr tail. The tails of the other four end in `Connection timed out` on the RTMP output. The retry loop restarted each output at once, and each was marked recovered a minute later.

The 1080p outputs (pipeline 2, about 8 Mbps each) went to the same YouTube ingest host from 2026-12-06 14:20 and never timed out. One of them, 2-2, exited once on 2026-12-08 at 11:09:44, after 44 h 49 m, with code 224 (`EPIPE`, -32, `Broken pipe`). That error means YouTube closed the connection, rather than stopping reading. It also recovered in under 1 s.

All six exits, five 4K and one 1080p, fell between 08:10 and 11:50 IST.

Version on the VM: `43a3bd7` (package version 3.3.0), the same as `master` at the time.

## Timeline

| Time (IST)            | Event                                                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-05 12:48      | Output 1-1 (4K) starts, pulling the input over SRT from SRS, audio re-encoded.                                                               |
| 2026-12-06 10:50:00   | **4K exit 1:** 1-1, code 146, after 79,305 s. Restarted 0.9 s later.                                                                         |
| 13:41:47              | Shared encode T1 (1-3) created for pipeline 1. It exits 5 s after starting (code 234, a startup error, not a timeout) and restarts in 0.8 s. |
| 13:42:51              | Output 1-2 (4K) started by an operator, reading from the shared encode.                                                                      |
| 14:20                 | 1080p outputs 2-1 and 2-2 started, with their shared encode 2-3. Host CPU pressure rises to 30–38% (2 vCPUs).                                |
| 2026-12-07 01:22      | `host-cpu-saturated` (pressure 59% for 30 s).                                                                                                |
| 06:32                 | `host-cpu-high` (94% busy for 30 s; recovered after 1 min).                                                                                  |
| 08:10:21              | **4K exit 2:** 1-1, code 146, after 76,820 s. Restarted 0.8 s later, now reading from the shared encode. CPU pressure falls to about 24%.    |
| 11:46:06              | **4K exit 3:** 1-2, code 146, after 79,395 s. Restarted 0.8 s later.                                                                         |
| 2026-12-08 00:46      | `host-cpu-critical`: 93% busy for 30 s; peak 95% over 1 min.                                                                                 |
| 06:53                 | `host-cpu-critical`: 94% busy; peak 95% over 4 min 20 s.                                                                                     |
| 08:42:22              | **4K exit 4:** 1-1, code 146, after 88,321 s. Restarted 0.8 s later.                                                                         |
| 08:55:15              | **4K exit 5:** 1-2, code 146, after 76,148 s. Restarted 0.8 s later.                                                                         |
| 09:10:36 and 09:12:46 | On both pipelines at once, one bonded leg drops 4–5% of packets, and both streams lose packets (`srt-packets-dropped`). No output exits.     |
| 09:42:41              | A third pipeline (3) goes live, and an operator starts its output. CPU pressure rises to 50–74%.                                             |
| 11:09:44              | **1080p exit:** 2-2, code 224 (`Broken pipe`), after 161,325 s. Restarted 0.8 s later.                                                       |

## Evidence

Sources:

- `/var/lib/bunryu/diagnostics/diagnostics-2026-12-0{6,7,8}.jsonl`: the `ffmpeg-exited`, `ffmpeg-retry-scheduled`, `ffmpeg-started`, `output-recovered`, `host-*` and `pipeline-alert-*` events, plus the `health-snapshot`s around each exit.
- `journalctl -u srs.service -u bunryu.service`.
- `ss -tin` on the VM on 2026-12-07 at 12:30.

- **4K exit 1:** the stderr tail (about 3 KB) is only libsrt lines like this one, then `Conversion failed!`:

```
10:50:00.538059/SRT:RcvQ:w1!W:SRT.qr: @762974528: No room to store incoming packet seqno 280899537, insert offset 54434. iFirstUnackSeqNo=280852193 m_iStartSeqNo=280845103 m_iStartPos=6794 m_iMaxPosOff=7090. Space avail 1101/8192 pkts. (TSBPD ready in -25987ms, timespan 3412 ms). GETTIME_MONOTONIC drift 0 ms.
```

An insert offset of 54,434 packets is about 70 MB, or about 26 s of input that arrived while FFmpeg read nothing.

- **4K exit 2:** the same libsrt flood (`TSBPD ready in -27431ms`), but this time the last lines survive:

```
[out#0/flv @ 0x5efbd12560c0] Error closing file: Connection timed out
… time=21:19:49.99 bitrate=20144.9kbits/s speed=   1x
Conversion failed!
```

- **4K exits 3, 4 and 5:** these outputs read from the shared encode over RTMP, so there was no libsrt flood, and the tail holds FFmpeg's error chain. Exit 3:

```
[aost#0:1/copy @ 0x606c941e9280] Error submitting a packet to the muxer: Connection timed out
[out#0/flv @ 0x606c94286200] Error muxing a packet
[out#0/flv @ 0x606c94286200] Task finished with error code: -110 (Connection timed out)
[out#0/flv @ 0x606c94286200] Error writing trailer: Connection timed out
```

The tails of exits 4 and 5 end the same way, with `Error writing trailer: Connection timed out` and `Error closing file: Connection timed out`.

- **1080p exit:**

```
[aost#0:1/copy @ 0x560a4d94da00] Error submitting a packet to the muxer: Broken pipe
[out#0/flv @ 0x560a4db32d40] Task finished with error code: -32 (Broken pipe)
[out#0/flv @ 0x560a4db32d40] Error closing file: Broken pipe
```

In the snapshot 47 s before this exit, 2-2 was sending at speed 1.00 with progress 2.7 s old. So it was not stalled: the connection was closed while data was flowing.

- **No warning before any exit.** There was no `ffmpeg-warning-started` (memory, socket, media clock) and no `ffmpeg-restart`. There was no input, publisher, SRS or relay transition, and no OOM kill in the kernel log.
- **The other outputs kept sending.** In the per-minute snapshots on either side of every exit since 2026-12-07, every other output's progress is under 3 s old and its bitrate is unchanged.
- **Live TCP statistics** of the four YouTube connections, read on 2026-12-07 at 12:30:

| Connection             | Connected for | Retransmissions | Bytes retransmitted |
| ---------------------- | ------------- | --------------- | ------------------- |
| 1-1 (4K, since exit 2) | 4 h 20 m      | 7,172           | 9.4 MB              |
| 1-2 (4K, since exit 3) | 44 m          | 1               | 1.3 KB              |
| 2-1 (1080p)            | 22 h 10 m     | 38              | 28 KB               |
| 2-2 (1080p)            | 22 h 10 m     | 120             | 165 KB              |

The round-trip time to the ingest is 0.2 to 1.7 ms, so these losses happen at YouTube's edge, not on a long network path.

## Why YouTube is the source

- **The error is on the output.** Every exit whose tail survived shows `Connection timed out` (4K) or `Broken pipe` (1080p) on the RTMP output. The SRT input's own timeout is 10 minutes (`INPUT_TIMEOUT_US`), so it did not fire.
- **One connection failed at a time.** At each exit, the other outputs went on sending normally from the same host to the same ingest host. A fault on our host or its network would have hit them too.
  - 4K exits 4 and 5 were 13 minutes apart, each on its own connection.
  - Neither came at the moment of the other or of an input event.
- **The input and the host were fine at each exit.**
  - The input was 20 to 24 Mbps with both legs healthy, and there was no relay or SRS change.
  - The input glitch of 2026-12-08 09:10 did not cause an exit.
  - CPU pressure was 9% to 34% at the 4K exits.
  - The CPU-critical episodes (2026-12-08 00:46 and 06:53) ended hours before an exit.
- **A blocked write stops the reads.** FFmpeg reads only as fast as it writes, so when a destination stops reading, FFmpeg's queues fill and then the SRT receive buffer fills. The libsrt flood in 4K exits 1 and 2 is a late symptom of the blocked write, not its cause.

## Patterns

- **The 30 s stalls are tied to the 4K streams.**
  - 4K: 5 timeouts in about 117 output-hours, about one per output every 23 h.
  - 1080p: 0 timeouts in about 91 output-hours.
  - At the 4K rate, about 4 would be expected on 1080p, and seeing none happens by chance about 2% of the time.
  - The likely reason is bitrate: a 4K connection has to keep up about 20 Mbps, 2.5 times the 1080p rate, so a slower ingest connection chokes it first.
- **Every exit fell between 08:10 and 11:50 IST (02:40–06:20 UTC).** This held on three days in a row, and for the 1080p exit too. Six exits all landing in the same 3.5 h window by chance is very unlikely. This points to something recurring on YouTube's side at that time of day, such as ingest maintenance or rebalancing. This is an inference: nothing from YouTube's side was seen.

## Unknowns

- **What YouTube did.** It is not visible from the server whether an ingest server paused, drained or restarted. YouTube Studio's stream health shows only messages raised while it is open, so it holds no record of these.
- **Viewer impact.** Not known.
- **Whether the daily window is real.** Six exits over three days is a small sample. More days, or a test at another time of day, would confirm it.

## Other observations

- **The input lost packets on both pipelines at once, 2026-12-08 09:10 and 09:12.**
  - Pipeline 1 lost 7,893 packets and then 8,617.
  - Pipeline 2 lost 1,731 and then 1,413.
  - Both pipelines come from the same encoder site over the same two links, so a network cause at that site is likely, as on 2026-12-06 03:05.
  - These losses were probably visible on both streams, but no output exited.
- **The host has little CPU headroom left.**
  - Running pipelines 1 and 2 kept CPU pressure at 24–38% on the 2 vCPUs.
  - Since pipeline 3 started on 2026-12-08 at 09:42, pressure has been 50–74%.
  - CPU reached `host-cpu-critical` twice overnight, before pipeline 3 started.
  - At 11:56 the top consumers were Goryu (22%), each FFmpeg (10–15%) and SRS (13%).
  - The outputs kept speed 1.00 throughout, but more load on this host risks slowing them.

## Findings and follow-ups

1. **The stderr tail can lose the error that explains an exit (open).** libsrt prints one `No room to store incoming packet` line per packet, and they fill the 3 KB tail kept on exit (4K exit 1 lost FFmpeg's error line entirely). Collapsing these lines into a count in the kept tail would keep FFmpeg's last real error.
2. **No watchdog acted before the exits (no change needed).** That is expected:
   - The socket watchdog sees only TCP state, and the socket stays ESTABLISHED while a destination stops reading.
   - The progress watchdog waits 45 s.
   - `-rw_timeout` ended each blocked output at about 30 s, as designed, and the retry loop recovered it in under 1 s.
3. **A 4K output to YouTube drops for about 30 s about once a day, between about 08:00 and 12:00 IST (open, outside this repo).** The drop starts at YouTube's end, and Bunryu recovers from it on its own. Keep the test running to confirm the daily window.
4. **The 2-vCPU host is near its limit with three pipelines (open, operations).** Size the host up before adding more streams, or keep it to the current load (see [sizing](../docs/1-getting-started/4-sizing.md)).

## Status

No code changed. Every exit recovered on its own. Follow-ups 1, 3 and 4 are open.
