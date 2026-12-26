# Code map

Which file owns what, for finding where a feature or rule lives before searching. Navigation
only: correct an entry when a change makes it stale, and add one only for a new module.

- `src/index.ts` - app bootstrap: middleware, auth gate, route registration,
  service wiring, graceful shutdown.
- `src/services/jobs.ts` - the Job module ([ADR 0010](../adr/0010-one-job-module-runs-every-long-running-ffmpeg.md)):
  one FFmpeg process per Job (id `output:<outputId>`, a number never reused), the whole lifecycle. A 1 s
  `reconcile()` compares what each owner declares with what runs (by id and spec value; a
  label change never restarts), start/stop/retry with one back-off policy, the same-destination
  wait (a start waits while another Job's exiting process still publishes there),
  stall/socket/memory watchdogs (a socket or stall restart first reads the input's stream
  into the History and event, and a no-input or stall restart notes an input fault that the
  health poll takes with `takeInputFault`), timestamp-warning bursts and warning episodes, and
  the History writes. `outputSockets.ts` parses `ss` for destination socket health;
  `jobSourceDescription.ts` describes what a stuck Job was reading (the stream and its readers in SRS or
  Goryu, the upstream Job) for that record.
- `src/services/outputs.ts` - the outputs owner of the Job module and the output service facade:
  declares one Job per output row from `desired_state` (spec: URL and encodings; label: name),
  plans its FFmpeg command and source (input, or the shared encode's Job), `restart()` and `retire()` (stop for good before
  a row is deleted), a manual Start's History.
- `src/services/outputDesiredState.ts` - the one place a person or the
  destination policy changes what an output should be doing: `wantRunning` (desired-running,
  then start, back to desired-stopped if the start throws) and `wantStopped` (desired-stopped, then
  stop). `retire()` is the third, for an output about to be deleted. It also has the one "in use"
  rule (`isOutputInUse`, `pipelineBusyReason`) behind every route that refuses a change while an
  output, shared encodes included, is wanted running or its process has not finished; the
  dashboard's buttons read the same rule (`outputInUse` in `public/ts/core/pipeline.ts`).
- `src/services/renditions.ts` - the shared-encode owner of the Job module (the pattern a
  derived owner follows): no rows; it declares `encode:<pipelineId>:<recipe key>` Jobs from the
  saved outputs (two or more with a recipe and one wanted running, or still read, or within
  the 15 s idle grace), restarts the readers when an encode fails (`failDependents`), and
  restarts one for the operator. `src/utils/renditions.ts` has the recipe rules
  (`encodeRecipe`, and `sharedRecipe`, which also needs two outputs with the recipe), naming
  and the encode id (`sharedEncodeId`, `parseSharedEncodeId`); `src/utils/jobId.ts` the Job id
  formats; `src/utils/lastError.ts` the last-error text of a Job's History. The dashboard twins
  are in `public/ts/core/renditions.ts`.
- `src/services/switcher.ts` - the Switcher: one copy FFmpeg per pipeline with
  backup on, republishing the on-air input (`<key>` or `back_<key>`) onto the Switcher stream `swch_<key>`. It
  is a `JobOwner` of `services/jobs.ts` (job id `switcher:<pipelineId>`, `utils/jobId.ts`), whose
  source is `direct` (it reads its own stream, gated only by the owner's `list()`, not by the
  pipeline source's readiness), so supervision, back-off, watchdogs and History are the Job's.
  `createSwitcher` takes the runner and the clock; it owns the switch (`jobs.restart`: stop,
  wait for exit, start), `retire`/`resume` for a pipeline being deleted, the epoch and the last process's
  end (`onExit`) behind `-output_ts_offset`, and `stream` (which input and protocol the running process carries, since when, and
  whether it is ready; SRS's own protocol is not trusted, it keeps the first publisher's).
  `buildSwitcherArgs` and `isSwitcherFfmpegArgs` are in `utils/ffmpeg.ts` (the
  latter finds orphans at startup, `killOrphanedSwitchers`). `health.ts` shows its state as
  `switcher` and the mismatch advice (`pipelineInputs.mismatch`) as `inputMismatch`, and asks it
  to restart when SRS does not serve the Switcher stream; it raises `switcher-failing`. The routes are in
  `api/pipelines.ts`; `scripts/test-switch.mjs` is the acceptance run on the test stack.
- `src/services/pipelineSource.ts` - the one place that knows what a pipeline's outputs, shared
  encodes and default preview read (the main input, or with backup on the Switcher stream) and
  whether it is ready (`waitsForSwitcher`: the input is live but the Switcher is not carrying it,
  which `jobs.ts` re-checks faster and does not count as a stall).
- `src/services/autoSwitch.ts` - the `autoSwitch` setting's rules: once per pipeline per health
  poll, `health.ts` calls `evaluate` (after `pipelineInputs.observe`, before the input
  lifecycle), and it asks the Switcher for `requestAutoSwitch`. Holds the wait and the once-a-minute
  bound in memory, takes the comparison of the two inputs from `pipelineInputs.mismatch`, and raises the
  `input-auto-switched` alert (`alerts`). The constants (`AUTO_SWITCH_*`) are not configuration.
- `src/services/health.ts` - the 5 s poll behind `/api/health`: SRS and Goryu state,
  alerts, the per-minute diagnostics snapshot. It reads state from these modules:
  - `liveStreams.ts` is the one place that says whether an input is live, from the two servers
    that carry them (SRS for RTMP, Goryu for SRT), with its publisher, bitrate and readers. It
    answers for a stream name and an input type, from that type's server alone, and says when the
    server cannot be read. The modules below are given its answer.
  - `ignoredPublishers.ts` finds each input's encoder on the other protocol, for the
    `ignored-publisher` issue (`utils/inputStatus.ts`), and records its start and end. It has no path to an output.
  - `inputLifecycle.ts` keeps each pipeline's input between polls (connect and
    disconnect transitions, publisher and format changes, the frame-rate, keyframe and
    flapping alerts) and acts on them through the output service, the probe scheduler and
    `inputState`. A new publisher whose probed format differs from the last one restarts
    the running outputs, and so does a switch to an input of the other type (`restartRunningOutputs`).
    It follows the on-air input (a switch is neither a disconnect nor a reconnect), and with backup
    on it restarts outputs for a format or type change only once the Switcher carries the
    changed input.
  - `probeScheduler.ts` owns each publisher's ffprobe lifecycle: when to probe, the
    retries, the once-per-publisher keyframe check, the one re-probe an output watchdog asks
    for (`suspect()`, read from `jobs.ts`'s `takeInputFault` by `inputLifecycle.ts`), and
    cancelling it all when the publisher changes (`mediaProbe.ts` is the runner and parser).
  - `inputState.ts` holds each pipeline's readiness (live, and its server readable) and resolution, and builds pull URLs from the input type.
    It, `inputLifecycle.ts` and the probe scheduler describe the on-air input only (with backup off,
    the main input), which verdicts, restarts and alerts follow.
  - `pipelineInputs.ts` is the same for the two inputs of a pipeline with backup on
    (`<key>`, `back_<key>`): per (pipeline, input) whether it has a publisher on its
    type, an ffprobe result and Goryu's status for its stream id, and how each input last
    looked, for `mismatch` (the one comparison of two inputs, `utils/inputShape.ts`). It is a separate
    module on purpose, so it cannot change what the on-air observation does: it restarts
    no output, sets no verdict and writes no pipeline log line. Its probes are two more
    `probeScheduler` instances (`keyframeChecks: false`, no feed to the format-restart rule),
    run only for pipelines with backup on. `health.ts` creates it, calls `observe` once per
    pipeline per poll and exposes it as `pipelineInputs`. `utils/inputKeys.ts` is the one
    place that tells a stream name's three forms (plain, `back_`, `swch_`) apart
    (`matchStreamName`; `onAirStreamName`, `switcherStreamName`, `allStreamNames`) and which type an input has (`inputTypeOf`, `onAirInputType`): the hook, the key kicks, the restream loop check and the plays' key
    labelling use it.
  - `legTracker.ts` keeps each pipeline's SRT legs between polls (the group's size, which
    legs stopped delivering, health, history, and the pipeline-log lines for a leg joining, leaving or
    changing health: `utils/legLog.ts` has their wording, rate limit and the 30 s recovery hold);
    `utils/srtLinkAlerts.ts` holds the pure SRT
    link rules (the per-interval alerts, a leg's one-minute health thresholds, and `linkGrowth`, the
    one rule that turns two polls of a link's counters into growth: a counter that went down
    restarted, so its new value is the growth; `srtRecent.ts` shares the reset test);
    `utils/srtRecent.ts` keeps the 10-minute loss/retransmit/drop counts behind `recent`
    in the health payload; `utils/relayErrorLog.ts` turns Goryu's per-stream `lastError`
    into merged pipeline-log lines.
  - `utils/pipelineHealth.ts` puts one pipeline's input and SRT link blocks together from what the
    poll read (`buildPipelineHealth`: the displayed media, the leg join). Pure: the poll
    keeps every call with a side effect and its order.
  - `hostMonitor.ts` turns the host's memory, CPU (busy and pressure) and disk readings into
    host alerts (warning from 70%, error from 90%, which `/api/health` carries as `hostAlerts`
    for the banners and the top bar's colours) and Server events (readings are injectable).
  - `utils/standbyInput.ts` is the rule for the standby input's alerts on its pipeline
    (`standby-input-dropped`, `standby-input-failing`; `pipelineInputs.ts` has the time it stopped).
  - `utils/alertHold.ts` keeps each SRT interval alert in the payload for 30 s, so the status
    it sets stays on screen.
  - `utils/alertEpisodes.ts` turns each pipeline alert's run of polls into one started and one
    ended diagnostics event (it ends after 6 quiet polls) and gives the alert its `sinceMs`, the
    episode's start; the rules raise alerts without one.
  - `healthDiagnostics.ts` trims each pipeline's health for the per-minute snapshot event.
  - `utils/healthVerdicts.ts` works out the verdict (status and issues) of every saved input
    and output for `/api/health`, from the rules in `utils/outputStatus.ts` and
    `utils/inputStatus.ts` (the only copy: the dashboard shows the result); one that throws is
    unknown and logged, never a failed response.
- `src/services/resourceUsage.ts` - samples the host's CPU, RAM, disk and network and the CPU/RAM
  of this server, SRS and Goryu on timers, and keeps 24 hours of history (`createResourceUsage`;
  the readers and the clock are injectable). `api/metrics.ts` only serves it; the health poll's
  diagnostics snapshot and CPU suspects read the same samples. `utils/procStats.ts` has the
  readings, including `watchedFilesystems`, the one rule for which disks the dashboard figure
  and the host disk alert look at.
- `src/services/keyVaultReporter.ts` - the Key Vault status report (60 s heartbeat, on a change
  at most every 10 s; no retries (the next heartbeat is the retry), one log per failure episode; reads its link from the
  `keyVault` setting and applies a change at once, `reconfigure()`; `status()` says whether the reports
  get through, worded by `utils/keyVaultStatus.ts`, served by `api/settings.ts` and shown by
  `public/ts/features/key-vault-status.ts`); `utils/keyVaultConfig.ts`
  validates and reads that setting (`api/settings.ts` saves it, `api/config.ts` shows it without
  its secrets); `utils/keyVaultPayload.ts`
  builds the payload (destination hash, message redaction, one entry per output and one per
  pipeline input); `utils/outputStatus.ts` and `utils/inputStatus.ts` are the status rules (see
  `healthVerdicts.ts` above) plus the state the report sends from them.
- `src/services/supportBundle.ts` - the support bundle: the lists of what goes in (host commands,
  state fields), collecting it into a private folder, streaming `tar`'s archive, and cleaning up
  however it ends. `api/supportBundle.ts` only serves it.
- `src/services/srtRelay.ts` (Goryu's status, read by the health poll through `refresh`: streams, readers, and each publisher's session id, which Goryu does not report, and its 30 s bitrate; a plain SRT input is presented as one link), `preview.ts`
  (HLS previews with a keepalive TTL),
  `rejectedPublishes.ts`.
  `src/utils/logThrottle.ts` is the shared "log the first, count the rest" rule (rejected
  publishes, shared-encode reconcile errors); `utils/pipelineLog.ts`
  writes a pipeline log line without letting a failure break the caller, and reports the
  failures to the journal through it.
- `src/api/*` - REST routes (`utils/parseId.ts` reads the numeric ids in their paths); `errors.ts` is the JSON error handler (also on the hook app). `securityHeaders.ts` has the
  response headers on every dashboard answer and the refusal of cross-site writes. `events.ts`
  serves the Logs page's Events table, which `utils/activityFeed.ts` merges on request from the
  pipeline log lines, each output's History and the Server events. `srs.ts` has the SRS `on_publish`/`on_play` hooks and Goryu's `publish_hook` endpoint, which share one set of stream key rules (`ruleOnKey`; the protocol
  is not part of them), and journal log tails (with the connections `rtmp-limit.nft`, the native install's per-source RTMP cap, refused); `auth.ts` login/sessions. `src/setPassword.ts` is the set-password command
  (`scripts/server-set-password.sh`, and the installer on a fresh database).
- `src/utils/destination.ts` is the output destination policy (blocked and loopback hosts,
  the reserved `internal` app, `ownIngestKey`: the stream key a destination publishes into on
  this server); `restreamLoop.ts` uses it to find an output that feeds its own pipeline's
  input, directly or through other pipelines (the startup re-check stops a running one). The outputs API does not refuse it: the dashboard marks it
  on the card (`restreamLoops` in `core/output-advice.ts`).
- `src/utils/avDesync.ts` is the rule that tells an FFmpeg stuck out of sync (`jobs.ts` restarts it)
  from a harmless flood of timestamp warnings.
- `src/utils/ffmpeg.ts` builds FFmpeg arguments and the minimal environment every
  FFmpeg/ffprobe child gets (`ffmpegEnv`); `ffmpegCheck.ts` is the startup check of the
  build's protocols, encoders and filters; `appConfig.ts` reads
  `bunryu.json` (watchdog defaults, the optional `key_vault` block; path overridden by `BUNRYU_CONFIG`, which the installed unit sets to `/etc/bunryu/bunryu.json`); `configCheck.ts` / `startupGate.ts` read
  the three config files first thing at startup and exit 78 if one is missing or invalid; `srtPassphrase.ts` generates a new SRT passphrase and writes it to `goryu.json` (Settings reset); `diagnostics.ts` is the rotated JSONL
  writer and the loop failure reporter; `srs*.ts`/`relayConfig.ts` generate and
  read SRS and Goryu config; `utils/srs.ts` is the SRS HTTP API client (streams, clients, kick,
  summaries, version) and the pull/publish URLs, and its `SrsApi` is the slot the health poll
  takes, so a test says which streams and clients SRS has instead of faking `fetch`.
- `src/db/` - SQLite schema and access (History lives in the `job_history` table keyed by
  Job id; an output's `lastError` is derived from it).
  A pipeline's stream key (32 random hex characters) is a column of `pipelines`, made when it is created and
  replaced by `POST /api/pipelines/:id/regenerate-key`; when a key stops being a pipeline's (replaced or
  deleted), `api/pipelines.ts` disconnects its publisher with `utils/boundedKick.ts`, the bounded kick
  (one sweep at a time, one kick per stream per window) the SRS hooks also use for refused publishers;
  it kicks the plain key and the `back_` and `swch_` names. A pipeline's input settings
  (`main_type`, `backup`, `backup_type`, `auto_switch`), with the defaults in `utils/inputSettings.ts`, and its on-air input (`on_air`) are columns too; `POST /api/pipelines/:id`
  changes the settings only while no output is in use.
- `public/input.css` - the dashboard's design tokens (`light-dark()` pairs, in the style of
  Linear) and its few components (`btn`, `badge`, `input`, `modal`, `tabs`, `table`, `banner`),
  compiled by Tailwind to untracked `public/output.css`; there is no component library.
  `public/ts/features/theme.ts` is the navbar's light/dark toggle (`theme-init.ts` applies it
  before first paint; `login.ts` is the login page).
- `public/ts/` - dashboard TypeScript, compiled to untracked `public/js/`. The
  Content-Security-Policy allows no inline script or handlers: markup names its handler in a
  `data-click`, `data-input`, `data-change` or `data-paste` attribute, wired in
  `features/dashboard-entry.ts`.
  `core/status.ts` shows the server's verdict on an output or input (`toStatusVerdict` adds the
  hints to what `/api/health` sends; there are no rules in the dashboard) and has the display
  helpers (colour, error line, bitrate to show); the Overview, the pipeline panel, the output
  cards and the Issues filter read `view.verdict`, which `parsePipelines` sets.
  `core/relay-status.ts` is the same for a pipeline's SRT link (`relayHealth`: its
  status with the issues behind it, given the clock; the leg health colour and label).
  `core/problems.ts` is the one place that decides what is a Problem and what status a pipeline's
  dot shows (`pipelineProblems` per pipeline, `groupProblems`,
  `outputProblem`): the input half is the verdict raised to the SRT link's warning or error, a
  Problem is a warning or error status (not advice, not the error a stopped output keeps),
  what the Issues filters keep (`hasIssue`, `outputHasIssue`: a Problem or advice) and what is
  Active (`active`, `outputIsActive`), and the sidebar, Status view, Overview and Outputs list only draw its answer;
  `core/status-grid.ts` builds the Status view's cards, dots (and a pipeline's shared-encode dots, apart from the outputs), groups, counts, problem list and the All / Active / Issues tabs
  (and the count behind its red Rejected publishers card)
  (`features/status-view.ts` draws it, in parts replaced only when their HTML changed);
  `core/overview-model.ts` is the same for the Overview (`buildOverviewModel`: each table's
  rows under the All / Active / Issues filter and the search boxes, its counts and empty-state
  sentence, the chip totals and the System usage sums; `features/render.ts` only draws the
  HTML), on top of `core/problems.ts` and the search and label helpers in `core/overview-filter.ts`;
  `core/chart-view.ts` is what a time chart shows (its range and position, moving and zooming,
  the samples thinned to one low and high per pixel, holes, time labels);
  `features/time-charts.ts` draws it, with the pointer's value and the controls, for the
  Overview, the Status view and the SRT details modal;
  `core/leg-history.ts` is that modal's leg history (`createLegHistory`: loaded whole, then
  grown by each poll; fetch is injected);
  `core/support-bundle.ts` is the Server Logs button's support bundle download (busy state,
  refusal and broken-download messages, cancel; fetch and saving are injected, and
  `features/support-bundle.ts` has the DOM half);
  `core/events.ts` is the Events table's display rules (first line of a long message, order,
  filter).
  `core/backup-input.ts` is the pure rules of a pipeline with backup on (the Main and Backup tabs and
  their dots, `inputTabView`, which turns a tab into the view of that input, the Switch button and
  its confirmations, the advice lines `pipelineNotices`, the Overview inputs table's rows `inputLines`, the Switcher card's row and the settings
  fields' state); `features/backup-tabs.ts` draws the header badge, tabs, Switch button and
  Switcher card, and `features/editor.ts` makes the switch, Restart and History calls. The
  server's per-input data is `pipelines[id].inputs` (`services/health.ts`, `backupInputHealth`)
  and `verdicts.backupInputs`; `utils/pipelineHealth.ts` has `switchHint`.
  `core/pipeline.ts` builds a pipeline's `renditions` (its shared encodes, from
  `health.pipelines[id].sharedEncodes`) and decides which pipeline alerts belong to the input (`INPUT_ALERT_CODES`);
  `features/shared-encodes.ts` renders the Shared encodes card. The Overview's Pipeline processes
  table is `ProcessRow` in `core/overview-model.ts` (an output row shape plus `kind` and `label`;
  a new kind of process adds its rows there and its buttons use `data-process-action`) and
  `render.ts`.
  `core/pipeline-sections.ts` is the sidebar's order (groups by position, pipelines in the dragged order,
  the ungrouped last), which the sidebar and the pipeline dropdowns (an output's destination pipeline, the
  Logs events filter) all take from `pipelineSections`.
  `features/pipeline-groups.ts` has the sidebar's add, rename and delete for pipeline groups
  (each saved at once through the bulk groups endpoint; reordering is drag-and-drop in `render.ts`).
  `core/config-payload.ts` and `features/config-copy.ts` are Settings' Copy / Paste configuration
  (every group, pipeline and output to another instance): the clipboard format, the plan (match by
  name, an existing pipeline keeps its group, new ones are created with keys of their own) and
  the calls that apply it.
  `core/publish-modes.ts` has the Publish card's rows for an input's type, with the secrets masked.
  `core/destination.ts` and `core/srt.ts` are the output form's rules between its fields and the
  stored destination URL, both ways (server presets, the SRT fields), without the DOM.
  `core/output-form.ts` is the output modal's rules without the DOM (`addOutputForm` and
  `editOutputForm`: what it opens with, prefilled from the pipeline's last output or a saved
  one; `submitOutputForm`: the payload Save sends, or the fields that are wrong; `saveLabel`:
  "Save & restart" when the edit changes the destination or an encoding of an output in use); `features/editor.ts` reads and fills the fields. It also draws the log windows: a pipeline's
  **Log** (`showPipelineLogs`, from `/api/pipelines/:id/logs`; the badge colour is the severity
  `src/utils/activityFeed.ts` gives each `PipelineLogEvent`) and an output's **History**.
  `core/output-payload.ts` reads what the output Copy / Paste buttons put on the clipboard (a
  list for a pipeline, one output or a bare URL for the form) and returns the outputs or the
  message to show, and `splitNewOutputs`, which sets aside the pasted outputs whose destination the pipeline already has (Paste appends, never replaces); `core/ansi.ts` turns an SRS log line's colour codes into spans for the Logs terminals.
  `core/media-spec.ts` formats the one-line video/audio descriptions the Overview
  and the pipeline panel's input stats share.
  `core/output-media.ts` works out what a running output or shared encode sends (video from its
  encoding, audio copied or re-encoded to AAC stereo 48 kHz, as `src/utils/ffmpeg.ts` does) for
  the Overview's stream specification.
  `core/audio-encoding.ts` reads and labels an output's `audioEncoding` (track, audio channel).
  `core/audio-meter.ts` has the preview meter's level maths (peak dBFS, release
  fall-off), ported from live-gallery.
  `core/output-advice.ts` is the advice about how an output or pipeline is configured (a
  destination another output uses, a restream into a pipeline here on a key or over a protocol it does not read, audio settings that do not suit the input): pure, dashboard-only, never part of a status or of the Key Vault report.
  Every line is one yellow line on the output card, and a "notice" elsewhere (`adviceByOutput`: a
  yellow outline round the output's dot on the Status view and the Overview, the lines in its
  tooltip and Issues cell): it tints neither the card nor a dot's colour and reaches no pipeline
  badge, count or Problem;
  `core/outputs-filter.ts` has the Outputs list's filter, All / Active / Issues tabs and their
  counts (`outputProblem` in `core/problems.ts` says what counts as a problem);
  `core/pending-outputs.ts` keeps an output's Start/Stop button disabled from the click until the
  operation and its refresh end, however they end (`whilePending`);
  `core/alert-sound.ts` decides which changes between polls beep;
  `features/sound-alerts.ts` is the navbar bell and volume and plays the beeps.
  `features/status-tooltip.ts` is the gradient of every two-half status dot and the hover text
  of the pipeline list's (the SRT input card and a shared encode row list their problems on the card).
  `core/hints.ts` maps known FFmpeg errors, warnings and alert codes to the
  one-line "Hint:" advice under them.
- `test/*.test.ts` unit tests and `test/integration/` API tests (`npm test`). They are
  TypeScript, type-checked with `strict` by `tsconfig.test.json` (`npm run typecheck`), so a fake
  that stops matching its real interface fails there. `test/helpers/freshImport.ts` loads a module again with its relative imports (ESM has no
  `require.cache` to clear), for a test that sets the environment a module reads at load;
  `test/helpers/http.ts` is the shared
  request/response double for the API tests; `helpers/verdicts.ts` adds verdicts to fixtures.
- `scripts/stack-env.ts` - the test stack's ports and work directory (`PORT_OFFSET`, `WORK`), read by `scripts/test-stack.sh`,
  the scenario scripts and the review-dashboard-messages tools. `scripts/build-bonded-caller.sh` builds the
  bonded SRT test encoder that `scripts/test-faults.mjs` uses.
- `scripts/dev-ready.ts` - development stack preflight and control-plane readiness gate before SRS and Goryu start.
- `Dockerfile`, `compose.yaml`, `docker/entrypoint.sh` - single-container image
  for evaluation; the entrypoint supervises the app, SRS and Goryu with the
  same readiness ordering as the systemd units. Media binary pins mirror
  `scripts/server-install.sh`; bump both together. `docker/README.dockerhub.md`
  is the Docker Hub description (synced by `.github/workflows/docker.yml`).
- `GLOSSARY.md` is the project's vocabulary (use its terms, not the `_Avoid_` ones); `docs/adr/`
  has the short decision records and `docs/agents/` the notes the engineering skills read.
- `README.md` is a short pitch, feature list and quick start; everything else
  lives in `docs/` (numbered section folders of numbered pages, index in
  `docs/README.md`). Link between pages with relative `.md` links. The org
  site (`live-miracles.github.io`, `/projects/bunryu/`) renders the README
  and `docs/`; this repo publishes no Pages site of its own. `.github/assets/`
  holds the dashboard screenshots the README uses. `docs/superpowers/` and
  `docs/srs-runtime-forward-plan.md` are local, gitignored planning notes.
