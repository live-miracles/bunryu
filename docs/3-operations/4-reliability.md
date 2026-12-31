# Reliability

Bunryu is designed to keep running through long live events: failures are
isolated to one output, recovered automatically where it is safe, and recorded
so they can be explained afterwards. This page describes the recovery loops and
the failure modes they handle.

## Watchdogs

The app runs these recovery loops:

| Watchdog                     | Scope                                                                                                                                                     | Restart condition                                                                                                              | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health poll / input recovery | Whether SRS and Goryu can be read, live pipeline inputs, desired running outputs                                                                          | When the pipeline input becomes ready, outputs whose desired state is `running` are started or restarted with staggered timing | Computed once every 5s and shared by dashboard clients. Inputs become live from publisher presence, in SRS for RTMP and in Goryu for SRT ([below](#one-server-down)); ffprobe fills in media/track metadata and retries every `FFPROBE_FAILED_REFRESH_MS` until it succeeds, then stops for that publisher.                                                                                                                                                                                                                                                                                                                                                       |
| Output progress watchdog     | Every running FFmpeg output process                                                                                                                       | After warmup, if the input is ready but FFmpeg `total_size` / `out_time_ms` stop advancing for the configured stall window     | Protocol-agnostic backstop; covers SRT outputs and local RTMP restreams                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Remote RTMP socket watchdog  | Running outputs with a remote RTMP/RTMPS destination                                                                                                      | After socket warmup and grace, if the destination socket is missing or remains in a closing state such as `CLOSE-WAIT`         | Uses one `ss -H -tanp` snapshot per watchdog interval; a local RTMP/RTMPS destination is ignored because local input/output sockets are ambiguous. A missing socket on an output that has written nothing yet is reported as "No input data" instead (see below)                                                                                                                                                                                                                                                                                                                                                                                                  |
| Output memory watchdog       | Every running FFmpeg output process                                                                                                                       | After warmup, if process RSS crosses `memory_limit_mb` (or its per-encoding override)                                          | Reads `/proc/<pid>/status`; unconditional — a leaking process can still show advancing `total_size`/healthy sockets, so this doesn't wait on the other two. Once RSS crosses 70% of the limit the output surfaces a yellow "High memory usage" warning in the dashboard, before the watchdog actually restarts it at 100%. The limit is doubled for outputs on a 4K (≥3840px on either dimension) input — the 2x multiplier was checked against measured 4K baselines (RSS: copy with AAC audio 56 MB and 129 MB at start, `vertical_rotate` 472 MB, `720p` 608 MB, `1080p` 940 MB), so the doubled limits sit about 3x above copy and 1.9–2.1x above the encodes |
| Shared encode owner          | One encode per recipe (video encoding + single audio selection) that at least two outputs of a pipeline are configured with, while one of them is running | Every second (the Job runner's reconcile): starts a wanted encode, stops it when nothing needs it any more                     | See [Shared encodes](#shared-encodes) below. It is a Job like an output, so it has the same retry back-off and watchdogs; a failing start is retried at most every 30 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

All output watchdogs above use the same restart path: they write a detailed
History entry, kill the stuck FFmpeg process, and let the normal retry loop start a
fresh process while the output's desired state remains `running`. The socket
watchdog is advisory: if `ss` fails or times out, it does not restart anything,
and a socket warning does not prevent the other watchdogs from acting.

**No input data.** FFmpeg opens its destination only after it has read enough of its
input. An output that has written nothing and never connected to its destination
is therefore waiting for its input, not blocked by the destination, and the socket
watchdog says so: "No input data: ffmpeg has written nothing and never connected to
the destination". Before the socket or progress watchdog restarts an output, it reads
that output's stream from the server that carries it (waiting at most 2 s) and adds `input_source`,
`srs_stream` (publisher, reader count, bitrate, frames, codecs), `srs_readers` (each
reader of the stream with how long it has been connected and how many bytes SRS has
sent it; up to 10, the ones sent least first) and, for a shared output, `shared_encode` (process state,
readiness, uptime, bitrate) to the History record, and an `inputSource` object to the
`ffmpeg-restart` diagnostic event. The stream's send rate is the sum over all its
readers, so only `srs_readers` shows whether SRS sent the stuck reader anything.
Readers all connect from this host and cannot be matched to an output: the stuck one
is usually the youngest or the one with the least sent. SRS is asked once for
everything (streams and connections) and the answer is reused for 3 s, so many
outputs found stuck together cost SRS one request pair. An output that reads an SRT input gets
`goryu_stream` (publisher, bonded legs, bitrate, age of the last packet) and `goryu_readers` (the
same list, with the packets Goryu dropped for each reader, the ones that lost most first) instead. If
the server does not answer, the line says so and the restart goes ahead. Why:
[the 2026-10-25 shared-encode incident](../4-reference/3-design-decisions.md#an-output-that-never-connected-is-reported-as-waiting-for-input-and-restarts-record-the-input-source).

**Blocked destinations.** Every RTMP/RTMPS output carries `-rw_timeout 10000000`
(10 s) before its destination URL, so FFmpeg ends a connection to a destination that
stopped answering instead of waiting for the progress watchdog: a connect that never
completes ends after 5 s (FFmpeg's own timeout), a destination that never answers
after 10 s, and one that stops reading mid-stream after 30 s for RTMP (three times
the value) or about 10 s for RTMPS. The socket watchdog cannot see these, because
the socket stays ESTABLISHED. The exit shows in the History as "Connection
timed out" (or "Error closing file: Input/output error" for RTMPS mid-stream) and
the retry loop takes over. SRT destinations need no such option: libsrt ends a
destination that never answers after about 4 s and one that goes silent mid-stream
after about 6 s (its 5 s peer idle timeout), and the output retries. A receiver that
stays connected but stops reading is not detectable and does not stall the output
(see [the design decision](../4-reference/3-design-decisions.md#srt-destinations-need-no-output-timeout)).
The RTMP measurements and
why 10 s are in
[the design decision](../4-reference/3-design-decisions.md#give-up-on-a-blocked-rtmprtmps-destination-with-an-output--rw_timeout).

**Retries.** An output retries indefinitely. The wait grows with the number of
failed attempts in a row that never stayed up for 60 s: 1, 2, 4, 8, then 16 s. A
run that lasted at least 60 s starts the sequence over, so a drop late in a long
event is retried after about a second. Each wait is shortened by up to a quarter
at random, so outputs that fail together (a platform ingest blip) do not respawn
in lockstep.

Every second the Job runner's reconcile pass starts (staggered) any output that
should be running but has no process, no pending retry and no start in progress,
except one whose start threw. Every 30 s a backstop also looks for outputs in
that state on a live input and starts them (with an
`job-restarted-by-backstop` diagnostics event); an output has to look that
way on two checks in a row. It is what retries a start that threw. Such a start leaves
"Start failed: <error>" in the output's History (shown in red), and a backstop
start leaves "Watchdog: it should have been running but nothing was starting it; starting it", each once
until the output spawns again, so a start that keeps failing does not fill the
history. However a start is triggered (API, retry, health poll or backstop), the
spawn itself refuses to run a second FFmpeg for an output that already has one
(`job-start-skipped` event), so overlapping triggers cannot leave an orphaned
process.

**Outputs that never stay up.** If an output is stopped after 5 failed attempts in a
row, none of which stayed up for 60 s, the stop is recorded with the count and the
last failure ("Stopped after 5 failed attempts. Last error: Connection refused"),
the output's card shows it as one yellow line with the next step (not a Problem: no tint, and no
mark on the pipeline), and its History button stays yellow,
until the output is started again. A plain stop, or a run that lasted at least 60 s,
leaves no such mark. The stop also writes a `job-stopped-after-failures`
diagnostics event.

**Declared, not commanded.** Every output FFmpeg is a Job of the Job module
(`src/services/jobs.ts`,
[ADR 0010](../adr/0010-one-job-module-runs-every-long-running-ffmpeg.md)), which runs the
start, retry, watchdogs and stop above once for every kind of process. Each second the
outputs owner declares one Job per output from its desired state, and the module compares
that with what runs: a Job no longer wanted is stopped; a running Job whose spec changed (URL
or encodings) is stopped and, after its process has exited, started again ("Restarted:
settings edited"); a renamed output is not restarted. A deliberate stop is not a
failure: it does not count towards the retry sequence and writes "stopped", not an error. A
start waits while another output's process that is exiting still publishes to the same
destination (`job-start-deferred` event), so the destination never sees two
publishers.

Input media validation is separate from the output watchdogs. The health service
stays on the regular 5s poll, but ffprobe backs off once a publisher's probe
succeeds:

| Input check                 | Scope                                                                                                                                                                                                                   | Cadence                                                                                                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Media validation            | Connected RTMP/SRT inputs without a successful probe yet for this publisher                                                                                                                                             | Immediate probe (staggered across pipelines), then retried every `FFPROBE_FAILED_REFRESH_MS` (30s) while it keeps failing        | Stops re-probing once a probe succeeds for the current publisher, except for the re-check below; a new probe cycle starts on the next publisher change. Every failed probe is written to diagnostics as `media-probe-failed` (reason `timeout`/`exit`/`parse`/`unusable`, elapsed time, exit status, ffprobe stderr tail) and the first failure and the later recovery per publisher are added to the pipeline log (`probe_failed` / `probe_recovered`), with the input named when backup is on. Input liveness and output recovery do not wait for a valid ffprobe result — ffprobe fills in media/track details when available. |
| Re-check of a suspect input | An input whose last probe passed, when one of its outputs is killed for getting no input data or for a progress stall, or [stops moving forward](#output-stopped-moving-forward); or when a switch takes it off the air | One ffprobe at once, at most one per input per 5 minutes (`media-probe-requested` with `reason: output-watchdog`, or `left-air`) | An encoder that lost its source (an SDI feed switched off) keeps sending at the same bitrate with nothing decodable, so the connect-time probe stays green. A failing re-check turns the input red and the 30 s retry above watches for its recovery; outputs keep retrying meanwhile. Needs a running output. Why: [Re-probe an input when an output's watchdog finds it stuck](../4-reference/3-design-decisions.md#re-probe-an-input-when-an-outputs-watchdog-finds-it-stuck-not-on-a-timer).                                                                                                                                  |
| Keyframe interval           | Each publisher on air, once, 60 s after its first successful probe                                                                                                                                                      | One more ffprobe that reads the video packets for 12 s, at most 4 at a time (the rest queue)                                     | Never retried: a failed check is a `keyframe-probe-failed` diagnostics event and leaves the media state alone. See [Input keyframe interval](#input-keyframe-interval).                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

**Control-plane errors.** The health poll and the output watchdog
each catch errors from their own tick and run again on the next one. They log the
first failure (and any new error) and a recovery event with the count, not one line
per tick. Inside the health poll each pipeline is on its own: one whose check throws gets a
`pipeline-unchecked` error alert, keeps its last known input and shows its outputs as they are
(`pipeline-poll-failed` / `-recovered` in the diagnostics), and the others go on. An error that escapes everything else is logged as
`uncaught-exception` / `unhandled-rejection` and the process keeps running, because
exiting would stop every output. A startup failure is the exception: if the hook or
dashboard port cannot be bound, the app writes `server-start-failed` and exits so
systemd restarts it, instead of running without a dashboard. A diagnostics write
failure (disk full, directory unwritable) drops and counts events instead of
crashing; see
[Configuration](3-configuration.md). With the disk full, a restart still starts the outputs and
signing in still works, for an hour at most at a time; changes fail until there is space. On SIGTERM each shutdown step runs on its own,
so one that throws cannot stop the others or the exit. An output whose stored History
cannot be read is treated as having none (logged once as `[db] unreadable
output History`) instead of failing every output listing; its next error
replaces it.

**Service restarts.** The three systemd units restart a process 2 s after it exits
(`Restart=always`, `RestartSec=2`) and set `StartLimitIntervalSec=0`. Without it,
systemd's default start limit (5 starts in 10 s) marks a unit that keeps failing
right after it starts as failed and stops restarting it until someone runs
`systemctl start`. With it, the unit keeps retrying every 2 s until the cause is
gone. The Docker image's supervisor behaves the same way.

The exception is a failure that needs an operator. If the database was written by a
build with another schema version (`PRAGMA user_version`; see
[Configuration](3-configuration.md#database-schema-version)), `bunryu.service` prints
why and exits with status 78, and `RestartPreventExitStatus=78` leaves it failed
instead of restarting it every 2 s. SRS and Goryu wait for its readiness check, so they do not
start either, which keeps the server from accepting publishes it cannot authorize. The
installer catches this before it restarts anything. The Docker image, which is for trying
Bunryu, does not make this exception: its supervisor restarts the app every 2 s with the
error in the container log, and SRS and Goryu wait; start over with an empty `/data` volume.

The same applies to the three config files. At startup, before anything else, the app
reads `bunryu.json`, `srs.conf` and `goryu.json`; one that is missing or is not valid
JSON (`srs.conf` only needs to exist) makes it print which file and exit with status 78,
so it is fixed or restored before the next start. Any other read error (an I/O error, say) is
not treated that way: the process crashes and is restarted after 2 s like any crash.

**SRT encoders while the app is down.** Goryu asks the app before it accepts an encoder
([publish hook](1-security.md#srt-encoders-are-checked-at-the-srt-server)), so new ones are refused
until the app answers again. Streams already live carry on while the app is not answering, or
when it is stopped, crashes or is restarted: neither server
[depends on it](../4-reference/3-design-decisions.md#srs-and-goryu-keep-running-when-the-app-restarts)
once it runs. The outputs do restart with the app, because it owns their FFmpeg processes; in the
`app-crash` fault scenario all of them carried data again within 30 s, with every encoder still connected.

**FFmpeg build check.** At startup the app runs the configured `ffmpeg` with
`-protocols`, `-encoders` and `-h protocol=rtmp`, and `ffprobe -version`, and checks for everything
it uses: RTMP, RTMPS and SRT for both input and output, the `aac` and
`libx264` encoders, and the `-rtmp_chunk_size` option that only
[Bunryu's own FFmpeg](../4-reference/3-design-decisions.md#our-own-ffmpeg-build-sends-youtube-larger-rtmp-chunks)
has (without it every output to YouTube exits at once). The result
goes to the journal and to diagnostics as `ffmpeg-check`, with the version and what is
missing. Unlike a schema mismatch this is not fatal: ingest, the dashboard and every
output that does not need the missing piece keep working. Without the check, a missing
or incomplete build (an OS package replacing the pinned one, or a wrong `ffmpeg_path`)
would show up only as each affected output failing with its own error.

### One server down

SRS carries the RTMP inputs, the shared encodes' streams and the RTMP Switcher streams; Goryu
carries the SRT inputs. Each poll reads both, each on its own: it waits at most 1.5 s, and a server
that has not answered by then counts as it last answered, so a slow one does not delay the other's
inputs. The rules, the same for both servers (`services/liveStreams.ts`):

- **An input is judged only by the server of its [type](../2-usage/1-publishing.md#input-type).** What the
  other server says never changes what is read or restarts an output. While that server cannot be read, the
  input keeps its last known state: no disconnect line, no restart, no automatic switch. The
  dashboard shows it as not connected, and nothing that reads it is started; what runs is left to
  its watchdogs, which pause. A bonded input's lost legs stay counted too, until the encoder
  connects anew and forms another group.
- **The other server's inputs are unaffected.** With SRS down an SRT input stays live and its
  direct outputs run and start; with Goryu down RTMP inputs do.
- **A shared encode of an SRT input needs both**, as do the outputs that read it: it pulls from
  Goryu and publishes to SRS.
- **After a restart** a server answers before its encoders are back, with no streams. That is a
  disconnect of its inputs, and each encoder's return is one connect that starts the outputs
  that stopped, staggered.
- **When the app starts** while a server cannot be read, its inputs have no known state and wait
  for the first answer. Goryu starts after the app, so it is reported as unreachable (Server
  events, log, `relay-transition`) once it has not answered for 30 s.
- **There is no fallback to the other protocol.** An encoder that publishes over it is an
  [ignored publisher](../2-usage/1-publishing.md#input-type), shown as an error while the input has no
  publisher of its own and as a warning otherwise. Its start and its end are each one pipeline log
  line and one diagnostics event (`ignored-publisher-started`, `ignored-publisher-ended`). To move the
  input, stop its outputs and change its type; to be ready for losing a server, have a backup input of
  the other type.

## Recording

A pipeline with [Record](../2-usage/4-recording.md) on has one more supervised copy FFmpeg,
`recording:<pipelineId>`, a [Job](../adr/0010-one-job-module-runs-every-long-running-ffmpeg.md)
with the supervision of the [Switcher](#the-switcher-of-a-pipeline-with-backup-on): the same
retry delays, stall and memory watchdogs, History and diagnostics. It reads what the outputs
read and writes into the media folder, so nothing reads it and its failure reaches no output.

- **An input that goes away is not a failure.** The recording is wanted only while the on-air
  input publishes: it is stopped, and the next publisher gets a new process and so a new file.
  It also starts a new file when a new publisher takes over without a gap the health poll saw,
  and when the outputs are restarted for a changed input format.
- **A full disk stops every recording.** The health poll (every 5 s) reads the media folder's
  filesystem: recording stops at 95% used and resumes below 90%, so a reading that hovers near
  a line is not a stream of stops. Each is a `recording-disk-stopped` or
  `recording-disk-resumed` diagnostics event, and each recording pipeline has a
  `recording-disk-full` error alert meanwhile. The limit keeps a full media folder from
  stopping the database. An unreadable disk changes nothing.
- **A failing recording** raises a `recording-failing` error alert while it waits for a retry or
  has failed twice in a row, and writes one `recording_failed` line in the pipeline log per
  streak, then `recording_recovered`.
- **Restarts.** Record is saved, so a restart or reboot records again once the input publishes.
  A recording FFmpeg left by a crashed server is killed at startup. MPEG-TS stays readable up
  to the last packet written.

## Key Vault status reporting

The report to Key Vault (see [Configuration](3-configuration.md#key-vault-status-reporting))
is a side channel: nothing in the control plane waits for it, so Key Vault being down,
slow or rejecting reports cannot affect an input, an output or the dashboard.

- Each request times out after 10 s. A failed report is not retried: every report carries
  the whole state, so the next heartbeat (at most a minute later) is the retry, and a
  status change that arrives sooner is sent at most 10 s after the last attempt. Key Vault
  mutes its colours only after 3 minutes of silence, which covers two failed reports in a
  row.
- During an outage a status change does not add requests. At most one request is open at
  a time, and a redirect is refused, so the token cannot be sent elsewhere.
- The first failed report writes `key-vault-report-failed` (error, HTTP status)
  to the journal and the diagnostics; further failures are silent until a report goes
  through, which writes `key-vault-report-recovered` with the number of failed reports and
  how long it lasted. A failure to build the report (a database error) is logged the
  same way as `key-vault-report-build-failed` / `-recovered`.
- The same episode is what **Settings > Key Vault** shows (`status()` on the reporter, read
  through `GET /api/settings/key-vault/status`), so an operator sees a failing link without
  reading the journal: the failure was otherwise visible only as one log line per episode.
  It is kept in memory, starts again when the settings are saved, and is asked for only while
  Settings is the open view. Key Vault's answer is read up to 4 KB, only for the number of
  entries it left out, and an answer that cannot be read never turns an accepted report into
  a failure.
- Nothing is sent before the first health poll after a start, so a restart does not
  show every output as failed. Nor is anything sent once the last health poll is over 60 s old
  (`key-vault-health-stale`): a report would repeat the old state as if it were current. Key
  Vault then shows the outputs as not sending, and the next poll sends a report at once.
- The link is a setting, never part of start-up: a value that cannot be saved is refused
  when it is typed, and a stored one that cannot be used (the database edited by hand)
  leaves the reports off with `key-vault-settings-invalid` in the journal and
  diagnostics, and the server starts and runs as usual. Saving a change cancels the report
  on its way, drops the old hashes and failure episode, writes `key-vault-settings-changed`
  and sends the first report to the new link at once.
- Key Vault treats a server it has not heard from for 3 minutes as offline and mutes the
  colours, so a dead Bunryu does not leave keys looking green.

## Host resource alerts

The health poll (every 5 s) watches the host itself, because an overloaded or full host
degrades every pipeline at once and no single output's error explains it. CPU, memory
and disk each have two levels on the same figure the dashboard's top bar shows (percent
used): a **warning from 70%** and an **error from 90%**. Production is meant to stay under
65%, so a warning ends only once the figure is back under 65% and an error once it is
under 85%; in between an open alert stays open, so a reading hovering near a line is one
episode. Each start and end is written three ways: a journal line (`[host] ...`), a
diagnostics event with the numbers, and a row in the **Events** table of the dashboard's
Server Logs view (the last 200 host and service rows, kept in memory, so the diagnostics
are the record that survives a restart).

| Alert         | Warning / error when                                        | Ends when                | Events                                                              |
| ------------- | ----------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------- |
| CPU           | the host is 70% / 90% busy for 30 s                         | under 65% / 85% for 60 s | `host-cpu-high`, `host-cpu-critical`, `host-cpu-recovered`          |
| CPU saturated | CPU pressure (10 s average) is 50% or more for 30 s (error) | below 30% for 60 s       | `host-cpu-saturated`, `host-cpu-pressure-recovered`                 |
| Memory        | 70% / 90% of total memory used                              | under 65% / 85%          | `host-memory-high`, `host-memory-critical`, `host-memory-recovered` |
| Disk          | 70% / 90% of the filesystem used                            | under 65% / 85%          | `host-disk-high`, `host-disk-critical`, `host-disk-recovered`       |

- **CPU** has two signals. _Busy_ is the share of the machine in use, the kernel's network
  work (softirq) included: what the top bar shows and what the 65% target is measured
  against. _Pressure_ is the share of the last 10 s in which a runnable task waited for a CPU (`/proc/pressure/cpu`, "some"): it
  measures starvation and stays low until the machine is full, so it is the error that
  says work is already being held back. The start event names the busiest managed
  processes (SRS, the control plane, the outputs' FFmpeg); the end event has the peak and
  how long it lasted. On a kernel without PSI there is only the busy alert.
- **Memory** is used = total minus `MemAvailable` (free plus reclaimable cache). The start
  event names the five largest processes by RSS.
- **Disk** checks the filesystem holding the database (which also holds the
  diagnostics and HLS previews) and the root filesystem (journald, SRS logs), once
  each when they are the same one. The event carries the path, so it says which filled.
  The navbar's Disk figure is the fuller of the same two filesystems. A full database
  disk stops the pipeline log (and so the Events table) from recording without stopping
  anything else: the first failed write in each minute goes to the journal as a
  `[pipeline-log]` line with the error and the lost line, and the rest are counted.

The open alerts are listed in `/api/health` as `hostAlerts`. The dashboard shows each as a
banner and colours the top bar's CPU, RAM and Disk from them (yellow for a warning, red for
an error), so the bar, the banner and the events always agree. The CPU colour therefore
appears after the 30 s the alert needs, not on a single busy sample. The dashboard beeps
once when a memory or disk **error** opens (a warning is silent), not for CPU, whose
thresholds are not yet proven on production. The alerts are reporting only: nothing is
stopped or restarted for them. Why these thresholds:
[Host resource alerts](../4-reference/3-design-decisions.md#host-resource-alerts-cpu-memory-and-disk).

## Support bundle

Preparing a [support bundle](../4-reference/1-api.md#support-bundle) during a live event must not
affect the streams, so its work is done by child processes at the lowest CPU priority, one
bundle at a time. The journals go compressed to a private folder, `support-bundle/` beside the
database, and `tar` archives that folder and the diagnostics files straight into the
download: no log is held in the control plane's memory.

- **A part that fails** or runs out of time (60 s for a journal, 10 s for any other command) is
  listed in the manifest with its reason, and the rest goes on. The parts are collected side by
  side, so the wait stays under the 100 s after which a Cloudflare Tunnel gives up on an answer.
  A journal is read newest line first, so one that runs out of time lacks its oldest lines.
- **It ends early** when the browser disconnects, when the download passes on no data for 60 s
  (enough for a short network drop, without holding the only slot for long),
  or when the server shuts down (after the outputs were stopped, so it delays none of them). An
  archiving failure breaks the connection, so a truncated archive never looks complete. A
  diagnostics file that grows, or that retention deletes meanwhile, is not a failure.
- **However it ends,** the child processes are killed and the folder is deleted. A folder left
  by a crash is deleted at the next start.
- **Diagnostics events:** `support-bundle-started`, then `support-bundle-completed` (size),
  `support-bundle-failed` (the error) or `support-bundle-cancelled` (`reason`: `disconnected`,
  `stalled` or `shutdown`), each with the duration and the failed parts with their reasons, and
  `support-bundle-cleanup-failed` if the folder could not be deleted.

## Falling behind realtime

An output that processes media slower than realtime falls further behind live every
second: a slow encode or destination, or an input delivering slowly. The output
service measures the output's media clock (`out_time` from FFmpeg's progress) against
wall time over windows of 30 s, and when two windows in a row run below 0.9x the card
shows "Running at 0.62x realtime and falling behind live". One good window
clears it. It is a warning only: nothing is restarted, and it is recorded like the
other card warnings (an `ffmpeg-warning-started` / `ffmpeg-warning-ended` pair of
diagnostics events with `kind: falling-behind`, and a History record when it
ends). The card shows how long ago the warning began ("since 3 min ago"). The last finished
window's speed is also in the health data (`speed`) and on the card's badge when it is
below 0.95x or above 1.05x; the first window after a start is not reported, because
FFmpeg reads its probe data faster than realtime and it would read high on every start.

- **Why not FFmpeg's own `speed=` or `fps=`:** both are averages over the whole run,
  so after hours of healthy output a sudden slowdown would barely move them.
- **Why two windows:** one slow window is what a brief input hiccup looks like, and
  the warning would flicker. A gap with no progress at all (more than 10 s) restarts
  the measurement instead, because a stall is the progress watchdog's case.
- **Many outputs at once:** when the input itself delivers slowly, every output of
  that pipeline reads slowly and each shows the warning; for an RTMP input the
  pipeline's `input-low-framerate` alert says which side it is.

## Output stopped moving forward

When an input's video stops and its audio goes on (or the other way round), FFmpeg's position
(`out_time`) stands still while a little data is still written. When that lasts 30 s the card
shows "Stopped moving forward while still sending data. Check the input's video and audio." It
clears when the position moves again. It is a warning only: a restart cannot bring back what the
input does not send. The input is probed again too, and turns red when it has no
usable video. It is recorded like the other card warnings (`kind: position`).

An input that stops altogether writes no data either; that is the output progress watchdog's case.

## Shared encodes

Outputs on one pipeline that need the same encode share one FFmpeg, a _shared
encode_ (see [Outputs](../2-usage/2-outputs.md#shared-encodes)). It is a Job of the
Job module like an output (`encode:<pipelineId>:<recipe>`), so it is supervised the
same way: the same retry back-off (see [Retries](#watchdogs)), output progress,
memory and socket watchdogs (with the memory limit of its video encoding), History
and diagnostics. It has no database row: `src/services/renditions.ts` derives it
from the saved outputs. The outputs that read it are ordinary outputs that copy
from it, and their Job waits for the encode's Job to be ready.

- **When an encode exists.** It is wanted while at least two outputs of a pipeline
  are configured with the same recipe and one of them is running or starting, and while
  an output is still reading it. An output
  decides at start whether it reads the encode and never switches while running, so
  configuration changes settle the next time an output starts: a running output that
  was alone keeps its own encode (the new encode starts and may run with no reader
  until the second output is started), and an encode that outputs are still reading
  is kept when the count drops below two and stops when they stop, so editing or
  deleting one output never interrupts another. A lone output pulls the input
  directly and is not affected by anything below.
- **Blast radius: one recipe on one pipeline.** A failing shared encode restarts the
  outputs that read it, and nothing else: not other recipes, other pipelines,
  outputs reading the input directly, or the input.
- **Readiness is local.** A shared encode is ready when its FFmpeg is running and
  has written data (`total_size` above 0), which also means SRS accepted its
  publish. Outputs that read it wait for that, re-checking every second without
  counting a failure or spawning anything, and also wait while the input is down,
  like direct outputs. The first outputs therefore start a few seconds after the
  encode does.
- **When it exits on its own** (crash, a watchdog restart, a refused publish), each
  output that reads it that is running is stopped and rescheduled through the normal
  retry path and waits for the encode; each such output, running or already
  waiting, gets one History record "Shared encode … failed: …" with the exit
  status or the watchdog reason and the stderr tail, and no second crash record for
  its own stop. The diagnostics event `rendition-dependents-restarted` (`encodeId`,
  `outputIds`, `killedIds`, `reason`) lists them.
  A deliberate stop does not do this: an idle stop happens only when no reader is
  running, and a restart by the user restarts the readers on purpose (below).
- **While the input is down** the encode and its outputs are left running, as for
  direct outputs, and their watchdogs do not act: the time it is down does not count
  towards the stall time. An output's watchdog also pauses
  while its shared encode is not ready, because a missing feed is then not that
  output's fault. An **SRT input** differs: Goryu ends an SRT pull 10 s after the publisher
  has gone, so an encode or a direct output reading such
  an input exits during a longer outage, records it as a failure, and waits for the input
  on the normal retry path. A shorter outage restarts no direct output. One consequence for encodes: SRS closes an RTMP publisher that sends
  nothing for 5 s
  (`rtmp: publish timeout 5000ms`, checked every 5 s), so an input outage of 5 to 10 s can end
  the shared encode's internal publish, and a longer one always does. The FFmpeg process stays up and fails
  with `Broken pipe` when data returns, which restarts it and its outputs (the
  "exits on its own" case above, so each output records "Shared encode … failed: …
  Broken pipe"). Measured with an RTMP input stopped for 40 s: nothing restarted
  during the outage, and the outputs were reading again 4 s after the input came back.
  Direct outputs on an RTMP input are not affected, since they only read.
- **It stops with its last output,** within about a second. An output started again after
  that waits for the encode to start, like the first one.
- **Restart from the dashboard** (the Restart button of its row in the pipeline page's
  Shared encodes card, or `POST …/shared-encodes/:encodeKey/restart`) stops the
  outputs that read the encode first, then the encode, all recorded as deliberate
  stops ("Shared encode restarted by user" / "Restarted by user", not failures), and
  starts them again in the same order. The same action refuses a second restart
  within 5 s. The encode's History is kept under its own Job id.
- **Observability.** The Job module's events (`ffmpeg-started`, `ffmpeg-exited`,
  `ffmpeg-restart`, ...) name the encode with `encodeId` and `encodeName`; an output
  that reads one carries `renditionId`. `rendition-dependents-restarted` is the
  shared-encode event. The once-a-minute `health-snapshot` has a `sharedEncodes` map
  per pipeline (status, `wanted`, `ready`, `readers`, the process figures). A process
  that transcodes audio (a shared encode, or an output with a track selection) runs
  FFmpeg at `info` level instead of `warning` and writes one `ffmpeg-input-info`
  event per start with the input streams as FFmpeg read them (container, codec,
  sample rate, channel layout) and its stream mapping, the pull URL masked. A wrong
  reading at start is otherwise invisible, and it stays until the process restarts.
- **Recovery after a restart.** Nothing about the encode is stored except its
  History: after an app restart the first reconcile starts it again as soon as an
  output that wants it is running. An encode left behind by a crashed app is killed
  at startup with the other orphaned FFmpeg processes (outputs, Switchers, recordings), each
  with an `ffmpeg-orphan-killed` diagnostics event, or `ffmpeg-orphan-signal-failed`.

## Input timestamp fault detection

The server detects when an input's audio/video timestamps become inconsistent
(for example after an encoder drops and reconnects with its audio and video
clocks out of step). FFmpeg reports this on every copy output as
`timestamp discontinuity` / non-monotonic or invalid DTS warnings, at up to tens
of lines per second per output, so the control plane groups them instead of
logging each line:

| Stage     | Trigger                                        | What is recorded and shown                                                                                                                                                      |
| --------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Warning   | First timestamp warning of a kind on an output | `ffmpeg-timestamp-warning` diagnostics event with the FFmpeg line (one per distinct kind per burst, at most 8); the output shows a yellow warning                               |
| Summary   | Further warnings in the same burst             | One `ffmpeg-timestamp-warning-summary` event every 30 s with the suppressed line count per kind, so the volume stays small while the total stays exact                          |
| Recovered | No timestamp warning for 30 s                  | `ffmpeg-timestamp-recovered` event with duration and total count. If the process exits mid-burst, the burst's duration and count are added to the `ffmpeg-exited` event instead |

From 100 warnings on, the output's warning says that audio and video **may** be out of sync: check
the output, and restart what the warning names only if they are. Often they are not. A shared
encode's warning also shows on the outputs that read it, as "From Shared encode …: …".

Decode-error lines (`non-existing PPS`, `decode_slice_header error`, `corrupt
input`) go through the same grouping, but are treated as less serious, since
they also appear briefly when an output joins mid-GOP: FFmpeg probes the
stream before the next keyframe has delivered SPS/PPS, so for a second or two
it cannot decode and prints these lines (even in copy mode). This is expected
and harmless. A decode-only burst shorter than 10 s is treated as this routine
join noise: it is not shown on the output card and not written to History (the
diagnostics events still record it). Longer ones are shown and recorded.

Warnings stay output warnings: there is deliberately no pipeline-level "input is
unstable" alert, and nothing is written to the pipeline **Log** (which is for
input and pipeline issues only), because the cause (encoder, network, SRT server or the
output itself) cannot be told from the warnings alone. Each finished burst (a
timestamp burst, or a decode-only burst of 10 s or more; stopped after 30 s of
quiet, or ended with the ffmpeg exit) is recorded in the output's own **History**
(the history button on the output) as a `warning` record with the duration,
warning count and first line. Per output, each class of burst is recorded at most
once per 10 minutes, and the diagnostics events always carry every burst. That
history keeps the last 10 records per output, of which at most 5 may be warnings, so
warnings can never push crashes and stops out; warnings never count as the output's
current error. Crashes, watchdog restarts and stops are recorded there as before.
A crash that repeats with the same first and last line (numbers blanked) is not a new
record but a count on the last one, so one failure that repeats for an hour takes one
of the 10 slots, not all of them. When an output with a current crash has run for 60 s
(the same limit that ends a failed-attempt streak) and is writing data, the watchdog
tick marks that crash recovered and logs a `job-recovered` event; the crash stops
being the current error, and a later crash of the same kind is a new record.

The warnings that otherwise only show on the output card are recorded the same way,
once per episode: high memory usage (70 % or more of the output's limit), an
unhealthy destination socket, the FFmpeg media clock running fast, and an output that
[stopped moving forward](#output-stopped-moving-forward). An episode
logs an `ffmpeg-warning-started` diagnostics event, and when it clears (or the
process exits) an `ffmpeg-warning-ended` event with the duration plus one `warning`
record in the output's History. These share the 5 warning slots and the
10-minute-per-kind limit above. A warning that escalates to a watchdog restart
therefore appears twice: the build-up as a `warning`, then the restart as a crash.

The watchdog restarts an output, shared encode or Switcher for these warnings in one case only: when
FFmpeg's progress shows that it is stuck out of sync. That is when the input's video or audio
stopped for 10 s or more while the other went on, the timestamps then jumped by about as much, and
the warnings have lasted 15 s. The History records "audio and video about N s out of sync"; the
`ffmpeg-restart` event has the reason `audio and video out of sync`. It happens at most once per 10
minutes per output ([why, and the limits](../4-reference/3-design-decisions.md#an-output-is-restarted-for-being-out-of-sync-only-when-a-gap-in-one-stream-proves-it)).

Otherwise nothing is restarted, because the output may be fine and a restart would drop the
destination connections during a live event. In the October 2026 incident, reconnecting the encoder
cleared the warnings.

## Input frame rate

The health poll watches the video frame counter SRS keeps for an RTMP input. When
the rate over the last 2 minutes is more than 10 % below the frame rate ffprobe
reported for that input (an encoder dropping frames while the bitrate still looks
normal), the pipeline gets an `input-low-framerate` warning alert; more than 10 %
above gives `input-high-framerate` (bursts after a stall, or an encoder sending
more frames than it declares). It is reporting only, like the other alerts: it shows
in the dashboard and as `pipeline-alert-started` / `pipeline-alert-ended`
diagnostics events, and nothing is restarted.

Limits: SRS adds video frames to the counter (`video_frames` in its API) in batches of
about 5 s and starts counting roughly 20 s after the publish begins (measured on SRS
6.0). A window is therefore off by up to 5 s of frames at each end (about ±4 % over 2
minutes), which is why the window is long and the band is ±10 %; a shorter window or a
tighter band would raise false alarms on a steady encoder. The first alert can come
about 2 minutes after the publish, and a new publisher restarts the measurement. SRT
inputs are not checked: they have loss, drop and retransmission alerts from the SRT server
instead.

## Input keyframe interval

Once per publisher, 60 s after its first successful probe, a second ffprobe reads the
input's video packets for 12 s (demuxing only, no decoding) and measures the gaps
between keyframes. The result (count, mean and longest gap) is `input.keyframes` in
`/api/health`, the **Keyframes** row of the pipeline panel, and a `keyframe-interval`
diagnostics event. If the longest gap is over 4.25 s (YouTube's limit is 4 s; the
margin is frame-rate rounding), the pipeline gets an `input-keyframe-interval`
warning alert and one `keyframe_interval` line in the pipeline log. Only a window of
at least 10 s can raise it, so a stream that ends while being read proves nothing. A
single keyframe or none in the window is a gap as long as the window.

It is reporting only, like the other input alerts. Limits: it is one snapshot per
publisher, taken a minute in so that a start-up transient is not what is shown, so
an encoder setting changed later is seen after the next reconnect, and the value
appears (and the alert can start) only a minute after the input goes live;
a keyframe forced by a scene cut makes a gap shorter, which never raises the alert.
Checks queue (4 at a time) so that a mass reconnect does not start dozens of
ffprobe processes at once; a queued check whose publisher changed is dropped. The
cost and the reasons are in the
[design decision](../4-reference/3-design-decisions.md#measure-the-keyframe-interval-once-per-publisher-in-a-second-ffprobe-and-only-report-it).

## Interlaced input

When ffprobe reports the input's video as interlaced (top or bottom field first, shown
as `1080i25tff` in the pipeline panel), the pipeline gets an `input-interlaced`
warning alert for as long as that publisher is connected. It is reporting only:
nothing is restarted or converted. YouTube's help page says interlaced video is not
supported and warns of artifacts. The reason is in the
[design decision](../4-reference/3-design-decisions.md#warn-about-interlaced-input-do-not-convert-or-refuse-it).

## Flapping inputs

When an input disconnects 3 or more times within 5 minutes (a bad uplink, a
crashing encoder), the pipeline gets an `input-flapping` warning alert saying how
many times. It is reporting only, like the other alerts, and it clears once fewer
than 3 disconnects remain inside the window. Each disconnect is still its own line in
the pipeline log; the alert is what makes a pattern visible without reading it.

Input alerts (`input-flapping`, `input-low-framerate`, `input-high-framerate`,
`input-keyframe-interval`, `input-interlaced`, `input-auto-switched`, `video-failed`, `switcher-failing`,
`recording-failing`, `recording-disk-full`, `standby-input-dropped`, `standby-input-failing`) belong
to the input itself, so they show on every input, RTMP included: the pipeline's
status icon and the Inputs table's status and Issues column turn to warning (error for
`switcher-failing`, `recording-failing` and `recording-disk-full`, and for `standby-input-dropped`
in its first minute), with the time the alert began. The SRT link-quality alerts (loss, drops, retransmissions,
belated packets, latency) stay with the SRT input views, and
they set its status too: it turns to a warning, or an error for 5% or 1000 dropped packets in one 5 s interval or
10% loss. They come from one interval, so each stays in the payload for 30 s
after it was last raised and the status does not blink with every poll.

Two of the thresholds follow from what the counters mean. The latency the SRT server reports is
the one **negotiated** for the connection, the encoder's setting, so it neither fluctuates
nor measures delay; SRT's guidance is about four times the round-trip time, which puts a
long or lossy link at 2 s or more on purpose. The `srt-high-latency` alert (and a leg's
"latency is N ms") therefore starts at 5 s, where it is more likely a typing mistake than a
choice. Belated packets (late for their play time) are judged as a share of the packets
received in the interval, from 3% and at least 10 packets, because a fixed count means 3% at
5 Mb/s and 20% at 1 Mb/s.

## Encoder restarts do not restart outputs

When an encoder stops and reconnects (for example a manual ffmpeg restart), the
pipeline's input reconnects but its **outputs keep running and are not restarted**,
unless the format changed (see below). If the encoder's timeline restarted (timestamps back near 0), the running outputs
see a discontinuity and may log timestamp warnings until the condition clears (see
[Input timestamp fault detection](#input-timestamp-fault-detection)); restarting the
outputs by hand clears it, at the cost of dropping the destination connections.

**Exception: a changed format.** When the encoder reconnects with different video or
audio codec parameters, the running outputs cannot carry it: an output copying the stream
writes its codec headers once, at start, and keeps them (a test with FFmpeg 7.1 copying a
High stream that turns to Main to FLV wrote one header, still High). A receiver that trusts
the header can fail on a stream that no longer matches it, above all after a switch to a
higher profile or level. So they are restarted. This needs no guess about why the encoder reconnected: the ffprobe result of
the new publisher is compared with the last successful one for that pipeline.

- Only outputs that were already running before the new publisher connected are
  restarted, 200 ms apart; one that started afterwards already reads the new stream.
  Readers of a shared encode restart with it.
- A failed probe restarts nothing, and the comparison keeps the last good format. The
  first probe after a server start only records one.
- What counts: the video codec, profile, level and size, and for each audio track its
  codec, profile, sample rate and channels, plus the number of tracks. Frame rate and
  bitrate do not count (no header carries them; the [input frame rate](#input-frame-rate)
  alert covers the first), nor do track tags and PIDs, nor the scan type, which only the
  [interlaced warning](#interlaced-input) reports (ffprobe reads it from SEI data that
  can be absent from one probe and present in the next, which would restart for nothing).
  A switch to or from the [video input](../2-usage/1-publishing.md#video-input) also counts frame rate and scan type.
- Every new publisher is probed, however often the encoder reconnects. At most one such
  restart per pipeline per minute, so an encoder that alternates formats cannot start a
  restart storm. A change inside that minute is held back, not dropped: when the minute
  is over, the outputs that started before its publisher are restarted, so they never stay
  on a stale header, also when the input disconnected meanwhile.
- Each change is an `input-format-changed` diagnostics event (outputs restarted,
  `suppressed`), and a held-back restart an `input-format-deferred-restart` event when it
  runs; each is a line in the pipeline log, and a "Restarted: input format changed
  from … to …" record in each output's History (a deliberate stop, not a crash); an output
  that reads a shared encode records "Shared encode restarted: input format changed …".

Restarting outputs automatically whenever the input restarts is **not implemented**
because the server cannot reliably tell an encoder restart from a network
interruption, and restarting after a mere network drop would add downtime to a line
that would otherwise have recovered on its own. This was tested (SRS 6.0.184 and the
Goryu, RTMP, SRT and bonded SRT inputs; network faults simulated with a
userspace proxy that silently drops traffic, not kernel firewall rules, so RST/ICMP
failures and NAT remapping were not covered) and **no deterministic signal exists**:

- **Source ports do not distinguish them.** Every new connection gets a fresh
  ephemeral source port — on every bonded leg too — whether the encoder was restarted
  or reconnected after an outage. A port only survives when the connection never
  broke (an SRT outage shorter than about 5 s causes no disconnect and no event).
- **SRS hooks carry no cause.** `on_publish` / `on_unpublish` / `on_close` include the
  client id, IP, stream and `tcUrl`, but no port and no reason.
- **A killed or crashed encoder looks like a network loss.** For SRT the server sees
  about 5 s of silence followed by `6002 SrtTimeout` in both cases. (Over RTMP a
  killed process still closes its TCP connection, so it looks like a clean stop, while
  a network loss is only detected after about 18 s.) By its source, SRS 7.0 waits 10 s
  for a silent SRT publisher instead of 5 s; this and the other SRT times here were not
  measured again.

Only weak, heuristic signals exist: a graceful stop closes within about a second
whereas a network loss or kill closes after about 5 s (SRT) or about 18 s (RTMP) of
silence, and on a bonded input a single leg disappearing from Goryu's `/status`
while the group stays up points to a network problem on that leg rather than a
restart. These are not reliable enough to trigger an output restart on. A more
dependable basis for any future automatic restart would be the media timeline itself
(did timestamps jump or reset on reconnect?) rather than guessing the cause.

## The Switcher of a pipeline with backup on

A pipeline with [backup on](../2-usage/1-publishing.md#backup-input) has one supervised
copy FFmpeg, the Switcher, that reads the on-air input (`<key>` or `back_<key>`) on
loopback and publishes it onto the Switcher stream, `swch_<key>`, in that input's protocol.
Outputs, shared encodes and the default preview read the Switcher stream; they are ready once the
on-air input is live and the Switcher has published data, after a server restart too. The input's
state, probes, keyframe check and alerts follow the on-air encoder's own stream. A switch therefore
looks to the readers like an encoder reconnecting and **outputs are not restarted**, and to the input
it is neither a disconnect nor a reconnect. The standby input dropping or returning
touches no output; it raises [an alert](../2-usage/1-publishing.md#a-standby-input-in-trouble).

- **A different format or protocol restarts the outputs once.** A switch between inputs
  that differ in probed format restarts the running outputs by the
  [changed-format rule](#encoder-restarts-do-not-restart-outputs) (200 ms apart, with no
  once-a-minute limit for a switch; the [automatic switch](#automatic-switch) itself is made at
  most once a minute). One that differs in protocol (RTMP and SRT) restarts them by
  a rule of its own, with no rate limit, because an output reads the Switcher stream over the
  protocol it was started with. Both wait until the Switcher carries the changed input (for an
  encoder that changed format on the same input, a Switcher process older than the change is
  restarted first), and restart only the outputs older than that Switcher process, so each restarts
  exactly once. The API refuses such a manual switch, and one to an input whose format is not known
  yet, until the request confirms it (an automatic
  switch needs no confirmation), and the health field
  `inputMismatch` warns beforehand; it is advice, never a problem or a verdict.
- **Outputs are not blamed for a missing Switcher.** While the input is live but the Switcher is not
  carrying it (starting, switching or failing), an output that is waiting checks again every second,
  and the stall watchdog does not count that time against an attached output: it gets the whole
  stall window once the Switcher is back. A Switcher (or shared encode) that hangs counts as
  not ready after a third of the stall time (15 s of 45 s) without writing data, so its readers
  wait for it instead of reaching the stall limit together with it.
- **A failing Switcher is its own error.** The input stays shown as live and the pipeline gets a
  `switcher-failing` error alert while the Switcher waits for a retry, could not be started, has failed
  twice in a row (it can be running again each time a poll looks; one crash that is over is in its
  History only), or runs but passes on no data 20 s after it started (a start takes about 3 s).
- **The video input ends or disappears by itself.** With the
  [video](../2-usage/1-publishing.md#video-input) on air the Switcher reads a file of the media
  folder in real time (`-re`) instead of an encoder. A video played once ends with FFmpeg's exit
  code 0: the Job module asks the Switcher whether that is the end of the work (the Job owner's
  `onOwnExit`), which puts Main back on air, or Backup when only Backup publishes, and records a
  `stopped` History entry "Video slate.mp4 played to its end; switched to main" instead of a crash,
  with no retry and no back-off: the Switcher starts on the live input at once. A Job that
  keeps ending its work like this within a minute of its start (an owner bug) waits out the
  failures' back-off steps from the second time on (`job-finished-restart-delayed` diagnostics
  event), so it never restarts in a tight loop. When the file's length is known and the video stopped more
  than 5 s before it (a file cut short: a container's length and the last progress report, every
  3 s, are not exact enough for less), the entry says "ended early, at 00:09:40 of 00:20:00"
  instead. A video whose file is no longer in the media folder is found by the health poll
  (a `stat` of the chosen file each poll and never a probe: a probe is taken only by a media
  listing, a choice of the video or a switch to it): on air, a
  live input goes back on air (`video_missing` pipeline log line, `switcher-video-left`
  diagnostics event, about 10 s after the delete on the test stack); off air, the pipeline shows
  "Video missing" and a switch to it is refused. Neither needs a person. Only a missing file
  (`ENOENT`, `ENOTDIR`) counts: a `stat` that fails for another reason (`EACCES`, `EIO`) leaves
  the video as it was, with a `media-stat-failed` diagnostics event and log line once per error
  until a `stat` works again. While the video is on
  air the [automatic switch](#automatic-switch) is paused and the two live inputs raise no
  standby alert, so an encoder stopped during a break is not an error; their own state is still
  shown in their tabs. The video's probe stands in for the input's when the Switcher's readiness
  is decided, and a video of another format than the live input restarts the outputs on the switch
  to it and on the switch back, as a switch between inputs does.
- **The video input crashes.** Any other end of the process, looped or played once, is a failure
  with the usual back-off, and the video resumes where it stopped (a few seconds may repeat: it
  starts on a keyframe, and a killed process last reported its place up to 3 s earlier). From the third
  failure in a row, at least 6 s after the first, Main goes on air, or Backup when only Backup can be read, whether or not
  automatic switching is on: a `video-failed` warning on the pipeline for 5 minutes, a
  `video_failed` pipeline log line and a `switcher-video-left` event with `why: failed`. Three,
  because a damaged file fails again at once at the same place, while a kill or a short server
  outage is over by then. The 6 s let a health poll (every 5 s) look at the inputs again, so a
  server that failed the video never leaves the pipeline on an input it took down too: until then
  the video is resumed. The count is the video's own and starts over with its place, below, and
  after a run of 60 s. With no live input that can be read, the video plays again from its
  start time instead, and is retried for as long as it is on air, every 12 to 16 s at the longest
  back-off; each further failure looks for a live input again. So an SRS or Goryu restart never
  takes the video off air, nor does it end a stream that has only a video. Each retry is a
  `switcher-video-retried` event with the place it failed at and the one it starts from. The place
  is kept in memory: a restart of the control plane or of the Switcher, a changed video setting
  and a new switch to the video play from the start time.

Recovery. The Switcher is a [Job](../adr/0010-one-job-module-runs-every-long-running-ffmpeg.md)
like an output or a shared encode, owned by its pipeline (`switcher:<pipelineId>`), so it has the
same supervision: it is restarted when its process crashes, after 1, 2, 4, 8, then 16 s (with
jitter); a run of 60 s with progress clears the streak; and the stall watchdog restarts a
process whose `-progress` output stops moving. An exit while the on-air input is not
publishing is that input going away (FFmpeg reads its end and exits): the Switcher is idle,
and starts when the input publishes again. The next health poll after such an exit tells the two
apart (up to 5 s); in between the exit is recorded as a crash and retried, and once the poll
sees the input gone the Job is no longer wanted, so it is stopped, its status shows no error and
the entry stays in History for a few seconds only. A failure streak is one `switcher_failed`
line in the pipeline log (error) and a `switcher_recovered` line ends it; every exit is a
`ffmpeg-exited` diagnostics event with the stderr tail. A stop is SIGTERM, then SIGKILL
after 5 s, and a new process starts only after the old one has exited: a switch is a stop, a
wait for exit and a start of the one Job, so two of them never share the Switcher stream. An
input that does not deliver for 10 s ends the process (`-rw_timeout`), so a dead input does
not leave it hanging. A start that fails (the process cannot be spawned) is not retried at
once; the Job's backstop starts it within about a minute. Its CPU, RAM and bitrate are measured like an output's, a stall or a high CPU is
the Switcher's warning (`warningReason`), and its History is stored like an output's
(`GET /api/pipelines/:id/switcher/history`), so it survives a restart of the server and is
deleted with the pipeline. The Overview lists it in the Pipeline processes table. Starting and
stopping the server starts and stops the Switchers, and a Switcher FFmpeg left behind by a
crashed server is killed at startup. Timestamps: the Switcher shifts the input's timeline with
`-output_ts_offset` by the seconds since the pipeline's first Switcher start, or, when the last
process's timestamps ended later than that (an encoder whose clock runs fast), to just where
they ended, so the Switcher stream's timeline continues across a switch and does not step back
(the epoch restarts after 60 s without a process). An end more than 60 s ahead of the server's
clock is not carried on: the next process returns to the clock, with a `switcher-timeline-reset`
diagnostics event.

A switch from an SRT input is cut anywhere in the GOP (Goryu keeps no GOP cache), so
the first seconds can show decoder errors until the next keyframe. See
[known issues](5-known-issues.md#a-switch-from-an-srt-input-is-cut-mid-gop).

### Automatic switch

What it switches on and the bounds a pipeline sees are in
[Publishing](../2-usage/1-publishing.md#automatic-switch), the reasons and the thresholds in the
[design decision](../4-reference/3-design-decisions.md#automatic-switch-from-the-health-poll-on-a-missing-publisher-only).
A pipeline with `autoSwitch` on (backup on too) is looked at once per health poll
(`services/autoSwitch.ts`); with either off it costs one comparison. Its state is in memory: a
restart of the server forgets the minute's bound and how long an input has been down. The server
that carries the on-air input being unreadable restarts the 4 s wait.

- **Evidence, bounded.** A switch raises the `input-auto-switched` warning alert for 5 minutes
  (an alert episode, ended after 6 quiet polls like the others), a `switched_auto` pipeline
  log line, the Switcher History entry and the `switcher-switched` and `auto-switch`
  diagnostics events. A reason for not switching (`rate-limited`, `refused`) is one
  `auto_switch_held` log line and one `auto-switch-held` diagnostics event per reason per pipeline
  per 5 minutes, however long it lasts. An error in the decision is an `auto-switch-failed`
  event (then `auto-switch-recovered`), and the poll carries on. Turning the setting off, or
  backup off, takes the warning with it.

## SRT-input output stalls

The input is pulled back over its own protocol, so an output on an **SRT input**
always pulls over SRT. When the destination rejects such a stream (e.g. a wrong
YouTube stream key) or drops the RTMP connection mid-publish, ffmpeg can get
stuck instead of exiting. An output on an **RTMP input** (pulled over RTMP)
usually exits ffmpeg immediately with a clear error (`Error opening output files:
Input/output error`).

The difference is timing: with RTMP pull, input stream info is available right
away, so ffmpeg opens the destination immediately and the rejection surfaces at
`write_header` time, exiting non-zero. With SRT pull, ffmpeg must first probe the
MPEG-TS input; by the time it connects, the destination accepts the handshake
then drops the connection mid-publish, and ffmpeg deadlocks — SRT's large input
buffers keep the input thread fed, so the broken-pipe error on the output write
may not propagate promptly. The process can stay alive while buffering input and
consuming RAM even though the external output is no longer uploading.

**How it is handled:** the output service tracks ffmpeg's `-progress pipe:1`
fields (`total_size`, `out_time_ms`, and `bitrate`) plus the stderr tail. It also
takes a single local TCP socket snapshot (`ss -H -tanp`) every watchdog interval
and maps RTMP/RTMPS destination sockets back to each ffmpeg pid. After a warmup
period, an output is marked yellow if its destination socket is missing or in a
closing state such as `CLOSE-WAIT`; if that persists past the socket grace
window, the watchdog records a History entry, kills that ffmpeg process, and lets
the normal retry loop start a fresh output. The same retry path is used when the
input is live but ffmpeg output bytes/time stop advancing for a sustained window.
The dashboard shows the warning/restart reason and timestamp; the error details
include the pid, stall duration, last ffmpeg progress values, and stderr tail.

**Limitation:** the watchdog monitors aggregate ffmpeg output progress and
pid-level TCP socket state for the process. Local RTMP/RTMPS outputs are excluded
from the TCP socket check because ffmpeg's local input pull and local output push
both connect to local SRS and are ambiguous in `ss`; those restreams are still
covered by the output-progress watchdog.

## FFmpeg memory leaks on corrupt input

On a glitchy SRT input (real packet loss/corruption upstream, not a passphrase or
config issue — see the incident write-up below), FFmpeg's AAC decoder can
misparse a corrupted frame as a bogus multichannel layout (logged as `[SWR]
Full-on remixing from 22.2 has not yet been implemented!`). Reinitializing the
resampler for that bogus layout leaks memory instead of failing cleanly, and RSS
can grow unbounded — observed reaching 1.5-1.6GB before the kernel OOM-killer
stepped in.

That kernel-level kill was the actual danger, not the leak itself: FFmpeg output
processes share a cgroup with the `bunryu` control-plane service, and by default
systemd treats an OOM kill inside a cgroup as the whole service failing and
restarts it. SRS and Goryu then restarted with it, forcing every stream on the box to
reconnect simultaneously, which could reintroduce the same corrupt-resync conditions on
another output and repeat the cycle. Full timeline and log evidence from the 2026-07-10
incident: [`fail-reports/2026-07-10-pipeline1-output-oom-cascade.md`](../../fail-reports/2026-07-10-pipeline1-output-oom-cascade.md).
Now `OOMPolicy=continue` on `bunryu.service` leaves such a kill to the app, which retries that one
FFmpeg, and [SRS and Goryu keep running](../4-reference/3-design-decisions.md#srs-and-goryu-keep-running-when-the-app-restarts)
even if the app itself restarts.

**How it is handled:** two layers. `buildFfmpegArgs` passes `-fflags
+discardcorrupt -err_detect crccheck+bitstream` so packets already flagged
broken by the demuxer are dropped before reaching the decoder, reducing (but not
eliminating) the chance of the misparse happening at all. As a hard backstop,
the output memory watchdog (see the watchdogs table above) kills and restarts an
output once its RSS crosses `memory_limit_mb` (default 200 MB for `copy`
outputs, about 2-3x a healthy output's normal 65-90 MB baseline, with higher
per-encoding limits for transcoding profiles; far below the 1.5 GB+ range where
the kernel OOM-killer struck) — well before the kernel ever needs to get
involved, so the cascading restart doesn't happen.
