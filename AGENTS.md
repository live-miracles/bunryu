# Agent Guide

Bunryu is a Linux restreaming server for long live events: it takes live inputs over RTMP and
SRT, manages them as pipelines, and forwards each one to many RTMP and SRT destinations. SRS is
the RTMP server, Goryu the SRT server (plain and bonded), a Node.js + TypeScript control plane
serves the REST API and dashboard, FFmpeg does the forwarding, and SQLite holds the configuration.

## Priority: stability and reliability

The server runs unattended through long live events, so reliability comes before features and
performance: prefer the simple design, a small reversible change and safe degradation.

- One bad input, output, FFmpeg process, request or external service never crashes the server or
  touches an unrelated pipeline or output. It is isolated and recovers by itself where safe.
- A service restart or reboot recovers to a usable state without a person. SRS and Goryu accept
  publishes only once the control plane and its hooks are ready.
- Watchdogs, retries and restarts are bounded and logged, and every failure or recovery leaves
  enough evidence to explain it afterwards.
- The state in the database and the dashboard matches what really runs, across disconnects,
  crashes and restarts.
- Production is three systemd services (SRS, Goryu, the control plane); Docker runs the same three
  in one container for evaluation. Internal SRS and Goryu APIs stay on loopback.

## Capacity

Sized for about 50 pipelines, 500 outputs, a few distinct video encodes at a time and 10 dashboard
clients. These are recommendations, not limits to raise or to enforce in code
([introduction](docs/1-getting-started/1-introduction.md), [sizing](docs/1-getting-started/4-sizing.md)).
Weigh any new default or per-poll work against that load.

Copy mode and audio track selection are the common cases. The video encodings (`720p`, `1080p`,
`vertical_rotate`, `vertical_blur`) are rarely used: don't extend, optimize or use them in
examples. Measure them with their real inputs: 1080p, and 4K for `1080p`; production feeds are 50 fps.

## Where things are

- [`CODING_STANDARDS.md`](CODING_STANDARDS.md): read before changing code, and review the diff against it.
- [`docs/agents/code-map.md`](docs/agents/code-map.md): which file owns each feature and rule.
- [`GLOSSARY.md`](GLOSSARY.md): the project's terms, used in code, UI, docs and issues.
- [`docs/adr/`](docs/adr) and [design decisions](docs/4-reference/3-design-decisions.md): what was decided or
  rejected, and why. Check them before a design change, and say so when you contradict one.
  [`docs/agents/domain.md`](docs/agents/domain.md) says which of the two a new decision goes in.
- [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md): GitHub Issues and triage labels.
- `skills/`: shared by Claude Code and Codex through symlinks; add new skills there.

## Working here

- For parallel or long work use your own checkout, `scripts/worktree.sh add <name>`: other sessions
  share the main one. There, stay on its branch, and reset, rebase, stash or discard changes only
  when every unpushed commit and uncommitted edit is yours.
- `scripts/test-stack.sh` runs an isolated local stack, and `scripts/test-faults.mjs` and
  `scripts/test-switch.mjs` run fault and backup-switching scenarios on it (`run-bunryu` skill).
  Exercise a change to supervision, startup, shutdown or watchdogs there, with the scenarios it touches.
- Update every doc page that describes what you changed, in the same change
  ([which pages](CODING_STANDARDS.md#docs)).

## Before committing

Review the whole diff, then test in proportion (CI runs everything on each push):

- Docs, comments, cosmetic styling: `npm run format:check`; for docs also `npm run check:docs`
  (links, anchors, and every page linked from `docs/README.md`; CI fails on these). It needs the
  `live-miracles.github.io` checkout beside the main one.
- Anything else: `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run test:unit`,
  and `node --test test/integration/<name>.test.ts` for each API or shared state you touched.
- The full fault run, the soak and the sizing benchmark are only for a major migration (runtime,
  FFmpeg, SRS, schema).

The pre-commit hook refuses partly staged files.

**Never push, tag, or open or merge a PR unless the user asks for it in that request.**

**This repository is public.** No real stream key, SRT passphrase, destination URL (it can embed a
platform's key) or customer/encoder IP in code, config, tests, docs, fail reports, issues or
commit messages. Redact to `<key>`, `back_<key>`, `<redacted-ip>`, `<redacted-srt-passphrase>`,
keeping the non-secret parts such as a bare hostname. A secret that was pushed is compromised: tell
the user to rotate it.
