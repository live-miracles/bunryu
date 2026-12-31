# Publishing to a pipeline

A **pipeline** is one live input. The **+** at the top of the sidebar opens a form for its
name, group, [input type](#input-type) and [backup input](#backup-input), and saving it creates the pipeline with a stream key of its own.
The pipeline panel's **Publish to this input** card names the input type and shows the URLs of that
type only. Each row shows a value, shortened with an ellipsis if it is long, and a
copy button (two overlapping squares): server URL, key, stream ID or passphrase separately for encoders
that ask for them in separate fields, and the full publish URL (SRT has two: **Single-link URL** for an ordinary encoder, and **Bonded URL** for one that sends over several links). The stream key, the
key in the stream ID and the passphrase are masked whole (`••••••••`; an input of a pipeline with
the backup input keeps its `back_` prefix, `back_••••••••`); the eye button beside each shows the real value for 15 s, for typing it
into an encoder by hand. Copy always copies the real value.

## The stream key

Each pipeline has its own stream key, made when the pipeline is created, 32 random hex
characters: the secret that lets an encoder publish to it. Two pipelines never share a key, and a key goes away with
its pipeline (a pipeline created later never gets it back).

A key never changes. To retire one (an encoder was misconfigured, or the key leaked), replace
its pipeline:

1. Create a new pipeline with the same [input settings](#input-type), and
   [copy the outputs](2-outputs.md) to it. A group's [Copy and Paste](#pipeline-groups) does this
   for all its pipelines at once.
2. Give the encoder the new pipeline's URL.
3. Stop the old pipeline's outputs, then start the new one's. Both have the same destinations, so
   they must not run at the same time.
4. Delete the old pipeline. Its key works until then.

An encoder still publishing with a deleted pipeline's key
[stays connected](../3-operations/5-known-issues.md) until it drops or you stop it, but nothing
reads its stream. Reconnects are refused (the **Rejected publishers** list shows them as an
unknown key).

## Input type

Each input has a type, **SRT** or **RTMP**, set in the pipeline's **Add** or **Edit**
dialog (the API's `mainType` and `backupType`, SRT by default). A new pipeline's dialog has no type
chosen, and saves only once you choose one. It alone decides which server Bunryu reads the input
from; nothing is guessed from what the encoder does. Choose it before the event: like the backup
setting it changes only while no output of the pipeline is in use. A change disconnects no encoder,
but it stops a running preview. A change that leaves the pipeline with no SRT input, or gives it
its first one, also
[moves some RTMP outputs' audio](2-outputs.md#audio-settings-that-change-by-themselves) between
copy and Track 1.

A valid key is accepted over both protocols. An encoder on the one that is not the input's type is
an **ignored publisher**: it stays connected and its stream is not read, probed or previewed. It never
starts, stops or restarts an output. The dashboard shows it with its protocol and, when known, its IP:

| On the input's own type | On the other type               | Shown as                                                                     |
| ----------------------- | ------------------------------- | ---------------------------------------------------------------------------- |
| Live                    | Live                            | Warning: an encoder is also connected over the other protocol and is ignored |
| Not live                | Live                            | Error: change the encoder or the input type                                  |
| Any                     | Not live, or its server is down | Nothing                                                                      |

While the server of the input's own type cannot be read, its last known state stands: an input that
was live keeps the warning, and otherwise nothing is said.

For a standby input it is a warning of the pipeline while the on-air input is live. The pipeline
log has one line when an ignored publisher appears and one when it is gone.

There is no fallback to the other protocol. To survive losing one of the two servers, use a backup
input of the other type; switching between the two restarts the outputs (see
[Switching inputs](#switching-inputs)).

## Backup input

A pipeline can have a **main input** and a **backup input**. Turn on **Backup and video input** in
the pipeline's **Add** or **Edit** dialog (the API's `backup` setting, `POST /api/pipelines/:id`).
With it on, **Input type** under **Backup input** is the [input type](#input-type) of its own that the backup
input has, which starts as the main input's; the dialog says so when the two differ, because a
switch then restarts the outputs. Beside it, **Automatic switching** is the `autoSwitch` setting,
off by default and only for a pipeline with backup on: see [Automatic switch](#automatic-switch).
The same switch shows the [video input](#video-input) fields.
These settings change only while no output of the pipeline is in use, as for a key, and the dialog
disables them with that reason while one is; turning backup off puts the main input on air.
The main encoder keeps publishing to the pipeline's stream key; backup only adds a second name for
the backup encoder. The **Switcher** (one copy FFmpeg per pipeline with backup on) reads the on-air
input and republishes it onto the **Switcher stream**, `swch_<stream-key>`. Outputs, shared encodes
and the default preview read that stream, whichever input feeds it; the input's figures, probes and
recovery follow the on-air encoder's own stream.

In the dashboard a pipeline with backup on has a **Main**, a **Backup** and a
[**Video**](#video-input) tab above its input panel, each with a dot for that input (green live, yellow warning, red error, grey not publishing) and a blue **On air** mark on the one
feeding the outputs (shown whether or not that input is publishing). A tab shows that input's own probe, bitrate and publish URLs; the Publish card names `<key>` (Main) or `back_<key>` (Backup).
The **Switch to Main** / **Switch to Backup** button sits beside the tabs, on the tab that is
not on air, next to an **Auto-switch** or **Manual switch** badge that says whether the pipeline switches by itself; it is disabled, and the panel says "Backup is not publishing" (or Main), while that input is not publishing.
While the on-air input is not publishing and the other one is, the panel says "Backup is live:
switch in the Backup tab" (or Main). The **Preview** button shows the input of the tab you are on.
The **Switcher** card has a status dot (left half the Switcher's FFmpeg, right half the on-air
input it copies), **Restart**, the input it reads, its uptime, the number of readers on the Switcher
stream, a count of consecutive failures when there are any, and **History**. The Overview's
Pipeline processes table has the same process as a row, "Switcher (Backup)", with its CPU, RAM
and bitrate, and a History button after its name while something is wrong. Restart is only on the card: it asks first,
restarts no output, and viewers see a short freeze. A pipeline that is on its backup input shows
an **On backup** badge in the sidebar, in the Status view and in the Overview's
Inputs table, and one on its video an **On video** badge. There a pipeline with backup on takes
two rows, **Main** and **Backup** (and a third, **Video**, while a video is chosen), under
one name; the **Input** column marks the one that is **On air** (and says "—" for a pipeline
without backup), and Status, Issues, Uptime, Bitrate, Type and Stream Specification are each
input's own. **Type** is the input's type, shown before an encoder connects, and reads **Bonded**
while a bonded group feeds an SRT input. An input's own issues are on its row; the advice
about the pipeline (below) is on the on-air row. The pipeline's
status follows the on-air input, and a [standby input in trouble](#a-standby-input-in-trouble) adds to it. The "switch in the Backup tab" line and the format difference are
advice, listed in the hover text and the Overview's Issues column but not counted as problems.

With backup on, the main encoder publishes to `<stream-key>` as before and the backup encoder to
`back_<stream-key>` (the URLs in the table below with that name in place of the key), each over its
input's type, with the same secret (masked as `back_••••••••`). With backup off `back_` is refused. The
Switcher stream `swch_<stream-key>` takes only a publisher on the server itself, and only with backup
on (the hook cannot tell the Switcher from another local publisher, see the
[security review](../3-operations/6-security-review.md#with-backup-on-the-switcher-stream-is-accepted-from-loopback-not-from-the-switcher-alone)). The setting alone decides; the server never guesses from which name an
encoder used. A refused attempt is listed under **Rejected publishers** with its reason, "backup is
off for this pipeline" or "this name is the Switcher's". Turning backup on or off never disconnects
an encoder: with it off, a backup encoder that is still publishing stays connected, unread, and is refused
when it next connects. Turning it either way stops a running preview.

### A standby input in trouble

While the on-air input is live, the pipeline also shows what is wrong with the other one, so that a
backup you cannot switch to is seen before you need it:

| Standby input                                                                                    | Pipeline status                                                                                                     |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Has not published since backup was turned on or the server started                               | No change: a setup or dry run can start with one encoder                                                            |
| Stopped publishing                                                                               | Error for 1 minute, with the [alert sound](2-outputs.md#alert-sound), then a warning until 15 minutes, then nothing |
| Publishes but fails a check, has a lost or weak SRT link, or its encoder uses the other protocol | Warning while it lasts                                                                                              |

It names the input ("Backup input stopped publishing: there is nothing to switch to.") and ends as
soon as the input is back. It restarts no output and switches nothing. An encoder you stop on
purpose shows the same. After a switch away from an input that died, that input is the standby one,
so the error is about it.

### Switching inputs

In the dashboard, **Switch to Backup** (or **Main**) asks first: "Outputs stay connected; viewers
see a short freeze." When Main and Backup differ in format and an output is wanted running, the dialog says
"Switching restarts N outputs." instead, and the confirmed switch restarts them once (see
`inputMismatch` below). The input panel shows the difference below the tabs while it exists, and with
automatic switching on it adds that an automatic switch will restart the outputs. An automatic switch
shows as a warning on the pipeline (see [Automatic switch](#automatic-switch)). The rest of this
section is the API behind the button.

`POST /api/pipelines/:id/switch` with `{ "to": "main" | "backup" | "video" }` puts that input on air (`onAir`
in `GET /api/config`). The Switcher stops its FFmpeg, waits for it to exit (SRS takes one
publisher per name), and starts one on the other input. Outputs and shared encodes keep running:
to them a switch is an encoder reconnecting, about 0.8 to 1.2 s of no data on the Switcher stream in the
measured RTMP runs (an output keeps its process; its History shows no restart). The other input's
encoder has been publishing all along, so a switch is not reported as a disconnect.

- `"video"` puts the pipeline's [video input](#video-input) on air.
- A switch to the input already on air is a no-op and answers `200` with `switched: false`.
- `409` with `reason: "not-publishing"` when the other input has no publisher, and
  `"backup-off"` when backup is off. A pipeline that does not exist is `404`.
- When Main and Backup differ in input type (RTMP and SRT) or in stream format (codec, profile, level,
  resolution, audio tracks, as probed), the outputs cannot follow a switch without a restart, and
  the pipeline's health says so in `inputMismatch`. The switch is then refused with `409`,
  `reason: "needs-confirmation"` and `outputsRestart: true`, until the request repeats with
  `"confirmRestart": true`; the running outputs are then restarted once, when the Switcher carries the
  new input. The switch is refused the same way while the format of the input it goes to is not
  known yet (an encoder that connected a few seconds ago), because the outputs may have to restart.
  Give both inputs one type and make both encoders send the same format, and `inputMismatch` stays `null`.
- An SRT input is cut mid-GOP: Goryu keeps no GOP cache, so the first frames after a switch
  can show decoder errors (for example "non-existing PPS") until the next keyframe.
- A Switcher that crashes is restarted after a back-off ([Reliability](../3-operations/4-reliability.md#the-switcher-of-a-pipeline-with-backup-on)),
  and one whose on-air input stopped publishing waits idle until it publishes again.
  `POST /api/pipelines/:id/switcher/restart` restarts it by hand; it
  restarts no output. The Switcher is also restarted when SRS does not serve the Switcher stream.
  While it keeps failing with its input live, the input stays shown as live and the pipeline has a
  `switcher-failing` error.
- `GET /api/pipelines/:id/switcher/history` is the Switcher's History, stored like an output's
  (it survives a server restart and goes with the pipeline): its crashes and recoveries. Each
  switch and each restart is a line in the
  pipeline log (`switched`, `switcher_restarted`, `switcher_failed`, `switcher_recovered`) and a
  `switcher-*` diagnostics event; the stream key and passphrase are never in them.

### Automatic switch

With `autoSwitch` on, the pipeline switches by itself when the on-air input has stopped
publishing and the other input is publishing with a passing probe (ffprobe has read it). It
works both ways, Main to Backup and Backup to Main, and uses the same switch as above, so
outputs keep running when the inputs match. It is decided from the 5 s health poll: the on-air input is seen down at
one poll and the switch is made at the next, **5 to 10 s after the drop**. An encoder that
stays connected but sends nothing is cut by its server after the publish timeout first (5 s by SRS
over RTMP, 10 s by Goryu over SRT). An encoder that reconnects within a poll or two is not switched away
from.

- It never switches only because the other input came back: an on-air input that is fine stays.
  When both inputs are down nothing is switched, and the input shows its usual "not
  connected" state.
- It never switches to an input whose last probe failed, such as one you switched away from because
  it lost its video. That input is probed again every 30 s, and the switch is made once a probe passes.
- At most one automatic switch (or failed attempt) per pipeline per minute. When the on-air
  input drops again inside the minute, the switch waits for the minute to end. A switch you make
  yourself is always allowed and is not counted. The bound is kept in memory only: a restart of
  the server clears it.
- It also switches between inputs that differ in protocol or format (see
  [Switching inputs](#switching-inputs)), with no confirmation: the running outputs restart once,
  and stopped ones stay stopped. The pipeline has had no input since the on-air one went down,
  so holding back would not keep the destinations fed. If the first input returns shortly after,
  the outputs have been restarted and stay on the other input until you switch back.
- Every automatic switch raises the `input-auto-switched` warning on the pipeline, "Switched to
  Backup automatically: Main stopped publishing", for 5 minutes. The pipeline log has it as a
  `switched_auto` warning (in Events), the Switcher's History says "automatically" with the
  reason, and a `switcher-switched` diagnostics event carries `automatic: true`. When the outputs
  restart, all three say so and how the inputs differ. It never
  switches back by itself when the first input returns: switch back by hand, or let it do so
  if the input now on air drops.

Only a missing publisher counts. A black, frozen or silent picture from a connected encoder
is not detected ([why](../4-reference/3-design-decisions.md#automatic-switch-from-the-health-poll-on-a-missing-publisher-only)).
While the [video](#video-input) is on air it is paused: nothing switches away from the video.

### Video input

A pipeline with backup on can also put a video from the [media folder](3-media.md) on air, as a
third input of the Switcher: a slate before the show, a break, a replay
([why](../4-reference/3-design-decisions.md#a-video-from-the-server-as-the-switchers-third-input)).
The Switcher reads the file in real time and publishes it onto the Switcher stream, so the
outputs keep running as for a switch between Main and Backup.

The pipeline's **Add** or **Edit** dialog chooses it, under **Backup and video input**: a video
of the media folder (its format and length then show below), and **Loop** or **Play once**, and a start time
(`hh:mm:ss`, blank for the beginning). Play once plays from there to the end. Loop plays its first
pass from there, then loops the whole video from the beginning: the end of that first pass
restarts the Switcher, a short cut like a switch (the History says "played from … to its end;
looping it from the beginning"), with the outputs kept running. Unlike the input settings, the video
can change while outputs run; a change while the video is on air restarts it, and asks first when
the new video has another format. The **Video** tab shows the choice,
and from the moment a video is chosen, on air or not, its format in the words of a live input's
(video, each audio track) and its length.
**Switch to Video** puts it on air, under the same
confirmation as a switch between inputs; **Switch to Main** or **Backup** on their tabs takes it
off. In the API these are the pipeline's `video` (a file name, or `null`), `videoMode`
(`"loop"` or `"once"`) and `videoStartSec` (whole seconds), set with
`POST /api/pipelines/:id`. Turning backup off clears them.

- **Format.** The outputs follow the video without a restart only when it has the format of
  the live input it replaces: codec, profile, level, resolution, frame rate, interlacing and each
  audio track's codec, profile, sample rate and channels. Otherwise the Video tab warns beforehand
  (`videoMismatch` in the pipeline's health), and a switch to the video and the switch back are
  each refused until confirmed, then restart the running outputs once. Export the video in the
  encoder's format.
- **Tracks.** The video and its audio tracks are played: all of them on an SRT input type, the
  first on RTMP. Subtitles, a cover image and other tracks are left out.
- **Play once** ends with the video: the Switcher puts Main back on air, or Backup when only
  Backup is publishing, by itself. The pipeline log has a `video_ended` line and the Switcher's
  History "Video slate.mp4 played to its end; switched to main". It is not a crash. A file
  that was cut short says "ended early" there.
- **A crash** resumes the video where it stopped, looped or played once. When it keeps
  failing (three times in a row, about 10 s) the Switcher puts Main back on air, or Backup when only Backup is publishing, and the pipeline
  shows the `video-failed` warning for 5 minutes: usually the file is damaged. With neither
  publishing, the video is played again from its start time and retried until it works. On an SRT
  pipeline prefer `.ts` or `.mkv`: a damaged `.mp4` stops at the damage there, and the others play on.
- **While the video is on air** Main and Backup are both standby: their encoders may stop and
  start without an alert, and automatic switching is paused. Changing the video settings then
  restarts the Switcher on the new ones; a new video of another format asks to confirm that
  the outputs restart (any new video does when the one on air can no longer be read), and removing the video is refused until you switch to a live input.
- **A missing file.** A chosen video that is not in the media folder (deleted, renamed or replaced by a symlink over
  SSH) shows "Video missing" on the pipeline, and a switch to it is refused (`409`, reason
  `video-missing`; `no-video` when none is chosen, `video-unreadable` when ffprobe cannot read
  it). If it disappears while on air, the Switcher puts a live input back on air within about 10
  s (the health poll finds it gone), with a `video_missing` pipeline log line and a `switcher-video-left` diagnostics
  event. The media page refuses to rename or delete a video while it is on air.

## Publish URLs

| Protocol          | Port      | URL shape                                                                                                             |
| ----------------- | --------- | --------------------------------------------------------------------------------------------------------------------- |
| RTMP              | 1935/tcp  | `rtmp://<public-host>:1935/live/<stream-key>`                                                                         |
| SRT (single link) | 10081/udp | `srt://<public-host>:10081?mode=caller&streamid=<stream-key>&passphrase=<passphrase>&pbkeylen=16`                     |
| SRT (bonded)      | 10081/udp | `srt://<public-host>:10081?mode=caller&grouptype=broadcast&streamid=<stream-key>&passphrase=<passphrase>&pbkeylen=16` |

The SRT stream ID is the stream key alone (`back_<stream-key>` for the backup input), the
same name as the RTMP key. The SRT server refuses any other form, `#!::r=live/…` and
`live/<stream-key>` included.

`<public-host>` is the **Public Host** set in Settings. It is empty on a new install:
the dashboard shows a banner asking for it, and the publish URLs use `localhost` until
you set it. The SRT passphrase is
generated at install time and can be reset in Settings; see [SRS and SRT server config](../1-getting-started/3-install.md#srs-and-srt-server-config).
The repository's default passphrase is for development; an installed server replaces it
with a generated secret. Copy the current passphrase from the dashboard rather than
assuming the default.

Prefer SRT when the encoder supports it: it has fixed, predictable latency,
survives lossy networks better than RTMP, and keeps every audio track. Use
bonded SRT for encoders that send the same stream over several network links
(for example cellular bonding units); the SRT server
([Goryu](https://github.com/live-miracles/goryu))
merges the links into one stream.

For an ordinary encoder use the
single-link URL; the dashboard shows it as an "SRT input" with the encoder's IP,
instead of a bonded group. Both URLs use the one SRT port; there is no second SRT
port to fall back to.

Publish over the [input's type](#input-type): the other protocol is accepted but nothing reads it.

While an encoder is publishing to an SRT input, the pipeline shows the SRT input card
under the input's video and audio details. Problems with the link are listed in those
details, with the input's other problems. The card keeps a compact summary
visible; select the **Detailed stats** icon (bars) in the card's top right corner to open a dialog sized to its
input, per-leg, output and graph content, within the screen width. It refreshes live statistics with the dashboard's regular poll.
At the top of the dialog each leg has its own loss and drop charts, each with its own value axis, so a
leg with far larger counts does not flatten the others. The axis spans the counts in the
window, not zero up, so a new drop stands out even after hours of accumulated ones. A leg's two
charts sit side by side when the dialog is wide enough. They cover up to 24 hours, with the
same range buttons, arrows and zoom as the [Overview's charts](2-outputs.md#overview). With backup on
they show the legs of both inputs, each named by its input.
What is wrong with the link (a leg down, dropped packets) is listed in the card under the legs, with an info icon for the advice, as
the input's problems are above; a healthy link lists nothing. The card's circle only shows the colour.

The card's **L / R / D** figures (packets lost, retransmitted and dropped) count the
**last 10 minutes**, not the whole session; the label shows the window (less than 10 min
for the first minutes after a link connects), and hovering a figure names the
counts. A link with nothing lately is dimmed so a burst stands out. A bonded input as a whole fills in
only **D** (Drop; L and R show a dash), the packets still missing after the legs backed each other up; that is
what actually damages the stream, so it turns amber when it is above zero. A drop on one
leg does not: the other leg usually delivered the packet. The Overview's SRT links table
uses the same figures; the dialog's detailed rows (the totals since the stream connected) and graphs are cumulative.

When the SRT server has recorded an error, a **History** button (clock icon, as on an
output) appears beside the card's title and opens it (with backup on, the open tab's input's). The SRT server keeps only its latest
error per stream, and keeps it across reconnects, so the card shows the error line
and turns the button red only while it is unresolved: the stream is up and has not
forwarded a packet since the error. Once packets flow again, or the stream is idle,
the line goes away and the error stays in History.

Because the SRT server forgets that error when the session ends, each new one is also
written to the pipeline log as "SRT input error: …" (with backup on, after the name of the input). A stream that keeps failing the same
way (a rejected key retries every few seconds) stays one line, updated to "(seen N
times over 3 min)" instead of filling the log; N counts the errors a 5 s poll saw, so
it can be lower than the SRT server's own retries.

Whatever the protocol, the pipeline's log records the encoder's address each time a
publisher connects (`Publisher: rtmp from <ip>`), which is how you tell afterwards
which encoder was on a key. A bonded input logs its legs instead.

The log also records when a leg's quality turns bad and when it recovers, because the
warning on the dashboard disappears once the leg is healthy again. A line such as
`Bonded leg 203.0.113.10:10081: Leg packet quality is degraded over the last minute (0.2% loss, 0.2% drop).`
shows as a warning (an error when the leg is failing), and `back to normal` follows once
the leg has stayed healthy for 30 s. A plain SRT input is logged the same way as
`SRT input from <ip>:<port>`. Standby and connecting legs are not logged for this, and
at most 4 such lines a minute are kept per pipeline; the number hidden is added to the
next line, and every change is in the diagnostics.

## Pipeline buttons

Hover a pipeline in the sidebar to show its **Log** (clock icon: input online and offline,
probe results, legs joining or leaving), **Edit** (name, group, [input type](#input-type), [backup and video input](#video-input), [recording split](4-recording.md))
and **Delete** buttons. Delete is greyed out while any of its outputs is running. A touch
screen does not show them.

## Pipeline groups

Groups fold related pipelines together in the sidebar. Everything is done in the sidebar,
and each change is saved at once:

- **Add:** the folder button beside **+** at the top of the list asks for a name.
- **Rename or delete:** the pencil and bin on a group's header (shown on hover; a touch
  screen does not show them). Deleting a group deletes the pipelines in it and their outputs,
  and asks first, listing them. As for deleting one pipeline, it is refused while any of
  those pipelines has an output that is not stopped: stop those outputs, or drag the pipeline
  into another group, first.
- **Reorder:** drag a group's header or a pipeline's row (anywhere on it, not only the name);
  drop a pipeline on a group to move it in. A pipeline's group can also be set in its edit
  dialog.
- **Collapse:** the arrow folds a group; the choice is kept per browser.

A dropdown that lists pipelines (an output's destination pipeline, the Logs events filter) follows
the sidebar's order, under a heading per group once groups are in use.

A group's **Copy** and **Paste** buttons, beside Rename, do this for one group:

- **Copy** puts the group and its pipelines, with their input settings and outputs, on the
  clipboard, in the [configuration](#copy-a-configuration-to-another-server) form, so Paste
  configuration on another server makes the group there.
- **Paste** adds every pipeline on the clipboard to this group, after asking and naming them.
  Pipeline names are unique, so one whose name is taken elsewhere is created with the next
  free number ("Name" becomes "Name (2)", and "Name (2)" becomes "Name (3)"), with a new
  stream key of its own. The pasted outputs start stopped. Copies keep the same destinations:
  change them before starting both.
- A pipeline the group already has is not created again: it gets the outputs it lacks. That is
  one with the same name (ignoring case), or an earlier paste's numbered copy, which also
  shares a destination with the pasted pipeline (or neither has outputs). So a copy whose
  destinations you all changed counts as another pipeline, and pasting again makes a new one.
  Within a pipeline, an output is a duplicate when its destination URL is exactly the same.

## Copy a configuration to another server

**Settings → Configuration** has two buttons that copy every group, pipeline and output of
this server and add them to another one, to set up a second Bunryu without retyping:

- **Copy configuration** puts the groups, each pipeline with its group, its input
  settings (`mainType`, `backup`, `backupType`, `autoSwitch`; not which input is on air) and its
  outputs on the clipboard. Stream keys and the [Record](4-recording.md) setting are not copied: every pipeline gets its own where it is created.
- **Paste configuration** adds what the clipboard has and this server lacks. Groups and
  pipelines are matched by name, ignoring case. A pipeline that exists gets the pasted
  outputs it does not have yet (an output whose destination it already uses is skipped, as
  when pasting outputs) and, only if it is in no group, the pasted group; one that is in a
  group stays there. It also gets the pasted input settings, unless an output of it is
  in use: it then keeps its settings and the paste says so. A pipeline that does not exist is
  created, in its group (which is created too if missing) and with the pasted input settings
  (on the main input), with a new stream key of its own. The pasted outputs start stopped, and
  nothing running is touched. A copy without the input types (from an older Bunryu) is refused:
  copy it again from an updated server. In a list written by hand, an output needs only its
  `url`, with the [defaults of a pipeline's Paste](2-outputs.md#what-paste-accepts), except that
  its audio is added as written.

Point each encoder at the new server's pipeline key and URL after pasting.

### Pasting over HTTP

A browser lets a page read the clipboard only over HTTPS or on `localhost`. Elsewhere every
Paste button opens a box to paste into: press Ctrl+V (⌘V on a Mac) in it, or long-press it and
choose Paste.
The same box opens if you refuse the browser's clipboard permission.

Pipeline names are unique, ignoring case: creating or renaming a pipeline to a name another
one has is refused.

## Test commands

These `ffmpeg` commands publish a test stream. Replace `localhost` with the
server address, and `<stream-key>` / `<passphrase>` with the values from the
dashboard. The RTMP ones need a pipeline whose [input type](#input-type) is RTMP.

### Without a camera, file or destination

This generates a test card and a tone, so you need no encoder, video file or
platform account:

```bash
ffmpeg -re -f lavfi -i testsrc2=size=1280x720:rate=30 \
  -f lavfi -i sine=frequency=440 \
  -c:v libx264 -preset veryfast -b:v 2500k -pix_fmt yuv420p -g 60 \
  -c:a aac -b:a 128k \
  -f flv rtmp://localhost:1935/live/<stream-key>
```

To see an output run without a real destination, forward one pipeline into
another on the same server:

1. Create two pipelines, A and B, both with the input type RTMP.
2. Add an output to A with the destination
   `rtmp://localhost:1935/live/<stream-key-of-B>`. An output cannot point back at
   its own pipeline.
3. Run the command above with A's stream key.

A goes live and its output shows running, and B goes live with the forwarded
stream. Preview either one.

### From a file

These commands publish a looping file.

RTMP:

```bash
ffmpeg -re -stream_loop -1 -i video.mp4 \
  -c:v libx264 -preset veryfast -b:v 2500k -c:a aac -b:a 128k \
  -f flv rtmp://localhost:1935/live/<stream-key>
```

SRT, single link (if the passphrase check is disabled, drop
`&passphrase=<passphrase>&pbkeylen=16`; for a bonded group add `grouptype=broadcast`):

```bash
ffmpeg -re -stream_loop -1 -i video.mp4 \
  -c:v libx264 -preset veryfast -b:v 2500k -x264-params "repeat-headers=1" \
  -c:a aac -b:a 128k \
  -f mpegts 'srt://localhost:10081?mode=caller&streamid=<stream-key>&passphrase=<passphrase>&pbkeylen=16'
```

SRT with multiple audio tracks (for example one per language):

```bash
ffmpeg -re -stream_loop -1 -i video.mp4 \
  -map 0 \
  -c:v libx264 -preset veryfast -tune zerolatency -b:v 2500k \
  -x264-params "repeat-headers=1" \
  -force_key_frames 'expr:gte(t,n_forced*2)' -g 60 -keyint_min 60 -sc_threshold 0 \
  -c:a aac -b:a 128k \
  -f mpegts 'srt://localhost:10081?mode=caller&streamid=<stream-key>&passphrase=<passphrase>&pbkeylen=16'
```

## Checking the input

Once a publisher connects, the pipeline turns live and the dashboard shows the
input's codec, resolution, frame rate, bitrate and audio tracks (from `ffprobe`),
and how far apart its keyframes are (**Keyframes**, measured over 12 s of video about
a minute after the publisher connects; "1 in 12 s" means a single keyframe in that time). YouTube needs a keyframe at least every 4 s
and recommends 2 s; with a longer interval the pipeline gets a warning alert, and a
preview starts late. Set the encoder's keyframe interval to 2 s (the commands above
do). **Preview** plays the input in the dashboard.

The input is probed once when the publisher connects (and again every 30 s while
the probe fails). With backup on both inputs are probed this way, and an input is probed again
when a switch puts it on air. After changing something on the encoder without reconnecting it,
press the refresh button next to **probed ... ago** to read the input again. The
keyframe interval is measured only once per publisher, so the button does not repeat it.

Whatever is wrong with the input (no audio track, a very low bitrate, an alert) is
listed in yellow under these lines, and in the hover text of the input's status dot
(without the advice). The info icon at the end of a line shows what to do about it
when you hover or focus it. A probe error and the two waiting states (ffprobe still running, media not
yet valid) say how long they have lasted ("since 5 min ago"), in your time, on the
pipeline page, the status dots and the Overview alike.

Send **progressive** video (`1080p50`, not `1080i25`): the dashboard writes the scan in
the stream specification, and an interlaced input gets a warning alert, because YouTube
does not support interlaced video (it warns of artifacts). Set the encoder's output to
progressive scan.

### Preview

The preview is an HLS stream made by the server's FFmpeg. The input's video is
copied unchanged, and only the audio is re-encoded to AAC.

- **Browser:** only Chrome is supported. HEVC inputs play only where Chrome can
  decode HEVC; otherwise you get audio without picture.
- **Server cost:** a few percent of one core per open preview (about 9% for a
  1080p input with two audio tracks). Previewing is fine even on a 2 vCPU server.
- **Bandwidth:** each viewer receives the input's full bitrate, for example about
  6 Mbps for a typical 1080p input, through the dashboard (and the Cloudflare
  Tunnel, if used).
- **Backup input:** with backup on, **Preview** plays the input of the tab you are on. A
  pipeline has one preview, so starting it on the other tab replaces it.
- **Audio tracks:** an input with several audio tracks gets a track selector; the
  switch happens in the browser, without restarting the preview.
- **Delay:** segments start on the input's keyframes, so an encoder with a long
  keyframe interval (e.g. 6–10 s) makes the preview start slower and run further
  behind live. A 2 s keyframe interval, which platforms recommend anyway, keeps it
  short.
- **Stopping:** a preview stops when you press Stop or close the tab, and on its
  own about 20 s after nobody is watching (see
  [Security](../3-operations/1-security.md)).

Publishes with an unknown stream key (a typo, or the key of a deleted
pipeline), or to any app other than `live`, are rejected before any output starts: by SRS for RTMP and
[by the SRT server](../3-operations/1-security.md#srt-encoders-are-checked-at-the-srt-server),
which disconnects the encoder. Recent rejected attempts are listed under the pipeline list ("Rejected
publish attempts"), which helps when an encoder is configured with a stale key. The **Status** page,
which hides that list, shows one red "Rejected publishers" card with their number; click it to open the Overview.
An entry is forgotten five minutes after its last attempt;
see [Security](../3-operations/1-security.md) for details.
