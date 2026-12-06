# Incident: YouTube output 1-1 exited after about 30 s of blocked writes; most likely YouTube stopped reading

- **Context:** a 24-hour test of a 4K stream to YouTube, started 2026-12-05 12:48; this was its only crash.
- **Date:** 2026-12-06 (times below are IST, UTC+05:30; the diagnostics file uses UTC)
- **Component:** output FFmpeg (copy video, audio re-encode) to an RTMP destination
- **Trigger:** Most likely the destination, `a.rtmp.youtube.com`, stopped accepting data for about 30 s. This is an inference (see [Unknowns](#unknowns)).
- **Impact:** Output 1-1 ("Output 1", pipeline 1) sent nothing for about 30 s, until 10:50:00, then reconnected to YouTube 0.9 s after it exited. Whether viewers saw a stall or a broken stream on YouTube was not checked. The pipeline's input, the relay, SRS and the host were not affected. No other output was running.

## Summary

Output 1-1 had been running for 22 h when, at 10:50:00, FFmpeg exited with code 146 (`ETIMEDOUT`, -110). Its last stderr lines are a flood of libsrt `No room to store incoming packet` warnings for its SRT pull from SRS: FFmpeg had stopped reading its input, and the oldest packet in the receive buffer had been waiting 26 s. The input was healthy throughout, so something else stopped FFmpeg from reading. The most likely cause is its output: every RTMP output carries `-rw_timeout 10000000`, which ends an RTMP destination that stops reading mid-stream after about 30 s with `Connection timed out`. That matches both the exit code and the length of the gap. The retry loop restarted the output at once, and it was marked recovered a minute later.

The deciding line (FFmpeg's own error) is not in the record: the 3 KB stderr tail kept on exit holds only the libsrt flood.

Version on the VM: `43a3bd7` (package version 3.3.0), the same as `master` at the time.

## Timeline

| Time (IST) | Event |
|---|---|
| 2026-12-05 12:48 | Output 1-1 starts (run `1-1#1`). |
| 10:49:18 | Last per-minute snapshot before the exit: output at speed 1.00, about 20 Mbps, 18.8% CPU, 64 MB; progress 175 ms old. Input 19.7 Mbps, both bonded SRT legs `ok`. Host CPU pressure 9%. |
| about 10:49:30 | FFmpeg stops writing and reading (inferred from the exit time and the 26 s buffer age below). |
| 10:50:00.537 | Last libsrt line: `No room to store incoming packet … Space avail 1101/8192 pkts. (TSBPD ready in -25987ms, timespan 3412 ms)`. |
| 10:50:00.541 | SRS ends the play session: `srt serve error code=6001 … socket status=SRTS_BROKEN` (`Timer expired`). |
| 10:50:00.558 | FFmpeg exits, code 146, `Conversion failed!`, after 79,305 s. Retry 1 scheduled in 910 ms. |
| 10:50:01.480 | Run `1-1#2` starts. 10 `non-existing PPS` / `decode_slice_header error` lines in 0.1 s (joined mid-GOP), then quiet. |
| 10:51:03 | `output-recovered` (ran a minute after the crash). |

## Evidence

From `/var/lib/bunryu/diagnostics/diagnostics-2026-12-06.jsonl` (events `ffmpeg-exited`, `ffmpeg-retry-scheduled`, `ffmpeg-started`, `output-recovered`, and `health-snapshot` from 10:44 to 10:52), `journalctl -u srs.service -u bunryu.service` and the output's History.

- `ffmpeg-exited`: `"code":146,"signal":null,"status":"failed","ranMs":79305365,"watchdog":false`. The stderr tail is about 3 KB of lines like:

```
10:50:00.538059/SRT:RcvQ:w1!W:SRT.qr: @762974528: No room to store incoming packet seqno 280899537, insert offset 54434. iFirstUnackSeqNo=280852193 m_iStartSeqNo=280845103 m_iStartPos=6794 m_iMaxPosOff=7090. Space avail 1101/8192 pkts. (TSBPD ready in -25987ms, timespan 3412 ms). GETTIME_MONOTONIC drift 0 ms.
Conversion failed!
```

- An insert offset of 54,434 packets past the first unacknowledged one is about 70 MB, roughly 26 s of input at 22 Mbps, arriving while nothing was read.
- No non-snapshot event between 10:35 and the exit: no `ffmpeg-warning-started` (memory, socket, media clock), no `ffmpeg-restart`, no input, publisher, SRS or relay transition, no host alert. No OOM kill in the kernel log.
- This was the only `ffmpeg-exited` event that day.

## Why the output side is the likely source

- **The input was fine.** Bitrate steady at 20 to 24 Mbps, both SRT legs healthy, no relay or SRS change, SRS at 9% CPU.
- **The host was fine.** 2 vCPUs at about 9% CPU pressure, 1.35 GB of memory free.
- **The exit code is a timeout.** 146 is the low byte of -110 (`ETIMEDOUT`). The SRT pull's own timeout is 10 minutes (`INPUT_TIMEOUT_US`), so it did not fire. The RTMP output's `-rw_timeout` gives `Connection timed out` after about 30 s when writes block mid-stream ([reliability: blocked destinations](../docs/3-operations/4-reliability.md)), which fits the length of the gap.
- **A blocked write stops the reads.** FFmpeg reads only as fast as it can write, so a destination that stops reading fills FFmpeg's queues and then the SRT receive buffer. That buffer holds about 3.4 s (`timespan 3412 ms`), so the flood is a late symptom of the blocked write.

## Unknowns

- **FFmpeg's own error line.** The `Connection timed out` (or other) line FFmpeg printed before `Conversion failed!` was pushed out of the 3 KB tail by the libsrt flood, so the output side is inferred, not seen.
- **What YouTube did.** Whether YouTube's ingest paused, or the network path to it did, is not visible from the server, and YouTube Studio's stream health shows only messages raised while it is open, so it has no record of this one.
- **Viewer impact.** Not known: nothing on our side or in YouTube Studio records what viewers saw.

## Findings and follow-ups

1. **The stderr tail can lose the error that explains an exit (open).** libsrt prints one `No room to store incoming packet` line per packet, and they fill the 3 KB tail kept on exit. Collapsing these lines into a count in the kept tail would keep FFmpeg's last real error.
2. **No watchdog acted before the exit (no change needed).** That is expected: the socket watchdog sees only TCP state, and the socket stays ESTABLISHED while a destination stops reading. The progress watchdog waits 45 s. `-rw_timeout` ended the blocked output at about 30 s, as designed, and the retry loop recovered it in 0.9 s.

## Status

No code changed. The output recovered on its own. Follow-up 1 is open.
