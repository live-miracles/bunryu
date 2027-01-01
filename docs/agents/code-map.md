# Code map

Which file owns what, where the file name does not say it. Details are in each file's comments.
Correct an entry when a change makes it stale; add one only for a new module.

## Outputs and FFmpeg processes (`src/services/`)

- `jobs.ts` - the Job module ([ADR 0010](../adr/0010-one-job-module-runs-every-long-running-ffmpeg.md)):
  the whole lifecycle of every long-running FFmpeg. A 1 s `reconcile()` compares what the owners
  declare with what runs; also back-off, the stall, socket and memory watchdogs, timestamp-warning
  episodes, History writes and, at startup, ending every FFmpeg a previous instance left. `outputSockets.ts` and `jobSourceDescription.ts` serve its watchdogs.
- Its owners: `outputs.ts` (one Job per output row; `restart()`, `retire()`), `renditions.ts` (shared
  encodes, derived from the saved outputs, no rows) and `switcher.ts` (the backup input's Switcher,
  with the video input as its third source; `onOwnExit` ends a video played once, and resumes or leaves one that crashes) and `recordings.ts`.
- `recordings.ts` - a pipeline's recording Job, its disk stop, and which files are being written
  (`recordingFiles`); `utils/recording.ts` has the file name and disk rules, `utils/mediaFolder.ts`
  the media folder's. `public/ts/core/recording.ts` is the header badge.
- `outputDesiredState.ts` - the one place that changes whether an output should run, and the one "in
  use" rule behind every route that refuses a change (its dashboard twin is `outputInUse` in
  `public/ts/core/pipeline.ts`).
- `pipelineSource.ts` - the one place that knows which stream a pipeline's outputs, shared encodes and
  preview read, and whether it is ready.
- `utils/hostAddress.ts` - loopback and link-local addresses, for the Key Vault link and the login's
  proxy check. No output destination is refused for where it points: the dashboard marks restream
  loops and unlikely addresses (`public/ts/core/output-advice.ts`).
- `utils/ffmpeg.ts` builds all FFmpeg arguments and the environment; `utils/renditions.ts` has the
  shared-encode recipe rules, the only copy (`/api/config` gives the dashboard each output's
  `sharedEncodeId`); `utils/avDesync.ts` tells a stuck FFmpeg from harmless warnings.

## Inputs and health (`src/services/`)

- `health.ts` - the 5 s poll behind `/api/health` and the per-minute diagnostics snapshot. It only
  puts together what these modules hold:
  - `liveStreams.ts` - whether an input is live, who publishes it and since when, from the server of its type (SRS for RTMP, Goryu for
    SRT through `srtRelay.ts`).
  - `inputLifecycle.ts` - the on-air input's transitions, and the restart of outputs when its format
    or type changes. `inputState.ts` has its readiness and pull URLs, `probeScheduler.ts` the
    ffprobe result of every input, on air or on standby (`mediaProbe.ts` runs it).
  - `pipelineInputs.ts` - both inputs of a pipeline with backup on, and their `mismatch`. Separate on
    purpose: it restarts nothing and sets no verdict. It shares only the probe results.
  - `autoSwitch.ts` - the automatic switch's rules. `ignoredPublishers.ts` - encoders on the protocol
    that is not the input's type.
  - `srtLinks.ts` - all that is kept about each input's SRT link between polls, the standby input's
    too, so a switch forgets nothing. Its parts: `legTracker.ts`, `utils/srtLinkAlerts.ts` (link
    rules), `utils/srtRecent.ts`, `utils/alertHold.ts`, `utils/legLog.ts`, `utils/legLinks.ts` (which link
    each leg is between polls).
  - `hostMonitor.ts` - host alerts, from the samples and 24 h history in `resourceUsage.ts`
    (`utils/procStats.ts` has the readings).
- `utils/healthVerdicts.ts` works out every verdict, from the only copy of the status rules:
  `utils/outputStatus.ts` and `utils/inputStatus.ts`. `utils/standbyInput.ts` has the standby alerts.
- `utils/alertEpisodes.ts` turns per-poll alerts into episodes.
- `utils/inputKeys.ts` - the one place that tells a stream name's forms (`<key>`, `back_`, `swch_`)
  apart and says which type an input has.
- `keyVaultReporter.ts` - the Key Vault heartbeat, with `utils/keyVault*.ts` (setting, payload, status).

## The media folder

- `utils/mediaFolder.ts` - the folder's place, its video types, hidden and upload part names, the
  name rules and the disk limit ([ADR 0016](../adr/0016-the-media-folder-is-the-list-of-videos.md)).
- `services/media.ts` - the listing, cached ffprobes, rename, delete and chunked uploads;
  `MediaUsage` is how the rest of the server says a file is in use, filled by `services/mediaUsage.ts`
  (the pipelines' video inputs and the recordings). Routes in `api/media.ts`.
- The video input: its settings are parsed and checked in `api/pipelines.ts`, run by `switcher.ts`
  (`utils/ffmpeg.ts` `buildSwitcherFileArgs`), its missing file found in
  `health.ts`; the switcher also says how it differs (`videoMismatch`), and the format comparison is `formatDifferences` in `utils/inputShape.ts`.
- `services/videoCheck.ts` - looks at a video's file before a switch or a save puts it on air, and
  says why it cannot be played.
- `services/preview.ts` - also plays a video (`startFile`), keyed by `filePreviewKey`.
- `public/ts/core/media.ts` and `features/media.ts` - the Media view; `features/video-input.ts` is
  the video fields of the pipeline dialog and the Video tab's summary and format (`videoFormatHtml`).

## API, startup and data (`src/`)

- `index.ts` - wiring, auth gate, graceful shutdown. `utils/startupGate.ts` is its first import:
  `utils/configCheck.ts` exits 78 on a missing or invalid config file.
- `api/srs.ts` - the publish and play hooks of SRS **and** Goryu (one set of key rules, `ruleOnKey`)
  and the journal log tails. `api/pipelines.ts` also has the Switcher routes.
- `api/events.ts` with `utils/activityFeed.ts` - the Events table, merged on request from pipeline
  logs, Histories and Server events.
- `db/` - schema and access. History is the `job_history` table keyed by Job id; an output's
  `lastError` is derived from it (`utils/lastError.ts`).
- `utils/srs.ts` - the SRS API client (`SrsApi` is the slot tests fill) and the pull and publish URLs.
- `utils/diagnostics.ts` - the rotated JSONL writer. `utils/pipelineLog.ts` writes pipeline log lines
  without letting a failure break the caller.

## Dashboard (`public/ts/`)

`core/` holds pure rules without the DOM, `features/` draws them. Compiled to untracked `public/js/`;
`public/input.css` has the design tokens and components. The Content-Security-Policy allows no inline
handlers: markup names its handler in `data-click`, `data-input`, `data-change` or `data-paste`,
wired in `features/dashboard-entry.ts`.

- `core/status.ts` shows the server's verdicts; `core/relay-status.ts` is the SRT link's.
- `features/status-mark.ts` - the shape and colour of a status; `core/pipeline-summary.ts` - the line
  under a pipeline's name. `public/fonts/` has Inter, served by us.
- `core/problems.ts` - the one place that decides what is a Problem, an Issue and Active, for every
  view and filter.
- `core/output-advice.ts` - advice on how outputs are configured: dashboard only, never a status.
- `features/render.ts` - which panel shows, and the selected pipeline with its outputs list;
  `features/pipeline-list.ts` the left column, `features/list-drag.ts` what the drags of both lists share.
- `core/overview-model.ts` (drawn by `features/overview-view.ts`) and `core/status-grid.ts` (drawn by
  `features/status-view.ts`) build the Overview and the Status view.
- `core/backup-input.ts` and `features/backup-tabs.ts` - the Main, Backup and Video tabs, the
  On backup / On video badge and the Switcher card.
- `features/navigation.ts` - what the URL has open (a pipeline, a view or the Overview) and the one
  way to open another.
- `features/restart-lock.ts` - the pause after a restart, for every Restart button of a shared encode
  or Switcher.
- `core/output-form.ts`, `core/destination.ts` and `core/srt.ts` - the output form, filled by
  `features/editor.ts`, which also draws the Log and History windows.
- `core/config-payload.ts` is Settings' Copy / Paste configuration and a group's Copy / Paste,
  `core/output-payload.ts` the outputs' Copy / Paste. Every Copy and Paste goes through
  `copyText` and `readClipboard` in `core/utils.ts`, which work over plain HTTP.
- `core/name.ts` - the server's bounds on a name, for the dashboard's own checks.
- `core/chart-view.ts` and `features/time-charts.ts` - every time chart.
- `core/hints.ts` - the "Hint:" lines for known errors and alert codes.

Dashboard code cannot import backend code: a rule both need is worked out on the server and sent.

## Tests, scripts and packaging

- `test/helpers/`: `http.ts` (request and response doubles), `verdicts.ts`, `freshImport.ts` (loads a
  module again, for one that reads the environment at load), `waitFor.ts` (waits for a condition).
- `scripts/stack-env.ts` - the test stack's ports and work directory, for every script that uses it.
- `scripts/cdp.ts` - the headless Chrome of the test stack, started when needed, for every script that
  drives the dashboard.
- `scripts/scenario-harness.mjs` - checks, waiting, app API and diagnostics events of the two scenario scripts.
- `scripts/dev-ready.ts` - the readiness gate of `npm run dev`.
- `scripts/rtmp-port.sh` - which RTMP port the installer and the Docker entrypoint write into `srs.conf`.
- `docker/entrypoint.sh` keeps the readiness ordering of the systemd units. The media binary pins are
  in the `Dockerfile`, `scripts/server-install.sh` **and** `scripts/dev-server-install.sh`: bump all three. FFmpeg is our own build:
  `scripts/build-ffmpeg.sh` applies `scripts/ffmpeg/*.patch`, and `.github/workflows/ffmpeg.yml` releases it.
- The org site (`live-miracles.github.io`) renders `README.md` and `docs/`; link between pages
  with relative `.md` links.
