# Recording

A pipeline can record what its outputs read, into files in the server's media folder. The
**Record** button in the pipeline's header starts it, and the same button, then **Stop**,
stops it, each after you confirm. Like a started output it stays on, across a restart
of the server too, until you stop it. In the API it is the pipeline's `record`
(`true` or `false`), set with `POST /api/pipelines/:id`. It can be turned on or off while outputs
run, and it never touches them: a failing recording is the recording's own error.

## What is recorded

- The stream the outputs read: the input, or with [backup on](1-publishing.md#backup-input)
  whichever input is on air, switches included.
- Video and every audio track as they arrive, without re-encoding, so it costs almost no CPU.
- MPEG-TS, which stays playable up to its last moment even if the server loses power
  ([why not MP4 or MKV](../4-reference/3-design-decisions.md#recording-copies-what-the-outputs-read-into-mpeg-ts-files)).

By default a recording is not split by length. To split it, set **Split every
(minutes)** in **Recording settings**, the gear beside the Record button, up to 1440 (in the API,
`recordSplitMinutes`; 0 for no split). Changing it while recording starts a new file, and the
button then reads **Save & restart**; the outputs keep running. A file
can be downloaded, renamed or deleted only once it is finished, so split a long recording to
get at it, or free its space, while it runs.

A new file also starts every time the recording starts again: the encoder
reconnects, the input format changes, or the server restarts. A switch keeps the file when
both inputs have the same format and protocol; a switch that restarts the outputs starts a
new file too, so each file has one format and can be played as a video input. Recording
waits while the input is not publishing. Files are named `<pipeline name>_<YYYY-MM-DD_HH-MM-SS>.ts`, the time
being the server's local time when the file starts. A `/` in the name becomes `_`, and so
does a leading dot. A recording that starts again within the second its last file started
never reuses that name: its files end in `-2` (`-3`...) instead, so no file is overwritten.
Renaming a pipeline changes the names of later files only.

The files are in `media/` beside the database (`/var/lib/bunryu/media` on a
[native install](../1-getting-started/3-install.md)).

## Get an MP4

For an editor or player that does not open `.ts`, [download](3-media.md#actions) the finished file
and turn it into an MP4 with [FFmpeg](https://ffmpeg.org/download.html). Nothing is re-encoded, so
it is quick and keeps the quality:

```bash
ffmpeg -i show.ts -map 0:v -map 0:a -c copy show.mp4
```

## What you see

- The pipeline's header shows, joined to that button, a red dot and the running time,
  `REC 01:23:45`, or why it is not recording: waiting for the input, retrying after a failure, or a full disk.
  While there is a current error, a red History button is beside them.
- The gear opens **Recording settings**, which also has the recording's **History** while Record is on.
- The Overview's **Pipeline processes** table has a **Recording** row, with a
  History button while something is wrong. The pipeline's log has a line when a recording starts, stops or fails.

## Disk space

Recordings take about 0.45 GB per hour for every 1 Mbit/s of the input. Nothing is deleted by
itself. When the disk holding the media folder is 95% full, every recording stops and its
pipeline shows an error; recording resumes by itself once the disk is below 90%. The
[host disk alert](../3-operations/4-reliability.md#host-resource-alerts) warns well before
that.

Recording is not part of **Copy configuration**: a pasted pipeline starts with it off and
with no split,
as pasted outputs start stopped.
