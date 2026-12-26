---
name: run-bunryu
description: Run, start, drive and screenshot the Bunryu dashboard in an isolated local test stack (own SRS + control plane + fresh DB + fake output ffmpeg), without touching a developer's own `npm run dev`. Use to test output/health/dashboard behavior, simulate FFmpeg timestamp-discontinuity floods, and take dashboard screenshots.
---

# Run Bunryu (isolated test stack)

Paths are relative to the repo root. `scripts/test-stack.sh` (a tool-agnostic
repo script; this skill is just its man page) starts a **separate** stack on
its own ports (app 18080, hooks 18082, SRS RTMP 31935 / API 31985, Goryu SRT 31080 / readers 31008 / status 31088, Chrome 9333)
with a **fresh database** in `$WORK` (default `${TMPDIR:-/tmp}/bunryu-ui`),
so it never collides with a developer's own instance on 8080/1985.
`PORT_OFFSET` runs [several stacks at once](#two-stacks-at-once). The
control plane is the real code, and the test publisher, HLS preview and ffprobe
use the real pinned `objs/` binaries; only the _output_ ffmpeg is a shim that
reports healthy progress and can emit an FFmpeg timestamp-discontinuity flood
on demand. [Shared encodes](../../docs/2-usage/2-outputs.md#shared-encodes) are
real: the shared encode's FFmpeg (it publishes to the `internal` app) runs the
real `objs/ffmpeg`, and an output that reads one runs the real FFmpeg too, writing
to `/dev/null`, so reader counts, fan-out through SRS and restarts are genuine. The dashboard is driven with headless Chrome over CDP
(`scripts/test-stack-cdp.ts` on the CDP client `scripts/cdp.ts`) because `chromium-cli`/playwright are not installed here.

## Prerequisites

Repo-local binaries `objs/ffmpeg`, `objs/ffprobe`, `objs/srs` (the repo's normal
dev setup; `objs/ffmpeg` is the same pinned build prod installs, currently
`n7.1.4-7-gadcf20da26` — check with `objs/ffmpeg -version | head -1`, not the
system ffmpeg), `node` 26+, `google-chrome`, `lsof`, `python3`, `curl`, and
`npm install` done. The harness refuses to start with <1.5 GB of available
memory (`FORCE=1` overrides) — see Gotchas.

## Run (agent path)

```bash
export WORK=/tmp/bunryu-ui          # optional; any writable dir
H=scripts/test-stack.sh

$H start          # builds the dashboard, starts SRS+app, logs in, creates pipeline
                  # "Test_Live" with 4 outputs, publishes a test stream, starts
                  # outputs, prints health (~20 s). Safe to pipe through tail.
$H status         # per-output status/warning, shared encodes (status, ready, readers)
                  # and pipeline alerts from /api/health
K=$(cat $WORK/key)                 # the pipeline's stream key
$H unpublish $K                    # stop the test encoder
$H publish $K rtmp testsrc2        # publish again, another lavfi pattern
$H flood on       # fake ffmpeg starts emitting ~80 discontinuity lines/s/output
$H flood off
$H shot $WORK/shot.png "history.replaceState({},'','/?p=1')" 1500
MOVE=46,194 $H shot $WORK/hover.png "history.replaceState({},'','/?p=1')" 1500
VIEWPORT=390x844 $H shot $WORK/phone.png "window.selectPipeline('1')" 2500   # phone-sized screen
CLIP='#outputs-toolbar' $H shot $WORK/bar.png "window.selectPipeline('1')" 2500 # one element only
$H eval "document.querySelector('#outputs-toolbar').offsetHeight"           # prints, no PNG
$H serve goryu    # start one server (app, srs, goryu) again after you killed it
$H stop           # kills app, SRS, Chrome, every publisher; prints "all test ports closed"
```

`BACKUP=1 $H start` turns [backup input](../../docs/2-usage/1-publishing.md#backup-input) on for "Test_Live"
and publishes to `$K` and `back_$K` (testsrc2, so the two look different); the outputs read the
Switcher stream once it is published, so `start` waits longer.
`$H unpublish $K` takes the on-air input away. `publish`/`unpublish` track each encoder
by pid in `$WORK/pub-<key>.pid` and log to `pub-<key>.log` (`pub.pid` and `pub.log` for `$K`);
never `pkill -f` a publisher (see Gotchas).

`shot <png> [js] [waitMs]` rebuilds the dashboard (`npm run build:frontend`, about 1 s), logs in
(the stack seeds the fresh DB with the password `admin`), loads the dashboard afresh, optionally
evals `js` and prints its result, and writes the PNG, so it always shows the current source. `eval
<js> [waitMs]` does the same without the PNG. `CLIP=<css selector>` shoots one element; `MOVE=x,y` hovers first
(46,194 is the pipeline status icon in the sidebar, whose tooltip lists every
issue). `VIEWPORT=WxH` resizes the screen (default 1500x1000; widths under 1024
emulate a phone, where the columns stack). `SCALE=2` doubles the pixel density for
README images. **Look at the PNG.** Open `/?p=1` for the pipeline detail view with the
output cards.

Checking a UI change: a screenshot costs far more context than a number, so measure sizes, wraps
and computed styles with `eval`, and shoot only what a number can't show, clipped to the changed
element. For a layout change, shoot or measure that element **before** editing, at the widths you
will check after (1280 and 390 cover the desktop and phone breakpoints), and compare its height
after: a change that makes it taller is a regression unless asked for.

Typical timestamp-fault check: `start`, `flood on`, wait ~12 s, `status` shows
each output's warning ("FFmpeg reported: … timestamp discontinuity") and no pipeline
alert, by design ([Reliability](../../docs/3-operations/4-reliability.md#input-timestamp-fault-detection));
`flood off`, wait ~35 s, `status` is clean again. Events are in
`$WORK/diagnostics/*.jsonl`.

### Two stacks at once

Give each stack its own `PORT_OFFSET`, a multiple of 1000 up to 12000, on **every** command:

```bash
export PORT_OFFSET=2000             # app 20080, RTMP 33935, ...; WORK defaults to /tmp/bunryu-ui-2000
$H start && node scripts/test-faults.mjs srt && $H stop
```

It moves every port of the stack, of the scenario scripts' destinations and of the headless Chrome,
and names another default `WORK`; if you set `WORK` yourself, give each stack its own (`start` refuses
one that a running stack uses). `scripts/stack-env.ts` is the one place with the ports, and
`node scripts/stack-env.ts` prints them. `stop` ends only processes that run in its own `WORK`. The
port numbers in this page are those of offset 0.

### Backup input switching (`scripts/test-switch.mjs`)

`scripts/test-switch.mjs` creates its own pipeline with backup on, two real encoders on its `<key>`
and `back_<key>` names, three copy outputs plus two sharing a 720p encode with real FFmpeg, and
the real Switcher (the shim runs the real `objs/ffmpeg` for the Switcher's command line only):

```bash
$H start
node scripts/test-switch.mjs switch --switches 8   # outputs keep their FFmpeg across switches both ways
node scripts/test-switch.mjs mismatch             # another resolution: advice, 409, confirmRestart, one restart
node scripts/test-switch.mjs ignored              # encoders on the protocol that is not the input's type: shown, nothing restarts
node scripts/test-switch.mjs srt                  # an SRT backup next to an RTMP main, and back
node scripts/test-switch.mjs srtswap --switches 20 # both inputs SRT (its own pipeline): outputs keep their FFmpeg
node scripts/test-switch.mjs both                 # SRT and another resolution at once: one restart each
node scripts/test-switch.mjs drop                 # the on-air encoder stops and returns: Switcher idles, no failure; the standby too: its alert, no restart
node scripts/test-switch.mjs crash                # the Switcher's FFmpeg is killed while the input is live: only it restarts
node scripts/test-switch.mjs toggle               # backup off and on: refused while outputs run, main encoder stays connected
node scripts/test-switch.mjs auto                 # automatic switch across a format, a protocol and a combined difference: one restart each
node scripts/test-switch.mjs all                  # every scenario but auto (about 15 minutes)
$H stop
```

It exits 1 on any failed check and prints, per switch, how long SRS lacked the Switcher stream.

### Fault scenarios (`scripts/test-faults.mjs`)

The default outputs are a shim and never touch the network, so a destination cannot
fail. `scripts/test-faults.mjs` runs real FFmpeg copy outputs to real local
destinations to exercise the stall watchdog, isolation and bounded resources:

```bash
FAST_WATCHDOG=1 $H start            # 20 s warm-up / 15 s stall instead of 90 s / 45 s
node scripts/test-faults.mjs freeze     # 50 healthy outputs + one whose destination is kill -STOP'd
node scripts/test-faults.mjs blackhole  # ... + one that accepts the TCP connection and never reads
node scripts/test-faults.mjs refused    # 10 healthy + two outputs whose destination refuses connections
node scripts/test-faults.mjs churn      # 10 healthy while 45 outputs are added, started, stopped, deleted
node scripts/test-faults.mjs publisher-drop  # 10 healthy while the publisher disappears for 3 s and 25 s
node scripts/test-faults.mjs srs-crash  # 10 healthy while SRS is SIGKILLed and restarted after 2 s and after 40 s
node scripts/test-faults.mjs goryu-crash # Goryu SIGKILLed for 2 s and 40 s, with a plain and a bonded SRT input
node scripts/test-faults.mjs protocol-move     # Goryu stays dead and the encoder of an SRT input moves to RTMP: ignored
node scripts/test-faults.mjs passphrase-reset  # the SRT passphrase is reset and Goryu restarted
node scripts/test-faults.mjs full-restart      # app, SRS and Goryu all stop; the app is back before the servers
node scripts/test-faults.mjs srt         # 10 healthy + three SRT outputs: silent, frozen and non-reading destinations
node scripts/test-faults.mjs soak --minutes 60   # freeze and blackhole, thawing and freezing every 2.5 min
$H stop
$H start                            # production windows, for the next one
node scripts/test-faults.mjs contention [--burn-seconds 90]   # 50 healthy while CPU burners saturate the host
$H stop
```

Each prints PASS/FAIL per check, or SKIP for one it could not run, and exits 1 on any failure
(`contention` takes about 3 minutes, `soak` N+3, the others 2 to 5). The nightly workflow (`.github/workflows/nightly.yml`) runs every scenario but `soak`
on a GitHub runner (`contention` last, on a stack restarted without `FAST_WATCHDOG`) and
uploads the stack logs when one fails; `.github/workflows/soak.yml` runs `soak` weekly (and
on demand with a chosen length) and always uploads `soak.csv`. The 50-output scenarios replace the stack's four default outputs with 50
`h01…h50` plus the faulty ones (about 1 GB for the 52 FFmpeg processes); the others use 10.
They start extra SRS instances as the destinations and remove them when they end.

- `blackhole` checks that the output's own `-rw_timeout` ends each attempt with
  "Connection timed out" and that the retry back-off paces them; the stall watchdog is
  the backstop and is not reached for RTMP.
- `refused` checks the 1, 2, 4, 8, 16 s retry back-off from the diagnostics, that an
  operator stop after a streak writes "Stopped after N failed attempts", that the
  output recovers by itself when the destination returns and that one stopped by hand
  stays stopped.
- `publisher-drop` expects a 3 s blip to restart nothing. After 25 s the destination
  SRS has dropped each idle publish connection (about 5 s without data), so every
  output reconnects once when the input returns; the scenario only asserts that this
  is bounded and automatic.
- `srs-crash` kills SRS with SIGKILL and plays systemd's `Restart=always` itself (the
  stack has no supervisor), restarting it after 2 s and after 40 s together with the
  publisher, as an encoder would reconnect. It asserts that the control plane keeps
  answering `/api/health`, that the long outage is logged as `srs-transition` down and
  up, that every output carries data again by itself, that FFmpeg starts stay under 3
  per output (measured: about 2 per output after 2 s, 1 after 40 s, because an output
  that loses SRS waits for the input to be ready) and that the process count, memory
  and file handles return to normal.
- `goryu-crash`, `protocol-move`, `passphrase-reset` and `full-restart` add two pipelines, one with a plain
  SRT input and one with a bonded one (two legs), each with a copy output and two that share a 720p
  encode, next to the 10 outputs of the RTMP input, and delete them at the end. "Carries data" there
  means that the same FFmpeg moved its media on between two health polls, and "one FFmpeg per output"
  compares the process table with the pids in `/api/health`.
- The bonded input needs `objs/bonded-caller`, which `scripts/build-bonded-caller.sh` builds once from
  Goryu's own test tool with the `goryu-dev` Docker image that `npm run dev-install` leaves behind.
  Without Docker or that image its part is printed as SKIP and counted in the last line; the plain
  SRT input is still tested.
- `goryu-crash` expects the RTMP input's outputs to keep their FFmpeg, and at most 3 starts per output
  of the SRT inputs (measured: 1 per output, data again about 30 s after Goryu returns).
- `protocol-move` expects the RTMP encoder to be accepted and ignored
  ([ADR 0015](../../docs/adr/0015-the-input-type-decides-which-stream-is-read.md)): no FFmpeg starts for it,
  and the input is live again once Goryu and an SRT encoder are back.
- `passphrase-reset` leaves the stack with the new passphrase; `test-stack.sh publish` and
  `test-switch.mjs` read it from `$WORK/goryu.json`.
- `full-restart` also saves an output into its own pipeline's input, which the API accepts and
  the destination policy stops at the next app start.
- `srt` runs three SRT outputs (the shim redirects `srt://192.0.2.<N>:<port>?...` like it
  does RTMP ones): a destination that never answers and a frozen SRS listener must end by
  themselves through libsrt's own timeouts (about 4 s and 6 s), and a receiver that stays
  connected but stops reading must go unnoticed and unrestarted.
- `contention` runs one busy loop per CPU and is only meaningful with the production
  windows (no `FAST_WATCHDOG`); it prints the load average. It makes the machine busy
  for the whole burn, so don't run it on a host someone is working on.
- `soak` writes `$WORK/soak.csv` (app, SRS and FFmpeg memory, FFmpeg count, app file
  handles every 30 s) and, for runs of 20+ minutes, fails if memory grows by 50 MB/h or
  more after a 10 minute warm-up.

How it works: an output to `rtmp://192.0.2.<N>/<name>` is pushed for real to
`rtmp://127.0.0.1:<port>/dest/<name>` when `$WORK/dest-<N>.port` exists (the shim reads it).
The socket watchdog stays off (it matches the configured destination port, which these
loopback destinations do not have), so these scenarios test the progress watchdog and
the output timeouts, not the socket watchdog.

### Dashboard at the supported ceiling (50 inputs, 500 outputs)

Measured in October 2026 for [Sizing](../../docs/1-getting-started/4-sizing.md#the-dashboard-at-the-supported-ceiling):

1. `$H start`, then with [control-bunryu](../control-bunryu/SKILL.md) create 49 more
   pipelines and add outputs with the bulk route until each has 10 (500 is the cap; it
   takes under a second). Optionally group them with `POST /api/settings/pipeline-groups`
   and `groupId` on each pipeline.
2. Publish a real stream to each pipeline: stream-copy one short clip in a loop with
   `objs/ffmpeg -re -stream_loop -1 -i clip.mp4 -c copy -f flv rtmp://127.0.0.1:31935/live/<key>`
   (about 25 MB each), then `start-all` on every pipeline.
3. Check `/api/health` (all `running`), then use `$H shot` and `scripts/test-stack-cdp.ts`
   for screenshots and page metrics. Taking two publishers down shows how problems
   surface.

The shim's progress loop uses only bash builtins (a fork per output per second saturated
an 8-core host at 500 outputs); the outputs send nothing, so FFmpeg's own CPU and RAM are
not in the result, only the control plane's and the dashboard's.

Run the repo's own tests separately with `npm test` (not part of this harness).

## Gotchas

- **Never use `pkill -f` with a broad pattern** in agent commands — it matched
  its own command line and killed the shell. `stop` kills by listening port and
  its `WORK`, and by pid file.
- **Detached launches must redirect stdin/stdout/stderr** (`bg()` in
  `scripts/test-stack.sh`). The first version used `( cd … && cmd & )`, which left a
  subshell holding the caller's pipe open, so `scripts/test-stack.sh start | tail`
  never returned even though the stack was up.
- **Hooks and ports come from `$WORK/srs.conf`**: the app reads SRS's API and RTMP
  ports from `srs_config_path` and SRS calls `on_publish`/`on_play` at
  the app's loopback-only hook port (`127.0.0.1:8082`) — the harness rewrites those to the isolated ports. Edit the
  `sed` lines in `scripts/test-stack.sh` if `srs.conf` changes its listen lines.
- **`WORK` must be outside the repo**: `start` overwrites `bunryu.json` and
  `srs.conf` and deletes `db.sqlite*` in it, so the script refuses a `WORK` at or
  under the repo (it would wipe a developer's real config and database).
- `PORT` and `DATABASE_PATH` env vars override `bunryu.json`, which is what
  makes the isolated instance possible.
- **Socket watchdog**: outputs target `rtmp://192.0.2.10` (TEST-NET-1; the
  API rejects loopback destinations other than this server's own ports), which
  the shim never connects to, so `socket_warmup_ms`/`socket_grace_ms` are set to
  1 h or the watchdog would restart the shim outputs.
- The shim treats an ffmpeg call whose **last argument is an
  rtmp/rtmps/srt URL** as an output; everything else (HLS preview) runs the
  real `objs/ffmpeg`. Exceptions that run the real ffmpeg: a call whose last
  argument is `rtmp://127.0.0.1:$RTMP_PORT/internal/…` (a shared encode), and a call
  that reads such a stream as its input (a shared output; its destination is
  replaced by `/dev/null`). `touch $WORK/real-outputs` makes **every** output do
  that (for CPU comparisons); `start` and `stop` remove the file. Kill a shared
  encode by pid (find it with `ps -eo pid,args`, not `pkill -f`).
- Shared encodes need **two** outputs with the same recipe, each with a video
  encoding other than `copy` or an audio track number, e.g.
  `{"videoEncoding":"720p","audioEncoding":"0"}`; a lone one runs direct, and the
  default four outputs are plain copy and stay direct.
- `public/js` is gitignored build output; `start` runs `npx tsc -p tsconfig.json`
  so the served frontend matches `public/ts`.
- **Resource use**: on a 15 GB dev laptop with full swap, the stack plus a
  sustained flood pushed the machine into thrashing (load average >80, the
  publisher died). Check `free -m` first, keep floods to a few minutes, and
  `stop` when done.
- The stack's inputs are of type RTMP, so `publish <key> srt` is an ignored publisher (a way to see
  that warning). To exercise the SRT _pull_ path, stop the outputs, set the type
  (`curl -b $WORK/cj -H 'content-type: application/json' -d '{"name":"Test_Live","mainType":"srt"}' $B/api/pipelines/1`,
  `B=http://127.0.0.1:18080`) and `publish <key> srt`;
  that uses the pinned `objs/ffmpeg` (7.1; the system ffmpeg 8 can stall on SRT pulls).

## Troubleshooting

- `port N already in use - run 'stop' first` → a previous run is still up:
  `$H stop`. `… by something else` → another stack or program has it: use another `PORT_OFFSET`.
- `only NNNMB available` → free memory, or `FORCE=1 $H start`.
- `$H shot` prints a login page / blank frame → the app isn't up (`$H status`
  fails); check `$WORK/app.log`.
- `status` shows `input {'connected': False…}` → the publisher died (look at
  `$WORK/pub.log`, or `$WORK/pub-<key>.log`); `$H publish <key>` or `$H stop && $H start`.
