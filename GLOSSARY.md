# Bunryu

A self-hosted restreaming server for long live events. Encoders publish live inputs to it, and it forwards each one to any number of destinations. This is the language of the product, the dashboard and the docs.

## Inputs

**Pipeline**:
One live input and the outputs that forward it, managed as a unit. It is created with a stream key.
_Avoid_: stream, channel, feed

**Stream key**:
The secret that names the pipeline an encoder publishes to. Each pipeline has its own, made when the pipeline is created and gone when it is deleted. It never changes in between.
_Avoid_: publish key, token

**Publisher**:
The encoder currently sending to a pipeline's stream key.
_Avoid_: source, client, encoder (the device, not its connection)

**Backup input**:
A pipeline's second input, which encoders publish to under its stream key with `back_` in front, used when the main input fails. Only a pipeline with backup turned on has one.
_Avoid_: backup feed, backup pipeline, secondary

**Main input**:
The input an encoder publishes to under a pipeline's stream key itself. The name is only used when the pipeline has backup turned on.
_Avoid_: primary, main feed

**On-air input**:
Whichever of the main input, the backup input and the video input the pipeline's outputs currently get.
_Avoid_: active input, live input, program feed

**Standby input**:
Whichever of the main input and the backup input is not the on-air one; both, while the video input is on air. It is checked less than the on-air input. When it stops publishing or fails its checks while the on-air input is live, the pipeline has a Problem; one that never published is none, and nothing is while the video input is on air. Not an SRT link: a bonded group's idle link is a standby leg.
_Avoid_: off-air input, inactive input

**Switcher**:
The process that copies a pipeline's on-air input onto its Switcher stream, so that its outputs keep reading the same stream when the operator switches between the main, backup and video inputs. Only a pipeline with backup turned on has one.
_Avoid_: forwarder, program feed, shared encode (it encodes nothing)

**Switcher stream**:
The stream a pipeline's Switcher publishes and its outputs read while backup is on, named by its stream key with `swch_` in front.
_Avoid_: program feed, internal stream, output stream

**Video input**:
A pipeline's third input, which plays one video from the server instead of a live encoder, looped or once. Only a pipeline with backup turned on has one.
_Avoid_: local video, file input, alternative input, slide

**Video**:
A video file stored on the server, uploaded by an operator or made by a recording, that a video input can play.
_Avoid_: media file, clip, asset

**Recording**:
A pipeline's outputs' stream saved as videos on the server while the operator has recording turned on for that pipeline.
_Avoid_: archive, capture, DVR

**Input type**:
The protocol a pipeline reads an input over, SRT or RTMP, chosen by the operator. The main input and the backup input each have their own.
_Avoid_: input protocol, publish mode

**Ignored publisher**:
An encoder sending to an input over the protocol that is not its input type. It stays connected, but nothing reads its stream.
_Avoid_: conflicting publisher, rejected publisher (that one was refused)

**SRT input**:
An input an encoder publishes over SRT, to the SRT server. It is either one link or a bonded group, and has link statistics.
_Avoid_: relay input, direct SRT, bonding input

**SRT server**:
The separate process that accepts every SRT input, merges a bonded group's links and serves the stream to its readers. RTMP inputs do not pass through it.
_Avoid_: relay, bonding server, Goryu (for its role; the name is for the program, as in its version and logs). Names in code, in diagnostics events and in the API keep "relay" (`srtRelay`, `relay-transition`).

**Reader**:
A process pulling a pipeline's stream from a server: the FFmpeg of an output, a shared encode or a Switcher, a preview, or a probe.
_Avoid_: player, puller, client

**Leg**:
One network link of a bonded group. An SRT input that is not bonded is one link.
_Avoid_: path, connection (for a single bonded link)

**Preview**:
A live view of a pipeline's input, or a playback of a video, in the dashboard. It copies the video and encodes only the audio.

## Outputs

**Output**:
One pipeline forwarded to one destination, by its own FFmpeg process, so outputs fail and recover independently.
_Avoid_: forward, stream, sink, target

**Destination**:
The `rtmp://`, `rtmps://` or `srt://` address an output pushes to.
_Avoid_: endpoint, sink

**Restream**:
An output whose destination is another pipeline on the same server.

**Encoding**:
What an output does to the input: video copy or one of the video profiles, and which audio is kept or re-encoded. Copy is the common case.
_Avoid_: profile (for the whole choice), transcode (for copy)

**Audio channel**:
One of the numbered sound signals inside an audio track. In a stereo track, channel 1 is left and channel 2 is right.
_Avoid_: track (a whole audio stream, such as one language)

**Shared encode**:
One FFmpeg process that encodes once for the outputs of a pipeline that need the same encoding, which then forward the result in copy mode. It is a Job the server derives from the saved outputs: it has no row and is not an output.
_Avoid_: rendition (its name in some code and diagnostics fields)

**Job**:
A long-running FFmpeg process the server keeps running for an output, a shared encode or a Switcher: started once, restarted when it fails, and watched. Written "FFmpeg job" where the context is not clear.
_Avoid_: supervisor, managed process (SRS, the SRT server and this server), worker, flow

**Desired state**:
Whether the operator wants an output running or stopped. It is saved, so running outputs start again after a restart or when the input returns.
_Avoid_: target state, enabled

**Status**:
What an output is doing now, as opposed to the state the operator wants.
_Avoid_: state (alone)

**History**:
An output's record of its starts, failures and recoveries, shown on its card. A repeated crash is one record.
_Avoid_: log (the pipeline log is a different thing)

**Pipeline log**:
A pipeline's lines about its input: online and offline, probe results, legs joining, leaving or changing health. The dashboard's **Log** button on a pipeline opens it; the API serves it at `/api/pipelines/:id/logs`.
_Avoid_: pipeline history (History is an output's)

## Health

**Alert**:
A condition the health poll raises on a pipeline, such as a lost leg or an input that keeps disconnecting. It ends after it has been quiet for a while.
_Avoid_: incident (that is a written fail report)

**Host alert**:
A resource condition of the whole machine: CPU busy or starved, memory or disk used. A warning from 70% and an error from 90%, worked out by the server; the dashboard shows each as a banner and colours the top bar from it.

**Resource usage**:
What the host and the three managed processes (this server, SRS and the SRT server) are using of CPU, RAM, disk and network, sampled on timers. The Overview's charts and Host usage table and the diagnostics snapshot show the same samples.
_Avoid_: telemetry, metrics (only the API path keeps the word)

**Watchdog**:
A bounded loop that finds a stuck output and restarts it. Each one has a stated reason and a limit, so none can cause a restart storm.
_Avoid_: monitor, supervisor

**Verdict**:
The status of an input or output (good, warn, error or off) and the problems behind it, worked out by the server and shown by the dashboard and Key Vault. The dashboard works out no status of its own. On a pipeline's dot the input half also takes the SRT link's warning or error, even while the input is off.
_Avoid_: health (alone), state

**Advice**:
A hint about how an output or pipeline is configured, such as a destination another output also uses or audio settings that do not suit the input. The dashboard shows it as one yellow line on the output's card, and marks the output on the Status view and the Overview with a yellow outline round its dot and the lines in its tooltip and under its row on the Overview; it is not part of a verdict, it is not a Problem, it never changes a status colour or count, and Key Vault never sees it. It is an Issue, so the Issues filters keep it.
_Avoid_: advisory warning

**Problem**:
An output or input with an error or a warning, as its dot colours it. An output stopped after repeated failures (its status stays off, its error is still current) is not one: it shows as a grey dot with a yellow outline, and its card shows the error as a yellow line.

**Issue**:
One line saying something needs a look: a reason behind a warning or error (a low bitrate, no audio) or a piece of advice. The **Issues** filters on the Overview, the Status view and the Outputs list keep everything with at least one: the Problems, and what has advice (an output stopped after repeated failures included).
_Avoid_: problem (for one line; a Problem is the input or output)

**Active**:
On the Overview, Status view and Outputs list filters: an output the operator wants running or that has something wrong with it (a Problem, or the error it was stopped after), and a pipeline whose input is connected, that has an active output, or that has a Problem. Advice alone does not make anything active. An output set to run that waits for its input is active.
_Avoid_: idle (say "not active"), running (that is a status)

**Diagnostics**:
The rotated, structured, timestamped event records kept for explaining a failure afterwards.
_Avoid_: telemetry, metrics

**Diagnostic report**:
One archive an operator downloads and sends privately to the developers to explain a failure: the diagnostics, the services' logs, the Histories and pipeline logs, and a snapshot of the server. It is not redacted, so it is a secret.
_Avoid_: support bundle, log export, a bare "report" where it could mean a written fail report or what is sent to Key Vault

## Organising

**Pipeline group**:
A collapsible section of the pipeline list that pipelines are assigned to. Deleting a group deletes its pipelines.
_Avoid_: folder, category
