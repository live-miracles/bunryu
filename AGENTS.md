# Agent Guide

## Project overview

Bunryu is a Linux streaming-forwarding server. It accepts live inputs
over RTMP and SRT, manages them as pipelines, and forwards each pipeline to
multiple RTMP and/or SRT destinations.

The system is built around:

- SRS for RTMP/SRT ingest and publish authorization hooks.
- `goryu` for bonded SRT ingress.
- A Node.js + TypeScript control plane with a REST API and dashboard.
- FFmpeg processes for output forwarding, previews, media probing, and
  optional audio/video processing.
- SQLite for persistent pipelines, outputs, stream keys, and settings.

The application also supports simple output encoding profiles, including
passthrough/copy mode, video transcoding profiles such as 720p and 1080p,
vertical rotation, and configurable audio processing. The video transcoding
profiles (`720p`, `1080p`, `vertical_rotate`) are low priority: they are kept just
in case and are rarely used, so don't spend effort extending or optimizing them or
use them in examples; copy mode and audio track selection are the common cases.
When they are used, `720p` down-converts a 1080p input, `1080p` down-converts a 4K
input and `vertical_rotate` is applied to a 1080p input, so measure and document
them with those inputs.

## Intended capacity

These are the recommended operating ceilings described in
`docs/1-getting-started/1-introduction.md`,
not targets to exceed. None is enforced in code: the operator sizes the host, and
only the stream key count (`stream_key_count` in `bunryu.json`, default 100) bounds
the number of inputs:

| Resource | Intended maximum |
|---|---:|
| Input pipelines | 50 |
| Output forwards | 500 total (shared encodes are not counted) |
| Distinct concurrent custom/transcoding encodes | A few at a time |
| Concurrent dashboard clients | Approximately 10 |

Most outputs should use `copy` mode. Copy-mode outputs are comparatively cheap,
while custom video encoding is expensive on a GCP `n2` with the 50 fps production
feeds: about 2 vCPUs for `720p` and 1.2 for `vertical_rotate` from a 1080p input,
and `1080p` from a 4K input needs about 6 and does not keep up on 4 (see
`docs/1-getting-started/4-sizing.md`). Outputs of one pipeline with the same
video encoding and single audio track share one encode.
Host CPU, memory, network capacity, and the number of FFmpeg processes are
expected to become limiting factors before the API or dashboard at the upper
end of the supported envelope.

Do not raise these figures or add resource-intensive defaults without
considering the effect on all active pipelines, copy outputs, the dashboard,
and the control plane.

## Highest priority: stability and reliability

Reliability is the primary product requirement. Changes should preserve a
server that can run continuously through long live events and should favor
safe degradation over a broad feature set.

In particular:

- The server and its managed processes must not crash because one input,
  output, FFmpeg process, malformed request, or external service misbehaves.
- A failed or stalled output should be isolated and recovered automatically
  where safe; it must not take down unrelated pipelines or outputs.
- Service restarts and machine reboots should recover into a usable state
  without manual intervention. Preserve persistent configuration and make
  startup ordering explicit.
- Readiness must be distinguished from liveness. Do not allow SRS to accept
  publishes before the control plane and its required hooks are ready.
- Watchdogs, retry loops, and automatic restarts must be bounded and
  observable. Avoid restart storms, tight polling loops, and unbounded process
  or memory growth.
- Output and input state should remain accurate across disconnects, crashes,
  restarts, and reconnects. Do not leave stale running state in the database
  or dashboard.

**Design for robustness first, performance second.** This holds most for the
output FFmpeg management (`src/services/outputs.ts`): keep it simple and plain so
there is less to break. It must never reach an invalid state:

- an output's FFmpeg started more than once (two processes for one output);
- an output that should be running but was never started, or is not being retried;
- an output shown as stopped (database or dashboard) while its process still runs,
  or shown as running when it is not.

Unless there is a very good reason, written down in
`docs/4-reference/3-design-decisions.md` or an ADR (see
[ADR 0001](docs/adr/0001-robustness-before-performance-in-output-management.md)), pick the plain implementation with fewer
states, fewer moving parts and fewer places to break over a faster or cleverer
one. Change the start/stop/restart/retire paths in small steps, each covered by a
test of the ordering it relies on. The dashboard is less critical: a UI bug is
cheaper than a wrong output state, so ordinary refactoring judgment applies there.

## Diagnostics and logging

Every failure or recovery path should leave enough evidence to explain what
happened after the incident. When adding or changing behavior:

- Emit structured, timestamped diagnostics for process starts, exits,
  restarts, input/output transitions, SRS and relay transitions, watchdog
  actions, and important media or timestamp warnings.
- Include useful context such as pipeline/output identifiers, exit status,
  reason, relevant configuration or threshold, and the final FFmpeg stderr
  tail when available. Logs are private, so they are not redacted: stream
  keys, destination URLs and passphrases may appear in them (see the
  pre-commit rule on never committing them).
- Bound the volume of any warning that can repeat per packet or per frame
  (FFmpeg timestamp warnings are grouped per output into first-of-kind events,
  periodic summaries and a recovery event; a pipeline alert covers faults
  shared by several outputs). Count every suppressed line so totals stay exact.
- Keep normal-operation logs useful and avoid treating known benign disconnect
  noise as an incident. Document unavoidable upstream noise and filter or
  classify it where appropriate.
- Preserve enough history for post-incident investigation. Production uses
  journald plus rotated diagnostics under
  `/var/lib/bunryu/diagnostics/`; respect retention and size caps.
- Do not silently swallow errors. If an error is intentionally tolerated,
  record the decision and the resulting degraded state.

## Operational boundaries

The production deployment uses three systemd services: SRS, the shared Goryu
relay, and the Node.js dashboard/API. The Docker image runs the same
three processes in one container for evaluation. Keep service boundaries and
loopback-only internal endpoints intact. Public ingest is provided through
RTMP/SRT ports; internal SRS and relay status APIs should not be exposed.

Changes to process supervision, startup, shutdown, watchdog behavior,
configuration, or diagnostics are high-risk and should be tested for:

- clean startup and readiness ordering;
- input disconnect and reconnect;
- output failure, stall, OOM, and restart;
- simultaneous pipelines and many copy-mode outputs;
- service restart and host reboot recovery; and
- useful logs and state after each failure.

`scripts/test-stack.sh` starts an isolated local stack (own SRS, control plane
and fresh database, with a fake output ffmpeg that can emit an FFmpeg
timestamp-discontinuity flood) that does not touch a developer's own
`npm run dev`; use it to exercise these paths and the dashboard end to end.
`scripts/test-faults.mjs` runs fault scenarios on it with real destinations (a frozen
one, one that never reads, one that refuses connections, output churn, a publisher
outage, an SRS crash, SRT destinations that fail, a CPU-saturated host, and a soak with 50 healthy outputs).
`skills/run-bunryu/SKILL.md` documents both.

Prefer small, reversible changes.

**Documentation is part of every change.** When you add a feature or change
behavior, architecture, capacity, supported protocols or operational guarantees,
find every doc page that describes it and update it in the same change. Search
`docs/` and `README.md` for the feature's name, and check these places:

- **`docs/2-usage/`** for what users see and do: publishing, outputs, preview.
- **`docs/3-operations/`**:
  - security, configuration (`bunryu.json` keys), reliability (watchdogs and
    recovery);
  - the [security review](docs/3-operations/6-security-review.md), the document
    handed to security reviewers: when a change adds, weakens or removes a control, or
    accepts a new risk (a default, an open port, a trust assumption), update its tables
    and its "Points a review may raise" section, and keep it professional: reasons and
    mitigations, no change history;
  - known issues: add workarounds, and remove entries that no longer apply.
- **`docs/4-reference/1-api.md`** for any added or changed route, request body or
  response.
- **`docs/4-reference/3-design-decisions.md`** when you choose or reject an
  approach, a component or an upstream feature. Record the decision, the reasons,
  the evidence (measurements, test results), and when to revisit it.
- **`docs/1-getting-started/`**:
  - the introduction for capacity limits or the architecture diagram, and
    `4-sizing.md` for measured CPU/RAM costs and example machine sizes;
  - install and Docker for install steps or pinned components.
- **`README.md`** only when the pitch, feature list or install steps change.
- **This guide's code map** when you add a module or a code map entry goes stale.

Remove or correct text that the change makes wrong; don't just append. A stale
statement is worse than a missing one.

**Keep the docs lean.** They have two audiences and nothing else:

- **Users** learning what the app does and how to use it. Say what a feature is
  and the steps to use it; leave out implementation detail.
- **Developers** learning why the system is the way it is. Record the real
  problem we hit and why a watchdog, parameter, threshold or alert exists, backed
  by data (an incident, a measurement, a test showing the case it catches and the
  failure it prevents). That goes in `docs/4-reference/3-design-decisions.md` and
  the reliability and sizing pages. A parameter or alert with no recorded reason
  gets removed or questioned later.

Don't add changelog-style narration, speculative options, repeated explanations
or text that restates the code. Say each thing once, in the page it belongs to,
and link to it from elsewhere.

CI fails on a broken relative link or anchor in `README.md` or `docs/`, and on a
docs page that `docs/README.md` does not link to. The checker is
`scripts/check-docs.js` in the org site repository (`live-miracles.github.io`);
with a sibling checkout, run `node ../live-miracles.github.io/scripts/check-docs.js .`
before committing doc changes.

## Code map

Navigation only; correct an entry when a change makes it stale, and add one
only for a new module.

- `src/index.ts` - app bootstrap: middleware, auth gate, route registration,
  service wiring, graceful shutdown.
- `src/services/outputs.ts` - one FFmpeg process per output: start/stop/retry,
  stall/socket/memory watchdogs (a socket or stall restart first reads the input's
  SRS stream into the History and event, and a no-input or stall restart notes an input
  fault that the health poll takes with `takeInputFault`), timestamp-warning bursts and warning
  episodes, output History writes (including a manual Start); shared-encode readiness, dependents' restart on a
  rendition failure, `restart()` and `retire()` (stop for good before a row is deleted).
  `outputSockets.ts` parses `ss` for
  destination socket health.
- `src/services/outputDesiredState.ts` - the one place a person, the destination policy or the
  shared-encode reconciler changes what an output should be doing: `wantRunning` (desired-running,
  then start, back to desired-stopped if the start throws) and `wantStopped` (desired-stopped, then
  stop). `retire()` is the third, for an output about to be deleted. It also has the one "in use"
  rule (`isOutputInUse`, `pipelineBusyReason`) behind every route that refuses a change while an
  output, shared encodes included, is wanted running or its process has not finished.
- `src/services/renditions.ts` - the shared-encode reconciler (1 s tick): creates
  and removes the rendition output rows, starts them with their first running
  output and idle-stops them after 15 s. `src/utils/renditions.ts` has the recipe
  rules (`encodeRecipe`, and `sharedRecipe`, which also needs two outputs with the
  recipe), naming and URL recognition, and `splitOutputs`, which sets a pipeline's rows into
  operator outputs and shared encodes; the dashboard twins are in
  `public/ts/core/renditions.ts`.
- `src/services/health.ts` - the 5 s poll behind `/api/health`: SRS and relay state,
  alerts, the per-minute diagnostics snapshot. It reads state from these modules:
    - `inputLifecycle.ts` keeps each pipeline's input between polls (connect and
      disconnect transitions, publisher and format changes, the frame-rate, keyframe and
      flapping alerts) and acts on them through the output service, the probe scheduler and
      `inputState`. A new publisher whose probed format differs from the last one restarts
      the running outputs.
    - `probeScheduler.ts` owns each publisher's ffprobe lifecycle: when to probe, the
      retries, the once-per-publisher keyframe check, the one re-probe an output watchdog asks
      for (`suspect()`, read from `outputs.ts`'s `takeInputFault` by `inputLifecycle.ts`), and
      cancelling it all when the publisher changes (`mediaProbe.ts` is the runner and parser).
    - `inputState.ts` holds per-input readiness and protocol and builds the pull URL
      outputs read.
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
    - `utils/pipelineHealth.ts` puts one pipeline's input and relay blocks together from what the
      poll read (`buildPipelineHealth`: the displayed media, whether SRS accepted the relay's
      stream and the publish conflict, the leg join) and builds once per poll the index of local
      SRT outputs that publish into another pipeline's key (`localSrtTargets`). Pure: the poll
      keeps every call with a side effect and its order.
    - `hostMonitor.ts` turns the host's memory, CPU (busy and pressure) and disk readings into
      host alerts (warning from 70%, error from 90%, which `/api/health` carries as `hostAlerts`
      for the banners and the top bar's colours) and Server events (readings are injectable).
    - `utils/streamServing.ts` finds a stream SRS receives but serves to no reader (each
      reader's `send_bytes` in SRS's clients list, readers of this publisher session only),
      for every input and shared encode, and decides when the poll reconnects its publisher
      (`SrsApi.kick`; once per 10 min, 3 in a row), with the alert's wording.
    - `utils/alertHold.ts` keeps each SRT interval alert in the payload for 30 s, so the status
      it sets stays on screen.
    - `utils/alertEpisodes.ts` turns each pipeline alert's run of polls into one started and one
      ended diagnostics event (it ends after 6 quiet polls) and stamps the alert's `sinceMs`.
    - `healthDiagnostics.ts` trims each pipeline's health for the per-minute snapshot event.
    - `utils/healthVerdicts.ts` works out the verdict (status and issues) of every saved input
      and output for `/api/health`, from the rules in `utils/outputStatus.ts` and
      `utils/inputStatus.ts` (the only copy: the dashboard shows the result); one that throws is
      unknown and logged, never a failed response.
- `src/services/resourceUsage.ts` - samples the host's CPU, RAM, disk and network and the CPU/RAM
  of this server, SRS and the relay on timers, and keeps two hours of history (`createResourceUsage`;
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
- `src/services/srtRelay.ts` (relay status; a plain SRT input is presented as one link), `preview.ts`
  (HLS previews with a keepalive TTL),
  `rejectedPublishes.ts`.
  `src/utils/logThrottle.ts` is the shared "log the first, count the rest" rule (rejected
  publishes, cross-protocol refusals, shared-encode reconcile errors); `utils/pipelineLog.ts`
  writes a pipeline log line without letting a failure break the caller, and reports the
  failures to the journal through it.
- `src/api/*` - REST routes (`utils/parseId.ts` reads the numeric ids in their paths); `errors.ts` is the JSON error handler (also on the hook app). `securityHeaders.ts` has the
  response headers on every dashboard answer and the refusal of cross-site writes. `events.ts`
  serves the Logs page's Events table, which `utils/activityFeed.ts` merges on request from the
  pipeline log lines, each output's History and the Server events. `srs.ts` has the SRS `on_publish`/`on_play` hooks
  and journal log tails; `auth.ts` login/sessions. `src/setPassword.ts` is the set-password command
  (`scripts/server-set-password.sh`, and the installer on a fresh database).
- `src/utils/destination.ts` is the output destination policy (blocked and loopback hosts,
  the reserved `internal` app, `ownIngestKey`: the stream key a destination publishes into on
  this server); `restreamLoop.ts` uses it to find an output that feeds its own pipeline's
  input, directly or through other pipelines (key reassignment refuses the move; the startup
  re-check stops a running one). The outputs API does not refuse it: the dashboard marks it
  on the card (`restreamLoops` in `core/output-advice.ts`).
- `src/utils/ffmpeg.ts` builds FFmpeg arguments and the minimal environment every
  FFmpeg/ffprobe child gets (`ffmpegEnv`); `ffmpegCheck.ts` is the startup check of the
  build's protocols, encoders and filters; `appConfig.ts` reads
  `bunryu.json` (watchdog defaults, the optional `key_vault` block; path overridden by `BUNRYU_CONFIG`, which the installed unit sets to `/etc/bunryu/bunryu.json`); `configCheck.ts` / `startupGate.ts` read
  the three config files first thing at startup and exit 78 if one is missing or invalid; `srtPassphrase.ts` generates a new SRT passphrase and writes it to `srs.conf` and `goryu.json` (Settings reset); `diagnostics.ts` is the rotated JSONL
  writer and the loop failure reporter; `srs*.ts`/`relayConfig.ts` generate and
  read SRS and relay config; `utils/srs.ts` is the SRS HTTP API client (streams, clients, kick,
  summaries, version) and the pull/publish URLs, and its `SrsApi` is the slot the health poll
  takes, so a test says which streams and clients SRS has instead of faking `fetch`.
- `src/db/` - SQLite schema and access (output History lives in
  `outputs.last_error` as JSON).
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
  cards and the Problems filter read `view.verdict`, which `parsePipelines` sets.
  `core/relay-status.ts` is the same for a pipeline's relay path (`relayHealth`: the input and
  output halves with the issues behind each, given the clock; the leg health colour and label).
  `core/problems.ts` is the one place that decides what is a Problem and what status a pipeline's
  dot shows (`pipelineProblems` per pipeline, `groupProblems`,
  `outputProblem`): the input half is the verdict raised to the relay's warning or error, a
  Problem is a warning or error status (not advice, not the error a stopped output keeps),
  and the sidebar, Status view, Overview and Outputs list only draw its answer;
  `core/status-grid.ts` builds the Status view's cards, dots (and a pipeline's shared-encode dots, apart from the outputs), groups, counts and problem list
  (and the count behind its red Rejected publishers card)
  (`features/status-view.ts` draws it, in parts replaced only when their HTML changed);
  `core/overview-model.ts` is the same for the Overview (`buildOverviewModel`: each table's
  rows under the All / Active / Issues filter and the search boxes, its counts and empty-state
  sentence, the chip totals and the System usage sums; `features/render.ts` only draws the
  HTML), on top of `core/problems.ts` and the search and label helpers in `core/overview-filter.ts`;
  `core/leg-history.ts` is the SRT details modal's leg history (`createLegHistory`: which
  30-minute window to load, the live window's increments, the page cache and read-ahead, and
  dropping a response a newer request replaced; fetch, clock and tab visibility are injected,
  and `features/srt-bonding-details.ts` only draws);
  `core/events.ts` is the Events table's display rules (first line of a long message, order,
  filter).
  `core/pipeline.ts` splits shared-encode rows out of `PipelineView.outs` into
  `renditions` and decides which pipeline alerts belong to the input (`INPUT_ALERT_CODES`);
  `features/shared-encodes.ts` renders the Shared encodes card.
  `core/pipeline-sections.ts` is the sidebar's order (groups by position, pipelines in the dragged order,
  the ungrouped last), which the sidebar and the pipeline dropdowns (an output's destination pipeline, the
  Logs events filter) all take from `pipelineSections`.
  `features/pipeline-groups.ts` has the sidebar's add, rename and delete for pipeline groups
  (each saved at once through the bulk groups endpoint; reordering is drag-and-drop in `render.ts`).
  `core/config-payload.ts` and `features/config-copy.ts` are Settings' Copy / Paste configuration
  (every group, pipeline and output to another instance): the clipboard format, the plan (match by
  name, an existing pipeline keeps its group, new ones take free keys and then share the last) and
  the calls that apply it.
  `core/publish-modes.ts` has the Publish card's modes (which one the live input is on) and
  its rows, with the secrets masked.
  `core/destination.ts` and `core/srt.ts` are the output form's rules between its fields and the
  stored destination URL, both ways (server presets, the SRT fields), without the DOM.
  `core/output-form.ts` is the output modal's rules without the DOM (`addOutputForm` and
  `editOutputForm`: what it opens with, prefilled from the pipeline's last output or a saved
  one, and locked while the output runs; `submitOutputForm`: the payload Save sends, only the
  name for a running output, or the fields that are wrong); `features/editor.ts` reads and fills the fields.
  `core/output-payload.ts` reads what the output Copy / Paste buttons put on the clipboard (a
  list for a pipeline, one output or a bare URL for the form) and returns the outputs or the
  message to show, and `splitNewOutputs`, which sets aside the pasted outputs whose destination the pipeline already has (Paste appends, never replaces); `core/ansi.ts` turns an SRS log line's colour codes into spans for the Logs terminals.
  `core/media-spec.ts` formats the one-line video/audio descriptions the Overview
  and the pipeline panel's input stats share.
  `core/output-media.ts` works out what a running output or shared encode sends (video from its
  encoding, audio copied or re-encoded to AAC stereo 48 kHz, as `src/utils/ffmpeg.ts` does) for
  the Overview's stream specification.
  `core/audio-meter.ts` has the preview meter's level maths (peak dBFS, release
  fall-off), ported from live-gallery.
  `core/output-advice.ts` is the advice about how an output or pipeline is configured (a
  destination another output uses, audio settings that do not suit the input, a stream key
  two pipelines share): pure, dashboard-only, never part of a status or of the Key Vault report.
  Every line is one yellow line on the output card, and a "notice" elsewhere (`adviceByOutput`: a
  yellow outline round the output's dot on the Status view and the Overview, the lines in its
  tooltip and Issues cell): it tints neither the card nor a dot's colour and reaches no pipeline
  badge, count or Problem;
  `core/outputs-filter.ts` has the Outputs list's filter, "Problems" test and summary
  counts (`outputProblem` in `core/problems.ts` says what counts as a problem);
  `core/pending-outputs.ts` keeps an output's Start/Stop button disabled from the click until the
  operation and its refresh end, however they end (`whilePending`);
  `core/alert-sound.ts` decides which changes between polls beep;
  `features/sound-alerts.ts` is the navbar bell and volume and plays the beeps.
  `features/status-tooltip.ts` is the gradient of every two-half status dot and the hover text
  of the pipeline list's (the relay card and a shared encode row list their problems on the card).
  `core/hints.ts` maps known FFmpeg errors, warnings and alert codes to the
  one-line "Hint:" advice under them.
- `test/*.test.ts` unit tests and `test/integration/` API tests (`npm test`). They are
  TypeScript, type-checked with `strict` by `tsconfig.test.json` (`npm run typecheck`), so a fake
  that stops matching its real interface fails there. `test/helpers/freshImport.ts` loads a module again with its relative imports (ESM has no
  `require.cache` to clear), for a test that sets the environment a module reads at load;
  `test/helpers/http.ts` is the shared
  request/response double for the API tests; `helpers/verdicts.ts` adds verdicts to fixtures.
- `Dockerfile`, `compose.yaml`, `docker/entrypoint.sh` - single-container image
  for evaluation; the entrypoint supervises the app, SRS and the relay with the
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

## Repo skills

Skills live in `skills/` and are shared with Claude Code and Codex through the
symlinks `.claude/skills` and `.agents/skills`; add new ones there, not in a
tool folder.

- `run-bunryu` - isolated local test stack and dashboard screenshots.
- `record-bunryu-demo` - record the README's walkthrough GIF (and fresh stills) from the
  Docker image with real outputs, on any machine with Docker, Windows and macOS included.
- `control-bunryu` - drive a running instance (local, test stack or production)
  through the REST API: login, read health, create/start/stop outputs.
- `investigate-prod` - read-only inspection of the production VM (logs,
  diagnostics, deployed version).
- `write-fail-report` - incident write-ups in `fail-reports/` and the redaction
  checklist for this public repository.
- `review-dashboard-messages` - screenshot every error, warning and tip the Overview and Status
  pages can show and publish a review report (what it looks like, when it shows) for the operator
  to confirm; refresh it after a rule or UI change.
- `benchmark-sizing` - re-measure output CPU/RAM costs on a private loopback SRS
  pair to refresh `docs/1-getting-started/4-sizing.md`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues (`live-miracles/bunryu`, via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root. Decisions are recorded in `docs/adr/` (short records of decisions that are hard to reverse and surprising, including refactors considered and rejected) and in `docs/4-reference/3-design-decisions.md` (the longer ones with their evidence). See `docs/agents/domain.md`.

## Data model and compatibility

This project does not require database migrations or legacy schema support.
When the schema or persisted data model changes, prefer wiping the old SQLite
database and creating it fresh rather than adding migration machinery or
maintaining compatibility with obsolete formats. Preserve only the data that
is explicitly required by the current application and deployment workflow.
When you change a table or column, bump `SCHEMA_VERSION` in `src/db/schema.ts`: a
database of another version is refused at startup (exit 78, which the systemd unit
does not restart) instead of failing later.

Keep the implementation straightforward: prefer simple code and clear
behavior over abstractions, compatibility layers, or speculative flexibility.

## Pre-commit checks

Before committing any change, review the complete diff carefully and
double-check the implementation for bugs, regressions, unsafe assumptions, and
unintended changes. Always run the applicable formatting and format-check
commands for every change, including documentation and UI changes, and
`npm run lint` for every code change.

Never run `git push` (or force-push, tag, or open/merge a PR) unless the user
explicitly asks for it in that request; committing stays local.

**This repository is public on GitHub.** Never commit real stream keys, SRT
passphrases, destination RTMP/SRT URLs (they can embed a third-party
platform's own stream key, e.g. YouTube), or customer/encoder IP addresses —
this applies to code and config as much as to prose, and especially to
fail-reports and other incident write-ups, which tend to paste real log
output verbatim. Redact these before committing (e.g. `key01_<redacted>`,
`<redacted-ip>`, `<redacted-srt-passphrase>` — keep the non-secret parts, like
a `keyNN_` prefix or a bare destination hostname, since they're still useful
for understanding an incident). If a real secret is committed and pushed
anyway, treat it as compromised: rotate it, and don't rely on a history
rewrite alone to undo the exposure.

Keep local checks fast: GitHub CI runs the full test suite on every push, so do not
run `npm test` before committing, and never the long or expensive tests (the real-FFmpeg
ones, `scripts/test-faults.mjs`) unless the change is a major migration (a runtime, an
FFmpeg or SRS version, the schema). Test effort should be proportional to the change:

- Documentation, comments or cosmetic styling: only the checks that apply (the format
  check, the docs link checker for docs, lint for code).
- Any other change: the format check, `npm run lint`, `npm run typecheck`, and just the
  test files for the code you changed
  (`node --test test/<name>.test.ts`; add the neighbours that use it).
  Check their results to ensure existing behavior has not been broken.

If CI then fails, fix it in a follow-up commit.

## Development expectations

The backend uses Node.js 26+ and TypeScript. Before completing a change,
run the narrowest relevant tests and type/build checks (see Pre-commit checks); CI
runs the rest. For changes that affect process management, media handling,
persistence, or the API, add the tests of every module that touches the same state. New features should be covered by meaningful tests that exercise
their important behavior, failure cases, and relevant integration points. A
strict test-driven-development workflow is not required, but the test suite
should remain comprehensive enough to catch regressions and give confidence in
production behavior. For a bug fix, write a regression test first and
run it to confirm it fails for the intended reason before fixing the code.
Preserve existing behavior unless the change explicitly
requires a behavioral adjustment, and document any known limitation or
operational tradeoff.

Keep the test suite lean as behavior changes. When a change removes an element or
alters existing behavior, update the existing tests to match; do not add a test (or a
"no longer has X" assertion) whose only job is to prove something is gone, and delete
one you find. Such a check runs on every build for no lasting value, and the old
assertions it replaces already cover what remains. Add a new test only when it guards
something meaningful on its own: a rule, a failure case, an ordering the code relies
on. Prefer folding a one-line check into an existing test over a new `test(...)`.
