# Outputs

An **output** forwards one pipeline to one destination. Each output is a separate
FFmpeg process, so a destination that fails or stalls never affects the others.
Outputs that need the same encode also share one more FFmpeg process, see
[Shared encodes](#shared-encodes).

## Destinations

An output URL can be `rtmp://`, `rtmps://` or `srt://`. The output editor has
presets for common platforms (for example YouTube RTMP), where you only paste
the stream key.

An SRT destination's card shows the same figures as an RTMP one (bitrate, speed), but no
link statistics such as loss, retransmits or round-trip time: FFmpeg does not report them
([why](../4-reference/3-design-decisions.md#output-srt-link-statistics-are-not-shown)).

An output can point to this server's own RTMP/SRT input ports, for example to feed a second
pipeline from an output of the first.

Any address can be saved. The card warns about one that is unlikely to be meant: this server
itself on another port, a link-local address (`169.254.…`), or the `internal` app, which the
[shared encodes](#shared-encodes) use. It judges the address as typed: a name that resolves to
one of these gets no warning.

An output cannot send a pipeline back into itself. A destination on this server's
own ingest (`live/<stream key>`) can be saved, but its card warns when that key is the
pipeline's own input, or when the pipeline it feeds leads back to it through other
restreams (A to B and B to A).

In the **Restream RTMP** and **Restream SRT** presets the Pipeline list offers every other
pipeline. One with a [backup input](1-publishing.md#switching-inputs) is listed twice, as
"Pipeline · Main" and "Pipeline · Backup", and feeds that input. A pasted URL that publishes to
another pipeline's `swch_` [Switcher stream](1-publishing.md#backup-input) is allowed, as it may be
deliberate: the output and that Switcher compete for the name, whichever connects first wins and the
other retries with its back-off. The output's card says so.

The card also says when the destination is a pipeline here whose input has the other
[input type](1-publishing.md#input-type): it accepts the stream but does not read it.

## Watch link

An output can carry an optional **watch link**: the page where viewers watch what it
sends, such as a YouTube watch page. The destination URL holds a stream key and cannot
be opened, so the link is kept next to it. Fill in **Watch Link** in the output editor
(an `http://` or `https://` URL) and the card shows a link icon beside the output's
name that opens it in a new tab. Bunryu only stores and shows the link. It never opens
it or checks that it works, and the link is not sent to Key Vault. It can be changed
while the output runs, and Copy and Paste carry it with the output.

## Video encoding

| Encoding          | What it does                                                                                                          | CPU cost                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `copy`            | Passthrough: the video is forwarded as received                                                                       | About 0.02 vCPU per 8 Mbps output (RTMP input)          |
| `720p`            | Scales to 1280×720, H.264 (`veryfast`, 3 Mbps); meant for down-converting a 1080p input                               | About 2 vCPUs per encode (1080p50 input)                |
| `1080p`           | Scales to 1920×1080, H.264 (`veryfast`, 5 Mbps); meant for down-converting a 4K input                                 | About 6 vCPUs from a 4K50 input (does not keep up on 4) |
| `vertical_rotate` | Turns the whole picture 90° into a 720×1280 frame (from 16:9), for viewers who turn their phone                       | About 1.5 vCPUs per encode (1080p50 input, estimate)    |
| `vertical_blur`   | 720×1280 with the picture upright: its middle (the sides are cut) over a blurred copy of it that fills top and bottom | About 1.5 vCPUs per encode (1080p50 input, estimate)    |

Both vertical encodes are for platforms such as Shorts and Reels, usually from a
1080p input. They send H.264 at up to 3 Mbps with a keyframe about every 2 seconds,
and halve a frame rate above 30 fps (50 becomes 25, 60 becomes 30).

Keep almost all outputs in `copy` mode and only a few distinct encodes on a
transcoding profile. Ten outputs on `720p` with the same audio track are one
[shared encode](#shared-encodes), so they cost one encode, not ten. The costs are
measured on GCP (`copy` on an `n2d`, the encodes on an `n2`) and depend on the content; see
[Sizing a server](../1-getting-started/4-sizing.md) and
[Capacity and limits](../1-getting-started/1-introduction.md#capacity-and-limits).

## Audio

An output copies the input's audio unless **Re-encode audio** is on in the output form.
Copy forwards it unchanged: every track to an SRT destination, the first track to RTMP, which
carries only one. A re-encode is AAC stereo 48 kHz, with three settings:

- **Track:** the audio track to send.
- **Channels:** all of them, or one channel on both sides.
- **Bitrate:** 96, 128, 160 (the default), 192, 256 or 320 kbps. A higher bitrate cannot bring
  back what the input has already lost. Some platforms have a limit, such as 256 kbps.

In the API all of this is one value, `audioEncoding`. Tracks and channels count from 0 there.

| `audioEncoding`              | Result                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `copy`                       | The audio unchanged                                                                                           |
| Track number (`0`, `1`, ...) | That track, re-encoded                                                                                        |
| One channel (`0c1`)          | That channel of the track (here Track 1, Ch 2) on both the left and the right                                 |
| Several tracks (`0,1`)       | Each listed track; SRT destinations only. The form has no choice for it, but keeps the one a saved output has |
| With a bitrate (`0c1b192`)   | The same at 192 kbps; a track list takes one bitrate for all its tracks                                       |

The output's card shows what is re-encoded, such as `T1 160k` or `T1 Ch2 192k`.

The output form offers Track 1 and two channels. When the connected input has more, they are
listed too; open the form again if the input connected while it was open. A track or channel
that a saved output already uses is always listed, so saving keeps it.

### Audio settings that change by themselves

Bunryu moves audio between copy and Track 1 (all channels) where the other one suits the input
and the destination better. "An SRT input" means that one of the pipeline's inputs has the
[input type](1-publishing.md#input-type) SRT.

| Input       | Destination | Change          | When                                                                      |
| ----------- | ----------- | --------------- | ------------------------------------------------------------------------- |
| SRT         | RTMP        | copy to Track 1 | The destination is chosen or pasted, or the pipeline's input type changes |
| RTMP only   | RTMP        | Track 1 to copy | The destination is chosen or pasted, or the pipeline's input type changes |
| SRT or RTMP | SRT         | Track 1 to copy | The form's destination changes from RTMP to SRT                           |

- A chosen track (Track 2 and up) or channel is never changed. Track 1 at another bitrate
  counts as Track 1 and moves too.
- Choosing and pasting mean the output form and a pipeline's **Paste**. A
  [configuration paste](1-publishing.md#copy-a-configuration-to-another-server) keeps the audio
  of the outputs it adds, and a saved output opens with what it saved.
- You can change the setting again afterwards.
- A change of input type saves the pipeline and its RTMP outputs together, says how many outputs
  changed, and writes it to the pipeline's **Log**.

With `copy` to SRT, an audio track that the input declares but sends no data on stops the
output from starting. The card names the track while such an input is connected: fix it on
the encoder, or select a track.

When an SRT input is forwarded to an RTMP destination, re-encode instead of copying:
re-encoding absorbs the timestamp jitter that SRT inputs can carry, and the dashboard warns on
outputs that don't.

### One channel on both sides

**Channels** is for an input with a silent or faulty side: pick the good channel and viewers
hear it on both sides. In a stereo track Ch 1 is the left and Ch 2 the right; a track can carry
more (Ch 1 to Ch 6 for 5.1). It needs a single track.

- **All channels**, the default, keeps the whole track: re-encoding plays mono on both sides and
  mixes 5.1 down to stereo.
- With one channel chosen, the output is still stereo, with the same sound on both sides.
- An input that sends one channel (mono) needs none of this: selecting its track already plays
  it on both sides.
- A channel the input doesn't have is **silent**, and FFmpeg reports no error. The card
  shows a yellow line while such an input is connected.
- Nothing switches channels by itself: if the chosen one goes silent, so does the output.

For an RTMP input forwarded to an RTMP destination, keep `copy` unless you need one channel
or another bitrate: re-encoding Track 1 as it is only costs CPU, with no timing benefit, and
the dashboard warns on outputs that do it.

## Shared encodes

Outputs on the **same pipeline** that need the **same encode** share it: one
FFmpeg pulls the input, encodes once, and the outputs forward the result in copy
mode. Ten RTMP outputs on audio track 1 of an SRT input make one SRT pull and one
AAC encode, not ten. Operators used to loop an SRT pipeline into a second pipeline
to get this; that workaround is no longer needed.

```
pipeline input ──► shared encode "720p · T2" (encodes once)
                      ├──► output A (copy) ──► destination A
                      └──► output B (copy) ──► destination B
               ──► output C (copy video, source audio): pulls the input directly
```

**What is shared.** Outputs share when their _recipe_ is identical (the same
video encoding and the same single audio track, channel and bitrate) **and at least two outputs of
the pipeline are configured with it**, whether they are running or not.

| Output                                                                             | Shared?                                                                     |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Video `copy` and audio `copy` (plain passthrough)                                  | No: pulls the input directly, as before                                     |
| Any video encoding (not `copy`) with one audio track, or with audio `copy` to RTMP | Yes, once a second output of the pipeline has the same recipe               |
| Any video encoding (not `copy`) with audio `copy` to SRT                           | No: it sends every audio track, which the encode's RTMP stream cannot carry |
| Video `copy` with one audio track                                                  | Yes, once a second output of the pipeline has the same recipe               |
| Several audio tracks (`0,1`)                                                       | No: RTMP/FLV carries one audio track, so these keep their own encode        |

A recipe used by a single output is **not** shared: that output encodes on its
own, as it always did, because an encode with one reader would only add a process
(about 28 MB), a few seconds to its start, and an extra hop. Usually all outputs are
configured before the event, so the rule is decided by the saved configuration.

**You don't manage them.** A shared encode is not an output and is not stored: the
server works it out from the saved outputs. It runs while a pipeline has two or more
outputs with the same recipe and one of them is running (it starts within about a
second of that), and stops with the last one (so stopping and restarting an output, or editing one, does not
restart the encode while another output uses it). You cannot create, edit, delete, start or stop one,
and you cannot point an output at the server's internal `internal` RTMP app. They
are not counted among your outputs.

**In the dashboard.** The pipeline's side column has a **Shared encodes** card
with one row per encode (an encode shows, grey, as soon as two outputs are configured with its
recipe, even with all of them stopped), laid out like an output card: a status dot split like the pipeline
list's (the left half is the encode's FFmpeg, the right half the pipeline's input; what is
wrong on either side is listed under the row, and the dot is grey while no output uses the encode), a restart button
(after a confirmation; its outputs reconnect), the encoding as badges (the video
encoding unless it is `copy`, and the audio track as `T1`, `T2`, …, where `T1` is
track 0, with `Ch1`, `Ch2`, … when one channel is sent), its uptime, how many outputs use it and how many are reading it now ("2 outs · 1
read"), its bitrate, CPU and memory (the bitrate only when it is unusual, as on an output
card), the failure count and **History**, followed by the last error. Like an output card, it
shows a figure (bitrate, memory, speed) only when it is off, one badge each, but always its CPU, since an encode is
what costs it. The Overview lists every
encode in a **Pipeline processes** table under Outputs, with all figures as columns. The Status view
draws each encode as a square dot before the pipeline's output dots, with a thin divider between; it is
not counted among the outputs or the problems, since the outputs reading a failed encode show
the failure themselves. While an output's encode is not up, the
output shows a warning ("Waiting for Shared encode …", or "Shared encode failed:
…"), not an error. A warning on a running encode also shows on every output reading it, as "From
Shared encode …: …"; if it calls for a restart, restart the encode, not the output. The pipeline's "N readers" counts only what reads the input
itself, not outputs that read a shared encode.

**When a shared encode fails,** every output that uses it is restarted and waits
for the encode to come back; each of them gets one History record "Shared
encode … failed: …" naming the cause, so its card explains the reconnect. Other
recipes, other pipelines and outputs that read the input directly are not
affected. See [Reliability](../3-operations/4-reliability.md#shared-encodes).

**Editing a running output.** Every field of the editor stays editable while the
output runs. Changing the destination or an encoding makes the button read **Save &
restart**: the server stops the output's FFmpeg, waits for it to exit and starts it
again once with the new settings (its History says "Restarted: settings edited",
not a failure), so the destination sees a short break. A new name or watch link reads
**Save** and never restarts anything. An output that is stopped is only saved; one waiting
for its input or for a retry starts with the new settings when it next starts. There is
no Restart button on an output, only Start and Stop.

- If an output was already running alone and you add a second output with the same
  recipe, the shared encode starts within a second, but the first output keeps encoding on
  its own until it is next started or restarted; the new output reads the shared
  encode. Until then you run two encodes (the shared card shows "0 readers" if the
  second output is not started yet).
- If you delete or change an output so that only one with the recipe is left, a
  shared encode that outputs are still reading is kept until they stop or restart,
  so the output that is still running is not interrupted. When it next starts it
  runs on its own.

**Trade-offs.**

- A shared output starts slower than a direct one when its encode is not running
  yet: the encode starts first and the output connects once it is writing data
  (about 5 s measured). With the encode already running an output starts at once,
  so a further output of the same recipe reuses it.
- The encode is a single point of failure for its outputs: when it restarts, all
  of them reconnect at once.
- Sharing is per pipeline, never across pipelines.

## Running outputs

Start and stop outputs individually or for the whole pipeline. **Start all**
starts them staggered at 200 ms intervals. An output's desired state is saved,
so outputs that were running are started again automatically when the input
comes back or the server restarts.

In the output editor, **Paste** fills the form from one output: a copied one, or a
destination URL, such as a Key Vault copy. What it leaves out keeps what the form has. The
audio setting is then
[made to suit the input and the destination](#audio-settings-that-change-by-themselves). Over HTTP, Paste opens a box
to [paste into](1-publishing.md#pasting-over-http).

**Copy** puts the pipeline's outputs on the clipboard, and **Paste** adds the outputs on the
clipboard to the end of a pipeline's list, in this or another pipeline. The pasted outputs
start stopped and the running ones are not touched, so it works at any time. An output
whose destination URL the pipeline already uses is skipped, and a message says how many
were added and how many skipped. Each pasted output's audio is
[made to suit the input and the destination](#audio-settings-that-change-by-themselves). An
output that would publish back into the pipeline's own
input (or into another pipeline that leads back to it) is added too, with a yellow line on
its card.

### What Paste accepts

You can also write the clipboard by hand. Paste takes:

- destination URLs as plain text, separated by spaces or new lines. A comma or semicolon also
  separates them when another URL follows it;
- one output as JSON, such as `{"url": "srt://host:9000", "name": "Backup site"}`;
- a JSON list of outputs and URL strings.

The output editor takes only one output, so it refuses several.

Only `url` is required. In a pipeline's Paste, a field that is missing, `null` or blank gets
its default:

| Field           | Default                                                                     |
| --------------- | --------------------------------------------------------------------------- |
| `name`          | `Output N`, numbered on from the pipeline's outputs                         |
| `videoEncoding` | `copy`                                                                      |
| `audioEncoding` | `copy`, then [made to suit](#audio-settings-that-change-by-themselves) them |
| `watchUrl`      | none                                                                        |

A wrong value, such as an unknown `videoEncoding` or a word that is not a URL between the
URLs, refuses the whole paste, and the message says which item it is.

With many outputs, use the tabs and the bar above the list. **All**, **Active** and
**Issues** work as on the Overview: Active keeps the outputs set to run (even those waiting
for the input), those with a warning or an error and those stopped after repeated failures,
so the ones you stopped yourself are out of the way; Issues keeps the outputs with a line on
their card: an error, a warning or advice (see below). Each tab shows how many it keeps. The
filter box matches an output's name or destination as you type. Drag a card anywhere to reorder the outputs. Edit and Delete, and History when there is any, show when you hover the card (a touch screen shows them always). The filter is per browser, starts on All
with an empty box for each pipeline you select, and only changes what is listed: **Start all**, **Stop all**
and Copy still act on every output of the pipeline. While it hides outputs the cards can't be
dragged, because the saved order covers all of them.

A card can also carry **advice** about how the output is set up, separate from what is
happening to the stream: the same destination as another output, an [address that is unlikely to be meant](#destinations), a destination that
publishes back into this pipeline's own input (a loop; it cannot work), a destination on another pipeline's Switcher stream (it competes with that pipeline's Switcher for the name; use its Main or Backup input unless that is deliberate), a track selection the
input cannot supply (an RTMP input has one audio track; an SRT input may have fewer than you
chose), an audio channel the selected track does not have (the output is silent), an audio track with no data on an SRT output with copy audio (it cannot start), Track 1 re-encoding the audio (costs CPU), SRT to RTMP with copy audio (can
jitter), and an output that was stopped after repeated failed attempts (the one line such an output shows: after how many attempts, to check the link and stream key, update the output and start it again, then its last error; it has no red error line and no time, which are in its History). Advice that follows from an
[input type](1-publishing.md#input-type) shows before an encoder connects; with a backup input it
covers both inputs, so a switch brings no surprise, and names the input when the two types differ
(the Track 1 hint shows only when neither is SRT). Advice about audio tracks and channels needs
the on-air input connected.
Each is one yellow line on the card. The output's dot on its card and on the **Status** view, and its status
on the **Overview**, get a yellow outline (a stopped output is a grey dot with the outline
instead of the dash), and the lines are listed in the Status dot's hover text and under the row on the Overview. It does not tint the card or change a colour, and it is not in the pipeline
list or a status count, because you may do it on purpose (a backup pipeline with the
same destination as the primary). The **Issues** filters on this list, the Overview and the
Status view still keep it.

### Overview

The dashboard's **Overview** lists every input and every output in two tables. Open it with **Overview** in the navbar (the sidebar's warning and error counts open it at
the tables, on the Issues tab). The browser's Back button returns to the page before. The
**All**, **Active** and **Issues** tabs narrow both. Active keeps an output set to run (even
one waiting for its input), one with a warning or an error, and one stopped after repeated
failures, and an input that is connected, has an active output or has a warning or an error;
advice alone does not make anything active. Issues keeps what has a warning, an error or
advice, plus an offline input whose outputs are affected, with the reason. The search box on each table's heading line filters it as
you type. An input matches on its name, stream key or publish URL; an output on its own
name, its pipeline's name or its destination URL, so a full URL or a stream key finds it. The heading badge
shows how many rows are left ("20 of 500").

The host charts are at the top. Under them, **Needs attention** lists the worst issues, errors first; outputs of a
pipeline that say the same share one line. A row's issues are on a line of their own under it, and
in a narrow window its stream specification too.

The charts show the server's CPU, RAM, downlink and uplink over the last 15 minutes,
1, 6 or 24 hours. The arrows go back and forward, **Live** returns to now, and a click on a
chart zooms in around that time, down to 15 minutes; a stretch in the past stays put while new
samples come in. Point at a chart for the time and value. On a long range one pixel covers many
samples and shows their lowest and highest, so a short spike is still visible. A gap is time
without samples: they are kept in memory for 24 hours, and a restart of the dashboard service
clears them.

Under Outputs, a **Pipeline processes** table (shown only while the server has any) has one row
per process the server runs for a pipeline besides its outputs: one per
[shared encode](#shared-encodes), labelled "Satsang_Hall · Shared encode 720p", and one per
[Switcher](1-publishing.md#backup-input) of a pipeline with backup on, "Satsang_Hall · Switcher
(Backup)" (named for the input on air): status, issues,
uptime, bitrate, CPU and RAM, as an output row. A restart is made from the process's card on the pipeline page. The tabs and the Outputs search box
filter it too (the search matches the pipeline name or the process label). Its CPU and RAM are part of the Outs column of the **Host usage** table
at the end of the page.

The output card shows status and uptime, and a small badge for each figure that is off (and the CPU of a video encode), each
with its own tooltip; a healthy output has none (every figure, per output, is in the
Overview's Outputs table). The badges are:

- **Bitrate** (yellow, as the status dot is), when it is below 60% or above 140% of the
  input's (the output copies the video and the input's rate is known), or below 200 kbps.
  Without an input rate to compare with, only the 200 kbps floor applies. Its tooltip says
  which. A copy output at a few dozen kbps from a multi-Mbps input is sending audio only:
  look at the input's Issues.
- **CPU** (% of a core): always on an output with a video encode, to see what each one costs;
  on an output that copies the video, only from 50% of a core.
- **Memory**, from 70% of the output's limit (yellow; red from 90%).
- **Speed** (media produced per second of wall time, 1.00x is realtime, measured over 30 s
  windows), when below 0.95x in yellow ("0.88x"), or above 1.05x in the normal colour, which
  is usually a backlog draining after a stall. In between it is not shown. The speed is not shown for the first minute after a
  start.

An output that failed shows its failed attempts since it was last started and, while it waits to try again,
when the next attempt is due ("retry in 8 s"). Problems appear on
the card as warnings, each with how long ago it began ("since 3 min ago"), and every crash, watchdog restart and finished warning
episode is kept in the output's **History** with the FFmpeg stderr tail,
together with every stop and every start you make with **Start** (a "started" record).
Both this history and the pipeline's **Log** list the oldest entry first and open scrolled to the newest, like the logs.
A crash that repeats the same way (a different pid or uptime does not count as
different) is one record with a count ("×19"), its first and latest time and the
detail of the first. While the latest record is a crash or watchdog restart the output
is an error: its status dot, card and History button are red, it is listed under
**Issues**, and Key Vault gets it as an error. When the output has then run for a minute
and is writing data, the crash is marked **recovered** (with the time), the output turns
back to its normal color and the retry count starts over; the record stays in the
History. A record that holds a long FFmpeg log shows only its error line (the last
line, as on the card) with **Show full log** to expand it, and its copy button puts the
whole log on the clipboard. After a stop, or with only warnings, the button keeps the normal color. The exception is an
output you stop after 5 failed attempts in a row: its card keeps a yellow "Stopped
after 5 failed attempts" line with the last error, and the History button stays yellow,
until you start the output again. It is a note, not a Problem: the card is not
tinted, and the pipeline's dot and the counts ignore it, since a few outputs are always
broken; the Issues filters and the Active tabs keep it. The Status view and the Overview
show it as a grey dot with a yellow outline.

In the Overview's tables, a row that has a current error, or has failed since it was last
started, has a **History** button after its name: red while it is set to run, yellow once
stopped. Other rows have none; their History is on the pipeline page.

Under a known error or warning (connection refused, a rejected stream key, an
unresolvable host, a failed SRT handshake, an output falling behind realtime) the card
adds an info icon to the line; hover or focus it for a "Hint:" with what to check first.
The input's problems on the pipeline page, and those on the Overview, get the same info icon. An error
it has no advice for is shown as is.
The card's status dot says the same on hover: every error and warning on the card,
without the advice (the dot only gets the yellow outline). A yellow dot always has a line on the card (for example "Output bitrate is
below 200 kb/s."); a healthy output's dot has no hover text.
See [Reliability](../3-operations/4-reliability.md) for what is detected and when
outputs are restarted.

### Status

**Status** in the navbar shows every pipeline on one page, without the
pipeline list. Each pipeline is a card in the sidebar's groups and order, with a large dot
for its input and a small dot for each of its outputs: a green disc is running, a yellow triangle a warning,
a red cross failed, and a hollow ring stopped. The marks are the same on every page. A yellow outline round a dot means the output has
advice (see above), including one stopped after repeated failures, which is then a filled grey
dot. The input dot also shows the SRT link's warning
or error (an unstable or lost leg, interval alerts such as dropped packets or loss), even
while no stream is live yet. Hover a dot for its name and
every error and warning on it, as the pipeline list's hover does. A card with a warning or an error has a coloured border, and a pipeline with
many outputs shows them as a block with its warning and failure counts.

When SRS or the SRT server has refused publishers in the last five minutes, one red **Rejected publishers**
card with their number sits above the pipelines (on both tabs); click it to open the Overview,
where the list is under the pipelines. The top line counts inputs and outputs across every
pipeline. The **All**, **Active** and **Issues** tabs narrow the cards, as on the Overview:
Active keeps the pipelines whose input is connected or that have an active output, a warning or an
error (the same rule as the Overview's Active tab), and Issues keeps the pipelines with a warning,
an error or advice. Dot and card colours and the top line's counts leave advice out. On the right are the
host's CPU, RAM, downlink and uplink for the last 15 minutes, and the latest warnings and
errors, oldest at the top. Click a card to open the pipeline; Ctrl-click opens it in a new
tab, so Status can stay on a second screen. About 500 outputs in the shape of 100, 80 and
50 outputs on the first pipelines and 4 to 5 on the rest fit a 1920×1080 screen; a larger
set scrolls.

### Events

**Logs** in the navbar opens **Server Logs**. Its **Events** table lists what just
happened across every pipeline: inputs going online or offline, probe errors,
each output's crashes, watchdog restarts, warnings, starts and stops, and the Server
events (SRS, Goryu and host alerts). Like the log tails below it, it reads from the oldest
event at the top to the newest at the bottom, opens scrolled to the newest, and scrolls
when there are many. A long message (an FFmpeg error with its output) shows its first
line; **Show full log** opens the rest. The filter narrows the table to one pipeline or to
the server, and a pipeline's name opens that pipeline. It shows the latest 50 events the
server still has (an output keeps its last 10 History records and a pipeline its last 100
lines), loads when you open the page or press Refresh, and does not update itself.

Below the events are the log tails of the dashboard, SRS and Goryu, and **Refused RTMP
connections**: what the
[per-source connection limit](../4-reference/3-design-decisions.md#limit-rtmp-connections-per-source-address-with-nftables)
turned away since the server booted, with the time and the source address (`SRC=`). At most
a few lines a minute are written, so it shows who was refused, not how often. It should be
empty.

### Diagnostic report

**Download diagnostic report**, at the top of Server Logs, saves one `.tar.gz` for the developers to
explain a failure: the diagnostics, the logs of the dashboard, SRS, Goryu and the kernel, the
pipelines and outputs with their Histories and pipeline logs, a snapshot of the server
and the last 24 hours of its CPU, memory and network and of the SRT links' losses
([full contents](../4-reference/1-api.md#diagnostic-report)). It can be downloaded while streams
run ([how they are protected](../3-operations/4-reliability.md#diagnostic-report)).

**It is not redacted: it holds stream keys and passwords. Send it privately to the developers,
never post it publicly** or attach it to an issue ([Security](../3-operations/1-security.md)).

It is an ordinary download: the browser shows its progress and keeps it going if you leave the
page. Preparing can take up to about a minute before it appears there. Only one report is
prepared at a time, so a second download started meanwhile fails. If a download fails, start it
again.

### Alert sound

The dashboard beeps for 5 s when something goes wrong that needs attention: an output
crashes or is restarted by a watchdog, an input goes offline while its outputs are
running, a pipeline raises an error alert, the server, SRS or the SRT server becomes
unreachable, or the host's memory or disk reaches 90%. It beeps when the problem appears, not while it lasts, and an output that
keeps failing beeps only when it starts failing. Warnings and the host CPU alert do not
beep (nor does a host warning at 70%); the host alerts are banners across the top and rows in
Server Logs under Events.

The bell in the navbar mutes and unmutes the beeps; hover it for the volume slider.
Both settings are kept in the browser and shared by tabs on the same site. The dashboard
tries to enable audio when it opens. Some browsers require a click or key press before
they allow sound; the bell still shows your saved mute setting. See [the design decision](../4-reference/3-design-decisions.md#alert-sound-beeps-for-new-problems-only-in-the-browser).
