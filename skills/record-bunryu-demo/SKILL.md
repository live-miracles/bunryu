---
name: record-bunryu-demo
description: Record the README's GIFs (walkthrough, encoder outage, 50 inputs and 500 outputs) and its dashboard stills again, from the test stack. Use after a UI change that makes them look old. For other dashboard screenshots or fault scenarios use run-bunryu.
---

# Record the README's GIFs and stills

`record.mjs` drives the real dashboard in headless Chrome through a scenario of `scenarios.mjs`,
and turns Chrome's screencast into a GIF. It runs on the [test stack](../run-bunryu/SKILL.md), with
its needs plus `ffmpeg` on the PATH. `demo-stack.mjs` starts a local SRS as the receiver: the real
FFmpeg outputs all go there, whatever host the dashboard shows, so nothing reaches a platform.

| Scenario      | README file                                  | Shows                                                                                     | Takes |
| ------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------- | ----- |
| `walkthrough` | `how-it-works.gif`                           | A group, a pipeline in it, publish, preview, three outputs, start, fold a group, Overview | 2 min |
| `outage`      | `outage-recovery.gif`                        | Three groups; Main Stage's encoder drops and returns                                      | 3 min |
| `ceiling`     | `dashboard-problems.gif`                     | 50 inputs and 500 outputs in five groups; two inputs drop. **Outputs are simulated**      | 2 min |
| `stills`      | `overview.jpg`, `pipeline-view.jpg` (no GIF) | The event of `outage`, after 6 minutes for the charts (`DEMO_CHART_MINUTES`)              | 8 min |

## The film

Only Blender's open films. The README uses the Sintel trailer (© Blender Foundation, CC BY 3.0,
credited in its caption; 7.6 MB). Work in the scratchpad:

```sh
curl -fLO https://download.blender.org/durian/trailer/sintel_trailer-720p.mp4
cbr() { # bitrate, then the input options
  rate=$1; shift
  ffmpeg "$@" -c:v libx264 -preset medium -b:v $rate -minrate $rate -maxrate $rate -bufsize $rate \
    -x264-params "nal-hrd=cbr:force-cfr=1" -g 60 -keyint_min 60 -sc_threshold 0 -pix_fmt yuv420p \
    -c:a aac -b:a 128k -ar 48000 -ac 2 "$out"
}
out=feed.mp4 cbr 2500k -ss 25 -t 15 -i sintel_trailer-720p.mp4 \
  -vf "crop=1280:544:0:88,scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,fps=30"
out=small.mp4 cbr 600k -i feed.mp4 -vf scale=640:360
```

The middle of the trailer, because it opens on a black title card and ends on a logo. Constant
bitrate, because with a variable one the outputs' bitrates are off the input's and get flagged.

## Run

```sh
export PORT_OFFSET=3000 DEMO_FEED=$PWD/feed.mp4 DEMO_SMALL_FEED=$PWD/small.mp4   # in the scratchpad
scripts/test-stack.sh start
node skills/record-bunryu-demo/record.mjs walkthrough <scratch>/walkthrough
scripts/test-stack.sh stop
```

Each run empties the stack first, so one stack does them all in turn. Record a GIF with nothing else
running on the machine: its CPU is in the top bar (`ceiling` also needs about 3 GB of memory).

Look at `<out>/<scenario>-sheet.png` (12 frames of the GIF) and the stills, and at single frames in
`<out>/frames/` where something is unclear. Good means: every step's result is visible, nothing is
flagged that the caption does not explain, no banner, error toast or black preview, and the GIF is
under 5 MB. A failed run leaves `<out>/error.png`. Then copy the
files to `.github/assets/` under the names above, and check that the README's captions and alt texts
still say what they show.

While it films, and before each still, `record.mjs` reads the server's verdicts: a warning or error
that the scenario's `flagged` does not expect ends the run and says which. Add to `flagged` only what
the caption explains.

## What is on screen

Everything on screen is published: made-up names and keys (`demo-1234-abcd-5678`) and `.test` hosts
only. The public host is set, or the dashboard shows a yellow banner. Not shown: Server Logs (raw
SRS lines with stream keys) and Status (it lists the problems of the stack's own start).

## Gotchas

- Waits are cut with `d.skip()`: the film stops and goes on with a jump cut.
- A new RTMP input has no bitrate for its first 30 to 35 s, until SRS has measured one. The scenarios
  wait for it off camera.
- An output that failed stays red for a minute after its restart, until the restart counts as
  recovered. The outage scenario cuts to after that minute, and its caption says so.
- Headless Chrome does not draw the open list of a `<select>`: only the choice shows.
