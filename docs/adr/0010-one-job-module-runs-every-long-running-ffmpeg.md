# One Job module runs every long-running FFmpeg; owners declare what they want

Status: accepted and implemented, 2026-12-14 (`src/services/jobs.ts`; owners in `outputs.ts`, `renditions.ts` and `switcher.ts`, #47–#51). Amends [ADR 0004](0004-warning-monitor-stays-in-outputs.md) and [ADR 0009](0009-switch-inputs-by-republishing-onto-the-pipelines-own-key.md). [ADR 0001](0001-robustness-before-performance-in-output-management.md) still holds.

The server keeps three kinds of FFmpeg running: outputs, shared encodes and Switchers. Today outputs and shared encodes share the output service (a shared encode is a hidden output row recognised by its URL), and the Switcher has its own, simpler supervisor with no stall or memory watchdog and History kept only in memory. We decided that one module runs all three as **Jobs** (ids `output:12`, `encode:3:720p_a1`, `switcher:3`), and that each owner (outputs, shared encodes, Switchers) hands it the full set of Jobs it wants. The Job module starts what is new, stops what is missing and restarts what changed. Each owner then only says what it wants, and starting, retrying, watching and stopping exist once.

The rules:

- **Spec and label.** A Job's spec is everything that changes the FFmpeg command (source, destination, encoding). Its label (the output's name) is not. Wanted Jobs are compared with running ones by id and by spec value, never by position. A spec difference means stop, wait for the exit, start. A label change never restarts. An explicit restart is kept for the operator and the watchdogs. A Switcher's spec is its on-air input and protocol only; its timestamp offset is computed by the owner's plan at each start, not declared (#50 listed it in the spec). The offset is the time since the pipeline's epoch, so as part of the spec it would differ on every pass and restart a healthy Switcher.
- **Ordering is per Job.** A Job's new process never starts before its old one has exited. The one rule across Jobs: a start waits while an exiting process still publishes to the same destination. There is no global stop-everything-first pass.
- **A deliberate stop is not a failure.** It does not count towards the retry streak or write a failure to History.
- **One retry policy:** 1, 2, 4, 8, 16 s with 25% jitter, reset by a 60 s stable run, never giving up. (Since 2026-12-30 an owner may also end a failing Job's work through `onOwnExit`, which starts the count over: the Switcher does when a video keeps failing, [ADR 0012](0012-a-backup-pipelines-outputs-read-the-switcher-stream.md).)
- **One source gate:** a Job starts only while its source stream is live. That is SRS state for a stream an encoder publishes, and the upstream Job being ready (progress shows bytes) for a stream a Job publishes.
- **Watchdogs follow the spec, not the kind:** the stall watchdog and the timestamp and speed warnings for every Job, the memory limit by encoding, and the socket watchdog for remote destinations only.
- **States:** waiting, running, retrying, stopping. (Until 2026-12-31 also starting, with a lock per Job. A start is synchronous up to the spawn, so nothing could see that state or need the lock.) The verdict and colour still come from the server ([ADR 0006](0006-the-server-decides-status.md)).
- **History** is one stored table keyed by Job id and capped per Job. It replaces the outputs' `last_error` column and the Switcher's in-memory list.
- **Owners recompute** on a 1 s tick and immediately after events (an edit, an input going live or away, a switch).

Only these three are Jobs. The preview and the probes are short-lived or on demand and stay as they are. Shared encodes stop being output rows: the shared-encode owner derives them from the outputs that use them, which removes the URL pattern and the code that splits hidden rows from real ones.

Considered and rejected:

- **Keeping three supervisors and copying the watchdogs into the Switcher.** It duplicates the most delicate code in the server, and the copies drift.
- **Commands from owners (start this, stop that) instead of declared sets.** Every owner would have to track what it had started and repair it after a crash or restart. With declared sets the Job module compares the sets and corrects any difference on the next tick.
- **Stopping every changed Job before starting any**, as MediaMTX does for forwards. It stalls unrelated outputs to protect one destination. The same-destination guard covers the real case: two processes publishing to one destination.

Consequences: a Switcher gets the outputs' watchdogs, CPU, RAM and bitrate, stored History and a row in an Overview table of pipeline processes. A running output's spec can be edited: saving restarts it, and the API reports `restarted`. ADR 0004 kept the warning monitor inside `outputs.ts` because it shares state with the lifecycle there. It moves with that lifecycle into the Job module, so the decision holds; only the file changes. The change touches the code [ADR 0001](0001-robustness-before-performance-in-output-management.md) protects, so it lands in steps, each with the existing output and shared-encode tests passing unedited (except where they read History storage) and the fault scenarios run before merging.

Evidence, from reading the upstream code (2026-12):

- **MediaMTX** reloads paths by comparing configs by value, with a list of fields that can change without a restart. It closes a path and waits for it before creating the new one, and it matches forward destinations by config, not by position (`cdd8d4ed`). A sentinel error separates a deliberate stop from a failure. Its external commands restart on a fixed 5 s and stop with an unbounded wait.
- **SRS** compares config directives deeply, reloads ingest by removing and re-adding it, and stops a process with SIGTERM, then a 1 s poll, then SIGKILL. Ingest and transcoding restart on a flat 3 s tick, with almost no per-process status.

We took the comparison by value with label fields masked, matching by identity, the deliberate-stop sentinel and two-phase shutdown. Bunryu's back-off, SIGKILL escalation and watchdogs are already stronger than both.
