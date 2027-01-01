# Design decisions

Why Bunryu is built the way it is, and why some obvious alternatives are not
used. Each entry gives the decision, the reasons, the evidence behind them, and
what would make it worth revisiting. Most of the evidence comes from tests run
in October 2026 against SRS 6.0-r2, MediaMTX v1.21.2 and the pinned FFmpeg 7.1.
The short decision records (rules and rejected refactors) are in the [decision records](../README.md#decision-records).

## Current architecture in one paragraph

Each protocol has one server. SRS accepts RTMP publishes and `goryu` SRT ones,
bonded (legs merged) or plain, and both ask the app's hooks whether to accept an
encoder. Every output is its own FFmpeg process that pulls its input over
loopback from the input's server, in the input's own protocol, and pushes to one
destination (outputs that need the same encode pull one shared encode from SRS
over RTMP instead). The diagram is in the
[Introduction](../1-getting-started/1-introduction.md#how-it-works).

## Media server

### Use SRS for ingest, from the official release

**Decision:** SRS handles RTMP ingest, the publish/play hooks, the stream API and
the local fan-out of RTMP inputs and shared encodes; its SRT server is not used
([below](#goryu-is-the-only-srt-server-and-serves-the-outputs)). The installer pins the official
release binary (currently v7.0-r0) by SHA-256.

**Why:**

- These are SRS's core features: widely deployed, and stable in production here on 6.0.
- v7.0-r0 fixes, for RTMP, the race that leaves a stream publishing while its players
  get nothing (ossrs/srs#4449); see
  [the stuck-stream check](#the-stuck-stream-check-was-removed-srs-70-fixes-the-race).
- In its stats API `frames` counts video and audio; Bunryu reads `video_frames`, which
  6.0 does not have, so going back to 6.0 means changing that too.
- A custom build was tried (a 6.0 branch with one patch, built by CI). It was
  dropped once its only patch turned out to be in a feature Bunryu doesn't use
  (`srt_to_rtmp`, below).

**Revisit when:** Bunryu needs an SRS change before upstream releases it, for
example per-client SRT stats (ossrs/srs#4769). The release pipeline for a
patched build still exists (`bunryu/6.0` in `live-miracles/srs`).

### Keep SRS's `srt_to_rtmp` off; FFmpeg converts SRT inputs

**Decision:** anything that needs RTMP from an SRT input gets it from FFmpeg, not
from SRS's built-in bridge. SRT no longer reaches SRS at all; the findings below
are why SRS is not used to convert it either.

**Why:** the bridge failed in several independent ways (tested on the official
v6.0-r2, not again on 7.0):

- **Video frames dropped.** A plain H.264 + AAC SRT stream came out at about
  13 fps instead of 25, with regular gaps over 200 ms. The same stream pulled
  over SRT, and the same source published over RTMP, both kept 25 fps.
- **Multiple audio tracks are interleaved** into the single RTMP audio track,
  producing garbage audio. They aren't reduced to one track.
- **Non-AAC audio** (MP2, as many hardware encoders send) gives a silent RTMP
  side, and SRS logs about 8 warnings a second for as long as the input is live.
- **48 kHz AAC got wrong frame timestamps**, which broke the audio. A fix was
  submitted upstream (ossrs/srs#4765, backport #4774) but isn't in a release.

FFmpeg's MPEG-TS demuxer handled all of these cases correctly, including
HEVC and a 33-bit timestamp wrap.

**The bridge looks immature.** These aren't corner cases: a 48 kHz AAC track, a
second audio track or MP2 audio are ordinary encoder output.

- The 48 kHz bug has been present since the SRS 5.0 SRT rewrite.
- Its audio is only audibly broken where players place audio by timestamp (HLS in
  a browser, YouTube ingest). Players such as ffplay and the HTTP-FLV web player
  hide it.

This suggests few people run the bridge in production. FFmpeg's MPEG-TS demuxer,
by contrast, handles damaged broadcast streams every day, in Bunryu's own outputs
too.

**Revisit when:** a release fixes the issues above and passes the same tests:
frame count, two audio tracks, MP2/AC-3, HEVC, timestamp wrap.

### Don't use SRS's built-in forwarding for outputs

**Decision:** outputs are FFmpeg processes, not SRS `forward` destinations.

**Why:**

- **Isolation.** A forward runs inside the SRS process, so a crash, leak or hang there can
  cut every destination and the RTMP inputs. An FFmpeg output fails on its own.
- **Recovery.** Bunryu watches each FFmpeg from outside and can restart just that one,
  whatever the cause. A forward stuck inside SRS may need a restart of SRS.
- **Maturity.** FFmpeg is used worldwide to push to third-party platforms. SRS forwarding
  appears to be used mostly between SRS servers, and it has no RTMPS.

SRS also can't add or remove one destination of a live stream without kicking the publisher,
which cuts the others (ossrs/srs#4815). That alone does not decide it: outputs would stay on
FFmpeg if SRS added it. The price is more CPU and memory
([Sizing](../1-getting-started/4-sizing.md#outputs)).

**Revisit when:** SRS forwarding is widely proven with third-party platforms.

### Don't use MediaMTX for SRT ingest or SRT→RTMP conversion

**Decision:** MediaMTX isn't in the ingest path.

**Why:**

- **Its SRT stack is gosrt,** which is much less used and maintained than
  Haivision's libsrt (used by FFmpeg and Goryu). On public ingest, SRT's
  loss recovery is the part that matters most.
- **Its SRT→RTMP conversion was tested behind Goryu**, so MediaMTX
  only ever saw a clean loopback connection. Results:
  - **Readers are disconnected under realistic loss.** With 80 ms one-way delay
    and 5–10% loss, MediaMTX closed the RTMP reader within seconds (`too many
reordered frames`). It rebuilds DTS from the H.264 bitstream for RTMP output,
    and missing frames break that calculation. Every output of the pipeline would
    reconnect at once. The FFmpeg path stayed connected through 10% loss.
  - **HEVC video is dropped** for RTMP readers that don't announce enhanced-RTMP
    codecs. FFmpeg 7.1 can't announce them when reading.
  - **An MP2 audio track makes the whole RTMP read fail**, video included.
  - It cleanly kept the first of two audio tracks and handled a timestamp wrap.
- **Less mature than FFmpeg on damaged input.** With realistic packet loss, holes
  remain in the MPEG-TS stream after SRT's retransmissions; this is common for
  SRT over real networks. MediaMTX's conversion did worse than FFmpeg's in every
  loss test:
  - it disconnected readers under random loss, where FFmpeg kept going;
  - after long outages it passed on more out-of-order timestamps (9 against 1);
  - it logged nothing about the holes.

### Don't build on datarhei Restreamer

**Decision:** Restreamer was tried first and was not adopted as the base.

**Why:**

- **Its SRT server is gosrt, not libsrt.** Restreamer's Core uses datarhei's own Go
  implementation ([gosrt](https://github.com/datarhei/gosrt), v0.6.0 in its `go.mod`).
  On a flaky network we saw heavy pixelation in streams passing through it that did not
  appear through libsrt under the same conditions. This was an observation in a trial;
  it was not measured and no recording was kept. The MediaMTX entry above is the
  measured counterpart.
- **The interface did not suit many outputs.** Adding an output took many clicks, the
  output list grew long, and each output's bitrate and health were not shown beside it,
  so an output with a problem or one that had restarted was hard to find. A judgement
  from a trial, not a benchmark.
- **Upkeep (checked October 2026):** the UI repository (`restreamer-ui`) has had one
  commit since January 2025 and its last release is v1.13.0 (June 2024). Core is more
  active, with 19 commits in the same period.

**Revisit when:** its SRT server moves to libsrt, or a controlled test (packet loss and
delay on the same stream through both) shows gosrt matching libsrt, and its overview
shows each output's bitrate, health and restarts at 50 inputs and 500 outputs.

### Don't build our own media server

**Decision:** no in-house RTMP/SRT server, and no adoption of new projects as the
core server until they have production history.

**Why:** a small server is feasible in line count, but the cost is in encoder
compatibility (RTMP handshake and command variants, chunking, extended
timestamps, enhanced RTMP) and behavior on bad networks, which only show up in
real use. A new server carries every input at once, so its bugs reach every
stream.

**Growing `goryu` into that server for RTMP too was considered (October 2026)** to
drop SRS and have one fewer process. It was rejected:

- **It moves code in-house rather than removing it.** Goryu would grow from about
  2,000 to an estimated 9,000 to 12,000 lines of C: an RTMP server, publish
  authorization, kick and stream stats. The control plane would barely
  shrink, because it still needs the same stream registry, stats, hooks and kick
  from goryu instead of SRS.
- **SRS's code can't be lifted into goryu.** The RTMP stack, AMF0, handshake,
  FLV and SRT connection code in SRS 8.0 is about 13,000 lines of C++ built on
  SRS's own classes and its state-threads coroutines. Goryu is C with a thread per
  session, so reusing it means a rewrite or a fork of SRS.

Goryu does serve SRT readers since December 2026
([below](#goryu-is-the-only-srt-server-and-serves-the-outputs)), which is a far
smaller part.

**Tradeoffs:** every output is an FFmpeg process, so a copy output costs about 65 to
90 MB of RAM, where a MediaMTX forwarding hub used about 10x less (and about 1.5x more
CPU; see [One FFmpeg process per output](#one-ffmpeg-process-per-output)). That is
acceptable at the tested 500 outputs. In return the control plane stays small
(about 11,000 lines of TypeScript) and FFmpeg and libsrt handle the damaged-input
cases.

## SRT ingest

### Goryu accepts SRT, because neither FFmpeg nor SRS can take bonded groups

**Decision:** SRT, bonded or plain (bonded is several network links carrying one
stream, as cellular bonding units and AJA Bridge Live send it), goes to `goryu`,
its own service on `10081`. It listens with `SRTO_GROUPCONNECT=1`, asks the app's
publish hook and reads the stream name from `streamid`.

**Why not FFmpeg or SRS:**

- FFmpeg's SRT handler does not set `SRTO_GROUPCONNECT=1` on its listener socket,
  so bonded connection attempts are rejected at the handshake.
- SRS accepts normal SRT publishers but not bonded groups.

**Revisit when:** SRS accepts SRT groups natively (filed upstream as ossrs/srs#4771)
and exposes per-publisher SRT statistics (ossrs/srs#4769).

### Goryu is the only SRT server and serves the outputs

**Decision (December 2026,** [ADR 0014](../adr/0014-goryu-is-the-only-srt-server.md)**):**
Goryu serves each SRT stream to this host's readers on a loopback port (`reader_port`,
`10008`, no passphrase). SRS has no SRT server, and port `10080` is gone. This reverses
the earlier decision that outputs pull from SRS and the relay stays a byte-level pipe
with one downstream.

**Why it changed:**

- The hop into SRS cost about 200 ms and CPU in SRS on every SRT input. With SRS serving,
  one 3 Mbps stream with 50 copy readers measured 17% CPU and 68 MB for SRT readers,
  against 5% and 30 MB for RTMP readers. Goryu's own figures are in
  [Sizing](../1-getting-started/4-sizing.md).
- It added failure modes: SRS refusing a stream Goryu held, Goryu retrying SRS, and SRS
  accepting an SRT stream and serving it to nobody (the
  [stuck-stream check](#the-stuck-stream-check-was-removed-srs-70-fixes-the-race)).
- Two public SRT ports, of which only Goryu's had link statistics.

**What it costs:** the earlier objection stands. Goryu is now a media server: it fans out
to many readers and drops a slow one instead of letting it hold the others back. All
readers share one libsrt sending thread
([ceiling](../1-getting-started/4-sizing.md#srt-readers-have-a-ceiling)). The control
plane follows streams on two servers, by these rules:

- The input's type, a setting, decides which server is asked whether it is live and who reads
  it: SRS for RTMP, Goryu for SRT ([ADR 0015](../adr/0015-the-input-type-decides-which-stream-is-read.md),
  which replaced working it out from the live encoder). A shared encode of an SRT input needs both, since it publishes its
  result to SRS.
- A server whose status cannot be read changes nothing: the last known state stands and
  nothing is restarted.

**Not adopted:** SRS's SRT port as a fallback while Goryu is down (a second path to keep
working, without statistics; a backup input of type RTMP covers it), and a setting to choose the old path.

**Revisit when:** the SRT readers reach the sending thread's ceiling, or Goryu being the
one SRT server causes an incident.

### Link stats are not read from SRS's log

**Decision (October 2026):** not implemented, and moot since every SRT input goes through
Goryu, which reports its link statistics. When SRS still took SRT on `10080`, its only
source for them (6.0 and 7.0) was the log at `srs_log_level trace`. That is kept here
because the log volume matters for any future wish to run SRS at `trace`.

**What was tried:** a prototype followed `journalctl -u srs.service` for SRS's
`SRT_CPB Transport Stats` lines and matched them to the publisher. It worked end to end
on 6.0-r2.

**Why it was dropped:**

- **Steady state is acceptable** (measured on the test stack with one input and four
  outputs, the rest from SRS's source). About 4 lines/s (~40-60 MB/day) at idle, mostly
  SRS logging each of the app's own API polls (about 5 lines per request).
- **Failure storms are the problem.** Measured per rejected publish on the test
  stack (10 attempts each): `warn` already logs 9 lines (1.4 KB) for RTMP and 5.7
  (1.2 KB) for SRT; `trace` logs 30 (4.3 KB) and 19 (2.8 KB), about 3 times as much.
  The app already throttles rejected publishers that retry every 10-40 ms (seen in
  production; that rate is from a code comment, not measured here), i.e. 25-100
  attempts/s. Either mode can then reach journald's default rate limit (about 333
  lines/s per service, which the installer does not change), after which it drops
  lines, warnings and errors included, and can fill the 1 GB journal in about 6 hours
  and push out the history of an earlier incident. `warn` reaches that limit at about
  37 attempts/s, `trace` at about 11.
- **No safe mitigation verified.** A journald `LogFilterPatterns` rule needs systemd
  253 or newer (Debian 12 has 252), and a test with a user unit did not filter anything.
- **Little gained.** Counters only, one sample per input about every 10 s times the
  number of inputs, and a stalled connection logs nothing.

### A lost bonded leg is found by counting legs, because Goryu drops it instead of reporting `broken`

**Decision:** the health poll remembers the most legs a bonded input has had since it
connected (`expectedLegs`). Fewer legs than that is a down leg: a `bonded-leg-down`
alert, a warning on the input, and "N of M bonded legs down" in the dashboard. A leg
count only raises that figure once it has held for 15 s, and the figure resets when the
input goes away or the group has no legs left.

**Why the hold and the reset:** on 2026-11-18, restarting a two-leg encoder within one
poll left Goryu listing the old connection's leg beside the two new ones (three legs,
two from one encoder address) for one poll. The figure became 3 and the alert
"1 of 3 bonded legs is down" stayed, through a later full disconnect and reconnect,
because Goryu still called the input active and nothing reset it. A stale leg lasted
about one 5 s poll; a real leg that stays is counted after three. A leg that dies within
15 s of joining raises no alert (the pipeline log still records it joining and leaving).
**Revisit when** Goryu's status says which connection a leg belongs to.

**Why:** Goryu's `/status` documented a `broken` leg state but never sent it. It
skips broken group members, and with that filter removed a pulled LAN cable still
never showed `broken`: libsrt dropped the leg from the group within Goryu's
one-second sample (2026-10-21, bonded stream over two legs, polled every 0.25 s). The
dashboard's broken-leg checks therefore never fired, and only a group down to one leg
raised a warning, so a three-leg group that lost one showed nothing.

**Why a count and not the leg's address:** cellular legs change IP often, so a leg that
comes back on a new address would stay "lost" if tracked by address.

**A leg's counters are followed by its IP, numbered when two share it.** What is kept about a
leg between polls (health, the 10-minute figures, the history chart) follows its source IP, since
its port changes when the sender reconnects. Two legs can share one IP, two uplinks behind one
NAT: on 2027-01-01 production kept both under one key, subtracted one leg's totals from the
other's at every poll, and showed a standing drop error and no figures on a healthy input. A
connection now keeps its number while it lasts and a new one takes the lowest free one. A leg
listed beside its own old connection after an encoder restart gets the next number, so the
history chart can show it as `(2)` until it next reconnects.

**The history does name addresses.** The alert counts legs, but the pipeline log and
the diagnostics record which link changed, because "which one" is what an operator
needs after the fact: `Bonded legs went from 2 to 1: lost 198.51.100.7:49152 (now: ...)`
in the pipeline log, and a `bonded-legs-changed` diagnostics event with the legs
before and after. A leg that returns from a new port is logged as one lost and one
joined; that is accurate, and it does not touch the alert. The pipeline log keeps only
100 entries, so a link that flaps would push the online/offline history out of it: it
gets 4 lines a minute and one "N more changes not shown" line afterwards, while every
change still goes to the diagnostics (one per 5 s poll at most). A bonded input that
disconnects resets the remembered legs, so reconnecting is "connected with N legs", not
a run of lost legs. Goryu logs the same changes itself with one-second timing
(`Bonded leg joined|left` in its journal); this view is the 5 s sample of it.

**A leg's health changes are logged too, because the alert is gone once it clears.**
The quality alerts (`bonded-leg-quality`, `bonded-leg-no-flow`) last as long as the
condition; afterwards only the diagnostics file had them (as an episode per alert code,
so a second leg degrading during the first's episode started nothing) and the 30-minute
SRT chart (in memory, coloured by health). A warning at 3 am therefore left nothing in
the dashboard's Logs or Events. Each leg's health transition is now one line in the
pipeline log (`leg_degraded`, `leg_failed`, `leg_recovered`, shown as warning, error
and ok) and one `bonded-leg-health` diagnostics event naming the leg and the reason.
A worsening is logged at once; an improvement only after the leg has held it for 30 s,
so a leg that swings around the 1% loss threshold is one episode (a recovery line per
swing would be noise). The lines have their own budget of 4 a minute per pipeline with
a "N more not shown" line after it, separate from the join/leave lines but of the same
size; every change still reaches the diagnostics. Connecting (`pending`) and standby
(`idle`) legs are not logged: they are a state of the connection, which the join/leave
lines and `bonded-leg-transition` already record, and logging them added two lines to
every join. A leg that leaves while degraded gets no recovery line, since its leaving is
logged. Plain SRT inputs are covered the same way (they are one link). The thresholds
are unchanged; this only records them.

**Plain inputs log their address too.** Each new publisher writes one pipeline-log line
(`Publisher: rtmp from 198.51.100.4`) and a `publisher-source` diagnostics event, so the
history says who connected, not only that someone did. The address is the one the server that
carries the input reports: SRS for RTMP, Goryu's `peer` for SRT
(`srt from 203.0.113.9:40123`). It is one line per publisher, the same rate as the
online/offline lines, so it needs no throttle of its own.

**An idle leg is not a fault while another leg runs.** In a main/backup group Goryu
reports the standby leg as `idle` (carrying nothing) and the main leg as `running`; when
the main leg fails the standby becomes `running` (checked 2026-10-22 against Goryu with
a 4 Mbps stream: main 4.4 Mbps, standby 0.000 Mbps, and no gap when the main leg was
closed). The leg health used to mark every idle leg as a warning, which turned a healthy
backup group's pipeline status to warn permanently. An idle leg is now a warning only when
no other leg is running, and `pending` still is one.

**Cost, and when to revisit:** an encoder deliberately run with fewer legs keeps the
warning until the input reconnects. Revisit if Goryu starts reporting lost legs
itself.

### SRT loss, retransmit and drop figures cover the last 10 minutes, not the session

**Decision:** the SRT input card and the Overview table show loss / retransmit / drop
as growth over the last 10 minutes (`recent` in `/api/health`, computed from the 5 s
poll's cumulative counters). The totals since connect stay in the
details dialog. A bonded group fills in only its Drop (L and R show a dash), marked when above zero; per-leg
drops are not marked.

**Why:** Goryu's counters only grow, so on a long event they say nothing about the
link now. The bonded stream on the production VM (2026-10-25, two legs, about 9 Mbit/s,
10.4 h of per-minute snapshots) showed 10.1 k lost and 3 k dropped packets on one leg,
which reads as a bad link, while most minutes had no loss at all and the rest came in
bursts.

**Why 10 minutes and not 1:** over those 623 minutes, 39 % had loss on a leg and 8 %
had a leg drop, in bursts. A 1-minute figure is zero most of the time and a burst is
gone from it a minute later, so an operator glancing at the card misses it; 10 minutes
keeps a burst on screen long enough to see, and matches the dialog's 10-minute history
step. The alerts keep their own 1-minute window, which is for
reacting, not for looking back.

**Why the group's Drop is the one marked:** a leg's drop is a packet that leg did not
deliver in time, and the other leg usually did. Leg drops happened in 52 of the 623
minutes but the group's only in 2 (286 packets in total), and only those reached the
stream.

**Revisit when:** operators ask for another window (the window is `SRT_RECENT_WINDOW_MS`
in `src/utils/srtRecent.ts`), or the dialog's cumulative graphs are changed to rates.

### The SRT link of each input is followed on air and on standby

**Decision (December 2026):** `src/services/srtLinks.ts` keeps what is known about an SRT link between
polls (the size of the bonded group, leg health and history, the 10-minute counts and the held interval
alerts) once per input, and the poll asks it about both inputs. Before, the poll kept
one set per pipeline for the on-air input and emptied part of it at each switch.

**Why:** Goryu drops a failed leg from its list instead of reporting it, so a lost leg is known only
from the size the group had. A backup that had lost one of its two legs on standby was shown as fine, and
after the switch to it, as a complete group of one: the operator never learned that the stream on air had
no redundancy left.

A standby input's leg alerts are part of its `standby-input-failing` warning. Its interval alerts are
not: they last seconds and a leg that stays bad has its own alert within a minute.

**Cost:** the leg history of the standby input too (about 1.3 MB for each link, see
[sizing](../1-getting-started/4-sizing.md)).

### SRT stream errors are not copied from Goryu

**Decision (2026-12-31):** Bunryu does not read the `lastError` Goryu holds for a stream. It used to put
it in the pipeline log, with repeats merged into one line, and on the SRT input card.

**Why:** that was made when Goryu forwarded to SRS, where a refused stream was retried without end and
its error stayed for polls to see. Goryu now serves the readers itself, and the one stream error left is a
failed receive, after which it ends the session and wipes the error at once (`input.c`, `session.c`), so a
5 s poll practically never sees it. The disconnect is in the pipeline log anyway, and Goryu's journal has the reason.

**Revisit when:** Goryu keeps an error of a stream that is still up.

### Keep `goryu` in its own repository

**Decision:** Goryu stays a separate repository with its own releases, and
Bunryu pins a release binary like it pins SRS and FFmpeg.

**Why:**

- It's a different toolchain (C, libsrt, a Docker build) from Bunryu's Node.js
  and TypeScript.
- It's useful on its own, forwarding SRT to another server.
- It changes much less often than Bunryu.
- Each release bundles its own libsrt (v3.0.6 and later have 1.5.6, which fixes
  CVE-2026-55868/55869), so a libsrt security fix needs a Goryu release and a
  pin bump here.

The coupling is Goryu's config file and its `/status` JSON. Treat `/status`
as a contract: add fields, and bump Goryu's major version for anything
else.

### Raise the kernel UDP buffer ceiling, but don't alert on it

**Decision:** the installer sets `net.core.rmem_max` and `wmem_max` to 16 MB. There is
no health alert or startup check for the value.

**Why:**

- libsrt requests a 12 MB UDP buffer per socket. Prod had the Linux default
  ceiling of 212992, so the SRT ingest sockets of SRS (then on 10080) and goryu (10081) ran with
  `rb425984` (the kernel doubles the capped value), about 70 ms of a 50 Mbps feed.
  A stall longer than that, such as an encode starving the ingest thread, drops
  packets and costs SRT retransmits.
- Raising a ceiling is cheap. It changes nothing for sockets that don't ask for
  more, and memory is only used while a queue is full (bounded by `udp_mem`).

**Evidence:** no drops were observed, so this is headroom, not an incident fix.
A 2 vCPU / 2 GB prod VM (outputs stopped, host about 85% idle) receiving a
bonded SRT feed at 6.6k then 11k packets/s over 33 minutes showed
`UdpRcvbufErrors` 0 and every ingest socket's `d` 0. The default ceiling was
enough at that load, but nothing ran under CPU contention. With the 16 MB ceiling
the same sockets got `rb24576000` (12 MB doubled) after a restart and again
after a reboot, so the sysctl file is applied at boot.

**Why no alert:** an alert needs a recorded incident to justify it. Without drops
there is nothing to calibrate it against.

**Revisit when:** `UdpRcvbufErrors` rises or an ingest socket shows `d` above 0
(the per-minute `health-snapshot` records both as `host.udp`, with `host.cpuPressure`
to tell whether the host was starved at the time; then add a health check for the
ceiling and the counter), or inputs carry
4K SRT at 50 Mbps or more with encodes running on the same host.

## Outputs and preview

### One FFmpeg process per output

**Decision:** each output runs in its own FFmpeg process with its own watchdogs.

**Why:**

- A stalled destination, a corrupt input frame or a memory blow-up affects only
  that output, and it can be restarted on its own (see
  [Reliability](../3-operations/4-reliability.md)).
- FFmpeg also does every transcode and audio-track selection.

**Cost:** about 35 MB of RAM and, on production, about 4% of a vCPU per 8 Mbps
copy-mode output (0.4% per Mbps sent), and about 1.2–2 vCPUs per custom video encoding of a
1080p50 input, far more for 4K (once per
distinct encode on a pipeline, since outputs with the same encode share one: see
[Outputs with the same encode share one FFmpeg](#outputs-with-the-same-encode-share-one-ffmpeg-shared-encodes)).
That's acceptable within the supported envelope
([Introduction](../1-getting-started/1-introduction.md#capacity-and-limits)).

**Not planned: a MediaMTX forwarding hub for copy outputs.** It used about 10x
less RAM but about 1.5x more CPU than FFmpeg for RTMP→RTMP copy outputs. It
would mean a second media server in the output path, while FFmpeg would still be
needed for every transcode and SRT destination. Outputs stay on
FFmpeg.

### Outputs with the same encode share one FFmpeg (shared encodes)

**Decision:** outputs on the same pipeline that need the same encode, meaning the
same video preset and the same single audio track, channel and bitrate, share one upstream FFmpeg, a
_shared encode_ (called a rendition in some code and event fields). It encodes once and
publishes into SRS as an internal RTMP stream on loopback
(`rtmp://127.0.0.1:<port>/internal/r<pipelineId>_<video>_a<audio>`); the sharing
outputs pull that stream in copy mode.

**Why:**

- Before, every output with a track selection or a video preset ran its own
  encode: ten RTMP outputs on track 1 of an SRT input meant ten SRT pulls and ten
  identical AAC encodes, and ten 720p outputs meant ten x264 encodes (about a
  core each). Operators worked around it by looping the SRT pipeline into a second
  pipeline.
- RTMP readers are cheap for SRS: 50 RTMP readers measured 5% CPU against 17% for
  50 SRT readers (SRS 6.0-r2).

**How it's built:**

- **A shared encode is a derived Job, not a row** (changed with the Job module, see
  [ADR 0010](../adr/0010-one-job-module-runs-every-long-running-ffmpeg.md)). It was first a
  hidden output row recognised by its URL, created and removed by a reconciler, which reused the
  output supervision without a schema change. That cost a URL pattern and a split of every
  list into operator outputs and encodes, and left rows in the database that had to match the
  configuration. Now `src/services/renditions.ts` declares an `encode:<pipelineId>:<recipe>`
  Job from the saved outputs on each reconcile tick (one per second) and the Job module
  supervises it like an output: the same watchdogs, retry back-off, History (under the
  encode's Job id) and stats. The schema lost its encode rows and was bumped (version 9), so
  a deploy wipes the database. An encode starts at the next tick after its first output
  wants it, not synchronously.
- **Which outputs share:** not plain copy, not multi-track (`0,1`, since RTMP/FLV
  carries one audio track), and not `copy` audio to SRT, which forwards every track: two
  such outputs with a video preset pay for two encodes, so that `copy` never drops a track.
  And only when
  at least two outputs of the pipeline are configured with the same recipe (desired
  state does not matter, so the rule is a pure function of the saved configuration).
  A first version shared even a lone output, for one code path; a lone output then
  paid an extra process (about 28 MB, 0.4% CPU), about 5 s of extra start-up (0.02 s
  direct, measured), an extra SRS hop, and the input-outage restart cycle (see
  Known issues) for nothing. The rule is evaluated when an output starts and by the
  owner's reconcile; a running output never switches mid-run, so a changed configuration
  settles the next time an output starts. Two consequences are accepted because
  outputs are normally all configured before an event: adding a second output while
  the first runs direct starts the shared encode at once (two encodes, and an idle
  one if the second is never started); and removing the second leaves the encode in
  place while any output still reads it, so a live output is never interrupted by an
  edit to another.
- **The internal app is reserved:** users cannot create, edit, start, stop or
  delete shared encodes; an output pointed at the app is saved and marked on its card; SRS's publish hook accepts it
  only over RTMP from loopback for a running shared encode.
- **Readiness is local** (process running and data written), not the 5 s health
  poll. When a shared encode exits on its own its readers are restarted and wait for it;
  each gets a History record naming the cause.
- **It stops with its last output, with no grace.** It used to run on for 15 s so that a quick
  stop and start of the only running output found it warm. That saved about 5 s of start-up,
  and cost a timer per encode and a delete, key or input settings change refused for those 15 s
  after Stop all. An encode with another running output is not affected either way.

**Evidence** (local isolated stack, 2026-10-17, SRS 6.0-r2, FFmpeg 7.1.4, one
1280×720 SRT input with two audio tracks, two outputs on track 1, CPU summed over 60 s):

|                                                             | Processes | CPU                             | RSS   |
| ----------------------------------------------------------- | --------- | ------------------------------- | ----- |
| Before: each output pulls SRT and encodes AAC               | 2         | 29.5% of a core (14.6% + 14.8%) | 74 MB |
| Shared: one encode (12.3%) and two copy readers (0.4% each) | 3         | 13.1% of a core                 | 93 MB |

CPU more than halves with two outputs and the saving grows with each further
output (a reader costs 0.4%); memory is slightly higher for few outputs, from the
extra process. In the same stack the end-to-end behaviour matched the design:
killing an encode restarted its readers after one back-off step with one record
each (about 6 s outage); a restart from the dashboard did not count a failure; the
encode idle-stopped at 15.0 s (the grace it then had); a crashed app's orphaned encodes were swept at
startup and everything was running 7 s later; and stop-all then start-all
restarted each encode exactly once. An input outage over 5 s costs one failure
cycle (SRS drops the idle internal publish; see
[Known issues](../3-operations/5-known-issues.md)).

**Tradeoffs:**

- A failed shared encode affects every output that shares it. The blast radius is one
  recipe on one pipeline.
- Starting a shared output takes a few seconds longer (the encode must be writing
  first).

**Not done:** sharing across pipelines; shared multi-track encodes (they would need
an SRT/MPEG-TS internal stream); GOP or bitrate tuning (a rendition uses the same
encoder settings as before and joiners start at SRS's cached GOP).

**Revisit when:** a shared encode's blast radius becomes a problem in practice
(then split by destination group), or multi-track outputs need sharing.

### One audio channel can be sent on both sides, chosen by number

**Decision:** an output can send one audio channel of a track on both its left and right
(`0c1`), for an input with a silent or faulty side. It is FFmpeg's `pan` filter
(`pan=stereo|c0=c1|c1=c1`) after the SRT timestamp fix, and part of the shared-encode recipe.

**Why this shape:**

- **Numbers, not left and right,** because a track can carry more than two channels. Tested with
  a different tone per channel (FFmpeg 7.1.4, MPEG-TS): AAC 2, 4, 5.1 and 7.1 and AC-3 5.1 all
  come out in the order FFmpeg was given them. A hardware encoder was not tested.
- **No mono output:** the same sound on both sides is the same to a viewer, and every re-encode
  stays AAC stereo 48 kHz.
- **One track per output.** Taking each side from a different track needs both decoded and
  merged in step, so one bad track could disturb the whole output.
- **The operator chooses.** Switching away from a silent channel by itself would trip on a quiet
  passage.

**Cost:** a channel the input doesn't have is silence and FFmpeg says nothing (tested), so the
dashboard compares it with the probed channel count and shows an advice line. Converting to
stereo first would avoid the silence on a mono input, but mixes channels 3 and up into the
first two.

**Revisit when:** an input carries stereo pairs inside one track (then left and right each
need a choice), or a destination requires real mono.

### A re-encode's bitrate is chosen from a list, inside `audioEncoding`

**Decision:** a re-encoded track is AAC stereo 48 kHz at 96, 128, 160, 192, 256 or 320 kbps, 160
by default. The bitrate is a suffix of `audioEncoding` (`1c0b192`), left out at the default. The
output form has one **Re-encode audio** switch with a track, channel and bitrate.

**Why:**

- **160 by default**, up from 128, which the operator found low. YouTube recommends 128 kbps
  stereo and Meta prefers 128 with 256 as the most, so 160 leaves room and 256 or 320 are asked
  for.
- **A list**, so no value can be saved that fails only when FFmpeg starts.
- **A suffix** needs no new column, so no database wipe: every stored value stays valid. A value
  without one now means 160.
- **Not offered:** other codecs and sample rates (AAC at 48 kHz covers the destinations), and
  several output tracks with their own settings (RTMP carries one). A hardware encoder's channel
  mapping screen was the model considered and found more than is needed.

**Cost:** outputs share an encode only at the same bitrate.

**Revisit when:** one track carries several feeds (then left and right each need a choice).

### Audio moves by itself only between copy and Track 1

**Decision:** choosing or pasting a destination, and changing a pipeline's input type, move an
output's audio between copy and Track 1 (all channels) to suit the input and the destination
([rules](../2-usage/2-outputs.md#audio-settings-that-change-by-themselves)). A chosen track or
channel is never rewritten.

**Why:**

- Copy from SRT to RTMP can jitter, and Track 1 from RTMP to RTMP costs CPU for nothing; with
  many outputs one is easily missed.
- A rewritten choice of track could not be got back: eight language outputs on tracks 1 to 8
  would all become Track 1 after a mistaken change of type and back. So an RTMP input with a
  Track 2 output is left to its advice line, though that output cannot start.
- The server rewrites on a change of type, in one transaction with the settings, so the API does
  the same and a dropped connection cannot leave some outputs changed. No output is in use then.
  The form has the same rule in the browser, and a test compares the two.

**Cost:** Track 1 at a chosen bitrate moved to copy and back comes back at 160 kbps.

### Preview copies the video; only audio is encoded

**Decision:** the dashboard preview is an HLS stream made by FFmpeg that copies
the input's video unchanged and re-encodes only the audio to AAC (one rendition
per audio track). Only Chrome is supported. Previews are stopped automatically
when no viewer remains.

**Why:**

- **CPU:** the previous 480p video transcode took about 80% of a core per open
  preview for a 1080p input, which made previews unusable on a 2 vCPU server.
  With video copy the same preview takes about 9% (3% for a single-track input).
- **Audio is still encoded** because it's cheap and keeps the timestamp
  smoothing for SRT inputs, MP2/AC-3 inputs playable in the browser, and audio
  track switching.
- **Same pipeline for RTMP and SRT inputs,** played by the existing hls.js player.
- **No SRS feature needed:** SRS's native HLS was used briefly but depended on
  `srt_to_rtmp` for SRT inputs.

**Costs:**

- **Bandwidth:** each viewer receives the source bitrate (e.g. 6 Mbps for a
  1080p input instead of ~1 Mbps).
- **Keyframe interval:** HLS segments can only start on a keyframe, so an input
  with a long keyframe interval starts slower and runs further behind live.
- **HEVC** inputs preview only where Chrome can decode HEVC; there is no
  transcode fallback.

### Give up on a blocked RTMP/RTMPS destination with an output `-rw_timeout`

**Decision (October 2026):** every RTMP and RTMPS destination gets `-rw_timeout
10000000` (10 s) as an output option, placed directly before the destination URL
(`buildFfmpegArgs`). SRT destinations do not.

**Why:** a destination that accepts the TCP connection and then goes quiet leaves the
socket ESTABLISHED. The socket watchdog treats that as healthy, and FFmpeg waits
forever, so only the progress watchdog (45 s without progress, after a 90 s warmup)
ends it. Measured with the pinned FFmpeg n7.1.4 on loopback, 100-110 s cap per run:

| Case                                                                          | Without    | With 10 s                |
| ----------------------------------------------------------------------------- | ---------- | ------------------------ |
| Connect never completes (accept queue full)                                   | 5.2 s      | 5.2 s                    |
| Accepts, never answers (RTMP and RTMPS, also a completed TLS handshake)       | never      | 10.2-10.3 s              |
| Frozen mid-stream, RTMP (SRS `SIGSTOP`; `ss` showed ESTAB with 2.7 MB queued) | never      | 30.8 s                   |
| Frozen mid-stream, RTMPS (TLS proxy in front of the frozen SRS)               | never      | 10.6 s                   |
| Healthy destination, 70 s at real pace, RTMP and RTMPS                        | publishing | publishing (also at 3 s) |

- **How each case was produced** (all on loopback, FFmpeg copying a local file with
  Bunryu's real arguments, runs in parallel):
  - _connect never completes:_ a listener with a full accept queue, so the kernel
    drops further SYNs;
  - _accepts, never answers:_ a listener that accepts and sends nothing; for RTMPS
    also a TLS server (self-signed certificate) that completes the handshake and then
    says nothing;
  - _frozen mid-stream:_ SRS as the destination, stopped with `SIGSTOP`, so the
    kernel keeps accepting until the socket buffers are full and then advertises a
    zero window. For RTMPS a TLS proxy sat in front of the frozen SRS. FFmpeg ran
    unthrottled so the buffers fill at once and the block starts right away;
  - _healthy:_ SRS behind the same proxy, FFmpeg paced at real time (`-re`).
- **Scaling:** for RTMP mid-stream the give-up time is three times the value (5 s gave
  15.6 s, 10 s gave 30.9 s twice, 20 s gave 60.9 s).
- **10 s is a compromise:** 30 s of fully blocked writes is under the progress
  watchdog's 45 s, so it adds no new kind of restart, only an earlier one. A smaller
  value would restart outputs sooner on a platform that merely pauses reading.
- **The connect case needs nothing:** FFmpeg's own connect timeout already ends it
  after 5 s, long before the 45 s socket watchdog.
- **Regression test:** `test/outputTimeout.test.ts` runs real FFmpeg on the arguments
  Bunryu builds against a destination that never answers (RTMP and RTMPS, no
  certificate needed), plus a control without the option; it passed on FFmpeg 7.1.4
  and the development machine's 8.0.1.

**Not adopted:**

- **`-timeout`.** It is not a TCP timeout for RTMP: it implies listen mode and
  FFmpeg tries to bind the destination port ("Address already in use").
- **SRT destinations.** The option is a different setting for `srt://`; they need no
  timeout, see [below](#srt-destinations-need-no-output-timeout).
- **A shorter progress-watchdog stall.** It would also restart outputs fed by an
  idle input, which the watchdog deliberately ignores.

**Not tested:** a real platform ingest, and RTMPS certificate verification (FFmpeg's
default does not verify).

**Revisit when:** outputs restart with "Connection timed out" against a healthy
platform (raise the value), or FFmpeg is upgraded (the regression test checks the
mechanism).

### Our own FFmpeg build sends YouTube larger RTMP chunks

**Decision:** Bunryu pins its own build of FFmpeg 7.1.4 with one patch
(`scripts/ffmpeg/rtmp-chunk-size.patch`), which adds
`-rtmp_chunk_size`. Outputs to `youtube.com` over RTMP or RTMPS get `-rtmp_chunk_size 4096`; every
other output runs as before.

**Why:** FFmpeg sends RTMP in 128-byte chunks, two writes each, unless the server announces a larger
size. YouTube announces none (checked in FFmpeg's debug log), and FFmpeg has no option for it. On
production (8 Mbps copy outputs, 2026-12-22) an output to YouTube cost 3.4-3.8% of a vCPU and one to
two other platforms 0.6%. A big event has about 200 YouTube outputs, about 7 vCPUs.

**Measured** on the development machine (2026-12-26, an 8 Mbps 1080p50 file, copy outputs, vCPU per
output):

| Case                                                       | 128-byte chunks | 4096-byte chunks |
| ---------------------------------------------------------- | --------------: | ---------------: |
| One output to YouTube, FFmpeg master                       |            7.8% |             2.1% |
| 20 outputs to an SRS that announces 128, the pinned builds |            7.8% |             2.2% |

65536 was no better than 4096 (2.6%, one run). The received frames were identical, and a destination
frozen mid-stream still ends the output after about 32 s with either size (`-rw_timeout`). On production
an 8 Mbps copy output to YouTube cost 3.6% of a vCPU before (`n2`) and 0.9% with it (`n2d`,
2026-12-27, 23 hours); the machine changed at the same time, so not all of that is the option's.

- **Only YouTube,** because it is the one found to announce no size. Facebook and Instagram do not need
  the option: both announce 4096 on connect (checked in FFmpeg's debug log, 2026-12-27), FFmpeg follows
  that, and an 8 Mbps copy output to either cost about 2.5% of a vCPU without it (one 25 s run each).
  Another platform that announces none costs as much as YouTube did; add it once it has been tested.
  Both also take a stream sent with the option. (Facebook refuses a key again for a while after its
  stream ends, with or without the option: 45 s later it still did, 66 s later it accepted.)
- **The app relies on the pinned build** and always passes the option; the startup check only names a
  build without it. A fallback was left out because the installer and the Docker image install exactly
  this build. FFmpeg exits on an option it does not know, so going back means installing the previous
  Bunryu version, not only the previous binary.
- **The patch is kept here, not in a fork of FFmpeg:** it is one small file, and the build is a release
  of this repository like the unmodified BtbN build it replaces. GitHub Actions
  (`.github/workflows/ffmpeg.yml`) builds and publishes it when a patch or `scripts/build-ffmpeg.sh`
  changes on master; moving the pins to it is a second commit.
- **Only the patch should differ:** it is the same FFmpeg commit with BtbN's configure flags, in
  BtbN's dependency image. That image is newer, so OpenSSL, libsrt and the compiler are too, and it no
  longer has libshaderc and libzvbi, which Bunryu does not use.

**Revisit** when the pinned FFmpeg has the option: it is submitted as
[FFmpeg #27241](https://code.ffmpeg.org/FFmpeg/FFmpeg/pulls/27241). Then drop the patch and the build
script and pin a BtbN build again.

### An output is restarted for being out of sync only when a gap in one stream proves it

**Decision (December 2026):** outputs that copy the video run with `-max_interleave_delta 1000000`
(1 s), and the watchdog restarts an FFmpeg stuck with audio and video out of sync
(`utils/avDesync.ts`). Any other flood of `timestamp discontinuity` warnings only shows a warning.

An input's video can stop for seconds while its audio goes on
([fail report](../../fail-reports/2026-12-19-video-gap-av-desync-shared-encode.md)). FFmpeg's
defaults then fail twice. The muxer holds the audio for up to 10 s, longer than the 5 s after which
SRS drops a silent publisher; the option cuts that to 1 s. And a jump over 10 s is corrected with one
offset that audio and video share, so FFmpeg corrects back and forth on every packet, out of sync
until it is restarted.

The same flood also appears when the output is fine, so the warning alone proves nothing. The
`-progress` reports tell the cases apart: while only one stream is stopped, `out_time` (the stream
furthest behind) stands still and `total_size` grows.

**Evidence** (FFmpeg 7.1.4, the command `buildFfmpegArgs` builds, fed in real time):

| Input                                                     | Warnings | Output           | `out_time` still, size growing |
| --------------------------------------------------------- | -------- | ---------------- | ------------------------------ |
| Video (or audio) stops for 11.5 to 21 s                   | flood    | apart by the gap | for about the gap              |
| One stream's timestamps jump 15 s, nothing missing        | flood    | in sync          | no                             |
| Whole input stops 15 s, one stream's timestamps then jump | flood    | in sync          | no                             |
| Video stops for less than 10 s                            | none     | in sync          | for about the gap              |

A restart needs all of: a gap in one stream, ending where the flood starts, about as long as the
timestamp jump, and a flood of 15 s. In 40 runs, 24 of them with random faults, no output that was
in sync was restarted.

**Costs.** A desync that does not fit the rule only warns: a jump that differs from the gap, or a
gap in a video encode or Switcher, whose muxer still holds the other stream for 10 s. An output is
restarted for this at most once per 10 minutes, so an input whose video keeps stopping cannot keep
its outputs restarting; a second desync within that time waits.

**Not for video encodes:** with 1 s, a 720p encode failed at start ("Error submitting a packet to
the muxer: Invalid argument"), most likely because x264's own delay is longer.

**Rejected:** `-dts_delta_threshold 30` keeps an output in sync through a gap of up to 30 s, but
breaks the harmless case: a 15 s jump with nothing missing gave 15 s of silence and an output 15 s
out of sync. `-copyts`: after a timestamp reset the output's timeline stays stuck. Restarting on
every flood: it interrupts healthy outputs.

**Revisit when:** FFmpeg is upgraded (`test/videoGap.test.ts` checks that a gap is still recognised).

### An output that never connected is reported as waiting for input, and restarts record the input source

**Decision (October 2026):** when the socket watchdog finds no destination socket on
an output that has written nothing, it reports "No input data" instead of "Destination
socket unhealthy". Before the socket or progress watchdog restarts an output, it reads
the output's stream from SRS (at most 2 s, `/api/v1/streams`) and, for a shared
output, the shared encode's state, and puts both in the History record and the
`ffmpeg-restart` diagnostic event. The input's `-rw_timeout` stays at 10 minutes.

**Incident (2026-10-25, pipeline 12):** a shared encode ran and wrote at 2.4-2.5 Mbps
for 25 minutes (its health snapshots) while the YouTube output reading it from SRS
failed 19 times in a row; a second key on the same pipeline failed the same way. Every
attempt ended with an empty stderr but `Error opening input file
rtmp://127.0.0.1:21935/internal/r12_copy_a0`, and its only socket was the one to SRS:
it never connected to YouTube. The watchdog blamed the destination ("RTMP socket
missing") because that is the only thing it checked. Three other pipelines started in
the same 15 s with the same settings worked. Once the outputs were stopped and the
shared encode idle-stopped, the next start worked. SRS ran at log level `warn` and
logged nothing about the stream, so the state inside SRS was not recorded.

**Why these changes:** the misleading wording sent the investigation to YouTube; and
the one fact that would have told an input fault from a destination fault (what SRS
held for the stream at that moment) was not captured.

**Where the evidence is recorded:** in each output's own History and in the
diagnostics, per output. Recording it once per source stream (in the pipeline log,
with the other outputs pointing at it) would stop the repeats and the SRS calls, and
is the same fault for outputs that read the input directly; it was left out for now
because the 3 s shared request already bounds the load and per-output records are
enough while this has been seen once. It would relax the convention that outputs do
not write to the pipeline log. Revisit if many outputs failing together make the
repeats a problem.

**Why not a shorter input `-rw_timeout`:** it also bounds every read while running, so
a brief gap in the input would restart outputs and eat their 5-attempt budget. The
10 minutes exist for publisher-less pulls (see the entry on blocked destinations
above); the watchdogs end a stuck open after about 45-50 s anyway.

**Later (2026-11-30):** the fault was reproduced and its cause found in SRS 6.0; it is
not specific to shared encodes, and a plain disconnect of the publisher cures it, with no
gap and no reader restarted. The automatic recovery it led to is the next entry.

### The stuck-stream check was removed: SRS 7.0 fixes the race

**Decision (December 2026):** the health poll no longer looks for a stream that SRS receives
but serves to no reader, and never reconnects a publisher or restarts a Switcher for it.

**Why it existed (from November 2026):** SRS created a source with `stream_die_at_ = 0`, so its
3 s cleanup tick could remove a new source before the publisher reached `on_publish`. The
publisher kept it, was listed as publishing at its normal rate, and every player got an empty
one until a new publisher session. Fixed for RTMP in SRS 7.0.127 (ossrs/srs#4449), never in
6.0. It was seen in production on 6.0: about one of ten loopback inputs was stuck after each of
4 full restarts
([fail report](../../fail-reports/2026-11-30-srs-accepts-publisher-but-serves-no-media.md)),
and with the hook slowed to 2.5 s the SRT input was stuck after 3 of 3, until its publisher
was disconnected.

**Measured on 2026-12-23** on a private SRS with the `on_publish` hook delayed, streams stuck
out of 20 per run (the hook normally answers in 1-2 ms):

| Hook delay | RTMP, 6.0-r3 | RTMP, 7.0-r0 | SRT, 6.0-r3 | SRT, 7.0-r0 |
| ---------- | -----------: | -----------: | ----------: | ----------: |
| 0 s        |            0 |            0 |           0 |           0 |
| 1.5 s      |           11 |            0 |          12 |           0 |
| 2.5 s      |           16 |            0 |          18 |           0 |
| 4 s        |           20 |            0 |          20 |         6-8 |

On 7.0-r0, RTMP also had none at 6 s, and SRT had none up to 2.9 s and 2 at 3.3 s. An earlier
run on a private SRS 6.0 (2026-11-30) stuck 1 of 20 streams at 0 ms and 20 of 20 at 4 s, and
0 of 80 with the fix.

**Why removed:** the pinned SRS 7.0-r0 does not show the fault for RTMP, and SRT, which it
could still hit, no longer goes through SRS. What was left was a safety net for an unknown
fault, at the price of a poll rule that disconnects live publishers.

**If a stream is stuck again:** the input shows as live at its normal bitrate, while the
outputs reading it get no data and are restarted by their watchdogs, and its media probe may
fail. In SRS's clients list (`GET /api/v1/clients` on its loopback API) the publisher receives
at the stream's rate and each reader that joined after it has a `send_bytes` of about 4.4 KB
(the handshake); a healthy reader has megabytes. A failed output's History records the same
reader counts. Ending the publisher's session cures it, and readers already waiting are then
served: restart the encoder, or `DELETE /api/v1/clients/<publisher id>`; for a Switcher,
restart it from the dashboard; for a shared encode, stop every output of the pipeline, wait
about 20 s and start them again. Then check the SRS version and how long the `on_publish`
hook takes. The check itself (`utils/streamServing.ts`) is in the git history.

### A repeated crash is one History record, and recovery is a field on it

**Decision (October 2026):** an output's History keeps at most 10 records. A crash
with the same signature as the previous crash record (first and last line, numbers and
addresses blanked, nothing but warnings in between) increments `count` and `lastTs`
on that record instead of adding one. When an output with a current crash has run for
60 s and is writing data, the crash gets `recoveredTs`, which ends its time as the
current error. No separate "recovered" record is written.

**Why:** a failure that repeats gets one slot instead of up to ten: on 2026-10-25
the first output failed 19 times in a row the same way, which with one record per
attempt leaves only the last ten copies and none of the records before them. And an
output that restarted by itself stayed red until someone stopped and started it,
because nothing but a stop or a start supersedes a crash. A separate recovery record
would have taken a slot per episode for no information the crash does not carry.

**Choices:** the first crash keeps its message (nearest the onset, the most useful),
and later ones are in the diagnostics events; `lastTs` is what the card shows as the
time of the error. 60 s is the limit that already ends a failed-attempt streak, so an
output that crashes again seconds after restarting does not flash normal in between.
The output's verdict is an error for as long as the crash is current, so the dot, the
card, the Issues filter and Key Vault all turn red and back at the same moment.
The retry count starts over at recovery. A crash after a recovery is a new record even
with the same text, so a flapping output is still visible as separate episodes.

**Revisit when:** distinct failures are being merged (widen the signature) or a
flapping output fills the History with episodes.

### Don't add an `ss -ti` ack-progress check; `-rw_timeout` is the knob

**Decision (October 2026):** the socket watchdog keeps reading only the socket state
from `ss -tanp`. It does not read `ss -ti` to notice a connection that stays
ESTABLISHED but stops being acknowledged. How fast a blocked RTMP destination is
given up on is set by `-rw_timeout` (see the entry above).

**Measured** on the production VM (Ubuntu 22.04, FFmpeg n7.1.4) with a 4.2 Mbps copy
push of a looped clip to a destination SRS on a private loopback port, with the
output's `-rw_timeout 10000000`. The fault started at t=20 s; "ack stall" is the time
`bytes_acked` has not advanced while data is queued. The silent drop was one
`iptables` DROP rule on the destination port.

| Fault                                        | First ack stall of 3 s | 10 s              | Exit by FFmpeg |
| -------------------------------------------- | ---------------------- | ----------------- | -------------- |
| Silent drop (nothing delivered)              | +3.2 s                 | n/a               | +34.6 s        |
| Frozen receiver (SRS `SIGSTOP`, zero window) | +9.8 s                 | +16.9 s           | +40.1 s        |
| 8% of packets dropped, still working         | never                  | never             | never          |
| 30% of packets dropped, still working        | +22.0 s                | never (max 6.1 s) | never          |

**Why not:**

- **The gain is about 25 s on a rare failure.** A rule of "10 s without ack progress"
  would end a dead connection at about +10 s instead of +35 s. That is more aggressive
  than the 30 s of blocked writes the `-rw_timeout` decision accepts, so it would
  restart sooner on a platform that merely pauses reading. A threshold that respects
  that decision (about 25 s) gains 10-15 s.
- **The same trade-off is already one constant.** `-rw_timeout 5000000` gives up
  after about 15.6 s on mid-stream RTMP (measured above), with no new code.
- **It cannot see the other cases.** A destination that never answers has an empty
  send queue, and SRT destinations are UDP.
- **The signals overlap.** The 30% loss run stalled acks for 6.1 s while the stream
  kept flowing, and the frozen receiver and a lossy path are not cleanly separable
  from the ack counters alone.
- **Cost:** multi-line `ss -ti` parsing across up to 500 sockets and per-socket ack
  state in the highest-risk loop.

**Seen in the same runs:** after about 4.6 s the destination SRS closed its side
(probably its idle-publisher timeout; not checked), leaving the output's socket in `CLOSE-WAIT` with
1.78 MB queued, which the existing socket watchdog already acts on.

**Not tested:** a real platform ingest. Everything above ran on loopback, so how
long YouTube or Facebook pause reading before they resume is unknown.

**Revisit when:** a silently dead connection costs more than the current give-up
time in a real incident, or outputs need to give up in under 15 s without the
false restarts that a shorter `-rw_timeout` risks.

### SRT destinations need no output timeout

**Decision (October 2026):** SRT destinations get no equivalent of the RTMP
`-rw_timeout`. FFmpeg's libsrt already ends a dead one within seconds.

**Measured** on the production VM (Ubuntu 22.04, FFmpeg n7.1.4) with a 4.2 Mbps copy
push of a looped clip, `-c copy -f mpegts srt://127.0.0.1:<port>?streamid=…`, no extra
options, to a private loopback port:

| Destination                                                                                             | What ffmpeg did                                                                 |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Never answers (a bound UDP socket that replies to nothing)                                              | exit after 4 s with "Connection … failed: Input/output error"                   |
| SRS as the SRT listener, `SIGSTOP`'d mid-stream                                                         | exit 6 s later (`Error writing trailer: Input/output error`)                    |
| SRS as the listener, every packet of the port dropped in both directions mid-stream                     | exit 6 s later, the same error                                                  |
| A libsrt receiver (FFmpeg) whose output pipe nobody drains, so it stops consuming the stream mid-stream | kept sending for 150 s: progress advanced, no stall, RSS flat at 35 MB, no exit |

- **Why 6 s:** libsrt's peer idle timeout (5 s by default) closes a connection that
  hears nothing from its peer, and a send on it fails. That is far tighter than the
  30 s that RTMP needed `-rw_timeout` for, so the retry loop takes over on its own.
- **A receiver that stays connected and stops reading** is not a hang. The sender
  keeps sending (probably because live mode drops at the receiver instead of blocking
  the sender; not checked), so the output looks healthy and nothing restarts it. No sender-side signal tells that
  case apart from a working destination, as with an RTMP destination that
  acknowledges data it never uses.
- **A destination URL that sets `timeout=`** (or another libsrt timeout) changes
  these numbers; the runs used no options.

**Regression test:** `node scripts/test-faults.mjs srt` reproduces the first, second and
last rows on the local stack (the silent path needs `iptables` and root, so it was only
measured on the VM).

**Not tested:** a real SRT platform, a one-way loss (packets dropped in one direction
only), and a libsrt version other than the one built into the pinned FFmpeg.

**Revisit when:** SRT outputs hang or restart late against a real destination.

### Output SRT link statistics are not shown

**Decision (December 2026):** an output to an SRT destination has no loss, retransmit,
drop, RTT or send-buffer figures, unlike an SRT input. SRT destinations are rare and
the figures would be for completeness, not for an incident we could not explain; the
card's bitrate and speed badge and the progress watchdog already cover an SRT
destination that stops taking the stream
([above](#srt-destinations-need-no-output-timeout)).

**Why there is no cheap source:** libsrt keeps these counters inside the sending process,
the output's FFmpeg, and nothing outside it can read them.

- **FFmpeg** never calls `srt_bstats`: no option, log line or `-progress` field carries them.
- **The kernel** sees only a UDP socket. Measured on an FFmpeg SRT sender with
  `ss -uampn`: libsrt leaves the socket unconnected (`0.0.0.0:*`), so it cannot be matched
  to a destination; the send queue stays at 0 because libsrt buffers in user space; and the
  drop counter counts only control packets the kernel discarded on receive, which stays at
  0 even on a lossy link. Showing it would read as a health figure that always says fine.
- **SRS and Goryu** are not on the path: an output reads its input from them on loopback
  and connects to the destination itself.

**Rejected ways to get them:**

- Pipe each SRT output's MPEG-TS from FFmpeg into `srt-live-transmit`, which prints JSON
  stats every second. Every libsrt figure, from stock binaries, but a second process per
  output that must start, stop and fail with the first: more states in the output
  management that [ADR 0001](../adr/0001-robustness-before-performance-in-output-management.md)
  keeps plain.
- An FFmpeg patched to log `srt_bstats` periodically, parsed from stderr like the
  progress lines: a small change here, but an FFmpeg fork to maintain instead of the
  official pinned build.

**Revisit when:** FFmpeg exposes SRT statistics, or an incident with an SRT destination
needs them.

### Translation outputs were removed

**Decision (October 2026):** the beta translation output (mixing a translator
pipeline's audio over the source, with speech detection, ducking, delay and
restore timing) is removed: the code, the `translation_config` column (schema
version 3), the `translator_meter_stale_ms` setting and the `zeromq` npm
dependency, together with the `amix` and `azmq` filters the FFmpeg build check
asked for.

**Why:**

- It was a beta that no production event used, and it was not clear that one would.
- It was a second path through the system. Its own module (868 lines) ran and
  supervised a separate FFmpeg per output, copying the output service's kill
  escalation, memory watchdog, stall watchdog and exit handling. `outputs.ts` had
  six places that skipped translation outputs, and its interface carried three
  methods only the mixer called. The two supervisors had already drifted.
- Reading the mixer before removal turned up two faults the regular output path does
  not have. A mixer that crashed was started again by its 1 s reconcile tick with no
  back-off, so a destination that refused connections would cost one FFmpeg spawn per
  second, indefinitely (regular outputs back off from 1 s to 16 s). And the bulk
  create route accepted translation audio without translation settings, which saved
  an output that nothing would ever run and nothing reported.
- It tied one pipeline's output to another pipeline's live state, a coupling no other
  output has.
- Keeping it meant keeping and testing all of that for no user: about 830 lines of
  tests of its own plus cases inside the output, health, database and API tests.

**Restoring it:** the last commit that has it is `55a7c40`
(`git show 55a7c40:src/services/translationMixer.ts`; its usage page was
`docs/2-usage/3-translation.md`). A restored version should supervise its FFmpeg
through the same code as regular outputs, with the same retry back-off, instead of a
second supervisor.

**Moving a database:** production was moved from schema version 2 to 3 on 2026-10-29
with a one-off script (back up, delete translation outputs, drop the column, stamp
version 3), then deleted. Another version 2 database is wiped by the installer, or
migrated with `git show 79d20ce:scripts/migrate-db-2-to-3.mjs`.

**Revisit when:** a real event needs interpreter audio mixed into the program.

### An output that publishes into its own pipeline, directly or through other pipelines, is saved and marked, not refused

**Decision (November 2026, replacing an October 2026 rule that refused to save it):** an
output whose destination is this server's own `live/<key>`, where that key is the
pipeline's own input or the chain of such outputs leads back to it, can be created,
pasted and edited. Its card shows a yellow advice line
("Loops back into this pipeline's own input, so it cannot work"); it is not an error in the
output's History. The output form's restream dropdown does not
offer the pipeline itself; a custom RTMP/SRT URL or a pasted
output is the way to get a loop. Nothing on the server looks for one. A destination's stream key names the one pipeline it feeds, so the chain is followed
from pipeline to pipeline.

**Why saved, not refused:** pasting a pipeline's outputs into another pipeline failed
as a whole ("Output 2: destination loops back into this pipeline's input through
pipeline "Pipeline 3""), with no way to see which output it was or to fix it
afterwards: the operator had to edit the clipboard by hand. A saved output with the
warning on its card can be corrected in the edit dialog.

**The line is the dashboard's:** it is worked out in the browser from the publish URLs
it knows (the public host and the loopback one, RTMP and SRT), like the
duplicate-destination line, so it costs the server nothing. Another spelling of the address
(a decimal IP, a name of this machine) gets no line, as recognising it needs DNS. Refusing to start such an output, and recording
the loop as a stopped error, were tried and dropped as more logic than the case
needs: the failure below is already contained. A re-check of every saved output when the app
starts, which stopped loops and blocked destinations, was removed in December 2026 for the same
reason, and because a restart should not turn off an output.

**Why:** outputs may use loopback on the server's own ports so pipelines
can restream into each other, and nothing stopped an operator pasting the pipeline's
own publish URL. **Observed** on the test stack (2026-10-31, SRS 6.0-r2, FFmpeg
7.1.4): a copy output pulling a live pipeline and pushing to the same key is refused
by SRS (`Error opening output ... Input/output error`) while the input keeps running,
so the stream is not corrupted, but the output could never work, and it would sit in
the retry loop for as long as the event runs. Marking it on the card tells the operator
before they start it.

**Limits:** only outputs on this server's own ingest are followed. A destination
that reaches the server through another address or another machine is not recognised.

**Revisit when:** a loop shows up that the check misses (for example through a relay server
on another host) or SRS starts letting a second publisher take over a live stream,
which would turn a failing output into a feedback loop.

### An output's address is not restricted, only marked

**Decision (December 2026, replacing rules that refused to save it):** an output can point at
any address. Its card shows a yellow advice line for this server on a port other than its own
RTMP/SRT inputs, for a link-local address and for the `internal` app of the shared encodes.

**Why:** the refusals needed a DNS lookup (up to 3 s) on every save and a copy of FFmpeg's URL
parsing, and stopped a whole paste for one address. They protected little: only a signed-in
operator can add an output, and it speaks RTMP or SRT, so it cannot read an HTTP service such as
cloud metadata. A wrong address fails and retries on its own, like any other destination.

**Tradeoffs:** the browser reads the address as typed, so a name or a decimal IP that leads to
one of these gets no line. An output that names a running shared encode's stream can take its
place while that encode restarts, and the outputs that read it then send the wrong video; that
takes typing the encode's internal name on purpose.

**Revisit when:** people who are not trusted operators can add outputs.

### The vertical encodes are 720×1280 at half the frame rate

**Decision:** `vertical_rotate` and `vertical_blur` halve a frame rate above 30 fps
before any other filtering, scale to 720×1280, and encode with `veryfast`, a 3 Mbps
cap, a 50-frame GOP and 8-bit 4:2:0. `vertical_blur` blurs its background at 180×320
and scales it up.

**Why:**

- The earlier `vertical_rotate` sent 406×720 from a 1080p input, with a keyframe only
  every 5 s at 50 fps, no bitrate cap, and the input's pixel format.
- 25 fps at 720×1280 costs about as much CPU as 50 fps at a little over half that
  size, and vertical platforms take 25–30 fps.
- Blurring at a quarter of the size looks the same as blurring at full size (the
  MLS filter it is taken from, `boxblur=10:1` on 720×1280) and cost 1.31 against
  1.83 vCPU.
- The frame rate expression falls back to 30 when FFmpeg cannot tell the input's rate
  or reads a timestamp rate such as 1000, so it can never multiply the frames. The
  50-frame GOP is 2 s at 25 fps and 1.7 s at 30, without a time expression that a
  timestamp jump could upset.

**Evidence:** development machine (8 cores), pinned FFmpeg 7.1.4, generated 20 s
1080p50 H.264 input, the application's arguments (2026-12-24): 1.45 vCPU and 340–350 MB
for each; from 4K50 2.15 vCPU and about 600 MB. The old `vertical_rotate` measured
1.06 there and 1.19 on the `n2`. Neither new one is measured on the `n2` yet.

**Revisit when:** a platform needs 50–60 fps or 1080×1920 vertical.

## Sizing

### Sizing guidance is a measured table, not a calculator

**Decision:** [Sizing a server](../1-getting-started/4-sizing.md) gives per-item CPU
and RAM costs, a formula and example GCP machine sizes. There is no calculator in
the dashboard, and no cost model for individual machine families.

**Why:**

- **The inputs are few.** CPU is dominated by the number of distinct video encodes.
  Copy outputs and audio re-encodes are small, so a table answers "which VM?" as
  well as a form would.
- **A single number would imply precision the data does not have.** An encode's CPU
  varies by about 1.5x with the content (1080p: 1.5 vCPUs on a clean test pattern,
  2.5 on noisy motion), and only two machine families were measured, not with the same load. The table shows
  ranges and a headroom rule instead.
- **Less to maintain.** A dashboard widget is code to test, ships in every install
  and reaches only people who have already installed it; the audience is the person
  choosing a VM.
- **Docs are plain Markdown,** rendered by GitHub and the org site, so an
  interactive widget has nowhere to live in them.

**Evidence:** production since the move to an `n2d-highcpu-2` (AMD EPYC Milan, Ubuntu 24.04, our own
FFmpeg 7.1.4 build), read from the per-minute health snapshots of 26-27 and 30-31 December 2026 and
grouped by which inputs and outputs were running. Host is the app's own figure at the time. Kernel is
`/proc/stat` as the Ops Agent recorded it, over the same phases:

| Running                                       | Minutes | Goryu |  SRS | Outputs (vCPU each)                           | Host | Kernel (softirq) |
| --------------------------------------------- | ------: | ----: | ---: | --------------------------------------------- | ---: | ---------------: |
| Bonded 9 Mbps, RTMP 8 Mbps                    |      28 |  0.09 | 0.01 | audio 0.085, copy 0.007                       | 0.21 |         not read |
| The same and a plain SRT 9 Mbps               |     185 |  0.23 | 0.02 | audio 0.090 and 0.093, copy 0.007             | 0.43 |      0.50 (0.08) |
| The same and a bonded 22 Mbps (4K)            |    1170 |  0.38 | 0.01 | audio 0.097, 0.098 and 0.112 (4K), copy 0.009 | 0.70 |      0.81 (0.15) |
| 15 RTMP inputs, 133 Mbps, a copy of each      |     970 |  0.02 | 0.13 | copy 0.009 (11 Mbps) and 0.011 (8 Mbps)       | 0.28 |      0.41 (0.14) |
| The same and a bonded 9 Mbps, audio re-encode |     349 |  0.10 | 0.13 | copy 0.010 and 0.011, audio 0.127             | 0.49 |      0.63 (0.19) |

(The third row's kernel figure is over 1923 minutes, to the end of 27 December UTC.) The app then
read Node's `os.cpus()`, which has no softirq field, so its host figure missed 0.08 to 0.19 vCPU of network
work here. The estimate is therefore set against the kernel's figure: a copy output counts 0.02 and an
audio re-encode 0.15, more than their FFmpeg uses, to carry their share of SRS and softirq.

In a 30 s sample libsrt's receiving
threads used 0.13 of Goryu's vCPU and its sending thread 0.08. The previous production VM (`n2`,
stock FFmpeg) was live in the same days: 0.036 for an 8 Mbps copy output to YouTube, 0.006 to another
platform, 0.075-0.09 for a shared audio encode.

The older evidence is from the production VM of October (GCP `n2`, 4 vCPU, 4 GB, FFmpeg 7.1.4), and
its sending cost is that of 128-byte RTMP chunks. The benchmark ran on 2026-10-18 in an idle window. A private SRS pair on loopback ports with copies of
the production binaries was fed a generated 1080p30 ~6 Mbps stream. FFmpeg ran with
the application's own arguments, each case 15 s warm-up and 45 s measured, CPU from
`/proc/<pid>/stat`, `nice 19`, aborting if production FFmpeg or a live stream
appeared. The SRT figures were measured with the outputs reading from an SRS SRT server, as they did
then. It ran as two per-origin scripts, now merged into
`skills/benchmark-sizing/sizing-benchmark.py` (the `benchmark-sizing` skill), which
is how to repeat it.

- Copy output: 0.005 vCPU on an RTMP input, 0.02 on SRT (plus 0.01 in SRS); 30
  outputs: 0.16 and 0.93 vCPU.
- Audio re-encode: +0.03 (RTMP) and +0.04 (SRT).
- Encodes at 30 fps (clean / noisy): `720p` 1.1 / 1.7, `1080p` 1.5 / 2.5,
  `vertical_rotate` 0.6 / 0.8 vCPUs. The production feeds are 50 fps, so these
  understate the real use (below).
- Saturation: four `720p` encodes ran at 0.52x real time, three `1080p` at 0.48x.

Observed on production from the per-minute health snapshots (10 to 19 October 2026,
read-only, before shared encodes were deployed there):

- Copy output at 7–10 Mbps on an RTMP input: 0.039 vCPU to an RTMP destination and
  0.036 to RTMPS, 34 MB, against 0.005 in the benchmark. The extra is sending, not
  TLS: about 0.004 vCPU per Mbps sent, which with the benchmark figures reproduces
  the observations to within about 0.04 vCPU.
- Audio re-encode on an SRT input: 0.077 at under 4 Mbps, 0.072 at 7–10 Mbps and
  0.167 on a 4K feed (about 20 Mbps); 47–61 MB. These come from
  `skills/benchmark-sizing/observe-prod.py`.
- Ingest: a 4K (19.9 Mbps) and a 1080p (9.1 Mbps) SRT feed cost SRS 0.10 and the
  Goryu 0.20 vCPU, about 0.01 vCPU per Mbps; Node 1% and 217 MB.
- A dry run on 2026-10-19 sent the 4K feed to YouTube primary and backup (copy video,
  audio track re-encoded): 0.181 and 0.185 vCPU, 56 MB (129 MB at start), 19.95 Mbps
  at 1.0x for 4 minutes; SRS rose 0.058 vCPU for the two readers and Goryu did
  not change. Two 4K encodes were run for memory on a development machine (FFmpeg 8,
  synthetic 20 Mbps input): `vertical_rotate` 472 MB and `720p` 608 MB. With the
  production figures for copy and for `1080p` (940 MB, below) they confirmed the 4K
  memory limit of twice the HD limit (3x above copy, 1.9–2.1x above the encodes), so
  it was left unchanged.
- The encodes in their real use, on the live 1080p50 and 4K50 feeds with the
  application's arguments: `720p` from 1080p 2.05 vCPU and 270–280 MB (60 s, 1.0x),
  `vertical_rotate` from 1080p 1.19 vCPU and 175 MB (90 s, 1.0x). `1080p` from 4K
  ran at 0.53–0.58x on the 4-vCPU `n2` and the SRT pull then broke after about 20 s,
  while decoding alone kept up at 1.83 vCPU (1.1x), so a 4-vCPU host cannot do it. On
  the same VM resized to 8 vCPUs (2026-10-19, 24 Mbps feed) it ran at 1.0x for 90 s at
  5.94 vCPU and 930–940 MB, leaving the host about 90% busy.
- The 2026-10-18 event (21 outputs on average, 17 Mbps in): all processes together
  averaged 1.07 vCPU, peaked at 2.40, and the host used 1.15 GB of RAM on average,
  1.28 GB at the peak.

This replaces the earlier "about one core per encode", "negligible" copy cost and
"hundreds of outputs on modest hardware" statements, which did not match these
measurements.

**Costs:** the current output figures rest on at most 16 outputs of one server, and the examples with 100
outputs multiply them. How softirq splits between receiving and sending was not measured. Everything about video encodes is from the `n2`. `720p` and `vertical_rotate` were
measured on the production feeds, `1080p` from 4K only for speed and memory (it does
not keep up on 4 vCPUs), and the benchmark input was 1080p30. Copy outputs on an SRT
input and audio re-encodes on an RTMP input have no clean production observation.
They exclude previews.

**Revisit when:**

- FFmpeg, x264 or an encoding profile changes, since every cost above depends on
  them.
- An event with 50 or more outputs has run on the `n2d`: replace the extrapolation, and the advice to
  double it, with what that measured.
- Other machine families (`c3`, `n4`) are measured.
- People keep asking for an interactive tool: a spreadsheet linked from the page is
  the cheapest next step before a dashboard feature.

### No hard cap on inputs or outputs

**Decision:** the server refuses neither a pipeline nor an output because of a
count. The 50 inputs and 500 outputs in the
[introduction](../1-getting-started/1-introduction.md#capacity-and-limits) are the
tested envelope, as a recommendation. A pipeline's stream key is made when it is
created ([ADR 0008](../adr/0008-each-pipeline-owns-its-stream-key.md)), so there is no
fixed number of keys either.

**Why:**

- **The machine is the limit, and the operator knows it.** Whether 500 outputs fit
  depends on bitrate, protocol and audio re-encodes (an estimated 2 vCPUs per 100 copy
  outputs at 8 Mbps from an RTMP input, 15 if each has its own audio re-encode, see [Sizing a server](../1-getting-started/4-sizing.md)). A fixed
  number is too high for a small VM and needlessly low for a large one.
- **A cap refuses work during an event.** The old output limit (500, enforced in the
  database layer) answered the 501st with `409`, and the bulk create refused a
  request of more than 500 outputs, on a server that might have had room.
- **A fixed set of keys would be a second cap.** A number of keys is the most inputs there
  could be, and nobody can size it from the machine, so a key is made with its pipeline.

**Behavior:** a request body is limited to 1 MB, which bounds a bulk create. An old
`bunryu.json` that still sets `stream_key_count` starts as before: unknown keys are ignored.

**Costs:** nothing stops an operator from adding more than the host can run. The
protection against that is the sizing guidance and the output and host-memory
watchdogs, not a refusal.

**Revisit when:** a deployment overloads itself with outputs added in good faith, and
a warning in the dashboard (rather than a refusal) would have helped.

## Dashboard

### Installable as an app with a manifest only, no service worker

**Decision:** `public/manifest.webmanifest` and the icons in `public/icons/` let
Chrome and Edge install the dashboard as a standalone window. There is no service
worker.

**Reasons:**

- Chrome does not require a service worker to offer install on desktop.
- The server sends `no-store` on every JS and CSS file so a deploy never leaves a
  browser on an old module graph (see `src/index.ts`). A service worker is a
  second cache that could undo that.
- An offline shell would be useless: the dashboard is only meaningful with the
  live API.
- The manifest link uses `crossorigin="use-credentials"`. Production sits behind
  Cloudflare Access, and a manifest request without the Access cookie is
  redirected to the Access login and silently ignored.

**Revisit** if push notifications or an offline page are wanted; both need a
service worker and a cache policy that keeps deploys from going stale.

### Every two-half status dot has the same hover

**Decision:** the pipeline list and a shared encode row share one renderer
(`public/ts/features/status-tooltip.ts`). The hover has a heading per half
(pipeline: Input, Outputs; shared encode: FFmpeg, SRS input), then that half's problems
or one muted line, "OK" or why it is off. A switched-off encode shows a single "Idle"
line. The gradient comes from one helper too. The hover says what is wrong and has no
advice: the advice is an info icon on the line where the problem is listed on the pipeline
page (the output card, the input's stats) and under the row on the Overview. The SRT input card has
no dot and no problem lines of its own: the link's problems are listed with the input's, in
the same place for SRT and RTMP, and the pipeline's dot carries the link's colour.

**Why:** the three had grown apart: the pipeline dot listed problems in one mixed list
and showed nothing when healthy, the SRT dot listed problems or one sentence, and the
shared encode dot had headed halves. With the same dot shape on all three, a reader
expects the same hover, and a mixed list does not say which half to look at. The advice
left the hover (November 2026) because it made it long and the line it belongs to is
where somebody acts on it.

**In the pipeline's hover** the SRT link's problems sit under Input, because the dot's left
half already takes its colour; the outputs sit under Outputs.

### The Overview changes nothing

**Decision (December 2026):** the Overview shows state and opens a History, from a button on a row
with something wrong; it has no control that changes the server. A Switcher or a shared encode is restarted from its card on the pipeline page
(the user's decision).

### The Overview has the host charts first and the issues on rows of their own

**Decision (December 2026):** the Overview is, from the top: the four host charts, two by
two and as tall as lets all four fit one screen, "Needs attention", the tables, and the usage table.
An issue is on a full-width line under its row, never in a column.

**Why:** the operators watch the charts all through an event and read the tables once, at the start.
On half a screen the charts were stacked, so only three showed, and an Issues column of about 60 px cut an
FFmpeg error into a word a line. "Needs attention" is under the charts so that an issue that comes or
goes does not move them; the pipeline list's counts say that there is one.

**Not adopted (the user's decisions):** small charts at the end of the page, with the issues first; a
strip with the inputs live, outputs running and issues on top. The pipeline list shows them already, and
pipelines are used at different times, so "7 of 8 live" is normal and says nothing.

### The Overview filters in the browser, and searches names, keys and URLs

**Decision:** each Overview table has its own search box on its heading line, matching
as plain, case-insensitive text: an input's name, stream key and publish URLs, an output's
own name, its pipeline's name and its destination URL. It filters the rows already in the
browser and combines with the All/Active/Issues tabs. The Issues tab also lists an
offline input when outputs of its pipeline are in trouble, and the heading badges show
"shown of total".

**Why:**

- **At 50 inputs and 500 outputs the Overview is about 32 screens**
  ([Sizing](../1-getting-started/4-sizing.md#the-dashboard-at-the-supported-ceiling)), and
  finding one output meant scrolling. The page already holds all 500 rows (about 18 KB
  gzipped each refresh), so a server-side search would add an API route for nothing.
- **Two boxes, not one:** the tables have different rows and an output matches on its
  pipeline's name too, so one box would filter two lists by different rules.
- **An offline input stays "off" everywhere else.** An idle pipeline before a show is
  normal, so marking it a warning would turn the sidebar yellow for every unused
  pipeline. It is an issue only where an operator is looking for causes: the Issues view
  with affected outputs. Before, that view listed 20 affected outputs and "No input
  issues" while two inputs were down.
- **A heading that says 500 above a list of 20** hid how much a filter had removed.

- **URLs and keys were added at the operators' request (October 2026).** The first
  version matched names only, because a destination URL can hold a platform stream key.
  But finding "the output that sends to this URL" or "the input with this key" is what
  operators search for, and the search shows nothing new: the rows still display what
  they did, and anyone who can type in the box can already open the output or input to
  read the same URL. The match is local to the browser; nothing is sent.

**Not adopted:** matching statuses, regular expressions, and a search that also covers
the SRT links table.

**Tested:** 50 pipelines and 500 outputs on the test stack, typing during the 5 s
refresh (focus, text and caret survive it).

**Revisit when:** operators ask to search by status, or the output limit rises.

### The Outputs list has a filter bar, and a pipeline's Issues filter means what the card shows

**Decision (October 2026):** above a pipeline's outputs sit a filter box (name or
destination URL), and the **All** / **Active** / **Issues** tabs of the Overview, each with
its count. **Active** keeps what the Overview's Active tab keeps (an output set to run, one
with a warning or an error, one stopped after repeated failures), so outputs stopped by hand
(backups, old platforms) can be put out of sight; it replaced a lone Issues toggle in
December 2026 so the three pages filter alike. **Issues** keeps an output with an
error or any warning its card shows: a crash being retried, a stop after repeated
failures, a warning from the running output, "Same destination as …" and the encoding
advice. The filter is per browser, starts on All with an empty box for each pipeline, and cards cannot be
dragged while it hides any.

**Why:**

- **A failing output among 100 meant scrolling about 6 screens** (a healthy card is 56
  px). The Overview already filters, but only across pipelines and without the card's
  warnings.
- **The sidebar's counts are not enough.** They count each output's live status, so they
  leave out the card-only warnings (a same-destination warning on a running output, advice
  on a stopped one). The filter uses the card's rule, so what is yellow or red is what
  Issues keeps, and the Issues count can differ from the sidebar's for that reason.
- **No dragging while filtered:** the saved order lists every output, so a drag of only
  the visible cards would drop the hidden ones from it.

**Not adopted:** a one-line row mode (a healthy output is already one row in a normal
width; the height is in warning lines), and a sort that puts problems first (the saved
manual order stays), and badges counting errors, warnings, running and stopped beside the
tabs. They repeated the sidebar's counts and the Issues count, and could not be read at a
glance: one bucket per output dropped a stopped output with a warning from "stopped", and
overlapping buckets showed a green "1 running" for an output whose only state was a
warning. They were removed in December 2026.

**Revisit when:** repeated warnings across many outputs keep filling the list (grouping
identical warning lines was left out), or the sidebar counts confuse operators.

### An output's figures are shown only when they are off

**Decision (October 2026):** the output card shows a figure only when it is abnormal,
as its own badge with its own tooltip and colour (a red memory badge next to a yellow
speed one), and nothing for a healthy output: the bitrate outside 60% to 140% of the
pipeline input's (when the output copies the video and the input's rate is known) or below
200 kbps; the CPU from 50% of a core on an output that copies the video, and always on an
output with a video encode (November 2026: it was never shown there, but an encode is what
the host's CPU goes on, so each one's cost should be visible); the memory from
70% of its limit; the speed outside 0.95x to 1.05x, with no mention in the tooltip. A shared
encode's badge is judged the same way and leaves out only an expected bitrate. The full per-output figures stay in the Overview's Outputs table.

**Why:**

- **Every healthy copy output printed the same "8.0 Mbps / 0.4% / 35 MB"**, which carried
  no information until it differed, and it was clutter on 100 rows. A copy output costs
  about 1 to 4% of a core and 35 MB ([sizing](../1-getting-started/4-sizing.md)), so 50% of a
  core is far outside normal; an output with a video encode runs at 100% or more by design,
  which is why its CPU is shown always and not as an alert.
- **The band is wide because the numbers differ for normal reasons.** On an SRT input
  SRS reported 8.9 Mbps and the goryu legs 9.2 (libsrt counts 44 header bytes in each
  1316-byte packet, +3.3%), while copy outputs read 8.2 and 8.0: FLV carries less
  container overhead than MPEG-TS. FFmpeg's `bitrate=` is also an average since the
  output started, not the current rate.
- **A faulty output is caught elsewhere too:** below the 200 kbps minimum or with no
  bitrate the card warns, and the stall watchdog restarts a frozen output.

**Limit:** because the figure is a lifetime average, a drop in a long-running output
moves it slowly and may not leave the band. A rate over the last 30 s (the delta of
`total_size`, as the speed already uses `out_time`) would react in seconds but changes
what `bitrateKbps` means in the API, the Overview and the low-bitrate warning, so it was
not done.

**Revisit when:** operators miss a slow drop (switch to the windowed rate), or the band
hides a real fault.

### Alert sound beeps for new problems only, in the browser

**Decision:** the dashboard beeps once a second for 5 s when a problem appears that was
not there at the previous 5 s poll:

- the server, SRS or the SRT server becoming unreachable;
- an error-level pipeline alert;
- the host's memory or disk reaching 90% (an error in `hostAlerts`; a warning is silent);
- an input going offline while its outputs are meant to run;
- an output crashing or being restarted by a watchdog.

A problem that lasts stays silent. The bell in the navbar mutes it, and its slider sets
the volume (0–500%, with 100% at a third); both are kept in browser local storage and shared by tabs on the
same site. The page tries to resume audio on startup; if browser autoplay policy blocks
it, the bell still reflects the saved mute setting. The beep and control are ported from
live-gallery's alert beeps, so both tools sound alike.

**Why:**

- **Beeping while a problem lasts gets the sound muted.** A destination that is down
  for an hour retries every 16 s. A crash within 60 s of the same output's previous
  one counts as the same episode (the server's `STABLE_RUN_MS`), so a failing output
  beeps when it starts failing, not on every retry. Tested on the test stack: an output
  to a destination refusing connections beeped once and stayed silent through its next
  five attempts.
- **The first poll after opening the page only records what is already wrong**, so a
  reload does not beep for problems already on screen.
- **In the browser, not the server.** The dashboard is on a visible screen during
  events, so its sound reaches the operator without push permissions, Do Not Disturb or
  a phone. The 5 s poll already carries everything needed, so the server is unchanged.
- **Warnings do not beep** (timestamp floods, falling behind, SRT loss): they are
  frequent and usually recover on their own.
- **Host memory and disk errors beep, host CPU and warnings do not.** Low memory ends with the kernel
  killing FFmpeg or SRS, and a full disk breaks the database, diagnostics and journal,
  and neither clears on its own. The CPU alert's thresholds come from a desktop
  measurement, not production (see [Host resource alerts](#host-resource-alerts-cpu-memory-and-disk)),
  so a beep on a healthy event would get the bell muted. It still shows in Server events.

**Not adopted:** a "silence for N minutes" button (mute is simpler, and the operator
decides when to unmute); keeping a background tab's polling unthrottled (the dashboard
is on top during events); push notifications.

**Revisit when:** operators mute it because it beeps too often, a problem worth a
beep reaches the dashboard only as a warning, or the CPU alert has fired only on real
trouble in production (then add `cpu` to the beeping host alerts).

### The Status view is one page without the sidebar, drawn in parts

**Decision (October 2026):** a **Status** view (`?view=status`) shows every pipeline as a
card with a dot per output, the host graphs and the recent warnings and errors, in the full
width with the pipeline list hidden. A plain click on a card opens the pipeline, and
Ctrl-click opens it in a new tab. The page is built once and each part (counts, cards,
problems list) is replaced only when its HTML changed; the graphs are drawn again on every
poll.

**Why:**

- **The Overview is about 32 screens at 500 outputs**
  ([Sizing](../1-getting-started/4-sizing.md#the-dashboard-at-the-supported-ceiling)), and the
  sidebar shows counts per pipeline but not where in a pipeline the failing output is. Our
  pipelines are a fan (100, 80 and 50 outputs, then 4 to 5), where a block of dots shows a
  run of failures that a count hides.
- **The sidebar is hidden there** because the view lists every pipeline itself. With it,
  the cards had three columns and scrolled; without it, four columns hold all 50 pipelines
  and 501 outputs on 1920×1080.
- **Parts are replaced only when changed** because rebuilding all 500 dots every 5 s reset
  a hovered dot's tooltip and dropped a text selection. It also cut a poll from a median of
  57 ms to 16 ms (worst of 20: 205 ms before, 27 ms after).
- **The problems list is fetched on its own every 15 s while the view is open**, not on
  every poll: it is one small query ([the Events table](#the-events-table-is-built-on-request-from-what-is-already-stored)),
  and the warnings it shows change slowly.
- **Cards are real links** so the browser's own Ctrl-click and middle-click work and a
  second screen can stay on Status while changes are made on the first.

**Not adopted:**

- **A separate wall mode** (larger type, no navbar, automatic login, a sound button, a
  periodic self-reload). The screen is a TV on a PC's HDMI output that a person sits at, so
  none of it is needed. The navbar stays so Settings, Logs and the pipelines are one click away.
- **Cards that re-order by severity**: a layout that moves between glances is harder to read.
  The Issues tab is the filter.
- **A tooltip per dot as page elements**: 500 hidden nodes for something the browser's own
  `title` does. A failed poll shows the existing connection banner.

**Revisit when:** a screen has to run unattended (needs a login that outlives the 7-day
session, a way to enable sound, and a periodic reload so a page left open for days cannot
grow), or the supported size grows past what fits a screen.

### The Events table is built on request from what is already stored

**Decision (October 2026):** the Logs page's Events table (`GET /api/events`) merges the
pipeline log lines, each output's History and the Server events when it is asked for.
Nothing new is stored. The page loads it when it opens and on Refresh, and does not
refresh itself.

A crash that is only an exit status (`exit=0`) gets the first failure line of its FFmpeg
stderr added to the row's first line, with the URL's path cut (it may hold a stream key).
The table shows only that line until the row is expanded, and an `exit=0` from SRT input
that broke under CPU overload told the operator nothing. The History keeps the message
as stored.

**Why:**

- **"What just happened" meant opening each pipeline's log and each output's History.** At 50
  pipelines and 500 outputs that is hundreds of places during an incident.
- **No new table or write path.** Writing events as they happen would add a write to the
  start, stop, restart and retire paths, which are kept plain on purpose
  ([ADR 0001](../adr/0001-robustness-before-performance-in-output-management.md)). Reading
  what is already stored cannot leave a state wrong.
- **It is cheap, so it needs no cache or timer.** At the ceiling (50 pipelines with 100
  log lines each, 500 outputs each with a full History, 100 Server events) the merge took
  about 5 ms (median 5.3, worst 6.3 of 20 runs, measured in process): one indexed query
  and parsing the History the health poll already parses.
- **`/api/srs-logs` is not reused** because it runs `journalctl` three times per request.

**Limits:** it shows what the server still holds: an output keeps its last 10 History
records (at most 5 of them warnings), a pipeline its last 100 lines, and the Server
events are the last 200 in memory. The complete record is in the diagnostics files under
`/var/lib/bunryu/diagnostics/`, which the API does not serve.

**Not adopted:** a refresh timer (the page rewrites the log tails below the table on
each load, which would reset their scroll position), and a table of events kept just for
this feed.

**Revisit when:** operators need events older than those caps, or a wall display needs a
live feed; either points to storing events or serving the diagnostics.

### Don't probe platform hosts from the server

**Decision (October 2026):** the host connectivity probes were removed: a dashboard
tab that opened a TCP connection every 5 s from the server to up to 10 configured
`host:port` targets (for example a platform's RTMP ingest) and charted the latency.
Destination failures are diagnosed from the outputs themselves.

**Why:**

- **It left no evidence.** The samples were kept only in memory (6 h) and never
  written to the diagnostics, the journal or the pipeline log, so a service restart
  erased them and nothing could be read back after an incident. Only someone with the
  tab open at the time saw them.
- **It raised no alert.** Nothing in the health poll, the alerts or the beeps used
  the result, so it could not warn during a live event.
- **The outputs already say the same.** A destination that refuses or times out
  shows in that output's History (FFmpeg's stderr tail and exit reason), in the
  socket watchdog's findings and in its retry state, per output and with a
  timestamp. The probe added only "is the platform down or just this output?", and
  only for someone who looked.
- **It has not helped.** The one incident it could have explained was a live event
  where a platform's RTMP ingest was unreachable, and no fail-report cites it. General
  network problems are watched by a separate monitor (Ping Monitor), which does not
  cover the path from this VM to the platforms.
- **Cost:** a service and loop, a settings form, a dashboard tab and chart, two API
  routes, a database table and several hundred lines of tests, for a view that has not been useful.

**Existing databases:** the table is dropped from the schema and `SCHEMA_VERSION` is
bumped to 2, so an install with a version-1 database is asked to wipe it on the next
install, like any schema change (see
[Database schema version](../3-operations/3-configuration.md#database-schema-version)).
The pipelines and outputs have to be created again from the `.bak` copy.

**Not measured:** how often operators opened the tab.

**Revisit when:** an incident shows that "the platform was unreachable from the VM"
could not be told from the output's own error. Then log one TCP connect check to
that destination in the output's existing failure event, which needs no
configuration, loop, table or UI.

### The server decides the status of an input or output; the dashboard shows it

**Decision (November 2026):** the status of every saved input and output (good, warn, error
or off) and the problems behind it, its verdict, is worked out on the server
(`src/utils/healthVerdicts.ts`, with the rules in `outputStatus.ts` and `inputStatus.ts`)
and sent in `/api/health` as `verdicts`. The dashboard reads it and works out nothing: its own
copy of the rules (`outputHealth`, `inputHealth`) is deleted. The Key Vault report uses the
same rules. See [ADR 0006](../adr/0006-the-server-decides-status.md).

**Why:**

- **There were two copies of the rules.** Key Vault needed the verdict on the server, and the
  server cannot import `public/ts/core/status.ts`: a probe file in `src/` that imported it
  failed `tsc -p tsconfig.backend.json` with `TS6059` (the imported `hints.ts`, `utils.ts` and
  `types.ts` are outside `rootDir` `src`) and `Cannot find name 'document'` (`utils.ts` uses
  the DOM; the backend has no DOM `lib`). So the server got a second copy, about 400 lines
  with 390 lines of tests that ran both on every combination of state. Tests catch only the
  combinations they list, and the copies had already drifted in shape (the dashboard's
  `outputHealth` had an `includeInput` switch the server's lacked).
- **The join was a third copy.** The dashboard assembles each output's view from the config
  and the health response (`parsePipelines`, including which shared encode it reads); the
  server assembles the same view (`buildOutputViews`). Sharing only the verdict function would
  have left that twin.
- **It costs the dashboard nothing it had.** The verdicts are worked out when `/api/health` is
  asked for, from the saved rows as they are then and the last poll, so a change just made (an
  output started) shows at once, as it did when the dashboard worked it out from a fresh
  `/api/pipelines` and the polled status.
- **A bad row cannot fail the health response.** A verdict that throws is `warn`, "The status
  could not be worked out.", is logged once a minute per input or output, and the rest are
  unaffected; if the database cannot be read there are none and the dashboard shows each as
  unknown.

**Not adopted:** one source file compiled into both builds. A shared folder needs a common
`rootDir`, which moves the backend output from `dist/index.js` to `dist/src/index.js`
(the `start` script, the systemd unit, `docker/entrypoint.sh`, the install docs); a copy step
that generates a second copy at build time avoids that but still leaves the join twin.

**Tradeoffs:** a dashboard tab left open across a server upgrade shows each status as unknown
until it is reloaded. The SRT link's verdict (`relayHealth`) is still worked out in the
browser. So is the advice about how an output or pipeline is configured (a destination
another output uses, audio settings that do not suit the input): it is not a status, only the dashboard shows it, and its wording is the dashboard's to
change, so it is a pure dashboard module (`public/ts/core/output-advice.ts`) and a change to
it needs no server change. Every line is the same: one yellow line on the output's card (the
same destination as another output, an unlikely address, a loop, a track selection the input cannot supply, Track 1
costing CPU, SRT to RTMP with copy audio). It does not tint the card, colour the status dot
(which stays the server's verdict) or count in the pipeline list, the Overview, the Status view
or Problems. An operator may mean them (the same destination on two pipelines is a primary and
its backup), and amber on every other view for something intended would teach people to ignore
amber, the reason Key Vault leaves advice out. The dashboard repeats three values for display: the prefixes of the SRT link alert codes, the
200 kb/s floor and the 40 s warm-up for SRS's zero bitrate; `test/statusConstants.test.ts` pins
them to the server's.

**Checked on the isolated test stack:** a healthy pipeline showed every dot green; with the
timestamp-discontinuity flood on, each output showed its warning and the pipeline dot was
half yellow; with the publisher killed, each output said "Output is running but input is not
live" and the input half went grey.

**Revisit when:** a second client needs the advice (an API consumer, notifications, a check
when an output is saved), or tabs left open across upgrades turn out to matter.

### One dashboard module decides what is a Problem and what a pipeline's dot shows

**Decision (November 2026):** `public/ts/core/problems.ts` works out, once per render, each
pipeline's input half, each output's Problem and the group roll-up, and the sidebar, the Status
view, the Overview and the Outputs list draw its answer. The input half is the server's input
verdict raised to the SRT link's warning or error, so an unstable or lost leg shows on the
dot even while the input is off; the link never turns an input
that is off into a healthy one. **Status** (dot colour, the counts beside it) and **Problem**
(lists, filters, "has issues") are separate terms, but an output's Problem is only its verdict being
a warning or an error.
An output stopped after repeated failures (status off, error kept) is neither: its card shows
the error as a yellow line and the pipeline is not marked (November 2026; before, it was an
error Problem that put a red outline on the pipeline's Status card). There are always a few
broken outputs, and one a person has stopped is not a reason to flag the whole pipeline; Key
Vault still reports it as an error, so an outside monitor learns the output gave up.

**Why:** the rules had been written out in four places and had drifted. A verdict of warn with a
SRT link error was yellow in the sidebar (it folded the SRT link in only for a good verdict) and red in
the Status view; the Status view skipped the link for an off input, which hid a relay that could
not reach SRS; the group header ignored it; the sidebar's output counts, the Overview and
the Outputs filter each had their own idea of a Problem, and only the filter counted a stop after
repeated failures (since dropped, see above). Six commits had moved or patched this rule before it had one home.

The Overview's input rows
stay on the server's verdict, because SRT links have their own table there. The sidebar's output
badges stay status-only so they match the dots.

**Revisit when:** a second client needs the roll-up, or the server takes over the SRT link's
verdict.

### The server says which shared encode an output uses

**Decision (December 2026):** `/api/config` gives each output its `sharedEncodeId`, worked out by
`sharedEncodeIds` in `src/utils/renditions.ts`. The dashboard's copy of the recipe rule, kept equal
by a test since October, is deleted. A running output is linked to the encode it was started with
(`renditionId` in health), any other one to its `sharedEncodeId`; the server's own views use the same
two fields.

**Why:** the rule changed twice on 2026-12-24 (one channel of a track, copied audio to SRT), each time
in both copies, and the dashboard also had its own "two or more outputs" rule, which the
test did not cover. The views linked an output by its recipe alone, so one that was the last with its
recipe still showed an encode that it would not read. It is in the config, not in health,
because it depends on the saved outputs only: the dashboard shows it as soon as an output is saved,
not at the next poll.

### A status is a shape as well as a colour

**Decision (December 2026):** a disc is good, a triangle a warning, a cross failed and a hollow ring
off, on every page (`.mark` in `input.css`). Advice stays a yellow outline. A two-half dot and a
count badge show colour alone.

**Why:** a warning and a failure differed only by yellow against red, which some operators cannot
tell apart and nobody can from far away.

**Not adopted:** a "!" or "×" in the half of a two-half dot, which looked crammed, and a small sign before a
count, too small to make out (the user's decision).

### The dashboard has its own small design system instead of daisyUI

**Decision (October 2026):** `public/input.css` defines the dashboard's tokens and the few
components it uses (buttons, badges, fields, dialogs, tabs, tables, the pipeline list,
banners) on top of Tailwind's utilities. daisyUI is removed. Colour is for status: green,
amber and red mean status and nothing else, so a problem stands out on a console read for
hours. Each token is a `light-dark()` pair, so there is no second copy of the palette. The
dashboard opens dark the first time, whatever the system prefers; the navbar's sun/moon
toggle pins the other theme per browser (`features/theme.ts`). Status dots, split dots and
card tints use brighter `--dot-*` tokens than the status text colours (an amber that reads as
text on white is brown as a dot), and the charts resolve `--chart-*` through the browser
because a canvas cannot read `var()` or `light-dark()`. The font is Inter, served from
`public/fonts/` so that it looks the same on every machine and needs no other host; monospace is only
for URLs, keys and logs. Dark is grey rather than black, each layer a little lighter than the one
under it. The Japanese motif is kept only where
no data is read, the login page's layered swells: a static SVG mask in the accent, so no
animation cost on a dashboard open for hours. Glows and patterns behind the data were tried
and competed with it.

**Why:** daisyUI's `dim` theme was one dark look with its own radii and colours, and the
dashboard overrode it in about 190 lines (menu wrapping, table header and tab contrast, the
wave background). The markup uses only a dozen of its components, so owning them is less
CSS than overriding the rest. The class names the markup already uses (`btn`, `badge`,
`modal`, `select`, `fieldset`, and the `base-*`, `success`, `warning`, `error` colours) are
kept and mapped onto the tokens, so the redesign did not have to touch the rendering code.

**Revisit when:** a component the dashboard needs is not in `input.css` (a dropdown or a
date picker); write it there rather than bringing the library back.

## Key Vault link

### Bunryu pushes a status report to Key Vault, with hashed destinations and redacted text

**Decision (November 2026):** Key Vault (the stream-key manager, whose key colours used to
be set by hand) gets the status of every configured output from Bunryu. Every minute, and
on a status change at most once per 10 s, the app `POST`s one JSON report to an HTTPS
endpoint with a bearer token, all set in Settings (see below). An output is named by `HMAC-SHA256(secret, normalised
URL)` cut to 32 hex characters, never by its URL, and the `message` has URLs, `streamid=`,
`passphrase=`, `key=` values and long token-like strings removed and is cut to 300
characters. The status is worked out on the server by the same rules as the dashboard
dot, minus the advice (see
[Configuration](../3-operations/3-configuration.md#key-vault-status-reporting)).

**Why:**

- **The link is a setting, not part of `bunryu.json`.** The first version read a
  `key_vault` block from `bunryu.json` at start-up. That made the operator edit a file on
  the server and restart the app to change a token, and, to catch typos, a bad block had
  to stop the start (exit 78, which systemd does not restart): a typo in optional
  telemetry would have kept every stream down after a reboot, against the rule that one
  misbehaving side channel must not take down the rest. In Settings the value is
  checked when it is typed (the route answers 400 and saves nothing), so the stored one
  is always usable, nothing about the link can stop the start, and a stored value that is
  unusable anyway (the database edited by hand) only leaves the reports off, with an event.
  The reporter reads the setting at start and again when the route saves it
  (`reconfigure()`): it cancels the report on its way, drops the hashes (keyed by the old
  secret) and the failure episode, and sends to the new link at once. The token and the
  hash secret sit in the database, like the dashboard password's hash, so they are written
  only and the dashboard reads back `secretSet`; an empty field keeps the saved value. Link-local and unspecified
  addresses are refused because an operator-typed URL is a server-side HTTPS request that
  carries the token. A "Send test report" button
  (one attempt, no retries, showing the receiver's answer such as `HTTP 401`) was removed:
  saving already sends a report at once, and a failure is logged and the next
  heartbeat sends the state again. A report is not retried within itself (the first
  version retried twice, after 2 s and 5 s): every report carries the whole state, so the
  heartbeat is already the retry, and Key Vault tolerates two missed ones before it mutes.
- **One secret, two derived values (November 2026).** The first version asked for two
  random secrets, a token and a hash secret, and they had to be copied to Key Vault and
  here without a mix-up. Now there is one, Key Vault's `KEY_VAULT_SECRET`, and both sides
  derive the two values as `HMAC-SHA256(secret, label)` in hex (`key-vault/ingest-token`,
  `key-vault/hash-secret`). They stay independent: the token travels in a header every
  minute, and seeing it says nothing about the hash secret, which never leaves this
  server and Key Vault. A split of one long value into a left and a right half was
  rejected because it needs a fixed length and a short value silently gives weak
  halves; the derivation takes any secret of 32 or more characters. Only the two derived
  values are saved, so the reporter and the saved format did not change and the secret
  is not kept. The derivation is pinned by the same two values in both repositories'
  tests (`test/keyVaultConfig.test.ts`). A link saved before this change keeps working
  with its old token and hash secret until Key Vault is moved to the new secret.
- **Push, not pull.** Key Vault runs on a free serverless tier and Bunryu sits behind a
  tunnel with a login, so Key Vault cannot call in without a second credential and a new
  public route. One outbound request a minute is about 43,000 a month against the
  500,000 the tier allows, and its steady arrival is also the proof that Bunryu is alive
  (Key Vault mutes its colours after 3 minutes of silence).
- **A hash, because the destination is the secret.** An output URL contains the platform's
  stream key. Key Vault already holds the same server and key, so it only needs to
  recognise a URL, not read it. HMAC rather than a bare hash because stream keys come
  from small formats that could be guessed, and a keyed hash cannot be checked offline
  by someone who sees a report. 32 hex characters (128 bits) keep a collision out of
  reach with the 500 outputs at most. The URL is normalised (trimmed, lowercase scheme
  and host, no trailing `/`) because Key Vault builds the same string from a server and a
  key and must not differ by spelling; both sides check the vectors in
  `test/fixtures/key-vault-hash-vectors.json`.
- **Redaction, because the text is FFmpeg's.** An output's error line is stderr, which
  names the destination (`Failed to open rtmp://…/<key>`), and the SRT streamid and
  passphrase appear in Goryu's errors. Logs here are private and unredacted; a report
  leaves the machine, so it is cleaned at the point of sending, after the text is chosen
  and before it is cut, so a secret cannot be left half-cut. It errs towards removing:
  any 16-character run with a digit goes.
- **Advice is not a warning to Key Vault.** The dashboard's Problems filter
  also counts a destination shared with another output and encoding advice ("Track 1
  re-encodes the audio"). Neither means the stream is not being delivered, and a
  key shown amber for a working output would teach people to ignore the colour. A
  running output with an unresolved crash is an error, as in the Problems filter.
- **The reporter uses the dashboard's status rules.** The statuses are the verdicts the
  dashboard shows (`outputStatus.ts`, `inputStatus.ts`; see
  [The server decides the status](#the-server-decides-the-status-of-an-input-or-output-the-dashboard-shows-it)),
  mapped to `running`, `warning`, `error` and `stopped` by `reportedState`: a stop after repeated
  failures and an unresolved crash on a running output are errors, and the advice is left
  out, as above.

- **Inputs are reported too, matched by name (November 2026).** The report also carries the
  state of each pipeline's input, so Key Vault can say that a stream is failing because the
  signal is not arriving, which is not the platform's fault, instead of sending the media
  team to chase the vendor. The match is by the pipeline's name, ignoring case and extra
  spaces, because an id would have to be configured on both sides and a link that cannot be
  mistyped is not worth that; Key Vault's input form tells the team to name them alike, and
  a pipeline that matches nothing is ignored. Outputs already carry their pipeline's name,
  so Key Vault can also warn when a stream's link runs in a differently named pipeline,
  with no new data. **No signal with an output set to run is an error**, not `stopped`:
  that is what makes the feature useful, since an input nobody is sending to would never
  otherwise read as a problem. The cost is that before an event, with outputs set to run
  and no encoder connected yet, every input reads "Not arriving"; Bunryu runs during events
  and this is the state somebody wants to know about, so it was accepted. Alerts count only
  when they are about the input (every code without the `srt-` or `bonded-` prefix); of the SRT link alerts
  only `srt-packets-dropped` does, as a warning: that media is lost, and Key Vault read "Receiving" through
  it. A single leg's trouble and loss that SRT resent stay on the dashboard. A standby input's
  trouble is a warning with a fixed text, since its own can hold an encoder's address. The report carries no `hint`: Key Vault writes its own advice for the media team
  (see [Hints are a dashboard lookup, not an API field](#hints-are-a-dashboard-lookup-not-an-api-field)).

**Revisit when:** matching inputs by name causes a wrong match in practice (then configure an
id on both sides).

**Evidence:** a report for 50 pipelines with 10 outputs each is 91 KB and builds in 3.4 ms
once the hashes are cached (31 ms the first time), cheap enough for the check Bunryu
makes after every 5 s health poll to see whether a status changed. The first hash vector
was recomputed with `openssl dgst -sha256 -hmac` and matched. Tests run the reporter
against a local HTTP receiver that is down, returns 500, 401 and 429, never answers,
redirects and recovers, and check one log line per episode, bounded retries and a
request that never blocks the health poll.
The Settings link is covered by tests that a wrong value is refused with nothing saved
or applied, that the token and secret are never in a response, that a change made while a
report hangs cancels it without logging a failure, that new settings reach the next
report (URL, token, hash secret), and that an unusable stored value leaves the reporter
off with one event.

**Not adopted:**

- Pulling status through the dashboard API: needs a public route and a second credential.
- Sending the URL over HTTPS and hashing at Key Vault: the stream key would sit in
  Key Vault's logs and database.
- A queue of unsent reports: only the latest state matters, and the next report carries it.
- A dashboard indicator for the reporter: the log and Key Vault's own offline banner
  cover it; add one if operators ask.

**Revisit when:** Key Vault needs history rather than the latest state (send changes with a
timestamp), a second consumer wants the status (move it behind a documented API route), or
operators want advice shown as a colour.

## Tooling

### oxlint checks promise handling

**Decision:** `npm run lint` runs oxlint with type information (`typeAware` in `.oxlintrc.json`, through
`oxlint-tsgolint`) on `src/` and `public/ts/`: `no-floating-promises`,
`no-misused-promises`, `await-thenable`, `only-throw-error` and
`switch-exhaustiveness-check` (a `default` does not count as covering a union's members).
Its other rules are the ones from ESLint's and typescript-eslint's recommended sets that
Biome lacks, such as `no-unused-vars`, `no-empty` and `no-explicit-any`; the rest are
Biome's (see below), so no rule runs twice. CI runs lint as its own job. Suppressions are
`oxlint-disable` comments with a reason, and an unused one fails lint.

**Why:**

- **`tsc` misses crashes that matter here.** It accepts an `async` callback passed
  to `setTimeout` or an event emitter. If that callback rejects, nothing handles
  the rejection and Node exits, taking every pipeline's control plane with it.
- **oxlint replaced ESLint in December 2026** once its type-aware rules were stable
  (July 2026). A full run takes 0.8 s and 210 MB against ESLint's 9.5 s and 1.2 GB. It
  needs no typescript-eslint, which lags new TypeScript majors.

**Evidence:** ESLint's first run, in October 2026, found about 30 issues in 18,000
lines. One was a real crash path: the scheduled ffprobe in `health.ts` had
`try`/`finally` with no `catch`, so a throw while recording the result would have
been an unhandled rejection. It is now covered by a test. The rest were unused code
and small cleanups.

Before the switch both linters checked the same 261 files and found nothing, and a planted
bug for each type-aware rule, in `src/` and in `public/ts/` (each with its own tsconfig,
including a promise returned from an imported module), was caught by both.

**Not adopted:** stylistic rule sets and the `strict` presets. They would mostly
churn working code. Nor the wider oxlint sets of Live Gallery (whole `correctness` and
`suspicious` categories) and Sandcastle (also `pedantic`, `perf` and `style`, held by a
lint ratchet). Tried on this tree in December 2026, they reported 3,106 and 9,839
findings. Leaving out `no-floating-promises` on `node:test` calls (2,326) and
`no-unsafe-type-assertion` on every `as` (480), the rest were style or false positives:
`unbound-method` on functions that never use `this`, `no-base-to-string` on deliberate
`String(unknown)`, and `no-async-endpoint-handlers`, although Express 5 handles an
`async` handler's rejection. None was a bug. The type-aware rules on tests: `node:test`'s `test()` returns a
promise that the runner awaits, so every test would need a `void`.

**Revisit when:** a bug reaches production that a rule would have caught, or an oxlint
upgrade changes what a type-aware rule reports (oxlint and `oxlint-tsgolint` are pinned).

### TypeScript 7 (the native compiler) type-checks and builds

**Decision:** `typescript` is pinned to 7.0.2, the Go port of the compiler, since December 2026.
It replaced 5.9. Nothing changed in the tsconfigs or the code.

**Why:** `npm run typecheck`, the builds and the `tsc --watch` of `npm run dev` are about 8×
faster. It had waited only for typescript-eslint, which the move to oxlint removed. Bunryu
runs `tsc` only from the command line and never imports the `typescript` JS API, the part that
7.x has not stabilised yet.

**Evidence:** on this tree, the backend and dashboard checks went from 2.0 s each to 0.2 s, and
the test check from 4.9 s to 0.7 s. All three report no errors, and the emitted `dist/` and
`public/js/` are byte-identical to 5.9's. The compiler binary comes as a per-platform optional
package; the lockfile lists every platform's, so `npm ci` also works on arm64 hosts.

**Revisit when:** a 7.x minor goes stable (bump the pin in its own change and compare the emit
again), or a tool needs the `typescript` JS API.

### Biome formats and lints, shfmt formats the shell scripts

**Decision:** `npm run format` runs Biome on TypeScript, JavaScript, JSON, CSS, HTML and
YAML, with its `useTailwindSortedClasses` rule for the order of Tailwind classes, and
shfmt on the shell scripts (`scripts/format-sh.ts`, `-i 2 -sr`). It replaced Prettier and
its shell and Tailwind plugins in December 2026.

**Why:**

- **Speed.** A full check takes 0.13 s with Biome against 7.7 s with Prettier, so the
  pre-commit hook and `format:check` cost nothing.
- **The same style as Live Gallery and Sandcastle.** Their `biome.json` is Biome's
  defaults written out: 2-space indent, 80 columns, double quotes. Bunryu had kept its
  Prettier style (4 spaces, 100 columns, single quotes); it moved to theirs in one
  reformat commit (listed in `.git-blame-ignore-revs`), and shell scripts follow at 2
  spaces.
- **shfmt was already the shell formatter.** `prettier-plugin-sh` runs shfmt's parser
  (mvdan/sh) compiled to WebAssembly by `sh-syntax`; the script calls that package
  directly. Pinned by npm, every machine and CI formats with the same version without a
  Go install; two shfmt versions format some constructs differently.

**Biome also lints and sorts imports**, as part of the same `biome check`: its
recommended rules, the Tailwind class order, and `organizeImports` (which never moves an
import across a side-effect import such as `./utils/startupGate.ts`). oxlint keeps the
type-aware rules above (unhandled promises, exhaustive `switch`), which Biome cannot
check. A few rules are oxlint's and off in `biome.json`, because oxlint's version allows
what the code relies on: `noExplicitAny` (oxlint accepts a suppression comment with a
reason), `noUnusedVariables` and `noUnusedFunctionParameters` (oxlint exempts `_` names
and unused parameters before a used one) and `noControlCharactersInRegex`. Also off:

- `noNonNullAssertion`: `!` is a deliberate assertion under strict TypeScript, mostly
  in tests and DOM lookups (113 places).
- `noImplicitAnyLet`: TypeScript types `let x;` from its assignments.
- `noAssignInExpressions`: `while ((m = re.exec(s)))` and `x ??= {}` are idioms here.
- `noDescendingSpecificity`: moving CSS rules to satisfy it can change the cascade.

Its first run fixed `[^]` to `[\s\S]`, `isNaN` to `Number.isNaN`, added a radix to
`parseInt`, `type` to every `<button>` (`submit` inside `<form method="dialog">`, where
it closes the modal) and `aria-hidden` to decorative SVG icons. One automatic fix was
refused: `typeof Hls !== "undefined" && Hls.isSupported()` must stay, since `Hls?.`
throws while hls.js has not loaded. So `npm run format` and the hook apply only safe
fixes; `biome.json` marks the Tailwind class order as one.

**Trade-offs:** the Dockerfile is no longer formatted (Biome has no Dockerfile support).
`useTailwindSortedClasses` is a nursery rule and may change between Biome versions,
which are pinned for that reason. Markdown is formatted with `proseWrap: preserve`, so
paragraphs keep their hand wrapping and tables are aligned.

**Revisit when:** Biome formats shell scripts itself, or the Tailwind rule leaves the
nursery with a different order.

### ShellCheck lints the shell scripts

**Decision:** `npm run lint` runs ShellCheck on every tracked shell script and the git
hooks. CI installs a pinned release, checked against its SHA-256, and fails without it; a
machine without `shellcheck` skips it with a note.

**Why:** the install, deploy and test-stack scripts run as root or manage the services,
and oxlint does not see them. Its first run found one real bug class: `cmd | grep -q`
under `set -o pipefail`. `grep -q` exits at the first match, the writer can then die of
SIGPIPE, and the pipeline fails although the text matched, so `server-install.sh` could
have rebuilt FFmpeg it already had. Those checks now read from process substitution.

**Trade-offs:** ShellCheck is a Haskell binary, not an npm package, so it is not
installed by `npm install`, and a local copy may be another version than CI's. The npm
`shellcheck` wrapper was not used: it downloads the binary at first run without
checking it.

**Revisit when:** ShellCheck ships as a verified npm or WebAssembly package.

## Logging and diagnostics

### Keep the process running after an uncaught error

**Decision:** `uncaughtException` and `unhandledRejection` are logged (journal and
a diagnostics event) and the process keeps running. Each background loop (health
poll, output watchdog) also catches its own errors and logs the
first failure and the recovery. The diagnostics writer handles its own stream
errors. Shutdown steps and staggered restarts run through `runLogged`, which records
a throw as `step-failed` and carries on. Requests answer errors in JSON.

**Why:**

- **Exiting kills every output.** The FFmpeg processes exit by SIGPIPE when the
  control plane dies (by design, so none are orphaned). A bug in one timer or a
  full disk would otherwise end every forward of a live event, and systemd's
  restart would not bring them back for several seconds.
- **The loops are independent.** A throw in the health poll leaves the output
  processes and their watchdog untouched. The next tick starts from fresh state.
- **Surviving an error must not leave the process half-stopped.** A throw inside the
  SIGTERM handler would be swallowed by the same handler and a second SIGTERM is
  ignored, so the process would never exit. Each shutdown step is isolated.
- **One bad row must stay one bad row.** An unparsable History column (then
  `outputs.last_error`, now the `job_history` table) made every `listOutputs()` throw
  (watchdog, health, API). It read as empty history.
- **A server error must not look like a lost connection.** Express's default 500 is
  HTML; the dashboard failed to parse it and showed the connection banner. Errors are
  JSON. A 5xx that is not JSON comes from a proxy or tunnel that cannot reach the server, and
  that does show the banner, as does a redirect, which is an ended Cloudflare Access login and
  says "Signed out" (amended December 2026: it was a "HTTP 502" message, with no
  banner and no sound while the server was down).

**Evidence:** before this, nothing listened for errors on the diagnostics
`WriteStream`, so a full disk would have crashed the app, and so would an
unwritable diagnostics directory at startup. The health poll and the host-probe loop
(since removed, see [Don't probe platform hosts from the server](#dont-probe-platform-hosts-from-the-server))
had `try`/`finally` with no `catch`, the same pattern the ffprobe fix (see the
oxlint entry above) removed. Regression tests cover a write-stream error, an
unwritable directory, a throwing health poll, a corrupt History row, `runLogged`
and the JSON error handler.

**Revisit when:** an incident shows the process kept running in a broken state
after an uncaught error. Then exit on `uncaughtException` and rely on systemd.

### Diagnostics ideas taken from SRS, MediaMTX and restream-krsna

**Decision (October 2026):** adopted:

- a per-run id on every output event (SRS tags every line, hook and API entry
  of a connection with one context id);
- the first occurrence plus a count of the rest for repeating events (SRS's
  error pithy print, MediaMTX's 1 s counter dumpers), applied to rejected
  publishes, loop failures and repeated exit stderr tails;
- alert episodes with a start and an end, derived from the 5 s poll (krsna
  derives alerts from its health snapshot);
- a random id per server start (SRS's heartbeat `service_id`).

Not adopted:

- **A Prometheus `/metrics` endpoint** (both SRS and MediaMTX have one). Nothing
  scrapes it yet, and it would be a new port or route to secure.
- **Delivery ratio** (destination-acknowledged bytes ÷ offered bytes) and
  **layered root-cause diagnosis** (krsna). Both are useful, but each needs new
  state and UI.
- **Logs in SQLite** (krsna). JSONL plus journald is enough at this size.

Reviewed again on 2026-10-25, when krsna had added alert notifications, picture and
sound checks, destination anomaly baselines and a keyframe-interval verdict. Adopted:
the keyframe check, as a [one-time ffprobe per publisher](#measure-the-keyframe-interval-once-per-publisher-in-a-second-ffprobe-and-only-report-it).
Not adopted:

- **Alert notifications** (Slack, Discord, signed webhooks, Web Push). The operators
  do not need the server to send them.
- **Picture and sound checks** (frozen or black picture, silent track). `live-gallery`
  already checks the outputs this way, and krsna's own cost is about 2 % of a core per
  checked pipeline.
- **Destination anomaly baselines** (each output learns its usual delivery, round
  trip and retransmits and is flagged when it drifts). None of the six incidents in
  `fail-reports/` (2026-07-10 to 2026-10-25) was a slow degradation: each was a step
  change or an outright failure (an OOM kill, a log flood, a 30 s timestamp offset, a
  shared encode that delivered nothing), which the existing watchdogs and alerts
  already catch. A baseline adds three tuned thresholds (warm-up, deviation, run
  length) with no incident behind them.

Its rebuilt dashboard (a fleet console for thousands of outputs, with roles, tours and a
command palette) mostly does not fit a 50-input, 10-viewer tool. Three small things did,
adopted on 2026-10-26:

- **Secondary text meets WCAG AA contrast.** Measured on the pipeline page, 15 of 73
  texts were below 4.5:1 (labels and timestamps dimmed with `opacity-60` or `opacity-40`
  were at 2.6 to 4.0, the table headers at 4.1, inactive tabs at 3.3). One
  `text-muted` class (a single grey, 4.7:1 or better on every surface in both themes since the
  October 2026 redesign, 82 % opacity before) now carries all secondary text, and an audit of the
  pipeline and Overview pages finds none below AA (66 and 140 texts). Dimming that
  means "inactive" (a quiet SRT figure, a disabled button) stays on the opacity
  utilities.
- **Ages instead of clock times** ("probed 2 min ago", "since 3 min ago"; the exact
  time on hover), because "probed 14:07" does not say whether it is stale. They count
  from the health snapshot's own time, so a skewed browser clock does not change them.
  History keeps full dates and times for incident review.
- **Inline validation.** The output editor's port, latency, passphrase length and
  custom RTMP URL carry native constraints and turn red once edited and invalid
  (`:user-invalid`), instead of only after Save. The Save check stays the authority.

Not adopted from the dashboard: light theme and density switch, command palette, tours
and guide pages, roles, per-group charts, and a last-minute ingest-rate sparkline per
pipeline (the low-bitrate warning already covers the serious case).

**Revisit when:** someone wants external alerting (add `/metrics`, loopback-only),
or an incident shows outputs connected but not keeping up (add the delivery
ratio; `outputSockets.ts` already reads `ss`), or an incident shows a destination
getting steadily worse while staying green (add the baselines).

### Warn when an output falls behind realtime, measured from its media clock

**Decision (October 2026):** every output gets a "falling behind" card warning when
its media clock runs below 0.9x wall time over two 30 s windows in a row. The speed
is computed from FFmpeg's `out_time` progress, not read from its `speed=` or `fps=`.
It is a warning only, like the other card warnings.

**Why:**

- **The existing watchdogs miss it.** The progress watchdog fires only when progress
  stops for 45 s, and the socket watchdog only when the socket is gone. An output
  whose destination or encode accepts data slower than realtime has both, yet gets
  further behind live every second until SRS's play queue drops data.
- **`speed=` and `fps=` are whole-run averages** (measured with the pinned FFmpeg
  on a copy output: `speed` and `fps` after 2.5 s still carried the initial burst).
  After hours of healthy running a slowdown would barely move them.
- **Two windows, and a gap resets.** One slow window is what an input hiccup looks
  like. A pause of more than 10 s is a stall, which the progress watchdog owns.
- **Warn, never restart.** A restart does not fix a slow destination or a slow
  encode, and would drop the platform session for nothing.

**Not adopted:** killing a slow output; a per-output `speed` field in the API (the
warning text carries the number).

**Revisit when:** the warning fires on healthy outputs (then widen the window or
lower the threshold), or operators want to see the speed continuously.

### Warn when an output's position stands still while it still writes data

**Decision (December 2026):** a Job whose `out_time` has not advanced for 30 s, while its
`total_size` still grows, gets a card warning. Nothing is restarted.

**Why:**

- **Nothing else saw it.** On 2026-12-29 an encoder stopped sending video for about 8 minutes.
  The copy outputs sent no picture, wrote about 1 KB/s of audio and showed as healthy: the growth
  kept the progress watchdog quiet, and the falling-behind warning only measures while the
  position moves.
- **30 s** is the falling-behind window, far longer than the gap a publisher reconnect leaves.
- **Warn, never restart.** The fault is in the input, so a restart would not help.

**Not adopted:** counting only `out_time` as progress for the watchdog, which would restart
every output of a pipeline whose video stopped.

**Revisit when:** the warning fires on healthy outputs.

### Host resource alerts: CPU, memory and disk

**Decision (October 2026, revised November 2026):** the health poll raises an alert with
two levels, a warning from 70% and an error from 90% of the same percent-used figure the
dashboard's top bar shows, and ends it only under 65% (warning) or 85% (error). CPU also
has a pressure error. They are reported (journal, diagnostics events, the dashboard's
Server events table, a banner and the top bar's colours) and nothing is acted on. The
numbers are in [Reliability](../3-operations/4-reliability.md#host-resource-alerts).

**Why:**

- Before this only memory had an alert. A CPU-starved host (the sizing page shows a
  `1080p` encode of a 4K input not keeping up on 4 vCPUs) makes outputs fall behind
  and SRT ingest drop packets, and the operator saw only each symptom per pipeline.
- The operator keeps production under 65% and wants to hear about it above 70%, well
  before memory runs out (the first memory alert started at 85% used) or the disk is
  full. The bar already turned yellow at 70% and red at 90% by a rule of the dashboard's
  own, which drifted from the server's alerts (a red bar with no alert, an alert under a
  yellow bar). The rule now lives only on the server, and the dashboard shows its
  result.
- Start and end thresholds differ, and the CPU alerts also need the reading to hold
  for 30 s (start) and 60 s (end), so a reading that hovers near the line is one
  episode, not a stream of them. The same idea ends a pipeline alert after six quiet polls.

**CPU uses both busy and pressure.** The first version used pressure (PSI) alone,
because an encode is meant to use the CPUs (a `720p` encode takes about 2 vCPUs) and a
busy alert looked like it would fire in normal use. The 65% target changes that: a host
sized for its encodes is meant to have headroom, and a host at 70% busy has little left
for a second encode or a spike. Busy percent says how much is used, which is what the
operator sizes against; pressure says whether work is already being starved, which stays
low until the machine is full, so it is kept as an error on its own. A kernel without
`/proc/pressure/cpu` gets the busy alert only.

**Evidence for the pressure threshold (8-CPU development host, busy loops, `some avg10`):**

| Busy loops | Load  | Pressure after 45 s |
| ---------- | ----- | ------------------- |
| 8          | 1.0x  | 25-30%              |
| 10         | 1.25x | 46-53%              |
| 16         | 2.0x  | 68-70%              |

A first draft used 90 to start and 85 to end; that never fires, since pressure stays
near 70 even with the host twice oversubscribed, and a threshold of 70 would stay
silent at about 1.5x oversubscription, where the sizing page has a `1080p` encode of a
4K input no longer keeping up (about 55-60% by interpolating the table). 50 is about
1.25x oversubscription, and 30 sits just above the reading of a fully busy but
unstarved host, so its noise does not hold an alert open. These come from a desktop with background load, not from the
production VM.

**Disk:** the filesystem of the database directory (database, diagnostics, HLS
previews) and the root filesystem (journald, SRS logs), by percent used. Diagnostics
are size-capped and previews stop when idle, so this catches the journal, logs or
database growing, or another tenant of the disk.

**Not adopted:** acting on the alert (stopping outputs, shedding load), which could
take down streams on a reading that may be harmless; a beep for a warning or for CPU
(the beep is for what needs someone now, see below); a threshold in the dashboard (the
drift above).

**Revisit when:** a production incident shows the CPU thresholds firing late or on
healthy load (compare `host.cpuPressure` in the `health-snapshot` with the alert
times), or the 70% warning is noisy on a host that is meant to run hot.

### Failures that need an operator exit with status 78, which systemd does not restart

**Decision (October 2026):** a database stamped with another schema version, or a
missing or invalid config file (`bunryu.json`, `srs.conf`, `goryu.json`), makes the
app print why and exit with status 78 (`EX_CONFIG`). `bunryu.service` sets
`RestartPreventExitStatus=78`, so it stays failed instead of restarting.

**Why:** the units set `StartLimitIntervalSec=0` so a crashing service always comes
back, and that would turn an error only a person can fix into a restart every 2 s,
filling the 1 GB journal with the same message and pushing out older, useful logs.
Verified on systemd 259 with throwaway units: exit 78 stays `failed` with no
restarts, and any other exit keeps restarting. SRS and Goryu start only once the app is
ready, so they stay down too, and nothing accepts a publish it cannot authorize.

The installer reads the database's stamp (byte 60 of the SQLite header, so it needs
neither `sqlite3` nor the node modules an update has not rebuilt yet, see
`scripts/db-schema-version.sh`) after pulling the new code and refuses to continue on a
mismatch unless `WIPE_DB=y` (or Enter at its default-yes prompt) agrees to the wipe, so the failure
shows up at deploy time with the running service untouched. The Docker supervisor
restarts on 78 like on any exit (December 2026; it used to stop and keep the container up,
unhealthy): the image is for trying Bunryu, an old volume is started over rather than
repaired, and SRS and Goryu still wait for the app, so the only cost is the message
repeating in the rotated container log.

**Config files.** The three files are read once at startup and kept until the next
restart, so a wrong one has to be found at that moment, before any module uses it.
Before this, a broken `bunryu.json` crashed and restarted every 2 s forever, a
missing `srs.conf` left the dashboard half working (`/api/config` answered 500), and
a missing or malformed `goryu.json` silently fell back to the defaults: an empty
passphrase and the default Goryu ports, with nothing in the log. Only a missing file
or invalid JSON exits 78, because the next attempt would fail the same way. Any
other read error, such as an I/O error, crashes the process and is restarted after 2 s,
so a transient fault cannot leave the server down. Checked on the built app: each of
the three files missing, and an invalid `bunryu.json`, exits 78 with a timestamped
message naming the file.

The judgment call is `goryu.json`: it only affects SRT, yet a typo in it
stops RTMP too, because SRS and Goryu wait for the app before they start.
Accepted because the files change only between events, when a restart shows the
error at once, and one rule for the three files is simpler than a fallback that
hides the fault. The call to read the files has to be the first import of
`src/index.ts` (`startupGate.ts`): imports run before the importing module's own
statements, so calls in `index.ts` would come too late, and one run found the check running after a module that had already
read `bunryu.json` and crashed with exit 1.

**Not adopted:**

- A migration path, which AGENTS.md rules out; the schema version only turns a
  confusing failure into a clear one.
- A dashboard alert with the app running on the wrong database: login, sessions and
  the SRS publish hook all read that database, so it would need a special mode
  guarding every route, and an app that is up but cannot work passes liveness checks
  and lets SRS and Goryu start.
- Wiping automatically under `-y` or without a terminal: it discards the pipelines
  and outputs (a backup copy is kept), so it needs `WIPE_DB=y` or an interactive
  answer. The prompt defaults to yes because declining only ends the install, but
  only a person at a terminal can accept it.

**Revisit when:** a mistyped `goryu.json` takes down ingest that did not need Goryu
(the fallback, with an error logged once, would be the alternative), or another failure
class needs the same treatment.

### SRS and Goryu keep running when the app restarts

**Decision (December 2026):** `srs.service` and `goryu.service` have `Wants=bunryu.service`, not
`Requires=`. `bunryu.service` has `OOMPolicy=continue` and `KillMode=mixed`.

**Why:**

- **`Requires=` made every app crash an outage of every input.** systemd restarts the units that
  require a unit along with it. In the
  [2026-07-10 incident](../../fail-reports/2026-07-10-pipeline1-output-oom-cascade.md) one FFmpeg
  killed for memory took down the app, and with it both media servers.
- **It is not what orders the start.** `After=` and the wait for `/api/ready` in `ExecStartPre`
  do that, and `/api/ready` answers only once the publish hooks listen. While the app is
  down both servers refuse new publishers, because the hook does not answer.
- **`OOMPolicy=continue`:** a killed FFmpeg is that Job's failure, which the app retries.
- **`KillMode=mixed`:** an FFmpeg waiting for data from an RTMP stream ignores SIGTERM until its
  read ends (still running 20 s after it, measured with the pinned build). With SRS still up
  nothing ends that read, and systemd waits 90 s for such a process before it starts the app
  again. `mixed` sends it a SIGKILL as soon as the app is gone.

**Tradeoffs:** outputs still restart with the app. Keeping them would need an app that adopts
FFmpeg processes it did not start. `systemctl stop bunryu.service` no longer ends the
streams coming in; `scripts/server-down.sh` stops all three.

**Evidence:** throwaway units on systemd 259. With `Requires=` a SIGKILL of the app and an OOM kill
of its child each restarted the dependent unit; with `Wants=` and `OOMPolicy=continue` it kept
its process, and the OOM kill left the app running too. In both, a dependent started while the app
exits with 78 waited and started once the app was fixed. With a child that ignores SIGTERM the
app was back 2 s after a crash with `mixed`, and not yet after 20 s with the default. The
`app-crash` fault scenario covers the rest on the test stack: live RTMP, SRT and bonded inputs and an
SRT Switcher, the app away for 2 s and 20 s, no encoder dropped and every output back within 30 s.

### Keep a fixed 2 s systemd restart delay, with no back-off

**Decision (October 2026):** the units keep `Restart=always`, `RestartSec=2` and
`StartLimitIntervalSec=0`. A service that crashes right after it starts is restarted
every 2 s until someone fixes it.

**Why:**

- The loops that matter are already bounded: an error only an operator can fix exits
  with 78 and is not restarted, SRS waits for the app's readiness check (up to 60 s)
  before it starts, and the journal is capped at 1 GB.
- A crash during a live event is back in 2 s. A back-off would only add delay to the
  case that matters most.
- No crash loop has happened, so there is no incident to size a back-off against.

**Not adopted:**

- `RestartSteps=` and `RestartMaxDelaySec=`: Ubuntu 24.04, the production target, has them
  (systemd 255), but the reasons above still hold. They need systemd 254: on Ubuntu 22.04
  (249) they are silently ignored, and a throwaway unit with `RestartSec=1`,
  `RestartSteps=4` and `RestartMaxDelaySec=8` restarted 21 times in 25 s at a constant
  gap of about 1.2 s.
- A delay computed in `ExecStartPre` from `NRestarts`: systemd only resets that counter
  on a manual start or stop, so a crash a week into an event would inherit the delay.
- `StartLimitIntervalSec` and `StartLimitBurst`: the unit would give up and stay down,
  which is what `StartLimitIntervalSec=0` exists to prevent.

**Revisit when:** a crash loop fills the journal or loads the host. The Docker supervisor
has the same fixed 2 s delay (`docker/entrypoint.sh`).

### Hints are a dashboard lookup, not an API field

**Decision (October 2026):** the hints on known errors, warnings and alerts come from patterns in `public/ts/core/hints.ts`, matched against the text the
server already sends. There is no `hint` or `recommendedAction` field in the API.

**Why:** the advice is presentation (it can change wording without touching the
server or its diagnostics), and an API field would be one more thing to document and
keep stable. Matching the stderr text is as fragile as the FFmpeg messages it matches,
so an unmatched error is shown as it was, with no hint, which costs nothing.

**Not adopted:** restream-krsna's `evidence` and `recommended_action` on every alert,
which needs structured causes the server does not have for FFmpeg output errors.

**Revisit when:** a client other than the dashboard needs the advice, or a hint
should depend on state the dashboard does not have.

### Restart outputs when a reconnecting encoder changes format, not when it merely reconnects

**Decision (October 2026):** after a new publisher's ffprobe succeeds, its format
(video codec, resolution, audio track count) is compared with the pipeline's last
successful probe. If they differ, the outputs that were running before that publisher
connected are restarted, 200 ms apart, at most once per pipeline per minute. Outputs are
still not restarted for a plain reconnect.

**Why:**

- **It is a deterministic signal.** The decision to never restart on a reconnect rests on
  there being no reliable way to tell an encoder restart from a network drop (see
  [Reliability](../3-operations/4-reliability.md#encoder-restarts-do-not-restart-outputs)).
  A different format needs no such guess; a stream copy cannot follow it, so a restart
  repairs something already broken instead of dropping a working destination.
- **It reuses the existing re-probe**, which already runs once per new publisher, so
  there is no new polling.
- **Failed probes and the first probe never trigger it**, since neither shows a change.
- **The cooldown bounds it**, so an encoder that alternates formats does not cause a
  restart storm. A change inside the cooldown restarts the outputs when it ends, rather
  than being skipped: an encoder that reconnected twice within a minute (to a new format
  and back) otherwise left the outputs restarted for the first change on its stale
  header until something else restarted them.

**Not adopted:** restarting on a frame-rate or bitrate change (copy outputs carry both);
restarting every output on every new publisher (the rejected approach above); a
`bunryu.json` switch (the restart only fires on a stream that was already breaking).

**Revisit when:** a format change turns out not to need a restart for some destination
type, or probes after a reconnect prove unreliable enough to report a change that did
not happen.

### Measure the keyframe interval once per publisher, in a second ffprobe, and only report it

**Decision (October 2026):** 60 s after a publisher's first successful probe, a second
`ffprobe -select_streams v:0 -show_entries packet=pts_time,dts_time,flags -read_intervals %+12`
reads 12 s of video packets and measures the gaps between keyframes. The result is
`input.keyframes` in `/api/health`, a **Keyframes** row in the pipeline panel and a
diagnostics event. A longest gap over 4.25 s raises the `input-keyframe-interval`
warning alert. Nothing is restarted or rejected.

**Why:**

- **A long keyframe interval is an encoder setting that breaks a destination without
  any error on our side**: YouTube needs a keyframe at least every 4 s and recommends
  2 s, and copy-mode outputs forward the gaps unchanged. Before this nothing showed
  the interval, and the only trace was a slow preview start (a documented side effect).
  krsna's flight recorder judges the same thing continuously.
- **Once per publisher is enough and cheap.** The interval is an encoder setting, so
  it is fixed until the encoder is reconfigured or reconnects, and a reconnect is a
  new publisher and is measured again. Demuxing only: 0.03 s of CPU for the whole window
  on a 1080p50 6 Mbit/s clip.
- **60 s after the probe, not right away.** Measured straight after connecting, a
  chained input showed a start-up transient as if it were its setting. On 2026-10-26 a
  pipeline fed by another pipeline's output read 5 keyframes in 12 s, mean 2.5 s and
  longest 4.0 s (one keyframe missing), while its source was still recovering from a
  reconnect (the shared encode restarted every ~6 s with `non-existing PPS 0
referenced`); minutes later both read a clean 2 s GOP, but the value stayed on the
  panel until the next reconnect. Waiting means one measurement of a settled stream,
  not a second one to correct the first. It also spreads the checks after a mass
  reconnect.
- **A second ffprobe, not a longer first one.** Reading packets for 12 s in the first
  probe would delay the media state and the input-format check that restarts outputs,
  both of which depend on it.
- **Checks run at most 4 at a time.** A live input is read in real time, so a check
  holds its ffprobe for about 10 to 12 s, and it has about 12 MB of private memory
  (measured from `/proc/<pid>/smaps_rollup`; the rest of its 29 MB RSS is the shared
  binary). After a mass reconnect the 200 ms probe stagger would start about 50 at
  once, which is about 600 MB on a host that has been 1 GB. The queue drops a job
  whose publisher changed while it waited.
- **12 s and 4.25 s.** 12 s holds at least two keyframes for any interval up to 4 s
  with margin; 4.25 s is the platform limit plus frame-rate rounding. A window under
  10 s (the stream ended while it was read) cannot raise the alert.

**Evidence:** the test stack's publisher at `-g 50` (2 s) measured 6 keyframes, mean and
longest 2.0 s, no alert, in 10.6 s; republished at `-g 150` it measured 2 keyframes,
longest 6.0 s, and raised the alert. Unit tests cover the parsing (2 s, 4 s, 6 s,
one keyframe, none, a cut-short window, `N/A` timestamps), the alert, once per
publisher, the 60 s wait (and a publisher that changes during it), a failed check,
shutdown killing an in-flight check and the concurrency limit; removing the limit, the
wait or the shutdown kill fails its test. The 2 s and 6 s runs above were made with
the check running right after the probe; with the wait, the end-to-end run below.

**Not adopted:** measuring right after connecting and again later if the result looks
irregular (two probes, and a rule for "irregular"); a continuous check (a snapshot is what an encoder setting needs, and a
rolling one needs a long-lived reader per input); an alert at 2 s (platforms
recommend it, only 4 s is a limit); measuring from the SRS log or the live packets of
the outputs (neither carries keyframe flags).

**Revisit when:** an encoder is found changing its keyframe interval mid-stream
(re-measure periodically), 60 s turns out too short for a source that takes longer to
settle, or the 4-at-a-time queue makes the result arrive too late on a very large
reconnect.

### Re-probe an input when an output's watchdog finds it stuck, not on a timer

**Decision (November 2026):** an input is probed once per publisher, and again only when
one of its outputs is killed by the "no input data" or "output progress stalled"
watchdog while the input's last probe passed. The output service records the kill
(`takeInputFault`), the health poll takes it, and the probe scheduler runs one ffprobe at
once (`suspect()`), at most once per input per 5 minutes. A failing result turns the
input red (`probe_failed` in the pipeline log, `media-probe-failed` and a
`media-probe-requested` event with `reason: "output-watchdog"`), and the ordinary 30 s
retry then watches for its recovery. Outputs are not gated on the result: they keep
retrying as before, so they come back on their own as soon as the input does.
Since December 2026 a live input that a switch takes off the air is probed the same way
(`reason: "left-air"`): an operator who switches quickly does it before any output has reported
the input stuck, and it would then stay green, as a safe input to switch back to, for as long as
it is on standby.

**Why:** an SDI encoder whose source is switched off keeps sending constant-bitrate SRT
with nothing decodable in it. On 2026-11-24 the Tamil input stayed green (`mediaOk: true`
from the probe made when it connected) for over 30 minutes while its YouTube output failed
34 times with "No input data". SRS read 50 MB in 48 s into that output's FFmpeg, which
found streams with no codec parameters; a manual ffprobe pull returned nothing in 20 s.

**Evidence:** on a test SRT pipeline, the minutes before and after the
source was removed were identical at the SRT level: 51.76k to 51.77k packets per minute
before, 51.76k after, 1316 bytes each, a 9.3 Mbps receive rate, leg health `ok`. So
neither the input bitrate nor Goryu's statistics (SRT counters only; it does not read
the TS) can tell. SRS's stats are no better founded: 7.0 reports frames and codecs for an SRT
input from the packets, without decoding them (not tried against this fault). The
three outputs of that pipeline were killed by the watchdogs, two for no input data and one
for a progress stall, within a minute of each other. Unit tests cover which kills count,
that a fault is taken once and dropped after 30 s, the 5 minute limit, a probe that
is running, failing or not done yet, and the poll's call.

**Not adopted:** a periodic ffprobe of every input (removed in July for its CPU and SRT
play churn; a period short enough to be useful costs the most on the many healthy
inputs, and a long one detects late); counting TS packets per PID in Goryu (cheap in C,
and it would detect within seconds, but only for SRT inputs, and what this encoder sends on
signal loss is not known yet); gating output starts on the probe (a probe that fails on a
good input would leave an output that should be running down).

**Extended (December 2026)** to an output that
[stands still while it still writes data](#warn-when-an-outputs-position-stands-still-while-it-still-writes-data).
On 2026-12-31 an encoder set to 1080p50 was given 1080i59.94 when the programme ended. For
24 minutes it sent the same 9.1 Mbps with silent audio and no video. No watchdog fired, so the input
stayed green.

**Limits:** it needs a running output, so an input with none stays green; a stall caused by
the destination also triggers one probe, which passes and changes nothing.

**Revisit when:** detection after about one watchdog window (50 to 60 s) is too slow.

### Warn about interlaced input, do not convert or refuse it

**Decision (November 2026):** when ffprobe reports the publisher's video as interlaced
(`field_order` `tt`, `bb`, `tb` or `bt`), the pipeline gets an `input-interlaced`
warning alert with the scan (`1080i25tff`) and the advice to send progressive. Nothing
is restarted, de-interlaced or rejected. The output card's status dot also lists its
problems on hover, and a yellow dot always has a line on the card.

**Why:**

- **YouTube does not support interlaced video.** Its help page "Live streaming error
  messages" lists "The current video is interlaced, but interlaced video is not
  supported" and says to send progressive video, otherwise "you will see artifacts on
  the video which severely impact the quality". It does not say whether the video is
  shown, deinterlaced or dropped, and RTMP itself carries H.264 without a scan type, so
  the stream is accepted on ingest.
- **A warning matches the other input faults** (keyframe interval, frame rate): an
  encoder setting only the operator can fix, shown on the input where they look.
- **The yellow dot had no text** because the card listed only the warnings the output
  reported itself, not the verdict behind the dot.

**Not adopted:** de-interlacing in copy mode (it is a video encode, which is the cost
the copy path avoids); refusing the publish (an interlaced input is valid for SRT destinations).

**Revisit when:** an interlaced input is found that plays fine on YouTube, which would
make the alert noise.

### The dragged order is a column, so every list comes in it

**Decision (December 2026):** pipelines and outputs have a `position` column, written whole by
`POST /api/settings/layout-order`, and the database lists both by it. It is empty until the first
drag, and rows without one come last by id, so a new pipeline or output goes to the end.

**Why:** the order used to be a JSON setting beside the rows, which came in creation order and
which the dashboard had to sort. What read the rows without sorting them got the wrong order: the
form's dropdowns, and later a pipeline's Copy outputs.

### Copying a configuration to another server matches by pipeline name, so names are unique

**Decision (November 2026):** Settings' Copy / Paste configuration puts the groups,
the pipelines with their group and their outputs on the clipboard, and a paste adds to
another server what it lacks. Groups and pipelines are matched by name, ignoring case,
which is why pipeline names are now unique (creating or renaming to a taken name is a
409; a database from before may still hold two with one name and keeps working, as
saving a pipeline's own name is never refused). An existing pipeline keeps its group, or
gets the pasted one when it has none; its outputs are added by the same rule as pasting
outputs (a destination it already uses is skipped). Stream keys are not copied: every
server has its own, and every new pipeline gets a key of its own, so a paste never runs out of
keys; the encoders are given the new keys after it.

**Why the dashboard applies it:** every step is an existing call (save groups, create a
pipeline, bulk-create outputs), so the server has no new endpoint beyond an optional body
on `POST /api/pipelines`. It validates the whole clipboard first (names, outputs, the group
limit) and then applies it pipeline by pipeline; a step the server refuses is counted and
shown and the rest go on, because a database transaction across pipelines would need a new
endpoint for a rare case. The clipboard holds destination URLs and passphrases, like the
copy of one pipeline's outputs.

**Revisit when:** a paste should also carry the pipelines' order, or a failure partway
through shows up in practice.

### A group's paste creates numbered copies of taken names

**Decision (December 2026):** a group's Copy puts the group and its pipelines on the clipboard
in the configuration form, and its Paste puts every pasted pipeline into that group. Names are
unique on a server, so copying a group into another one on the same server creates the next
free number, counting on from a number the name already ends in (up to three digits, so a year
stays part of the name). So that pasting twice adds nothing, a pipeline of the target group is
taken to be the same one if it has the name, or is numbered higher and shares a destination.
The destination is needed because numbers are also part of real names ("Hall (2)"), and each
pipeline is matched once. It asks first, listing the names.

**Not adopted:** moving the pipelines (dragging does that); skipping taken names (a paste on the
same server would then do nothing); unique names per group (configuration paste matches by name).

### Paste needs only the destination, and refuses a wrong value

**Decision (December 2026):** outputs are often written by hand (a chat message, a sheet), so
only the destination is required. It can be plain URLs, one JSON object or a list; what is
left out gets a fixed default, not the previous output's settings as **Add Output** does, so
one clipboard gives the same result in every pipeline. A value that is present but wrong still
refuses the whole paste: a typo that silently became a default, or an output silently left
out, is easy to miss before an event. Plain text splits at whitespace, which a destination URL
cannot hold, and at a comma or semicolon only before another URL, as an SRT stream ID can
hold commas.

**Not adopted:** splitting JSON objects written one after another (Copy already gives a list);
naming outputs after the platform of their URL.

### Over plain HTTP, Paste asks for a paste by hand

**Decision (December 2026):** the browser's clipboard API exists only on HTTPS and `localhost`,
and no script can read the clipboard elsewhere, so Paste opens a box and takes the paste event,
which needs no permission. Copy selects a hidden text box inside the open dialog, as the rest of
the page is inert under it. **Revisit when:** the dashboard is served only over HTTPS.

### The backup input settings and the two input names (the main input and the backup input)

**Decision (December 2026):** a pipeline stores `backup`, `auto_switch` and `on_air` as
columns, and since schema version 11 `main_type` and `backup_type`
([ADR 0015](../adr/0015-the-input-type-decides-which-stream-is-read.md)). The main encoder publishes to the plain `<key>` with backup on or off;
with it on the hook also takes `back_<key>`, and `swch_<key>` from loopback. The setting alone
decides, so what the hook does never depends on which input is live. The settings change only while
no output is in use (the rule behind deleting a pipeline), because the stream the outputs read and
what the Switcher does change with them; a name or group edit never depends on it, which a
configuration paste relies on. A paste gives an idle existing pipeline the pasted settings and leaves
one whose outputs run alone, saying so. Turning backup off leaves the backup encoder
connected, unread, as deleting a pipeline does; it is refused at its next connect.

**Why a module of its own for the inputs' state:** `pipelineInputs.ts` holds per (pipeline,
input) what the on-air input has in `inputState` and `inputLifecycle`, instead of adding an input
dimension to them. Those two drive output restarts, verdicts and the input alerts, and a change
there would touch what every running event depends on; a separate module has no path to an output.

**One probe result per input (31 December 2026).** The module first had probe schedulers of its own,
so the on-air input was probed twice into two results. A repeated probe (the watchdog's or the
Reprobe button's) reached only one: a main input that lost its video on air turned red, and green
again as soon as the operator switched to backup, with the automatic switch free to go back to it. A
format change found by such a probe did not reach `inputMismatch` either. There is now one probe
scheduler, keyed by pipeline and input, which both modules read. What keeps a standby input away from
the outputs is `inputLifecycle.noteProbe`: only the input the last poll followed as on air reaches the
restart rule. An input a switch puts on air is probed again rather than taken on its standby result,
which can be hours old, and so that the restart rule runs after the switch. Rejected: keeping
the separate schedulers and sending each repeated probe to all of them, which the next change to
probing can miss again.

**Known limit:** loopback is not an identity: a local restream also arrives from loopback,
so a publish hook cannot tell the Switcher from it on `swch_<key>`. An outside encoder is
refused, because both hooks get the encoder's own address; a publisher on this host is not. The
[security review](../3-operations/6-security-review.md#with-backup-on-the-switcher-stream-is-accepted-from-loopback-not-from-the-switcher-alone)
has the reasoning; a credential of the Switcher's own is the way out if that is ever not enough.

**Revisit when:** a second publisher on a Switcher stream shows up in practice.

### Switching inputs by republishing onto one name

**Decision (December 2026,** [ADR 0012](../adr/0012-a-backup-pipelines-outputs-read-the-switcher-stream.md)**):**
each pipeline with backup on has one Switcher, a copy-mode FFmpeg
(`-map 0 -c copy -output_ts_offset <seconds>`, see the timestamp offset below) that
reads `<key>` or `back_<key>` from the input's server on loopback and publishes it onto
`swch_<key>` over the same protocol (`-f flv` for RTMP; `-f mpegts` with `-analyzeduration 1000000
-probesize 500000` for SRT, because the default probing delays the publish by 5 s or more and
the outputs gave up). Outputs, shared encodes and the default preview read `swch_<key>`; one module
(`services/pipelineSource.ts`) answers what a pipeline's readers read and whether it is ready, so none
of them looks at the backup setting. A switch stops the Switcher, waits for it to exit
(SRS refuses a second publisher on a busy name; a new publish succeeds at once after the old
one exits), then starts the next. `-rw_timeout` is 10 s, so a dead RTMP input ends the process
instead of hanging it. Over SRT the 10 min `timeout` in the pull URL wins over it, and Goryu ends the
process by closing its readers about 10 s after the encoder went away; a 10 s limit of our own would end
it just before an encoder that reconnects within Goryu's 10 s is back.

**The timestamp offset** is the later of the seconds since the pipeline's first Switcher start
(its epoch) and the point where the last process's timestamps ended: its own offset, plus the
`out_time` of its last `-progress` report, plus the time since that report. Between switches the
timestamps follow the encoder's clock, so the server's clock alone stepped them back once a fast
encoder had drifted further than the gap of the switch (about 1 s; at 50 ppm, some 5 hours on one
process). Measured over SRT with an encoder 3% fast: steps back of 1.21 s and 0.58 s, and
discontinuity and out-of-order warnings in every reader; with the later of the two, none. RTMP
readers saw no step either way (SRS corrects timestamp jumps for them by default). A fixed
margin added at every switch was rejected: an SRT to RTMP output (`-readrate 1`) would wait out
each jump and add it to its delay. An end more than 60 s ahead of the clock is no drift but an
input's broken timestamps: the next process returns to the clock and a `switcher-timeline-reset`
diagnostics event says so. The epoch restarts after 60 s with no Switcher process (FLV
timestamps wrap at 49 days).

This supersedes [ADR 0009](../adr/0009-switch-inputs-by-republishing-onto-the-pipelines-own-key.md),
which republished onto the pipeline's plain key and moved the main encoder to a second name: an
encoder left on the plain key was then refused, a mistake that shows up just before an event.

**Spike evidence (SRS 6.0.195, FFmpeg 7.1.4, 720p25 x264 2 Mbps plus AAC; three copy outputs,
a shared-encode stand-in with its own output and a preview-style reader on the republished name).**
The mechanism, a republish onto one name, is the one in use:

- RTMP, 22 switches both ways: no output, shared encode or reader exited or reconnected, and with
  `-output_ts_offset` no log had a timestamp warning (without it, two harmless 11 ms
  "Non-monotonic DTS" audio warnings per output over 12 switches). The name was absent from
  SRS for 0.38 to 0.55 s or 1.45 to 1.89 s; the freeze at a destination was 0.7 to 1.2 s, at worst
  2.3 s on a busy machine. A fresh pull starts on a keyframe (SRS's GOP cache).
- SRT with the short probe, 34 of 34 swaps kept every SRT reader, but a third run (22 switches)
  lost all readers at switch 14, cause not found: survival is likely, not guaranteed. SRS has no
  GOP cache for SRT, so the cut is mid-GOP ("non-existing PPS" until the next keyframe) and the
  absence is 1.8 to 2.0 s.
- Inputs of another format: outputs stayed up and the destination's resolution changed mid
  stream, which a platform may not accept; hence the restart rule below.
- A publisher gap of 2.5 s and 6 s was survived by the outputs, one of 10 s and 17 s was not (the
  test destination closes an idle publisher after 7 s; a real one decides its own limit).

**What restarts the outputs.** A switch between inputs of the same protocol and format restarts
nothing. A different probed format restarts the running outputs through the existing format
rule (`noteProbe`), because a copy output keeps the codec headers it wrote at its start. A different
protocol is a rule of its own in the lifecycle, because an output pulls `swch_<key>` over the
protocol it was started with. SRS keeps the first publisher's `tcUrl` for a stream while it has
readers (found on the test stack: after an SRT swap its stats still said rtmp), so the protocol of
the Switcher stream is taken from what the Switcher was started with, not from SRS. Either restart
waits until the Switcher carries the changed input, then restarts only the outputs older than that
process: an earlier restart would read the old input and need a second one. The API refuses a
mismatched manual switch with `409 needs-confirmation` until the request says `confirmRestart: true`, and
health carries the same fact as `inputMismatch`, computed on the server from the two inputs'
protocol and probes (while the other input publishes, against the on-air input as it last looked
while it published, so a switch away from a dead input asks too; a manual switch to an input
not probed yet is refused the same way, as it may restart them; advice, not a problem, so it is in
no verdict and not in the Key Vault status). The input down alert does not carry "Backup is live:
switch in the Backup tab" as its text: the sentence is the separate `switchHint` notice, which
is advice about the other input and must not turn the pipeline's alert, status or Problems
into something an operator has to clear.

**History.** The Switcher is a Job ([ADR 0010](../adr/0010-one-job-module-runs-every-long-running-ffmpeg.md)),
so its crashes and recoveries are stored in the Job History table like an output's (served by
`GET /api/pipelines/:id/switcher/history`, kept across a restart, deleted with the pipeline). Every
switch, restart and failure is also written to the diagnostics and the persisted pipeline log
(`switched`, `switcher_restarted`, `switcher_failed` once per failure streak,
`switcher_recovered`).

**Other rules.** Restarts, back-off and the stop sequence are in
[Reliability](../3-operations/4-reliability.md#the-switcher-of-a-pipeline-with-backup-on). An exit
that comes with the on-air input going away is not a failure: FFmpeg ends when its input does, so
the next health poll decides between that and a crash, and the Switcher idles until the input
publishes again. A Switcher that fails while its input is live is shown as the pipeline's
`switcher-failing` error, not as a disconnected input. The Switcher's FFmpeg is started with piped stdio and `-progress pipe:1`, so a
dead server ends it by SIGPIPE, and a startup sweep kills one left behind. Redaction removes the key
and the passphrase from everything it writes.

**Measured on the test stack** (2026-12-23, real FFmpeg, `scripts/test-switch.mjs`; one pipeline
with three copy outputs and two outputs sharing a 720p encode, two runs side by side): 8 RTMP
switches both ways, every one of the 6 FFmpegs kept its pid and start time, the Switcher stream
absent from SRS for 710 to 1140 ms, 0 offline events, 0 output exits, 0 Switcher failures. A
switch to an input of another resolution, to an SRT input beside an RTMP main, and to one that
differs in both restarted the 6 FFmpegs once each, after the `needs-confirmation` refusal. Two SRT
inputs (`srtswap`): 60 switches both ways, every FFmpeg kept, the stream absent for 1290 to
1640 ms, 0 exits, 0 Switcher failures; the spike's one loss (22 switches, cause not found) did not
recur. Killing the Switcher's FFmpeg restarted only the Switcher.

**Considered and rejected:** no Switcher, with each shared encode (and one copy encode for the copy
outputs) restarted on the other input, which turns one restart per switch into one per encode;
outputs reading the main input while it is on air, which restarts every output on every switch; and
the Switcher stream in the reserved `internal` app, which would open that app to SRT for this alone.

**Known limits:** an SRT cut is mid-GOP and SRT survival of readers is not certain (above);
a multi-audio-track SRT input with the short probe was not measured; real third-party
destinations were not tried; a Switcher stopped by SIGKILL mid-publish with a half-open
socket keeps the name busy in SRS until its publish timeout.

**Revisit when:** an SRT reader loss after a switch shows up in practice (a GOP-aligned or
jitter-buffered Switcher, or a separate program stream, are the alternatives), or the
Switcher's History should record the switches too (it holds crashes only).

### Automatic switch from the health poll, on a missing publisher only

**Decision (December 2026,** [#46](https://github.com/live-miracles/bunryu/issues/46)**):** a
pipeline with `autoSwitch` on switches to its other input when the on-air input has been seen
down at two health polls in a row and the other is publishing with a passing probe. The
decision is `services/autoSwitch.ts`, called once per pipeline per poll before the input
lifecycle looks at the pipeline (which then follows the new on-air input); it asks the Switcher for `requestAutoSwitch`, the
confirmed manual switch marked as automatic.

- **The wait is 4 s.** The poll runs every 5 s, so the first poll that sees the input down
  starts the wait and the next one ends it: 5 to 10 s after the drop, with a 5 s SRS publish
  timeout in front for an encoder that stays connected but silent. The wait is under the poll
  interval on purpose: at exactly 5 s the poll's own jitter would push a switch to the third
  poll. It rides out an encoder that reconnects within a poll or two.
- **No `on_unpublish` wake-up.** SRS can call a hook when a publisher goes away, which would
  cut the detection to about 3 s. Left out: it needs a new hook route and a second path that
  must agree with the poll (confirm with the streams API, race with the poll), and a switch
  restarts no matching output, so the extra seconds are seconds without a picture
  only. **Revisit** if the diagnostics show that the 5 to 10 s matter, that is,
  `auto-switch` events with `downMs` near 10 s that operators report as too slow, or a
  destination that gives up inside the gap.
- **A missing publisher only: no black, frozen or silent picture detection.** It would mean
  decoding the on-air input all the time (a decoder per pipeline, against the 50-pipeline
  ceiling), or a filter such as `freezedetect` in the Switcher, which turns a copy process into
  an encode. The false positives are worse than the failure: a still slide, a black between
  items, a quiet moment and a muted track are all legitimate on air, and a wrong automatic
  switch is itself an outage. An encoder that freezes but keeps sending is for the operator.
- **At most one attempt a minute, in memory.** A flapping input must not make the pipeline
  swing between two inputs that are both unreliable, and a switch that fails must not be
  retried in a loop. The state is not stored: it only matters inside a minute, and a restart
  of the server restarting the wait is safe. The 5 s poll interval is fixed; the one-minute
  bound and the 5-minute alert window are chosen, not measured: no incident or benchmark sits
  behind them. Revisit if operators see a switch held back too long or a warning that outlives
  its use.
- **Never to the other input only because it came back.** That is the rule's own shape: only an
  on-air input that is down acts.
- **Across a difference in protocol or format too**
  ([#69](https://github.com/live-miracles/bunryu/issues/69)). Such a switch restarts the running
  outputs, and was at first held for an operator to confirm, on the view that interrupting every
  destination is worse than the input being down. But an automatic switch only happens once the
  on-air input has been gone for 5 to 10 s: the destinations already receive nothing, and an
  output without input ends by itself after about 10 s. The hold was also inconsistent: after a
  restart of the server the old input's format is not known, and the switch was made. So the
  switch is made and the outputs restart once, by the same path as a confirmed manual switch.
  **Accepted cost:** an on-air input that returns shortly after finds the outputs restarted on the
  other input, until an operator switches back. A manual switch still asks, since the on-air
  input may be fine then.
- **The alert is a timestamp.** `input-auto-switched` is a warning for 5 minutes after the
  switch (the flapping alert's window), derived from the time of the last switch rather than
  held by an alert hold: nothing to clear and nothing sticky. It is an input alert, so it
  turns the pipeline's input to a warning.

- **A standby input that drops is red for 1 minute, then yellow until 15.** Operators asked not
  to miss it, but a colour that stays until the encoder is back would also stay when the encoder was
  stopped on purpose, and is then ignored. For the same reason a standby input that never published
  is nothing: a setup or a dry run often starts with the main encoder alone. Rejected: a warning
  for as long as it is not connected. The time of the drop is kept in memory only, so a restart of the server
  forgets it (`utils/standbyInput.ts`).

**Evidence:** unit tests drive the decision with a clock and fakes (both directions, the wait,
the bound, an unusable other input, both down, a refused and a throwing switch,
manual switches not counted); `test/switcher.test.ts` covers a switch between inputs that differ,
and `test/health.test.ts` runs it through the poll. `scripts/test-switch.mjs auto` runs it on the
test stack with real FFmpeg.

## Videos, recordings and the media page

Accepted and implemented in December 2026: the [media page](../2-usage/3-media.md),
[recording](../2-usage/4-recording.md) and the [video input](../2-usage/1-publishing.md#video-input). A pipeline can record what its outputs read,
and a pipeline with backup on can switch to a video from the server. Both use one media folder,
which [ADR 0016](../adr/0016-the-media-folder-is-the-list-of-videos.md) makes the list of videos.

### A video from the server as the Switcher's third input

**Decision (December 2026,** [ADR 0012](../adr/0012-a-backup-pipelines-outputs-read-the-switcher-stream.md)
**amended):** a pipeline with backup on has a third input, the video input: one video from the media
folder, looped or played once. The Switcher reads it with `-re` (`-stream_loop -1` to loop) and
`-c copy` and publishes it onto `swch_<key>` like a live input, so a switch to or from the video is
the same republish as a switch between main and backup.

- **Backup on only.** A pipeline without backup has no Switcher, and its outputs read the
  encoder's own stream. Giving it a Switcher for a video would change the stream its outputs read,
  which already needs the outputs stopped.
- **The operator uploads the video in the input's exact format.** Nothing is converted. The
  format is checked against the video's own probe: a warning when the video is chosen, and at the
  switch the confirmation a mismatched backup input already asks for (`409 needs-confirmation`, the
  outputs restart). The warning names what differs, audio included (codec, profile, level,
  resolution, frame rate, audio profile, sample rate, channels, tracks) and covers everything the
  restart rule compares, so no switch restarts the outputs unannounced.
- **Loop or play once, both from a start time.** The start time (`hh:mm:ss`, `-ss` before the
  input) starts on the keyframe at or before it. A loop plays its first pass from there as a run
  of its own, without `-stream_loop` (the trial below); its clean end restarts the Switcher
  looping from 0, a cut like a switch, and the History says so. A switch to the video, or another
  video or start time, starts from the start time again (amended 2026-12-29: at first the start
  time was for play once only). At the end of a video
  played once the Switcher switches to the main input, to the backup input when only that one is
  live, and to the main input anyway when neither is.
- **While the video is on air** the main and backup inputs are on standby and the automatic switch
  is paused: a video is put on air on purpose, and a returning encoder must not take it off.
  Choosing another video while one is on air switches straight to the new file.
- **A missing video** (deleted or renamed outside the dashboard) shows as "video missing" on the
  pipeline, and the switch to it is refused.

**Trial** (2026-12-29, test stack, FFmpeg n7.1.4 of our own build, SRS 7.0; a throwaway patch put a
file in place of the backup input; publisher 640x360 at 25 fps with 44.1 kHz mono audio):

- **Looping in copy mode works for all four containers.** `-re -stream_loop -1 -i <file> -c copy`
  into FLV over three loops of a `.ts`, `.mp4`, `.mov` and `.mkv`: no timestamp went backwards, and
  the largest gap between packets was 62 to 67 ms against 40 ms per frame.
- **Readers survive switches to the video and back.** `scripts/test-switch.mjs switch` with 8 and
  with 4 RTMP switches, copy outputs and a shared encode: every check passed (11 of 11 each run),
  every FFmpeg kept its pid, no output exited. `srtswap` with 20 switches: 11 of 11, no SRT reader
  lost, the stream absent for at most 1871 ms.
- **The gap is shorter into the video than out of it.** `swch_<key>` was absent for 270 to 340 ms
  on a switch to the file and 1450 to 1525 ms on a switch back to the live input, which matches the
  live switches above: a file is readable at once, a live input is probed first.
- **A 35 s stay on the video, matched format.** RTMP: the reader stayed connected, no timestamp went
  backwards, no gap in the video, one 0.23 s audio gap at the cut back. SRT: gaps of 0.4 to 0.9 s at
  the two cuts only. Reader warnings came only on joining (mid-GOP) and briefly at each cut, none at
  the loop points.
- **A mismatched video is accepted silently.** A clip in another H.264 profile (Constrained Baseline
  against the publisher's High 4:4:4) or other audio (48 kHz stereo against 44.1 kHz mono) kept every
  copy reader running; the only sign was timestamps going backwards (122 audio timestamps and 630
  reader warnings in one SRT run). The `input-format-changed` events seen in that run came from the
  live backup encoder, since probes follow the on-air input's own stream, not from the file. Hence
  the check against the video's own probe, and a warning that names audio too.
- **Play once today ends as a crash.** FFmpeg exits with 0 at the end of the file, which the Job
  module counts as a crash ([ADR 0010](../adr/0010-one-job-module-runs-every-long-running-ffmpeg.md)):
  it retried after about 0.9 s and 1.9 s, so the video played again, and raised `switcher-failing`.
  The end of a video played once has to be a switch of its own.
- **A start time breaks looping.** `-ss` with `-stream_loop -1` and `-c copy`: a `.ts` stayed
  clean but every loop restarted at 0, not at the start time; an `.mp4` had 249 and an `.mkv` 198
  timestamps going backwards. Without looping `-ss` started on a keyframe and was clean, so `-ss`
  never goes with `-stream_loop`.

**Implemented** (2026-12-29). The end of a video played once is an exit the Switcher calls the end of
the work, through one hook added to the Job module (now `onOwnExit`, an owner's say on an exit with
code 0): History gets a `stopped` entry, nothing is retried, and the live input goes back on air.
Measured with `scripts/test-switch.mjs video` on the test stack (clips in the encoders' format:
yuv420p H.264 and 48 kHz stereo AAC at 640x360, 25 fps; three copy outputs and a shared encode
on the Switcher stream), 20 of 20 checks:

- **Three round trips main, video, main** with the loop wrapping once: every FFmpeg kept its pid,
  no output exited, the Switcher never failed. `swch_<key>` was absent 276 to 326 ms on a switch to
  the video and 436 to 1148 ms on a switch back.
- **Play once** from 00:00:02 of an 8 s clip: main was back on air by itself 8.8 s after the switch,
  with "Video short.mp4 played to its end; switched to main" in History, no failure and every
  FFmpeg kept.
- **A 1280x720 video** was named in `videoMismatch`, the switch to it and the switch back were each
  refused until confirmed, and every output restarted on each.
- **The video deleted on air:** main was back 9.9 s after the delete, with the
  `switcher-video-left` event; then the video showed as missing and a switch to it was refused.
- The existing scenarios still pass: `switch` (8 switches, absent at most 1854 ms) and `srtswap`
  (20 switches, at most 1944 ms), 11 of 11 each.

The History entry of a video played once also carries FFmpeg's last stderr lines, as a stop does:
the FLV muxer's "Failed to update header with correct duration" warnings, which are harmless on a
live stream.

**A video that crashes** (2026-12-30). Before, it was retried from its start time for ever: a crash at
minute 40 replayed 40 minutes, and a damaged file played up to the damage again and again with a
live input standing by. FFmpeg was run on copies of a 20 s clip, cut in half or with a tenth of the
bytes overwritten (system FFmpeg 8.0.1): `.ts` and `.mkv` played on and exited with 0 into FLV and
MPEG-TS; an `.mp4` played on into FLV, but into MPEG-TS (an SRT pipeline) it failed at the damage
with code 183, and again at the same place each time it was resumed there. Resuming is therefore
also the test for a damaged file: the ordinary streak of failures finds it, however long the video
had played. The rule is one for both modes and all causes
([Reliability](../3-operations/4-reliability.md#the-switcher-of-a-pipeline-with-backup-on)): resume until three failures and 6 s have passed, then a live input, or the
start time when there is none. `scripts/test-switch.mjs videocrash` runs it with our own build.

Rejected for it: reading each file through at upload to find damage (GBs of disk reads during an
event); going to Main when it is not live (a restart of SRS would end a stream that has only a video,
and nothing is gained over a retry every 16 s); a limit on the retries (no other Job has one); the
place of the crash in the database; the Job's own failure count (it outlives a restart and a switch,
so a healthy video could be left at its first crash).

**Considered and rejected:** slides (the operator turns them into a video); converting an upload
to the input's format (an encode per upload, and the rarely used encodes are not extended); a video
input without backup (above); several videos per pipeline or a playlist (one is enough for a break
or a holding loop, and the operator can join videos before upload); every pass of a loop from the
start time (a restart, so a cut, at the end of each pass).

**Known limits:** the trial used the test stack's small publisher, not a 1080p50 feed; a video
with several audio tracks was not tried; the cut into and out of an SRT video is mid-GOP, as for
any SRT switch.

**Revisit when:** operators ask for a playlist or for slides, or a real event shows a mismatch
the warning did not name.

### Recording copies what the outputs read into MPEG-TS files

**Decision (December 2026):** a pipeline has a saved Record setting, like the desired state of an
output: turned on, it stays on across a restart until the operator turns it off. A Job
([ADR 0010](../adr/0010-one-job-module-runs-every-long-running-ffmpeg.md)) reads what the outputs
read (`swch_<key>` with backup on, the plain key otherwise) with `-map 0 -c copy`, so every audio
track is kept, and writes MPEG-TS into the media folder. A new file starts at every
reconnect, and every so many minutes when the pipeline's split says so (none by default), named `<pipeline name>_<YYYY-MM-DD_HH-MM-SS>.ts`. The pipeline shows a red dot and the
running time, the Overview has a row for the recording, and its History is the Job's.

**Why:**

- **What the outputs read is what the audience saw**, across switches between main, backup and
  video. A recording per input would need joining afterwards.
- **MPEG-TS** stays playable up to its last packet when FFmpeg, the server or the power stops
  mid-file; an MP4 is unreadable until its index is written at the end. A `.ts` is also one of the
  video types, so a recording can be played as a video input without conversion.
- **A file per reconnect** because the format may change with the encoder.
- **Splitting by length is the operator's choice** (the user's decision, as in vMix). The cost
  of one long file: it cannot be downloaded, renamed or deleted until it ends. It still plays up
  to where it stopped, whatever stops the writer. MPEG-TS timestamps wrap after 26.5 hours, so a
  longer file may show a wrong length. The segment muxer stays for both, with a segment of 10
  years for no split.
- **A reader of its own** never touches an output: a failing recording is the recording's error,
  retried with the Job back-off, and outputs keep running.
- **At 95% disk use** recording stops, uploads are refused and the pipeline has an alert; it
  resumes by itself when space is freed. The host disk alert ([above](#host-resource-alerts-cpu-memory-and-disk))
  warns well before that, at 70% and 90%.

- **Which file is being written** is read from the recording process's open files (`/proc`).
  Parsing FFmpeg's "Opening" line would need its `info` log level and a hook in the Job module,
  and the newest file with the pipeline's name is wrong after a rename or beside a copied file.

**Considered and rejected:** SRS's DVR (RTMP only, while an SRT pipeline's stream is on Goryu, so it
would be two paths); a choice of MP4 or MKV (below); choosing the tracks to record (every track costs nothing in copy mode); a configurable
file name (no need yet).

**A choice of MP4 or MKV was rejected** (30 December 2026) after a trial with our FFmpeg n7.1.4 build
(`-c copy` through the segment muxer, 720p50 H.264 with two AAC tracks, FFmpeg killed mid-file):

- **MP4** is unreadable after a SIGKILL, and that is not only a crash: a stop of the control plane
  kills every FFmpeg at once, so each update or restart would lose the file being written. So would
  an input that goes silent, as FFmpeg then outlives the 5 s between SIGTERM and SIGKILL; it closed
  the file by itself about 20 s after the silence began. Waiting for that at shutdown would delay the
  return of every output.
- **Hybrid MP4** (`-movflags +hybrid_fragmented`, fragmented until it is closed) survives a kill, less
  up to one keyframe interval. But in one of two clips it dropped the 23 ms start offset of the
  video, so the file read as 49.97 fps, and with `+delay_moov`, which gave 50 fps, the finished
  file was corrupt. A file cut off stays fragmented, which some editors do not open.
- **MKV** survives a kill, less up to one keyframe interval and with no length, but refuses an input
  with a data track. It gains nothing over `.ts` for an editor that wants MP4.
- **Converting on the server** when a file ends is safe, but needs a job of its own and twice the
  file's space. The usage page has [the command](../2-usage/4-recording.md#get-an-mp4) instead.

**Revisit when:** recordings fill disks faster than operators clear them (then a retention rule),
or operators often need MP4 (then a conversion of a finished video on the media page).

### The media page: chunked uploads, and preview through the HLS preview

**Decision (December 2026):** the dashboard has a media page listing the media folder
([ADR 0016](../adr/0016-the-media-folder-is-the-list-of-videos.md)): name, size, length, format,
date, the pipelines that use the video and a badge while it is being recorded. It uploads,
downloads (finished files only), renames and deletes, in the dashboard's own design tokens
([Linear's style](#the-dashboard-has-its-own-small-design-system-instead-of-daisyui)).

- **Uploads are chunked.** The Cloudflare tunnel limits a request body to 100 MB and videos are
  larger, so the browser sends the file in chunks appended to a hidden `.part` file, renamed when
  complete. An interrupted upload leaves a dotfile that is never listed.
- **Preview reuses the HLS preview** ([above](#preview-copies-the-video-only-audio-is-encoded))
  with the file as its source, from the start or a typed time, with the same reaper. Browsers
  cannot play MPEG-TS in a `<video>` element, so serving the file directly would cover only some
  of the four types; the HLS path covers all of them with code that exists. There is no scrubbing,
  and a codec the browser cannot decode (HEVC) shows a message, as for a live preview.

Each video preview's FFmpeg writes into a directory of its own: one that is stopping still
writes its last playlist, which its replacement would otherwise take for its own. At the end of a
video the playlist stays until the preview is closed, because the player is some seconds behind.

**Considered and rejected:** a separate file preview player (a second path for one page); thumbnails
(an ffmpeg per file for a list of tens).

## Ingest protection

### RTMP listens on 1935, and a server can choose another port

**Decision (December 2026):** the default RTMP port is the standard **1935**; it was 21935.
`BUNRYU_RTMP_PORT` sets another one, for the installer and for Docker. The installer keeps the
port a server already has; Docker takes it from the container's settings on every start.
[`rtmp-port.sh`](../../scripts/rtmp-port.sh) has the rule for both.

**Why:**

- Encoders and tools expect 1935. A default published in a public repository hides nothing, and
  the port never protected an input: the stream key does. The cost is more scanner noise in the
  logs, which a server's own port avoids.
- The installer replaces `srs.conf` on every update, so without keeping the port an update
  would disconnect every encoder of a server that is not on the default.
- The installer also gives the port to the nftables limit below, which would otherwise
  silently guard the wrong port.
- Docker does not keep the port in its volume: it has to equal the published port, which is
  in the container's settings and not visible from inside.
- Only 1024 to 32767: SRS runs without the right to open lower ports, and from 32768 the kernel
  may have given the port to an outgoing connection when SRS restarts.

### Limit RTMP connections per source address with nftables

**Decision (December 2026):** the native install allows one source address at most **200
connections** to the RTMP port; more are refused with a TCP reset. The rule is
[`rtmp-limit.nft`](../../rtmp-limit.nft), loaded from `/opt/bunryu` by `srs.service` just
before SRS starts; the unit passes it the server's RTMP port. The limit has no setting. Refusals are logged by the kernel and shown in the
dashboard's **Server Logs**.

**Why:**

- SRS counts idle connections that never publish against `max_connections` (1000,
  shared with the app's own FFmpeg processes on loopback) and closes one only after 30 s,
  so one host could fill the pool and keep encoders and outputs from reconnecting (read on
  SRS 6.0.195).
- 200, because all 50 inputs can publish from one address.
- RTMP only and IPv4 only, as SRS's listener is. Loopback is exempt.
- nftables acts before SRS sees the connection and needs no log parsing and no process of
  its own. It adds one small standard package.
- The file is in the root-owned application tree, not `/etc/bunryu`, which the service user
  can write: root loads it.
- A rule that cannot be loaded does not stop SRS (`ExecStartPre=-`): ingest without the
  limit is better than no ingest. The error is in `journalctl -u srs.service`.

**Limits:** Docker has no such rule. The log line is rate limited (1 a minute, bursts of 5,
across all sources). A `flush ruleset` (a reload of `/etc/nftables.conf`) removes the table
until `srs.service` restarts. It does not stop many source addresses; see
[Denial of service](../3-operations/6-security-review.md#denial-of-service).

### Don't ban abusive ingest clients with fail2ban

**Decision (reconfirmed December 2026):** the repo does not install or manage fail2ban,
with or without a whitelist. The app logs rejected `on_publish` and `on_play` attempts
(publish rejections throttled per key). The one host-level protection is the
[per-source connection cap](#limit-rtmp-connections-per-source-address-with-nftables) on the
RTMP port.

**Why:**

- **It was tried and removed.** Earlier versions used fail2ban as a narrow
  RTMP/app-hook protection. It added root-owned config, sudo helper scripts, a
  dashboard whitelist/status UI and extra test surface.
- **There is little to ban.** Stream keys are 32 random hex characters and the SRT
  passphrase is a long random string, so guessing either is infeasible whether or not
  anyone is banned. What a jail would stop is log noise from a misconfigured device or a
  scanner that retries forever.
- **It can cut off our own encoders.** Up to 50 inputs can publish from one address, so
  banning a venue encoder with a mistyped key would also cut off the inputs with correct
  keys. A whitelist only helps while it is current: a new venue, a backup line or a
  cellular bonding leg (whose IP changes) can still be banned during an event. Where the
  encoders' addresses can be listed, the cloud firewall allowlist
  ([Firewall ports](../1-getting-started/3-install.md#firewall-ports)) does the same job
  better, keeping everyone else off the ports.
- **It does not cover the real risk.** A host that holds idle connections to the RTMP port
  never reaches the `on_publish` hook, so nothing is logged for a jail to match until SRS's
  connection cap is already full. The per-source cap stops this without reading logs.
- **The log lines are an awkward interface.** Rejected publishes are logged once a minute
  per key, so a jail would count far fewer attempts than happen. For a rejected
  passphrase,
  Goryu (port `10081`) logs one, as `Rejected handshake peer=<ip>:<port> reason=…`, from
  v3.7.0, but a filter depends on that exact format and on how journald prefixes it. A
  jail's own nftables rules would also be wiped by a `flush ruleset` in
  `/etc/nftables.conf`.

**What to do instead:** for small events rely on strong stream keys, a strong SRT
passphrase. For larger or higher-risk
events allow only the encoders' IPs in the cloud firewall, or keep the origin private and
put a media-aware ingest edge or a provider firewall/DDoS layer in front of it.

**Revisit when:** an incident shows repeated bad-key or bad-passphrase attempts causing
real load.

## Install and secrets

### The initial dashboard password is supplied, never kept in a file (the Docker image generates one); the app config lives in `/etc/bunryu`

**Decision (October 2026, password storage November 2026):** a fresh install must be
given the initial dashboard password: the installer asks for it, or takes
`BUNRYU_DASHBOARD_PASSWORD` when unattended. Without one it stops before changing
anything. A run that keeps the database needs none. The Docker image is the one exception
(December 2026): on an empty `/data` volume without `BUNRYU_DASHBOARD_PASSWORD` the
entrypoint generates a random password, hands it to the app through the environment
and prints it once in the container log. A password the operator supplies is still
never logged. Only the scrypt hash is stored, in the
database, by the set-password command (`dist/setPassword.js`), which
`server-set-password.sh` also runs to recover a forgotten password. `bunryu.json` moved
from `/opt/bunryu` to `/etc/bunryu`, and the app finds it through `BUNRYU_CONFIG`
(unset means `./bunryu.json`, so dev checkouts are unchanged). The installer and the
Docker entrypoint set only `port` and the file paths in that file and keep every other
key.

**Why:**

- **Install output is copied.** The old installer printed a generated password at
  the end, and the container logged one. Startup scripts, SSH session logs,
  `docker logs` and pasted tickets all kept it. A password the operator chose is
  never shown.
- **A password kept in a file outlives its use.** It is needed once, to set the hash,
  yet a copy in `bunryu.json` stayed in config backups and copies of `/etc/bunryu`
  long after it was changed in Settings. Setting the hash directly leaves nothing to
  leak, and recovery is one command instead of editing the file and then resetting.
- **The file was inside the git checkout.** `bunryu.json` is tracked, so the
  installer's `git reset --hard` restored the repo copy and lost any value the
  installer had put there. `srs.conf` and `goryu.json` were already in `/etc/bunryu`, which is why
  the SRT passphrase survived reinstalls. The app config now sits beside them.
- **Failing early beats a default.** The app used to fall back to the public
  `admin` when it had no password to seed an empty database with, so a wiped
  database or a hand-made config could silently create that login. It now exits
  with status 78 instead, and the installer and the entrypoint check first and say
  how to fix it. Only `npm run dev` supplies `admin`, for development.
- **Hand edits must survive an update.** The installer used to write the whole
  file from a template, so a value an operator added, such as `trust_proxy` behind
  the Cloudflare Tunnel (without it every user shares one login rate-limit bucket),
  was lost on the next update without a message. Its template values equalled the
  app's own defaults, so rewriting them changed nothing except undoing edits. It now
  sets only what it has to (`port`, which the units' readiness check hardcodes, and
  the file paths) and keeps every other key.

**Not adopted:**

- **Carrying over a named list of keys** (first the password, then
  `trust_proxy`): every setting someone needs next would need adding to the list.
- **The same merge for `srs.conf` and `goryu.json`:** they are refreshed from the
  repo on purpose, because the app, the units and the docs assume their hook URLs,
  ports and SRT settings. Only the SRT passphrase and the
  [RTMP port](#rtmp-listens-on-1935-and-a-server-can-choose-another-port) are kept.
- **Generate and print once, for the native install**, the previous behavior: the leak
  above. It is kept only for Docker (see the exception in the decision).
- **A first-run "choose a password" page in the dashboard, for Docker**: nothing would be
  logged, but until someone claims it anyone who reaches port 8080 could set the
  password, which matters on a demo VM. A printed password has no such window and needs
  no new unauthenticated route.
- **A prompt when the container has a terminal** (`docker run -it`): it does not work
  with `docker compose up -d` or a detached `docker run`, the usual ways to start it.
- **Generate and write only to the file**: the operator would then have to read a
  root-only file to log in, and the password would stay there in plain text.
- **The app removing the password from the file after seeding**: the app would
  rewrite the operator's config, and it cannot remove an environment variable.

**Why Docker differs (December 2026):** the image is for trying Bunryu, and a first run
that stops with an error until the user finds the right `-e` flag is a poor first
experience. The leak the rule guards against is smaller there: a throwaway evaluation
container, not a server whose install log goes into tickets. The password is printed
once, on the start that creates the database, and only an empty volume triggers it, so
a restart never prints it again. A short supplied password still stops the start.

**Tradeoffs:** the generated password stays in the container log (`docker logs`, the
json-file driver's rotation) until the container is removed, so a demo that is kept
should change it in Settings. `BUNRYU_DASHBOARD_PASSWORD` stays in the container
environment after the first start, supplied or generated, so that every restart seeds
nothing new (the app only seeds an empty database).

**Revisit when:** a second secret needs the same handling, or the Docker image is
used for real deployments and `docker secret` support matters.

### SRS and Goryu run as their own user in a locked-down unit

**Decision (November 2026):** SRS and Goryu run as `bunryu-media`, with the service
user's group so they can read `srs.conf` and `goryu.json` (mode 640) and nothing else of
the app's. Their units hide `/var/lib/bunryu` (`TemporaryFileSystem`), make the system
read-only (`ProtectSystem=strict`), drop every capability, filter system calls to
`@system-service`, allow only IP, Unix and netlink sockets and add the kernel, device,
namespace and personality protections. SRS writes its pid file to a runtime directory.
The dashboard and FFmpeg stay as `bunryu`.

**Why:**

- **They are the code reached first from the internet.** SRS parses RTMP, and
  Goryu SRT, before any stream key is checked. As the service user, a flaw in either
  could read the database (every destination's stream key) and the dashboard's files.
- **Hiding files from one user is not enough.** A process may read `/proc/<pid>/root` of
  any process of its own user, so with one user a sandboxed SRS could still reach the
  database through the dashboard's process. A second user closes that.
- **Nothing needs them to share the user.** The dashboard reads their CPU and memory from
  world-readable `/proc` files and the rest from their local HTTP APIs.

**Evidence:** a systemd container on Ubuntu 24.04 with the installer's units, the pinned
SRS 6.0-r3 and Goryu, and again with SRS 7.0-r0 and Goryu 3.8.0: RTMP, SRS's SRT (used then) and plain
and bonded SRT through Goryu publish and go live, and all of it comes back after a restart of
the three services and after SRS is killed. With 6.0-r3 it was also checked that SRS's
summaries and Goryu's status still answer, and that `bunryu-media` cannot read the database,
`bunryu.json` or the dashboard's `/proc/<pid>/root`, nor see its process.

**Not adopted:**

- **`ProcSubset=pid`:** SRS reads `/proc/stat` and `/proc/meminfo` for the summaries.
- **A separate user for each of SRS and Goryu:** neither needs anything of the other's, but each would still
  read only its own config, so splitting them would protect little more.

**`MemoryDenyWriteExecute`:** on for both units. The 7.0-r0 binary does not mark its stack
executable (`readelf -lW` shows `GNU_STACK` as `RW`), and RTMP and SRT publish and play
worked under the real unit with the setting on. A 6.0 binary does mark it, so every thread
stack it starts needs writable and executable memory: with the setting SRS kept running but
SRT failed to listen.

**At every SRS upgrade,** check SRT publish and play under the real unit: a build that asks
for an executable stack again leaves SRS running with SRT dead, so neither systemd nor
RTMP shows the fault.

### The SRT passphrase is reset from Settings by rewriting Goryu's config; the app does not restart Goryu

**Decision (October 2026):** Settings has a **Reset** button, like the stream-key
one, that writes a new random passphrase to `goryu.json` and shows a banner until the
restart. It is refused (`409`) while an output is not stopped. It
changes the file only: Goryu picks the value up at its next start, which the operator
causes by rebooting the server, restarting the container, or restarting `goryu.service` and
`bunryu.service` together. SRS takes no SRT, so it holds no passphrase.

**Why:**

- **Restarting from the app is the riskier code.** It would mean signalling Goryu,
  waiting for it to answer with a new PID and handling it not returning: new process
  supervision, in the area this project treats as high-risk, for something done between
  events a few times a year.
- **The reset happens between events anyway.** With no stream running, a restart straight
  afterwards brings Goryu and the app up together, so the two agree again.
- **A live input does not block it** (December 2026; it did before). The reset does not touch
  the input, and with every output stopped nothing is on air. SRT encoders drop at the
  restart, which the operator does knowingly, and need the new URL.
- **The file is never half written.** The new content is built first, so a file the app
  cannot parse changes nothing, then written to a temp file in the same directory and
  renamed. The installer already makes `/etc/bunryu` writable for the service user.
- **The dashboard keeps the old value until the restart.** The app caches the file at
  startup, so the publish URLs match what Goryu enforces rather than a file it has not
  read yet. An open dashboard picks the new value up by itself after the restart, because
  the app's config revision starts from the clock on every start.
- **The restart reminder is a banner, derived from the file.** A note on the Settings
  page was gone after a reload and invisible from every other view, and the restart is
  the step that matters. `/api/config` compares the passphrase now in the file with the one
  read at startup (`srtPassphrasePending`), so the banner survives reloads, shows on every
  open dashboard and clears by itself when the app starts again. It stores no flag that
  could go stale.
- **The new value is not shown or returned.** It could not be used before the restart
  anyway, so showing it would only put the secret on screen and in a response. The
  dashboard's copy buttons give it after the restart.

**Not adopted:**

- **Restarting Goryu from the app:** see above. Resets are not needed during an event today.
- **Clearing the cache so the dashboard shows the new value at once:** the publish URLs
  would then show a passphrase nothing enforces yet.

**Tradeoffs:** a reset that is not followed by a restart leaves the new value armed on
disk. If Goryu restarts alone (a crash, or by hand) it runs the new passphrase while the
app keeps the old one: SRT Switchers fail with `Input/output error`, publish URLs are
stale and encoders with the old URL fail at the SRT handshake, until Bunryu is restarted.
If the app restarts alone it is the other way round: it shows the new passphrase, without the
banner, while Goryu still enforces the old one, until Goryu is restarted.
The dialog and the Settings text say to restart straight away.

**Revisit when:** a reset is needed while streams are running.

**Checked on the isolated test stack (before Goryu became the only SRT server, when the
reset also rewrote `srs.conf`):** a reset with a live input and four running outputs
returned `409` and changed nothing; after stopping them it returned `200`, the API still
showed the old value with `srtPassphrasePending` `true`, the banner showed on the
Overview, and the log and diagnostics recorded `srt-passphrase-reset` without the value.
That the flag clears after a restart follows from the comparison, which unit tests cover.

### The Docker image is x86_64 only; ARM hosts run it emulated, for development

**Decision (October 2026):** no native arm64 image. Production is Linux x86_64, and
`compose.yaml` sets `platform: linux/amd64`, so Docker on an Apple Silicon Mac or
other ARM host runs the same image emulated. That is enough to try Bunryu or
develop against it.

**Why:** production doesn't need ARM, and two of the three pinned binaries have no
arm64 build to pin: goryu's releases are x86_64 only, and the FFmpeg 7.1 we mirror
has no arm64 counterpart (BtbN now builds arm64 only for 8.1 and later; FFmpeg 8.0.1
stalled pulling SRT from SRS on a development machine). SRS does publish an arm64
`ossrs/srs:v6.0-r2`. The emulated run was not tested, because the development host
is x86_64.

**Tradeoffs:** emulated timing and CPU say nothing about real capacity, so the
sizing numbers are x86_64 only.

**Revisit when:** developers need to debug media behavior on ARM, or production
moves to arm64 VMs. It needs an FFmpeg 7.1 arm64 build mirrored like the amd64 one,
an arm64 goryu release, the arm64 SRS from `ossrs/srs`, and a multi-platform image
build.
