---
name: run-bunryu
description: Run, drive and screenshot the Bunryu dashboard on an isolated local test stack, and run its fault and backup-switching scenarios, without touching `npm run dev`. Use to test output, health or dashboard behaviour, or to take dashboard screenshots.
---

# Run Bunryu (isolated test stack)

`scripts/test-stack.sh` starts its own SRS, Goryu, control plane and fresh database on ports of its
own (app 18080; `node scripts/stack-env.ts` prints them all), with its files in `$WORK` (default
`/tmp/bunryu-ui`, never inside the repo). Everything is the real code and the pinned `objs/`
binaries, except the **output FFmpeg: a shim** that sends nothing and reports healthy progress.
Shared encodes, the Switcher and outputs reading a shared encode run the real FFmpeg.

Needs `npm install`, `npm run dev-install`, `google-chrome`, `lsof` and 1.5 GB of free memory.

## Commands

```bash
H=scripts/test-stack.sh
$H start          # builds, logs in, creates pipeline 1 "Test_Live" with 4 running outputs and a
                  # test publisher (~20 s); BACKUP=1 turns backup input on and publishes to both
$H status         # outputs, shared encodes and alerts from /api/health
K=$(cat ${WORK:-/tmp/bunryu-ui}/key)   # the stream key; the dashboard password is `admin`
$H unpublish $K; $H publish $K rtmp testsrc2     # stop the encoder; publish another pattern
$H flood on|off   # the shim emits an FFmpeg timestamp-discontinuity flood
$H serve goryu    # start app, srs or goryu again after you killed it
$H stop
```

`PORT_OFFSET=2000` (a multiple of 1000 up to 12000) on **every** command, the scenario scripts
included, runs another stack beside the first, with its own default `WORK`.

## Screenshots and measurements

```bash
$H shot out.png "window.selectPipeline('1')" 2500    # png, js to run first, wait in ms
$H eval "document.querySelector('#outputs-toolbar').offsetHeight"     # prints, no PNG
```

Both rebuild the frontend and load the page afresh, so they show the current source. Set in front:
`CLIP=<selector>` (one element), `VIEWPORT=390x844` (default 1500x1000; under 1024 wide emulates a
phone), `MOVE=x,y` (hover first; 46,194 is the first pipeline's status dot), `SCALE=2` (README images).

For several steps or states in one page (click, resize, wait), write a script in the scratchpad on
[`scripts/cdp.ts`](../../scripts/cdp.ts) and run it with the stack's `PORT_OFFSET`. It starts Chrome
when none is running; `$H stop` ends it. Run `npm run build:frontend` first if the source changed.

```js
import {
  connectPage,
  login,
  screenshot,
  sleep,
} from "<checkout>/scripts/cdp.ts";
import { PORTS } from "<checkout>/scripts/stack-env.ts";
const page = await connectPage();
await login(page, `http://127.0.0.1:${PORTS.APP_PORT}`);
await page.send("Page.navigate", {
  url: `http://127.0.0.1:${PORTS.APP_PORT}/?p=1`,
});
await sleep(2000);
for (const width of [1500, 935, 390]) {
  await page.send("Emulation.setDeviceMetricsOverride", {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: width < 1024,
  });
  await sleep(500);
  console.log(width, await page.evalJs("document.documentElement.scrollWidth"));
}
await screenshot(page, "phone.png");
page.close();
```

For a UI change prefer `eval` for sizes, wraps and computed styles: a screenshot costs far more
context. Shoot only what a number can't show, clipped to the element, and look at the PNG. For a
layout change measure the element **before** editing too, at 1280 and 390 wide: one that gets taller
is a regression unless asked for.

## Scenarios

Each script's header comment lists its scenarios and what they expect. They print PASS, FAIL or SKIP per
check and exit 1 on a failure.

- **Faults** (`scripts/test-faults.mjs <scenario>`) push real copy outputs to local destinations that
  freeze, refuse or never read, and crash the app, SRS, Goryu or the whole stack. Start the stack with
  `FAST_WATCHDOG=1`, except for `contention`, which needs the production windows and saturates every
  CPU for minutes: not on a machine someone is working on. The 50-output scenarios need about 1 GB,
  and each takes 2 to 5 minutes (`soak --minutes N` takes N+3). The socket watchdog is not covered:
  it is switched off on this stack, since the shim never connects.
- The bonded SRT input needs `objs/bonded-caller` (`scripts/build-bonded-caller.sh`, once, with
  Docker); without it that part is a SKIP.
- `passphrase-reset` leaves the stack with a new SRT passphrase, in `$WORK/goryu.json`.
- **Backup switching** (`scripts/test-switch.mjs <scenario>`) creates its own pipeline. `all` takes
  about 20 minutes and leaves out `auto`. `video` writes its clips into `$WORK/media`, the stack's
  media folder, in the test encoders' format (yuv420p H.264, 48 kHz stereo AAC, 640x360, 25 fps):
  a clip for the video input must match the main input in codec, profile, size, frame rate and
  audio, or switching to it restarts the outputs. `test-stack.sh publish` sends another format
  (yuv444p, 44.1 kHz mono).

Timestamp faults by hand: `flood on`, about 12 s later each output has a warning and the pipeline has
no alert, by design; about 35 s after `flood off` it is clean. Events are in `$WORK/diagnostics/`.

**At the supported ceiling** (50 inputs, 500 outputs): create the pipelines and outputs through the
API ([control-bunryu](../control-bunryu/SKILL.md), bulk route), publish one short clip to each with
`objs/ffmpeg -re -stream_loop -1 -i clip.mp4 -c copy -f flv rtmp://127.0.0.1:31935/live/<key>`, then
`start-all`. With the shim this measures the control plane and dashboard, not FFmpeg.

## Gotchas

- Kill by pid, never `pkill -f`: the pattern matches your own shell's command line. Publishers have
  `$WORK/pub.pid` or `pub-<key>.pid`; find a shared encode with `ps -eo pid,args`.
- A flood for more than a few minutes can push a laptop into swapping. `stop` when done.
- Outputs go to `rtmp://192.0.2.10` a documentation address that nothing answers. With
  `$WORK/dest-<N>.port` present, the shim really pushes `rtmp://192.0.2.<N>/<name>` to that local
  port. `touch $WORK/real-outputs` makes every output run the real FFmpeg into `/dev/null` (CPU
  comparisons). `$WORK/receiver.port` sends every RTMP output, whatever its host, to that local port
  for real (`record-bunryu-demo` skill).
- A shared encode needs two outputs with the same recipe, for example
  `{"videoEncoding":"720p","audioEncoding":"0"}`.
- Pipeline 1's input type is RTMP, so `publish $K srt` shows an ignored publisher. To exercise SRT
  reading, stop the outputs and set `mainType` to `srt` first
  (`curl -b $WORK/cj -H 'content-type: application/json' -d '{"name":"Test_Live","mainType":"srt"}' http://127.0.0.1:18080/api/pipelines/1`).
- Use `objs/ffmpeg`, not the system one: FFmpeg 8 can stall on SRT pulls.
- When something is off, read `$WORK/app.log`, `srs.out`, `goryu.log` and `pub.log`.
