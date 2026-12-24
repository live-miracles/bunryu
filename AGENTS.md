# Agent Guide

## Project overview

Bunryu is a Linux streaming-forwarding server. It accepts live inputs
over RTMP and SRT, manages them as pipelines, and forwards each pipeline to
multiple RTMP and/or SRT destinations.

The system is built around:

- SRS for RTMP ingest and publish authorization hooks.
- `goryu` as the SRT server, plain and bonded.
- A Node.js + TypeScript control plane with a REST API and dashboard.
- FFmpeg processes for output forwarding, previews, media probing, and
  optional audio/video processing.
- SQLite for persistent pipelines, outputs, stream keys, and settings.

The application also supports simple output encoding profiles, including
passthrough/copy mode, video transcoding profiles such as 720p and 1080p,
vertical rotation, and configurable audio processing. The video transcoding
profiles (`720p`, `1080p`, `vertical_rotate`, `vertical_blur`) are low priority: they are kept just
in case and are rarely used, so don't spend effort extending or optimizing them or
use them in examples; copy mode and audio track selection are the common cases.
When they are used, `720p` down-converts a 1080p input, `1080p` down-converts a 4K
input and `vertical_rotate` and `vertical_blur` are applied to a 1080p input, so
measure and document them with those inputs.

## Intended capacity

These are the recommended operating ceilings described in
`docs/1-getting-started/1-introduction.md`,
not targets to exceed. None is enforced in code: the operator sizes the host, and
nothing caps the number of inputs or outputs:

| Resource                                       |                           Intended maximum |
| ---------------------------------------------- | -----------------------------------------: |
| Input pipelines                                |                                         50 |
| Output forwards                                | 500 total (shared encodes are not counted) |
| Distinct concurrent custom/transcoding encodes |                            A few at a time |
| Concurrent dashboard clients                   |                           Approximately 10 |

Most outputs should use `copy` mode. Copy-mode outputs are comparatively cheap,
while custom video encoding is expensive on a GCP `n2` with the 50 fps production
feeds: about 2 vCPUs for `720p` and 1.5 (estimate) for a vertical encode from a 1080p input,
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

**Design for robustness first, performance second.** Before changing the output FFmpeg
management or a start, stop, restart or retire path, read
[CODING_STANDARDS.md](CODING_STANDARDS.md#output-management-stays-plain).

## Diagnostics and logging

Every failure or recovery path leaves enough evidence to explain the incident afterwards:
structured, timestamped diagnostics with their context, bounded repeats, no silently swallowed
error (the rules are in [CODING_STANDARDS.md](CODING_STANDARDS.md#failures-leave-evidence)).
Production keeps journald plus rotated diagnostics under `/var/lib/bunryu/diagnostics/`; respect
their retention and size caps.

## Operational boundaries

The production deployment uses three systemd services: SRS, the SRT server (Goryu), and the Node.js dashboard/API. The Docker image runs the same
three processes in one container for evaluation. Keep service boundaries and
loopback-only internal endpoints intact. Public ingest is provided through
RTMP/SRT ports; internal SRS and Goryu status APIs should not be exposed.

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
`npm run dev` (`PORT_OFFSET` runs several side by side); use it to exercise these paths and the dashboard end to end.
`scripts/test-faults.mjs` runs fault scenarios on it with real destinations (a frozen
one, one that never reads, one that refuses connections, output churn, a publisher
outage, an SRS or Goryu crash, a full restart, SRT destinations that fail, a CPU-saturated host, and a soak with 50 healthy outputs).
`skills/run-bunryu/SKILL.md` documents both.

Prefer small, reversible changes. For parallel or long work, take your own branch and
checkout with `scripts/worktree.sh add <name>` (it links `node_modules` and `objs`;
`--goryu <tag>` tries another Goryu release; `remove <name>` cleans up), never the main
checkout another session may be using.

**Documentation is part of every change.** When you add a feature or change behaviour,
architecture, capacity, protocols or operational guarantees, update every doc page that describes
it in the same change. [CODING_STANDARDS.md](CODING_STANDARDS.md#docs) lists the pages to check
and how to keep them lean.

CI fails on a broken relative link or anchor in `README.md` or `docs/`, and on a
docs page that `docs/README.md` does not link to. The checker is
`scripts/check-docs.js` in the org site repository (`live-miracles.github.io`);
with a sibling checkout, run `node ../live-miracles.github.io/scripts/check-docs.js .`
before committing doc changes.

## Code map

[`docs/agents/code-map.md`](docs/agents/code-map.md) says which file owns each feature and rule
(services, the health poll's modules, the dashboard's `core/` rules and `features/` drawing).
Read it before searching for where something lives.

## Coding standards

[`CODING_STANDARDS.md`](CODING_STANDARDS.md) holds the judgement rules a review checks: plain
output management, failure evidence, TypeScript types, design, schema changes, tests, docs. Review a diff
against it before committing.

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

No database migrations or legacy schema support. Before changing a table, a column or persisted
data, read [CODING_STANDARDS.md](CODING_STANDARDS.md#schema-changes-wipe-the-database).

## Pre-commit checks

Before committing any change, review the complete diff carefully and
double-check the implementation for bugs, regressions, unsafe assumptions, and
unintended changes. Always run the applicable formatting and format-check
commands for every change, including documentation and UI changes, and
`npm run lint` for every code change.
The pre-commit hook formats staged files with Biome (shell scripts with shfmt)
and lints staged scripts with oxlint (shell scripts with ShellCheck, if installed), and refuses files that are only partly staged; it does not
replace `npm run typecheck`.

Never run `git push` (or force-push, tag, or open/merge a PR) unless the user
explicitly asks for it in that request; committing stays local.

**This repository is public on GitHub.** Never commit real stream keys, SRT
passphrases, destination RTMP/SRT URLs (they can embed a third-party
platform's own stream key, e.g. YouTube), or customer/encoder IP addresses —
this applies to code and config as much as to prose, and especially to
fail-reports and other incident write-ups, which tend to paste real log
output verbatim. Redact these before committing (e.g. `<key>`, `back_<key>`,
`<redacted-ip>`, `<redacted-srt-passphrase>` — keep the non-secret parts, like
a `back_` prefix or a bare destination hostname, since they're still useful
for understanding an incident). If a real secret is committed and pushed
anyway, treat it as compromised: rotate it, and don't rely on a history
rewrite alone to undo the exposure.

GitHub CI runs every test on each push. Before committing, test in proportion to the change:

- Documentation, comments or cosmetic styling: only the checks that apply (the format
  check, the docs link checker for docs, lint for code).
- Any other change: the format check, `npm run lint`, `npm run typecheck`,
  `npm run test:unit` (the whole unit suite, about a minute) and the integration test files of
  the API you touched (`node --test test/integration/<name>.test.ts`).

The long runs (`scripts/test-faults.mjs`, the soak, the sizing benchmark) are only for a major
migration (a runtime, an FFmpeg or SRS version, the schema). The unit suite's one real-FFmpeg
test, `test/outputTimeout.test.ts`, takes seconds and runs with it.

If CI then fails, fix it in a follow-up commit.

## Development expectations

The backend uses Node.js 26+ and TypeScript. Before completing a change,
run the Pre-commit checks; for changes that affect process management, media handling,
persistence, or the API, include the integration test files of every module that touches the
same state. New features should be covered by meaningful tests that exercise
their important behavior, failure cases, and relevant integration points. A
strict test-driven-development workflow is not required, but the test suite
should remain comprehensive enough to catch regressions and give confidence in
production behavior. Preserve existing behavior unless the change explicitly
requires a behavioral adjustment, and document any known limitation or
operational tradeoff.

What a test checks, how a bug fix is tested and keeping the suite lean:
[CODING_STANDARDS.md](CODING_STANDARDS.md#tests).
