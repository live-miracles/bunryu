import type { ChildProcess } from "node:child_process";
import childProcess from "node:child_process";
import type { Db } from "../types.ts";
import { green, red, yellow } from "../utils/ansiColor.ts";
import { outputMemoryLimitBytes, readAppConfig } from "../utils/appConfig.ts";
import {
  type AvDesyncTracker,
  createAvDesyncTracker,
  isTimestampFlood,
  noteDiscontinuity,
  noteOutputReport,
  stuckDesyncMs,
} from "../utils/avDesync.ts";
import {
  createLoopFailureReporter,
  type DiagnosticsLogger,
} from "../utils/diagnostics.ts";
import { formatDuration } from "../utils/duration.ts";
import {
  createInputInfoCollector,
  ffmpegEnv,
  isOutputFfmpegArgs,
  isRecordingFfmpegArgs,
  isSwitcherFfmpegArgs,
} from "../utils/ffmpeg.ts";
import {
  createProcCpuTracker,
  findPidsByExecutable,
  formatMb,
  readProcRssBytes,
} from "../utils/procStats.ts";
import {
  createJobSourceDescriber,
  formatNullable,
  type JobSourceDescriberDeps,
} from "./jobSourceDescription.ts";
import {
  destinationSocketWarning,
  isNoInputDataWarning,
  parseTcpSocketSnapshot,
  type TcpSocket,
} from "./outputSockets.ts";
import type { PipelineSource } from "./pipelineSource.ts";

// The Job module (ADR 0010): one place runs every long-running FFmpeg. An owner
// (outputs today; shared encodes and Switchers later) declares the Jobs it wants;
// this module starts, stops and restarts each one and holds the whole per-Job
// lifecycle: the source gate, the one retry policy, SIGTERM then SIGKILL, the stall,
// memory and socket watchdogs, the timestamp/speed warnings, progress parsing and
// the Job's History records.

const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
// Each retry waits up to this fraction less than its step, at random: when a
// platform ingest blips, every output sending to it fails in the same second,
// and identical delays would respawn them (and their SRS pulls) in lockstep.
const RETRY_JITTER = 0.25;
// A Job stopped after this many failed attempts in a row keeps showing that
// as an error until it is started again, so the operator can see it was tried
// and stopped for a reason. A run that lasts STABLE_RUN_MS breaks the streak.
const STOPPED_AFTER_FAILURES = 5;
const STABLE_RUN_MS = 60_000;
// Jobs retry indefinitely — an input can be down for hours during a major
// incident and must come back on its own when it returns. While the input/SRS is
// not ready we only re-check (no ffmpeg spawned), so an idle retry is cheap.
const RECHECK_DELAY_MS = 5000;
// How long a watchdog's finding that an input is stuck waits for the health poll (every
// 5 s) to pick it up. An older one is dropped, so it cannot trigger a probe of an input
// that has since reconnected.
const INPUT_FAULT_TTL_MS = 30_000;
// A Job reading another Job (a shared output reading its encode, or any reader of a
// backup pipeline while its Switcher starts) waits for a
// local process a few seconds from ready, so it polls faster than one waiting
// for an input.
const UPSTREAM_RECHECK_DELAY_MS = 1000;
const SIGKILL_DELAY_MS = 5000;
const STDERR_TAIL_BYTES = 3000;
export const RESTART_STAGGER_MS = 200;
// Watchdog ticks between backstop passes (~30 s at the default 5 s interval).
const BACKSTOP_EVERY_TICKS = 6;
// How often the owners' declarations are compared with what runs.
const RECONCILE_INTERVAL_MS = 1000;
// One line saying how an attempt failed, for the "stopped after N failed attempts"
// record: the last line ffmpeg printed, else the watchdog reason or exit status.
function failureSummary(
  wasWatchdog: boolean,
  watchdogReason: string | null,
  stderrTail: string,
  exit: number | string | null,
): string {
  const last = stderrTail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .pop();
  const text = wasWatchdog
    ? `watchdog: ${watchdogReason ?? "restarted"}`
    : (last ?? `exit=${exit}`);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}
const appConfig = readAppConfig();
const FFMPEG_CMD = appConfig.ffmpegPath;
const OUTPUT_WATCHDOG_WARMUP_MS = appConfig.outputWatchdog.warmupMs;
const OUTPUT_WATCHDOG_STALL_MS = appConfig.outputWatchdog.stallMs;
// How long a Job that others read may write nothing before it counts as not ready: several
// -progress reports (one every 3 s), and far enough under the stall limit that its readers
// are never judged first.
const SOURCE_QUIET_MS = OUTPUT_WATCHDOG_STALL_MS / 3;
const OUTPUT_WATCHDOG_INTERVAL_MS = appConfig.outputWatchdog.intervalMs;
const OUTPUT_SOCKET_WARMUP_MS = appConfig.outputWatchdog.socketWarmupMs;
const OUTPUT_SOCKET_GRACE_MS = appConfig.outputWatchdog.socketGraceMs;
const SOCKET_SNAPSHOT_TIMEOUT_MS = 2000;
// Surface a UI warning once RSS crosses this fraction of the memory limit, well
// before the watchdog actually restarts the process at 100% — gives an early
// (yellow) signal that a leak may be building without waiting for the kill.
const MEMORY_WARNING_RATIO = 0.7;

// ffmpeg prints one timestamp/decode warning per affected packet, which during
// an input timing fault is tens of lines per second per Job. Warnings are
// grouped into a "burst" per Job: the first line of each distinct kind is
// logged immediately, further lines are counted into one summary per interval,
// and the burst ends after a quiet period.
const TIMESTAMP_QUIET_MS = 30_000;
const TIMESTAMP_SUMMARY_MS = 30_000;
const TIMESTAMP_MAX_KINDS = 8;
// Decode errors alone ("non-existing PPS", "decode_slice_header error") are
// normal for a second or two while a Job joins the stream mid-GOP, before
// the next keyframe carries SPS/PPS. They only show on the card once
// they persist past this grace period, and a decode-only burst shorter than
// that is never written to History (it happens on every start).
const DECODE_WARNING_GRACE_MS = 10_000;
// A finished burst is also recorded in the Job's own History (capped,
// shared with crashes). Per Job, each class of burst (timing, sustained
// decode) is recorded at most once per interval, so a flapping input cannot
// fill the history's warning slots with near-identical records. Diagnostics
// events always record every burst.
const BURST_HISTORY_INTERVAL_MS = 10 * 60_000;
// `timing` marks warnings that point at the input's timestamps (as opposed to
// decode errors, which also appear harmlessly while joining mid-GOP) — decode-only
// bursts are shown on the card and written to History less eagerly.
const TIMESTAMP_WARNING_PATTERNS: { pattern: RegExp; timing: boolean }[] = [
  { pattern: /timestamp discontinuity/i, timing: true },
  { pattern: /non-monotonic DTS/i, timing: true },
  { pattern: /invalid DTS/i, timing: true },
  { pattern: /corrupt input/i, timing: false },
  { pattern: /non-existing PPS/i, timing: false },
  { pattern: /decode_slice_header error/i, timing: false },
];

// What an operator should do about a flood of discontinuity warnings that is not certainly a
// desync (see utils/avDesync.ts): the output may well be fine. It names the Job because the
// outputs reading a shared encode show its warning too, and restarting them does not help.
const maybeOutOfSync = (label: string): string =>
  `Audio and video may be out of sync. Check, and restart "${label}" only if they are.`;
// A Job stuck out of sync is restarted at most once per interval, so an input whose video
// keeps stopping cannot keep its outputs restarting.
const DESYNC_RESTART_INTERVAL_MS = 10 * 60_000;

// Strips memory addresses and numbers so repeats of the same warning (which
// differ only in offsets/ids) fold into one kind.
function timestampWarningKind(line: string): string {
  return line.replace(/0x[0-9a-f]+/gi, "0x").replace(/-?\d+/g, "#");
}

const WARNING_KINDS = [
  "memory",
  "socket",
  "media-clock",
  "falling-behind",
  "position",
] as const;
type WarningKind = (typeof WARNING_KINDS)[number];

// `bitrate=3200.0kbits/s` from -progress; null for "N/A" and for FFmpeg's 0.0 before it
// has measured anything.
function parseBitrateKbps(line: string): number | null {
  const val = line.slice("bitrate=".length).trim();
  if (val === "N/A" || val === "0.0kbits/s") return null;
  const match = val.match(/^([\d.]+)kbits\/s$/);
  return match ? parseFloat(match[1]) : null;
}

// The number after `prefix` on a -progress line; null when the line is another key or
// the value is not a finite number (FFmpeg writes "N/A" until it knows).
function parseProgressNumber(line: string, prefix: string): number | null {
  if (!line.startsWith(prefix)) return null;
  const val = Number(line.slice(prefix.length).trim());
  return Number.isFinite(val) ? val : null;
}

// --- What an owner declares -------------------------------------------------

// One Job an owner wants (or, from get(), knows of). The Job module compares the
// `spec` of a running Job with the declared one by value: a different spec restarts
// the Job (after its process has exited), while `label` is masked from the
// comparison and only renames it.
export interface JobDecl {
  // `<kind>:<subject>`, e.g. `output:213`. History is keyed by it.
  id: string;
  label: string;
  // The input whose readiness gates a start (and the watchdogs' fault checks).
  pipelineId: number;
  spec: Readonly<Record<string, string | number | boolean | null>>;
  wanted: boolean;
  // When the Job's current error (its latest History entry, a crash) was recorded,
  // else null. A run that outlives it by STABLE_RUN_MS marks it recovered.
  currentErrorAtMs: number | null;
}

// Where a Job reads from: the pipeline's input, or another Job's output (null while
// that Job does not exist yet). Either way the input must be ready. "encode" is a shared
// encode: it reads the input and publishes to SRS, so it needs both, as its readers do.
// "direct" is a Job that reads its own stream (the Switcher reads the on-air input and
// publishes what the others read): what the pipeline's readers read says nothing about it,
// so its owner says whether that stream can be read.
export type JobSource =
  | { kind: "input" }
  | { kind: "encode" }
  | { kind: "job"; jobId: string | null }
  | { kind: "direct"; ready: boolean };

// How to run a Job, computed by the owner right before each spawn.
export interface JobPlan {
  args: string[];
  inputUrl: string;
  // Where the process publishes; two Jobs with the same destination never overlap.
  destination: string;
  // The Job this one reads (see JobSource), else null.
  upstream: string | null;
  // The SRS stream it reads, described in a watchdog restart's record.
  stream: { app: string; name: string } | null;
  // The video encoding its memory limit is sized for.
  memoryEncoding: string;
  // Log once how FFmpeg read its input (see logsInputInfo).
  logInputInfo: boolean;
}

export interface JobOwner {
  // Job ids this owner holds start with it, e.g. "output:".
  prefix: string;
  // Console prefix, e.g. "outputs".
  name: string;
  // Console lines tag the Job `<pipelineId>-<subject>` instead of the bare subject, so a
  // grep shows the pipeline of a subject whose id does not (an output's). Diagnostics
  // events keep the bare subject and carry `pipelineId` as a field.
  tagWithPipeline?: boolean;
  // The subject is a number in diagnostics events (an output's id is, as in the API).
  numericSubject?: boolean;
  // Diagnostics field names for the subject and the label, e.g. outputId/outputName.
  eventKeys: { subject: string; label: string };
  // Every Job the owner wants running now.
  list(): JobDecl[];
  // The current declaration of one Job, wanted or not; null when it does not exist.
  get(id: string): JobDecl | null;
  source(decl: JobDecl): JobSource;
  // Throws when the Job cannot start (counted as a start failure).
  plan(decl: JobDecl): JobPlan;
  // Extra diagnostics fields for the Job's events (e.g. its role).
  eventFields(decl: JobDecl, upstream: string | null): Record<string, unknown>;
  // The Job's process failed on its own (not a stop, not shutdown).
  onFailed?(id: string, reason: string): void;
  // The Job's process ended, however it did: the arguments it ran with, the last media time
  // its -progress reported and when. Not called for a process that reported none.
  onExit?(id: string, args: readonly string[], reached: MediaTime): void;
  // The Job's process ended on its own or by a watchdog (no stop, not shutdown). A note says
  // that this is the end of its work, not a failure to retry (a video played to its end, or
  // one given up after failing again and again): the History gets a 'stopped' record with the
  // note, nothing is retried, onFailed is not called, the failure count starts over, and the
  // Job starts again only if the owner still wants it after this hook. Null (or no hook, or a
  // hook that throws): a failure.
  onOwnExit?(id: string, exit: OwnExit): string | null;
}

export interface OwnExit {
  // Exit code 0, and no watchdog's kill.
  clean: boolean;
  // It had run for STABLE_RUN_MS, which ends a streak of failures.
  stable: boolean;
}

// FFmpeg's `out_time`, which does not include -output_ts_offset.
export interface MediaTime {
  outTimeUs: number;
  atMs: number;
}

// waiting: wanted, held back by its source or by an exiting process on its
// destination; starting: a start is in progress; running: its process runs;
// retrying: a retry after a failure is due; stopping: its process is being killed.
export type JobState =
  | "waiting"
  | "starting"
  | "running"
  | "retrying"
  | "stopping";

export interface JobStats {
  status: "running" | "stopped" | "failed";
  pid: number | null;
  bitrateKbps: number | null;
  startedAtMs: number | null;
  failures: number;
  // When the pending retry after a failure is due (ms since epoch), else null.
  nextRetryAtMs: number | null;
  warningReason: string | null;
  // When the warning in warningReason began (ms since epoch), else null.
  warningSinceMs: number | null;
  memoryUsageBytes: number | null;
  memoryLimitBytes: number | null;
  cpuPercent: number | null;
  // Media seconds produced per wall second over the last finished speed window
  // (1 is realtime), else null: not measured yet, progress paused, or not
  // reported by this service.
  speed: number | null;
  lastOutTimeUs: number | null;
  lastTotalSizeBytes: number | null;
  progressAgeMs: number | null;
  outputProgressAgeMs: number | null;
  // The Job a running Job reads (see JobPlan.upstream), else null.
  upstream: string | null;
}

export interface JobRunner {
  register(owner: JobOwner): void;
  // `byUser`: a person pressed Start; the History gets a 'started' record.
  start(id: string, options?: { byUser?: boolean }): Promise<void>;
  // A deliberate stop: no failure, no retry, a 'stopped' History record.
  stop(id: string): void;
  stopAndWait(id: string): Promise<void>;
  // Stops a running Job deliberately and starts it again once its process has
  // exited. `note` is the 'stopped' record, `reason` the event's, `how` ends
  // the console line (default "(<reason>)"). False when it is not running.
  restart(id: string, note: string, reason: string, how?: string): boolean;
  // Waits for the process to exit, then drops any retry its exit left behind.
  // The owner marks the Job unwanted first.
  retire(id: string): Promise<void>;
  // Starts a Job that is not running after `delayMs`, its failure count reset.
  // False when it is running.
  kick(id: string, delayMs: number): boolean;
  // Kills a running Job as a failure whose History record the caller wrote
  // (its exit writes none); it is retried. False when it is not running.
  failJob(id: string, reason: string, why: string): boolean;
  stats(id: string): JobStats;
  state(id: string): JobState | null;
  // The Jobs with a state whose id starts with `prefix`, wanted or not.
  active(prefix: string): string[];
  // Running and writing data.
  isReady(id: string): boolean;
  isRunning(id: string): boolean;
  upstreamOf(id: string): string | null;
  startedAtMs(id: string): number | null;
  // How many running Jobs read this one.
  readersOf(id: string): number;
  // See OutputService.takeInputFault.
  takeInputFault(pipelineId: number): boolean;
  // Compares the owners' declarations with what runs (also on a 1 s tick).
  reconcile(): void;
  // Kills every process without waiting; returns the Job ids that were running.
  shutdown(): string[];
}

interface TimestampBurst {
  startedAtMs: number;
  lastAtMs: number;
  count: number;
  timing: boolean;
  firstLine: string;
  lastLine: string;
  knownKinds: Set<string>;
  lastSummaryAtMs: number;
  pendingCount: number;
  pendingKinds: Map<string, number>;
}

// A Job that processes media slower than realtime falls further behind live
// every second (slow encode or destination, or an input delivering slowly). Speed
// is measured over windows of media time against wall time, because FFmpeg's own
// speed= and fps= are averages over the whole run and react far too slowly. It
// takes two slow windows in a row to warn, so a brief input hiccup does not, and a
// gap with no progress at all (a stall, which the progress watchdog handles)
// restarts the measurement.
const SPEED_WINDOW_MS = 30_000;
const SPEED_WARN_BELOW = 0.9;
const SPEED_WARN_WINDOWS = 2;
const SPEED_GAP_RESET_MS = 10_000;

// An output whose position has not moved for this long, while data is still written, warns:
// video that stopped leaves a trickle of audio, which keeps the stall watchdog quiet.
const POSITION_STALL_WARN_MS = 30_000;
// Data counts as still written within this long of the last growth.
const POSITION_STALL_DATA_MS = 10_000;
const POSITION_STALL_WARNING =
  "Stopped moving forward while still sending data. Check the input's video and audio.";

interface JobProgress {
  lastProgressAtMs: number;
  lastOutputProgressAtMs: number;
  // The stall watchdog counts from here when it is later than the last progress.
  stallCountsFromMs: number;
  lastOutTimeMs: number | null;
  lastOutTimeWallMs: number | null;
  lastTotalSize: number | null;
  lastBitrateKbps: number | null;
  stderrTail: string;
  monitorMediaClock: boolean;
  fastMediaSinceMs: number | null;
  mediaClockWarning: string | null;
  speedWindow: { wallMs: number; outTimeUs: number } | null;
  // The first window after a start is not reported: FFmpeg reads its probe data
  // faster than realtime, so it would read high on every start.
  speedSettled: boolean;
  lastSpeed: number | null;
  slowWindows: number;
  fallingBehindWarning: string | null;
  lastTimestampWarningAtMs: number | null;
  lastTimestampWarning: string | null;
  timestampBurst: TimestampBurst | null;
  avDesync: AvDesyncTracker;
}

interface SocketWarning {
  reason: string;
  badSinceMs: number;
}

// Every kind of FFmpeg the owners run, told apart by its command line.
const ORPHAN_KINDS = [
  ["output or shared encode", isOutputFfmpegArgs],
  ["Switcher", isSwitcherFfmpegArgs],
  ["recording", isRecordingFfmpegArgs],
] as const;

// A fresh instance owns no ffmpeg processes yet, so anything already running
// our ffmpeg binary at construction time must be an orphan left behind by a
// previous instance: it would hold a destination or a Switcher stream against the
// new process, or go on writing a recording. Give it a chance to exit cleanly; no need to wait or
// escalate to SIGKILL — an orphan that ignores SIGTERM is no worse off than
// before this ran, and the next restart will sweep it again.
function killOrphanedFfmpegs(diagnostics?: DiagnosticsLogger): void {
  for (const [kind, matches] of ORPHAN_KINDS) {
    for (const pid of findPidsByExecutable(FFMPEG_CMD, matches)) {
      console.warn(
        yellow(
          `[jobs] killing orphaned ffmpeg pid=${pid} (${kind}) left by a previous instance`,
        ),
      );
      try {
        process.kill(pid, "SIGTERM");
        diagnostics?.event("ffmpeg-orphan-killed", { pid, kind });
      } catch (err) {
        // Already gone: nothing is left to end.
        if (err instanceof Error && "code" in err && err.code === "ESRCH")
          continue;
        const error = err instanceof Error ? err.message : String(err);
        console.error(
          red(`[jobs] could not end orphaned ffmpeg pid=${pid}: ${error}`),
        );
        diagnostics?.event("ffmpeg-orphan-signal-failed", { pid, kind, error });
      }
    }
  }
}

function sameSpec(a: JobDecl["spec"], b: JobDecl["spec"]): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

// JobRunner.restart's note, reason and console wording for an owner's restart: one a
// person asked for (no `why`), or one the server made for `why`.
export function restartWording(why?: string): [string, string, string] {
  return why
    ? [`Restarted: ${why}`, why, `(${why})`]
    : ["Restarted by user", "restarted by user", "by user"];
}

export function createJobRunner(
  deps: {
    db: Pick<Db, "addJobHistory" | "markJobRecovered">;
    // What the pipelines' readers read, and whether it is ready.
    pipelineSource: Pick<
      PipelineSource,
      "isReady" | "isReadyForSharedEncode" | "waitsForSwitcher" | "isHighRes"
    >;
    diagnostics?: DiagnosticsLogger;
  } & JobSourceDescriberDeps,
): JobRunner {
  const { db, pipelineSource, diagnostics } = deps;
  const sourceDescriber = createJobSourceDescriber(deps);
  const owners: JobOwner[] = [];
  const processes = new Map<string, ChildProcess>();
  // What each process was started from (label updated in place by reconcile).
  const spawned = new Map<string, { decl: JobDecl; plan: JobPlan }>();
  const statuses = new Map<
    string,
    { status: "running" | "stopped" | "failed"; pid: number | null }
  >();
  const startTimes = new Map<string, number>();
  const progress = new Map<string, JobProgress>();
  const socketWarnings = new Map<string, SocketWarning>();
  const memoryWarnings = new Map<string, string>();
  const memoryUsage = new Map<
    string,
    { rssBytes: number; limitBytes: number }
  >();
  const cpuUsage = new Map<string, number>();
  const cpuTracker = createProcCpuTracker();
  let tcpSocketsByPid = new Map<number, TcpSocket[]>();
  let tcpSocketSnapshotUsable = false;
  let socketSnapshotInProgress = false;
  const stopRequested = new Set<string>();
  const burstHistoryAtMs = new Map<string, number>();
  // When each Job was last restarted for being out of sync.
  const desyncRestartAtMs = new Map<string, number>();
  // Open episodes of the card-only warnings (see warningStarted).
  const warningEpisodes = new Map<
    string,
    { startedAtMs: number; message: string }
  >();
  const watchdogKills = new Set<string>();
  // Jobs whose watchdog restart is waiting for the input source's state.
  const watchdogRestarting = new Set<string>();
  // When a pipeline's input last looked stuck from its Jobs (see takeInputFault).
  const inputFaultAt = new Map<number, number>();
  // Why a watchdog killed a process; explains the failure to an owner's
  // onFailed and goes on the ffmpeg-exited event.
  const watchdogReasons = new Map<string, string>();
  // Text for the 'stopped' record of a deliberate restart.
  const restartNotes = new Map<string, string>();
  // Jobs whose start waits for another Job's process on the same destination
  // to exit (see startJob).
  const waitingOnExit = new Set<string>();
  const startLocks = new Set<string>();
  let shuttingDown = false;
  const retryState = new Map<
    string,
    {
      failures: number;
      // Failed attempts in a row that never stayed up for STABLE_RUN_MS, and
      // how the latest one failed.
      quickFailures: number;
      // Exits in a row that ended their work (JobOwner.onOwnExit) before
      // STABLE_RUN_MS; any other exit ends the streak.
      quickFinishes: number;
      lastFailure: string | null;
      timer: NodeJS.Timeout | null;
      // When the pending retry after a failure is due (not set for a
      // re-check while the input is down), shown on the card.
      retryAtMs: number | null;
      // Which start problems the current episode (since the last spawn)
      // already put in the History, so a start that keeps failing
      // adds one record, not one per attempt.
      startFailureNoted: boolean;
      backstopNoted: boolean;
    }
  >();
  // For the 'stopped' record of a stop that followed repeated failures.
  const stopFailures = new Map<
    string,
    { attempts: number; lastFailure: string | null }
  >();
  // The latest ffmpeg run of each Job (kept after it exits, so the retry
  // and stop events that follow still name it). Every diagnostics event about
  // a Job carries these, so one grep for a runId gives that run's story.
  const runs = new Map<
    string,
    { pipelineId: number; runId: string; pid: number | null }
  >();
  const runCounts = new Map<string, number>();
  // The stderr tail of each Job's previous exit: a retry flood against a
  // dead destination repeats the same text on every attempt.
  const lastExitStderr = new Map<string, string>();

  function ownerOf(id: string): JobOwner {
    const owner = owners.find((o) => id.startsWith(o.prefix));
    if (!owner) throw new Error(`No owner for Job ${id}`);
    return owner;
  }
  function subjectOf(id: string): string {
    return id.slice(id.indexOf(":") + 1);
  }
  // The label of a Job for logs: as it runs, else as declared, else its subject.
  function labelOf(id: string): string {
    return (
      spawned.get(id)?.decl.label ?? ownerOf(id).get(id)?.label ?? subjectOf(id)
    );
  }
  function tag(id: string): string {
    const owner = ownerOf(id);
    if (!owner.tagWithPipeline) return `[${owner.name}] ${subjectOf(id)}`;
    // The run is kept after the process exits, so a line about a Job that is gone
    // (retired, its row deleted) still names its pipeline.
    const pipelineId =
      spawned.get(id)?.decl.pipelineId ??
      runs.get(id)?.pipelineId ??
      owner.get(id)?.pipelineId;
    return pipelineId === undefined
      ? `[${owner.name}] ${subjectOf(id)}`
      : `[${owner.name}] ${pipelineId}-${subjectOf(id)}`;
  }
  function keys(id: string, withLabel = false): Record<string, unknown> {
    const owner = ownerOf(id);
    const k = owner.eventKeys;
    const subject = owner.numericSubject
      ? Number(subjectOf(id))
      : subjectOf(id);
    return withLabel
      ? { [k.subject]: subject, [k.label]: labelOf(id) }
      : { [k.subject]: subject };
  }
  function roleFields(id: string, decl?: JobDecl): Record<string, unknown> {
    const d = decl ?? spawned.get(id)?.decl ?? ownerOf(id).get(id);
    if (!d) return {};
    const upstream = spawned.get(id)?.plan.upstream ?? null;
    return ownerOf(id).eventFields(
      d,
      upstream === null ? null : subjectOf(upstream),
    );
  }
  // Never throws: a History record lost to a database error must not stop a
  // restart, a retry or a stop, so it is logged (with the record) instead. One
  // line per lost record, which follows the rate of the events being recorded.
  function addHistory(
    id: string,
    message: string,
    kind: Parameters<Db["addJobHistory"]>[2],
    failedAttempts?: number,
  ): void {
    try {
      db.addJobHistory(id, message, kind, failedAttempts);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.warn(red(`${tag(id)} could not record "${message}": ${error}`));
      logEvent("job-history-write-failed", id, { kind, message, error });
    }
  }

  function logEvent(
    event: string,
    id: string,
    fields: Record<string, unknown>,
  ): void {
    const run = runs.get(id);
    diagnostics?.event(event, { ...keys(id), ...run, ...keys(id), ...fields });
  }
  const watchdogFailures = createLoopFailureReporter(
    "job-watchdog",
    diagnostics,
  );
  const backstopFailures = createLoopFailureReporter(
    "job-backstop",
    diagnostics,
  );
  const reconcileFailures = createLoopFailureReporter(
    "job-reconcile",
    diagnostics,
  );
  let watchdogTicks = 0;
  const watchdogTimer = setInterval(() => {
    try {
      checkWatchdog();
      watchdogFailures.succeeded();
    } catch (err) {
      watchdogFailures.failed(err);
    }
    if (++watchdogTicks % BACKSTOP_EVERY_TICKS !== 0) return;
    try {
      startOrphanedJobs();
      backstopFailures.succeeded();
    } catch (err) {
      backstopFailures.failed(err);
    }
  }, OUTPUT_WATCHDOG_INTERVAL_MS);
  watchdogTimer.unref?.();
  const reconcileTimer = setInterval(() => {
    try {
      reconcile();
      reconcileFailures.succeeded();
    } catch (err) {
      reconcileFailures.failed(err);
    }
  }, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();
  refreshTcpSocketSnapshot();
  killOrphanedFfmpegs(diagnostics);

  function stats(id: string): JobStats {
    const s = statuses.get(id) ?? {
      status: "stopped" as const,
      pid: null,
    };
    const usage = memoryUsage.get(id);
    const p = progress.get(id);
    const warning = currentWarning(id, p);
    return {
      ...s,
      bitrateKbps: p?.lastBitrateKbps ?? null,
      startedAtMs: startTimes.get(id) ?? null,
      failures: retryState.get(id)?.failures ?? 0,
      nextRetryAtMs: retryState.get(id)?.retryAtMs ?? null,
      warningReason: warning?.reason ?? null,
      warningSinceMs: warning?.sinceMs ?? null,
      memoryUsageBytes: usage?.rssBytes ?? null,
      memoryLimitBytes: usage?.limitBytes ?? null,
      cpuPercent: cpuUsage.get(id) ?? null,
      // Stale once progress has paused for as long as a gap resets the window.
      speed:
        p?.lastOutTimeWallMs != null &&
        Date.now() - p.lastOutTimeWallMs <= SPEED_GAP_RESET_MS
          ? p.lastSpeed
          : null,
      lastOutTimeUs: p?.lastOutTimeMs ?? null,
      lastTotalSizeBytes: p?.lastTotalSize ?? null,
      progressAgeMs: p ? Date.now() - p.lastProgressAtMs : null,
      outputProgressAgeMs: p ? Date.now() - p.lastOutputProgressAtMs : null,
      upstream: processes.has(id)
        ? (spawned.get(id)?.plan.upstream ?? null)
        : null,
    };
  }

  // A Job is ready once its process runs and has written data, which for a
  // publisher means SRS accepted its publish. Local on purpose: no waiting for
  // the health poll. A process being stopped still counts: SharedEncodes.restart
  // stops the readers first, and a reader started on the encode's exiting process
  // stays connected to SRS through the new encode's publish (a reader that does
  // lose its feed is retried as usual). Waiting for the new encode instead holds
  // every reader off air until it has written data.
  // Running and writing data now. A process that has gone quiet is not ready well before its
  // own stall limit: its readers then wait for it instead of reaching the limit with it and
  // being killed for a fault that is not theirs.
  function isReady(id: string): boolean {
    const p = progress.get(id);
    return (
      processes.has(id) &&
      p !== undefined &&
      (p.lastTotalSize ?? 0) > 0 &&
      Date.now() - p.lastOutputProgressAtMs <= SOURCE_QUIET_MS
    );
  }

  function upstreamOf(id: string): string | null {
    return processes.has(id) ? (spawned.get(id)?.plan.upstream ?? null) : null;
  }

  // Whether the Job's source can be pulled now, and how long to wait before
  // asking again if not: the input for a Job reading it, the upstream Job (and
  // the input behind it) for one reading another Job. Those also need the input:
  // while it is down the upstream process may still be up but has nothing to give.
  function sourceGate(decl: JobDecl): { ready: boolean; recheckMs: number } {
    const source = ownerOf(decl.id).source(decl);
    const recheckMs =
      source.kind === "job" || pipelineSource.waitsForSwitcher(decl.pipelineId)
        ? UPSTREAM_RECHECK_DELAY_MS
        : RECHECK_DELAY_MS;
    const ready =
      serversReady(decl, source) &&
      (source.kind !== "job" ||
        (source.jobId !== null && isReady(source.jobId)));
    return { ready, recheckMs };
  }

  // Whether the input behind the Job is live and every server between them can be read.
  function serversReady(decl: JobDecl, source: JobSource): boolean {
    switch (source.kind) {
      case "direct":
        return source.ready;
      case "input":
        return pipelineSource.isReady(decl.pipelineId);
      case "encode":
      case "job":
        return pipelineSource.isReadyForSharedEncode(decl.pipelineId);
    }
  }

  // A Job whose input is not live, or whose server cannot be read: the
  // backstop leaves it waiting and the watchdog does not judge it.
  function inputDown(decl: JobDecl): boolean {
    return !serversReady(decl, ownerOf(decl.id).source(decl));
  }

  function readersOf(id: string): number {
    let n = 0;
    for (const jobId of processes.keys())
      if (spawned.get(jobId)?.plan.upstream === id) n++;
    return n;
  }

  function noteWatchdogKill(id: string, reason: string): void {
    watchdogKills.add(id);
    watchdogReasons.set(id, reason);
  }

  function setStatus(
    id: string,
    status: "running" | "stopped" | "failed",
    pid: number | null,
  ): void {
    statuses.set(id, { status, pid });
    if (status === "running") {
      startTimes.set(id, Date.now());
    } else {
      startTimes.delete(id);
      endWarningEpisodes(id, "ended with ffmpeg exit");
      progress.delete(id);
      socketWarnings.delete(id);
      memoryWarnings.delete(id);
      memoryUsage.delete(id);
      cpuUsage.delete(id);
      cpuTracker.delete(id);
    }
  }

  function getRetry(id: string) {
    let r = retryState.get(id);
    if (!r) {
      r = {
        failures: 0,
        quickFailures: 0,
        quickFinishes: 0,
        lastFailure: null,
        timer: null,
        retryAtMs: null,
        startFailureNoted: false,
        backstopNoted: false,
      };
      retryState.set(id, r);
    }
    return r;
  }

  // A start that fails before spawning, or a Job nothing was starting, has
  // no ffmpeg run to leave a history record, so write one here: otherwise the
  // card shows nothing while the Job sits stopped.
  function noteStartProblem(
    id: string,
    kind: "startFailure" | "backstop",
    message: string,
  ): void {
    const r = getRetry(id);
    const noted =
      kind === "startFailure" ? "startFailureNoted" : "backstopNoted";
    if (r[noted]) return;
    r[noted] = true;
    addHistory(id, message, kind === "startFailure" ? "crash" : "warning");
  }

  // A person started the Job. Written to its History, so a later failure
  // shows who began the run and when, and to the diagnostics. Like a 'stopped'
  // record it ends an earlier crash's claim to be the current error.
  function noteUserStart(decl: JobDecl, sourceReady: boolean): void {
    addHistory(
      decl.id,
      sourceReady
        ? "Started manually"
        : "Started manually; waiting for its source to be ready",
      "started",
    );
    logEvent("job-user-start", decl.id, {
      ...keys(decl.id, true),
      ...roleFields(decl.id, decl),
      sourceReady,
    });
  }

  function clearRetry(id: string): void {
    const r = retryState.get(id);
    if (r?.timer) {
      clearTimeout(r.timer);
      r.timer = null;
    }
    retryState.delete(id);
    waitingOnExit.delete(id);
  }

  // stop() calls this first: it forgets the retry state, but a stop that follows
  // a streak of failed attempts must leave a record saying so. An attempt that
  // has already stayed up for STABLE_RUN_MS ended the streak, even though only
  // its exit would reset the counter.
  function noteStopStreak(id: string): void {
    const r = retryState.get(id);
    const startedAtMs = startTimes.get(id);
    const recovered =
      startedAtMs !== undefined && Date.now() - startedAtMs >= STABLE_RUN_MS;
    if (r && !recovered && r.quickFailures >= STOPPED_AFTER_FAILURES) {
      stopFailures.set(id, {
        attempts: r.quickFailures,
        lastFailure: r.lastFailure,
      });
    }
  }

  // Writes the 'stopped' record of a stop. After a streak of failed attempts it
  // carries the count and the last failure, which keeps the stop visible as an
  // error until the Job is started again.
  function recordStop(
    id: string,
    streak: { attempts: number; lastFailure: string | null } | null,
    detail: string,
  ): void {
    if (!streak) {
      addHistory(id, detail, "stopped");
      return;
    }
    const message = `Stopped after ${streak.attempts} failed attempts${
      streak.lastFailure ? `. Last error: ${streak.lastFailure}` : ""
    }`;
    console.warn(red(`${tag(id)} (${labelOf(id)}) ${message}`));
    logEvent("job-stopped-after-failures", id, {
      ...keys(id, true),
      failedAttempts: streak.attempts,
      threshold: STOPPED_AFTER_FAILURES,
      lastFailure: streak.lastFailure,
    });
    addHistory(id, message, "stopped", streak.attempts);
  }

  function scheduleRetry(id: string): void {
    const r = getRetry(id);
    // The step follows the current streak of quick failures, not the
    // lifetime count, so a drop after a run that stayed up retries in ~1 s
    // even late in a long event.
    const step = Math.min(
      Math.max(r.quickFailures, 1) - 1,
      RETRY_DELAYS_MS.length - 1,
    );
    const delayMs = Math.round(
      RETRY_DELAYS_MS[step] * (1 - RETRY_JITTER * Math.random()),
    );
    console.warn(
      yellow(
        `${tag(id)} (${labelOf(id)}) retry ${r.failures} scheduled in ${delayMs}ms`,
      ),
    );
    logEvent("ffmpeg-retry-scheduled", id, {
      ...keys(id, true),
      attempt: r.failures,
      delayMs,
    });
    scheduleTryStart(id, delayMs);
    r.retryAtMs = Date.now() + delayMs;
  }

  // A process that finished its work and is still wanted (the owner wants another one
  // now): the first starts at once, as a video played to its end gives way to a live input
  // with no gap. One that keeps finishing before STABLE_RUN_MS waits out the failures'
  // back-off steps, so an owner that always wants more is bounded. Not a failure.
  function startAfterFinish(id: string, ranMs: number): void {
    const r = getRetry(id);
    r.quickFinishes = ranMs >= STABLE_RUN_MS ? 1 : r.quickFinishes + 1;
    if (r.quickFinishes <= 1) {
      scheduleTryStart(id, 0);
      return;
    }
    const step = Math.min(r.quickFinishes - 2, RETRY_DELAYS_MS.length - 1);
    const delayMs = Math.round(
      RETRY_DELAYS_MS[step] * (1 - RETRY_JITTER * Math.random()),
    );
    console.warn(
      yellow(
        `${tag(id)} (${labelOf(id)}) finished ${r.quickFinishes} times in a row; next start in ${delayMs}ms`,
      ),
    );
    logEvent("job-finished-restart-delayed", id, {
      ...keys(id, true),
      finishes: r.quickFinishes,
      delayMs,
    });
    scheduleTryStart(id, delayMs);
    r.retryAtMs = Date.now() + delayMs;
  }

  // Schedules a tryStart without counting a failure: a re-check while the
  // source is not ready, a prompt start after a deliberate stop, a kick.
  function scheduleTryStart(id: string, delayMs: number): void {
    const r = getRetry(id);
    if (r.timer) clearTimeout(r.timer);
    r.retryAtMs = null;
    r.timer = setTimeout(() => {
      r.timer = null;
      r.retryAtMs = null;
      void tryStart(id);
    }, delayMs);
    r.timer.unref?.();
  }

  async function tryStart(id: string): Promise<void> {
    if (startLocks.has(id)) return;
    startLocks.add(id);
    try {
      const decl = ownerOf(id).get(id);
      if (!decl?.wanted) return;
      if (statuses.get(id)?.status === "running") return;
      // Don't spawn a doomed ffmpeg against a dead input; re-check until ready.
      const gate = sourceGate(decl);
      if (!gate.ready) {
        scheduleTryStart(id, gate.recheckMs);
        return;
      }
      await startJob(decl);
    } catch (err) {
      // Not retried from here: the next input edge or manual start, or
      // else the backstop (startOrphanedJobs), tries again.
      console.warn(red(`${tag(id)} auto-start failed:`), err);
      const error = err instanceof Error ? err.message : String(err);
      logEvent("job-start-failed", id, { error });
      noteStartProblem(id, "startFailure", `Start failed: ${error}`);
    } finally {
      startLocks.delete(id);
    }
  }

  function trackSpeed(
    id: string,
    p: JobProgress,
    now: number,
    outTimeUs: number,
  ): void {
    if (
      p.lastOutTimeWallMs !== null &&
      now - p.lastOutTimeWallMs > SPEED_GAP_RESET_MS
    ) {
      p.speedWindow = null;
      p.lastSpeed = null;
      p.slowWindows = 0;
      p.fallingBehindWarning = null;
      warningEnded(id, "falling-behind", "progress paused");
    }
    if (!p.speedWindow) {
      p.speedWindow = { wallMs: now, outTimeUs };
      return;
    }
    const wallMs = now - p.speedWindow.wallMs;
    if (wallMs < SPEED_WINDOW_MS) return;
    const speed = (outTimeUs - p.speedWindow.outTimeUs) / 1000 / wallMs;
    p.speedWindow = { wallMs: now, outTimeUs };
    if (p.speedSettled) p.lastSpeed = speed;
    else p.speedSettled = true;
    if (speed >= SPEED_WARN_BELOW) {
      p.slowWindows = 0;
      p.fallingBehindWarning = null;
      warningEnded(id, "falling-behind", "cleared");
      return;
    }
    p.slowWindows++;
    if (p.slowWindows < SPEED_WARN_WINDOWS) return;
    const warning = `Running at ${speed.toFixed(2)}x realtime and falling behind live (slow encode or destination, or the input is delivering slowly).`;
    p.fallingBehindWarning = warning;
    warningStarted(id, "falling-behind", warning);
  }

  function noteProgress(id: string, line: string): void {
    const p = progress.get(id);
    if (!p) return;
    p.lastProgressAtMs = Date.now();

    const totalSize = parseProgressNumber(line, "total_size=");
    if (
      totalSize != null &&
      (p.lastTotalSize == null || totalSize > p.lastTotalSize)
    ) {
      p.lastTotalSize = totalSize;
      p.lastOutputProgressAtMs = p.lastProgressAtMs;
      return;
    }

    // ffmpeg quirk: the '-progress' key is named out_time_ms but its value
    // is MICROSECONDS (same as out_time_us; kept for compatibility). The
    // watchdog only compares it monotonically so the unit doesn't affect
    // behavior, but error messages must label it as µs.
    const outTimeMs = parseProgressNumber(line, "out_time_ms=");
    // `total_size` comes before it in each report.
    if (outTimeMs != null && p.lastTotalSize != null) {
      noteOutputReport(
        p.avDesync,
        p.lastProgressAtMs,
        outTimeMs,
        p.lastTotalSize,
      );
    }
    if (
      outTimeMs != null &&
      (p.lastOutTimeMs == null || outTimeMs > p.lastOutTimeMs)
    ) {
      const now = p.lastProgressAtMs;
      if (p.monitorMediaClock && p.lastOutTimeMs != null) {
        const wallDeltaMs = now - (p.lastOutTimeWallMs ?? now);
        const mediaDeltaMs = (outTimeMs - p.lastOutTimeMs) / 1000;
        if (wallDeltaMs >= 500 && mediaDeltaMs >= 0) {
          const speed = mediaDeltaMs / wallDeltaMs;
          if (speed > 1.1) {
            p.fastMediaSinceMs ??= now;
            if (now - p.fastMediaSinceMs >= 10_000) {
              const warning = `FFmpeg media clock is running fast (${speed.toFixed(2)}x realtime).`;
              warningStarted(id, "media-clock", warning);
              p.mediaClockWarning = warning;
            }
          } else {
            p.fastMediaSinceMs = null;
            warningEnded(id, "media-clock", "cleared");
            p.mediaClockWarning = null;
          }
        }
      }
      trackSpeed(id, p, now, outTimeMs);
      p.lastOutTimeMs = outTimeMs;
      p.lastOutTimeWallMs = now;
      p.lastOutputProgressAtMs = p.lastProgressAtMs;
      return;
    }

    if (line.startsWith("bitrate=")) {
      p.lastBitrateKbps = parseBitrateKbps(line);
    }
  }

  // The warning a Job's card shows, and when it began. One at a time, in
  // this order of importance.
  function currentWarning(
    id: string,
    p: JobProgress | undefined,
  ): { reason: string; sinceMs: number | null } | null {
    const startedAt = (kind: WarningKind): number | null =>
      warningEpisodes.get(`${id}:${kind}`)?.startedAtMs ?? null;
    const socket = socketWarnings.get(id);
    if (socket) return { reason: socket.reason, sinceMs: socket.badSinceMs };
    const memory = memoryWarnings.get(id);
    if (memory) return { reason: memory, sinceMs: startedAt("memory") };
    if (!p) return null;
    if (warningEpisodes.has(`${id}:position`)) {
      return { reason: POSITION_STALL_WARNING, sinceMs: p.lastOutTimeWallMs };
    }
    const timing = timingWarningFor(id, p, Date.now());
    if (timing) return timing;
    if (p.fallingBehindWarning) {
      return {
        reason: p.fallingBehindWarning,
        sinceMs: startedAt("falling-behind"),
      };
    }
    return null;
  }

  function timingWarningFor(
    id: string,
    p: JobProgress,
    now: number,
  ): { reason: string; sinceMs: number | null } | null {
    if (p.mediaClockWarning) {
      return {
        reason: p.mediaClockWarning,
        sinceMs: warningEpisodes.get(`${id}:media-clock`)?.startedAtMs ?? null,
      };
    }
    const burst = p.timestampBurst;
    if (
      p.lastTimestampWarning &&
      p.lastTimestampWarningAtMs !== null &&
      now - p.lastTimestampWarningAtMs <= TIMESTAMP_QUIET_MS &&
      burst &&
      (burst.timing ||
        burst.lastAtMs - burst.startedAtMs >= DECODE_WARNING_GRACE_MS)
    ) {
      return { reason: p.lastTimestampWarning, sinceMs: burst.startedAtMs };
    }
    if (p.monitorMediaClock && now - p.lastOutputProgressAtMs >= 15_000) {
      return {
        reason: `FFmpeg media progress has stalled for ${Math.round((now - p.lastOutputProgressAtMs) / 1000)}s.`,
        sinceMs: p.lastOutputProgressAtMs,
      };
    }
    return null;
  }

  function flushTimestampSummary(
    id: string,
    burst: TimestampBurst,
    now: number,
  ): void {
    if (burst.pendingCount === 0) return;
    logEvent("ffmpeg-timestamp-warning-summary", id, {
      windowMs: now - burst.lastSummaryAtMs,
      count: burst.pendingCount,
      kinds: Object.fromEntries(burst.pendingKinds),
      totalCount: burst.count,
      lastLine: burst.lastLine,
    });
    burst.pendingCount = 0;
    burst.pendingKinds.clear();
    burst.lastSummaryAtMs = now;
  }

  // True (and records the claim) if this Job's burst class has not been
  // written to its History within the interval.
  function claimBurstHistory(id: string, cls: string, now: number): boolean {
    const key = `${id}:${cls}`;
    const last = burstHistoryAtMs.get(key);
    if (last !== undefined && now - last < BURST_HISTORY_INTERVAL_MS)
      return false;
    burstHistoryAtMs.set(key, now);
    return true;
  }

  // Writes one 'warning' record to the Job's History, at most once
  // per interval per Job and class (see BURST_HISTORY_INTERVAL_MS).
  function recordWarningHistory(
    id: string,
    cls: string,
    startedAtMs: number,
    text: string,
  ) {
    if (!claimBurstHistory(id, cls, startedAtMs)) return;
    try {
      addHistory(id, text, "warning");
    } catch (err) {
      console.warn(
        red(`${tag(id)} failed to record warning history:`),
        err instanceof Error ? err.message : err,
      );
    }
  }

  // Warnings that otherwise only show on the card (high memory, unhealthy
  // destination socket, media clock running fast) are tracked as episodes: one
  // diagnostics event when one starts, and one event plus one History record
  // when it ends (it clears, or the process exits).
  function warningStarted(
    id: string,
    kind: WarningKind,
    message: string,
  ): void {
    const key = `${id}:${kind}`;
    if (warningEpisodes.has(key)) return;
    warningEpisodes.set(key, { startedAtMs: Date.now(), message });
    logEvent("ffmpeg-warning-started", id, { kind, message });
  }

  function warningEnded(id: string, kind: WarningKind, reason: string): void {
    const key = `${id}:${kind}`;
    const episode = warningEpisodes.get(key);
    if (!episode) return;
    warningEpisodes.delete(key);
    const durationMs = Date.now() - episode.startedAtMs;
    logEvent("ffmpeg-warning-ended", id, {
      kind,
      durationMs,
      reason,
      message: episode.message,
    });
    recordWarningHistory(
      id,
      kind,
      episode.startedAtMs,
      `${episode.message} (lasted ${formatDuration(durationMs)}${reason === "cleared" ? "" : `, ${reason}`})`,
    );
  }

  function endWarningEpisodes(id: string, reason: string): void {
    for (const kind of WARNING_KINDS) warningEnded(id, kind, reason);
  }

  function updatePositionWarning(
    id: string,
    pipelineId: number,
    p: JobProgress,
    now: number,
  ): void {
    if (p.lastOutTimeWallMs === null) return;
    if (now - p.lastOutTimeWallMs < POSITION_STALL_WARN_MS) {
      warningEnded(id, "position", "cleared");
    } else if (now - p.lastOutputProgressAtMs < POSITION_STALL_DATA_MS) {
      warningStarted(id, "position", POSITION_STALL_WARNING);
      inputFaultAt.set(pipelineId, now);
    }
  }

  function updateMemoryWarning(
    id: string,
    rssBytes: number | null,
    limitBytes: number,
  ) {
    if (rssBytes != null && rssBytes >= limitBytes * MEMORY_WARNING_RATIO) {
      const message = `High memory usage: ${formatMb(rssBytes / (1024 * 1024))} / ${formatMb(
        limitBytes / (1024 * 1024),
      )} limit (${Math.round((rssBytes / limitBytes) * 100)}%)`;
      memoryWarnings.set(id, message);
      warningStarted(id, "memory", message);
    } else {
      memoryWarnings.delete(id);
      warningEnded(id, "memory", "cleared");
    }
  }

  function recordBurstEnd(
    id: string,
    burst: TimestampBurst,
    reason: string,
  ): void {
    const durationMs = burst.lastAtMs - burst.startedAtMs;
    // Join noise (a short decode-only burst) is routine, not history.
    if (!burst.timing && durationMs < DECODE_WARNING_GRACE_MS) return;
    const kind = burst.timing ? "timestamp" : "decode";
    recordWarningHistory(
      id,
      kind,
      burst.startedAtMs,
      `FFmpeg ${kind} warnings ${reason} after ${formatDuration(durationMs)} (${burst.count} warnings). First: ${burst.firstLine}`,
    );
  }

  // Advances a burst's state: quiet period over -> recovered, pending counts
  // -> periodic summary. Called on every new warning and from the watchdog
  // tick (which is what notices the quiet).
  function evaluateTimestampBurst(
    id: string,
    p: JobProgress,
    now: number,
  ): void {
    const burst = p.timestampBurst;
    if (!burst) return;
    if (now - burst.lastAtMs >= TIMESTAMP_QUIET_MS) {
      flushTimestampSummary(id, burst, burst.lastAtMs);
      const durationMs = burst.lastAtMs - burst.startedAtMs;
      logEvent("ffmpeg-timestamp-recovered", id, {
        durationMs,
        count: burst.count,
        quietMs: TIMESTAMP_QUIET_MS,
      });
      recordBurstEnd(id, burst, "stopped");
      console.log(
        green(
          `${tag(id)} ffmpeg timestamp warnings stopped after ${formatDuration(durationMs)} (${burst.count} warnings)`,
        ),
      );
      p.timestampBurst = null;
      return;
    }
    if (now - burst.lastSummaryAtMs >= TIMESTAMP_SUMMARY_MS) {
      flushTimestampSummary(id, burst, now);
    }
  }

  function noteTimestampWarning(id: string, stderr: string): void {
    const p = progress.get(id);
    if (!p) return;
    const now = Date.now();
    // Close a burst whose quiet period already elapsed (the watchdog tick
    // may not have run yet) so these lines start a new one.
    if (
      p.timestampBurst &&
      now - p.timestampBurst.lastAtMs >= TIMESTAMP_QUIET_MS
    ) {
      evaluateTimestampBurst(id, p, now);
    }
    for (const raw of stderr.split(/\r?\n/)) {
      const line = raw.trim();
      const match = TIMESTAMP_WARNING_PATTERNS.find(({ pattern }) =>
        pattern.test(line),
      );
      if (!match) continue;
      p.lastTimestampWarningAtMs = now;
      noteDiscontinuity(p.avDesync, now, line);
      p.lastTimestampWarning = isTimestampFlood(p.avDesync)
        ? `${maybeOutOfSync(labelOf(id))} FFmpeg reported: ${line}`
        : `FFmpeg reported: ${line}`;
      const burst = (p.timestampBurst ??= {
        startedAtMs: now,
        lastAtMs: now,
        count: 0,
        timing: false,
        firstLine: line,
        lastLine: line,
        knownKinds: new Set<string>(),
        lastSummaryAtMs: now,
        pendingCount: 0,
        pendingKinds: new Map<string, number>(),
      });
      burst.count++;
      burst.lastAtMs = now;
      burst.lastLine = line;
      burst.timing ||= match.timing;
      const kind = timestampWarningKind(line);
      if (
        !burst.knownKinds.has(kind) &&
        burst.knownKinds.size < TIMESTAMP_MAX_KINDS
      ) {
        burst.knownKinds.add(kind);
        logEvent("ffmpeg-timestamp-warning", id, { line });
      } else {
        const key = burst.knownKinds.has(kind) ? kind : "other";
        burst.pendingCount++;
        burst.pendingKinds.set(key, (burst.pendingKinds.get(key) ?? 0) + 1);
      }
    }
    evaluateTimestampBurst(id, p, now);
  }

  function buildWatchdogError(
    id: string,
    proc: ChildProcess,
    now: number,
    sourceText: string,
  ): string {
    const p = progress.get(id);
    const stalledForSec = p
      ? Math.round((now - p.lastOutputProgressAtMs) / 1000)
      : Math.round(OUTPUT_WATCHDOG_STALL_MS / 1000);
    const progressAgeSec = p
      ? Math.round((now - p.lastProgressAtMs) / 1000)
      : null;
    const stderr = p?.stderrTail.trim();

    return [
      "watchdog: ffmpeg output stalled; restarting process",
      `pid=${proc.pid ?? "unknown"}`,
      `no_output_progress_for=${stalledForSec}s`,
      `last_progress_line_age=${progressAgeSec == null ? "unknown" : `${progressAgeSec}s`}`,
      `last_total_size=${formatNullable(p?.lastTotalSize ?? null)}`,
      `last_out_time_us=${formatNullable(p?.lastOutTimeMs ?? null)}`,
      `last_bitrate_kbps=${formatNullable(p?.lastBitrateKbps ?? null)}`,
      sourceText,
      stderr ? `ffmpeg stderr tail:\n${stderr}` : "ffmpeg stderr tail: <empty>",
      `Restarting output: no ffmpeg output progress for ${stalledForSec}s`,
    ].join("\n");
  }

  function buildDesyncError(
    proc: ChildProcess,
    p: JobProgress,
    apartMs: number,
    sourceText: string,
  ): string {
    const stderr = p.stderrTail.trim();
    return [
      `watchdog: audio and video about ${Math.round(apartMs / 1000)}s out of sync; restarting process`,
      `pid=${proc.pid ?? "unknown"}`,
      "The input's video or audio stopped for that long while the other went on, and FFmpeg cannot get back in sync by itself.",
      `timestamp_warnings=${p.avDesync.flood?.count ?? 0}`,
      sourceText,
      stderr ? `ffmpeg stderr tail:\n${stderr}` : "ffmpeg stderr tail: <empty>",
    ].join("\n");
  }

  function buildSocketWatchdogError(
    id: string,
    proc: ChildProcess,
    reason: string,
    sourceText: string,
  ): string {
    const p = progress.get(id);
    const sockets =
      proc.pid == null ? [] : (tcpSocketsByPid.get(proc.pid) ?? []);
    const socketSnapshot =
      sockets.length === 0
        ? "socket_snapshot: <no sockets for pid>"
        : `socket_snapshot:\n${sockets
            .map((s) => `  ${s.state} peer=${s.peerAddress}:${s.peerPort}`)
            .join("\n")}`;
    return [
      isNoInputDataWarning(reason)
        ? "watchdog: ffmpeg received no input data; restarting process"
        : "watchdog: ffmpeg destination socket unhealthy; restarting process",
      `pid=${proc.pid ?? "unknown"}`,
      `socket_warning=${reason}`,
      socketSnapshot,
      `last_total_size=${formatNullable(p?.lastTotalSize ?? null)}`,
      `last_out_time_us=${formatNullable(p?.lastOutTimeMs ?? null)}`,
      `last_bitrate_kbps=${formatNullable(p?.lastBitrateKbps ?? null)}`,
      sourceText,
      p?.stderrTail.trim()
        ? `ffmpeg stderr tail:\n${p.stderrTail.trim()}`
        : "ffmpeg stderr tail: <empty>",
      `Restarting output: ${reason}`,
    ].join("\n");
  }

  function buildMemoryWatchdogError(
    id: string,
    proc: ChildProcess,
    rssBytes: number,
    limitBytes: number,
    now: number,
  ): string {
    const p = progress.get(id);
    const startedAtMs = startTimes.get(id);
    const uptimeSec = startedAtMs
      ? Math.round((now - startedAtMs) / 1000)
      : null;
    return [
      "watchdog: ffmpeg RSS exceeded memory limit; restarting process",
      `pid=${proc.pid ?? "unknown"}`,
      `rss_mb=${Math.round(rssBytes / (1024 * 1024))}`,
      `limit_mb=${Math.round(limitBytes / (1024 * 1024))}`,
      `uptime_s=${uptimeSec == null ? "unknown" : uptimeSec}`,
      p?.stderrTail.trim()
        ? `ffmpeg stderr tail:\n${p.stderrTail.trim()}`
        : "ffmpeg stderr tail: <empty>",
      `Restarting output: RSS ${formatMb(rssBytes / (1024 * 1024))} exceeded ${formatMb(
        limitBytes / (1024 * 1024),
      )} limit`,
    ].join("\n");
  }

  function refreshTcpSocketSnapshot(): void {
    if (socketSnapshotInProgress) return;
    if (![...processes.values()].some((proc) => proc.pid != null)) return;
    childProcess.execFile(
      "ss",
      ["-H", "-tanp"],
      { timeout: SOCKET_SNAPSHOT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        socketSnapshotInProgress = false;
        if (err) {
          tcpSocketsByPid = new Map();
          tcpSocketSnapshotUsable = false;
          return;
        }
        tcpSocketsByPid = parseTcpSocketSnapshot(stdout);
        tcpSocketSnapshotUsable = true;
      },
    );
    // After the call: it throws when out of memory, and then no callback clears this.
    socketSnapshotInProgress = true;
  }

  function recordSocketWarning(
    id: string,
    reason: string,
    now: number,
  ): SocketWarning {
    const existing = socketWarnings.get(id);
    if (existing?.reason === reason) return existing;
    const next = { reason, badSinceMs: existing?.badSinceMs ?? now };
    socketWarnings.set(id, next);
    warningStarted(
      id,
      "socket",
      isNoInputDataWarning(reason)
        ? reason
        : `Destination socket unhealthy: ${reason}`,
    );
    return next;
  }

  // What the Job was reading when the watchdog found it stuck.
  function describeInputSource(
    id: string,
  ): Promise<{ text: string; fields: Record<string, unknown> }> {
    const plan = spawned.get(id)?.plan;
    const upstream = plan?.upstream ?? null;
    return sourceDescriber.describe(
      { inputUrl: plan?.inputUrl ?? null, stream: plan?.stream ?? null },
      () => {
        if (upstream === null) return null;
        const p = progress.get(upstream);
        return {
          id: subjectOf(upstream),
          running: processes.has(upstream),
          ready: isReady(upstream),
          startedAtMs: startTimes.get(upstream) ?? null,
          bitrateKbps: p?.lastBitrateKbps ?? null,
          lastOutputProgressAtMs: p?.lastOutputProgressAtMs ?? null,
        };
      },
    );
  }

  // The ffmpeg-restart event every deliberate restart of a running process writes.
  function logRestart(
    id: string,
    proc: ChildProcess,
    reason: string,
    fields: Record<string, unknown> = {},
  ): void {
    logEvent("ffmpeg-restart", id, {
      ...keys(id, true),
      ...roleFields(id),
      reason,
      pid: proc.pid ?? null,
      ...fields,
    });
  }

  // A watchdog (or an owner's failJob) kills a running process for a retry: marked as
  // a watchdog kill so its exit writes no second crash record, then the normal close
  // path retries it.
  function killForRetry(
    id: string,
    proc: ChildProcess,
    reason: string,
    fields: Record<string, unknown> = {},
  ): void {
    logRestart(id, proc, reason, fields);
    noteWatchdogKill(id, reason);
    void killProcess(id, proc, false);
  }

  // Restarts a Job the watchdog found stuck. The input source is described
  // first (bounded), so the History and the diagnostics say what the Job was
  // waiting on; the process is checked again afterwards because it may have
  // exited, been stopped or been replaced in the meantime. One restart per Job
  // at a time: the watchdog tick keeps seeing the same fault until the kill lands.
  function restartStuckJob(
    decl: JobDecl,
    proc: ChildProcess,
    reason: string,
    logLine: string,
    buildError: (sourceText: string) => string,
    eventFields: Record<string, unknown> = {},
  ): void {
    const id = decl.id;
    if (watchdogRestarting.has(id)) return;
    watchdogRestarting.add(id);
    void (async () => {
      try {
        // The restart must not depend on the evidence: a failure to gather it
        // is recorded in its place.
        const source = await describeInputSource(id).catch((err: unknown) => {
          const error = err instanceof Error ? err.message : String(err);
          return {
            text: `input_source: unavailable (${error})`,
            fields: { error } as Record<string, unknown>,
          };
        });
        if (
          processes.get(id) !== proc ||
          watchdogKills.has(id) ||
          stopRequested.has(id)
        ) {
          return;
        }
        addHistory(id, buildError(source.text), "crash");
        console.warn(yellow(logLine));
        if (
          isNoInputDataWarning(reason) ||
          reason === "output progress stalled"
        ) {
          inputFaultAt.set(decl.pipelineId, Date.now());
        }
        killForRetry(id, proc, reason, {
          ...eventFields,
          inputSource: source.fields,
        });
      } finally {
        watchdogRestarting.delete(id);
      }
    })();
  }

  function maybeKillForSocketWarning(
    decl: JobDecl,
    proc: ChildProcess,
    reason: string,
    now: number,
  ): boolean {
    const id = decl.id;
    const warning = recordSocketWarning(id, reason, now);
    if (now - warning.badSinceMs <= OUTPUT_SOCKET_GRACE_MS) return false;

    const why = isNoInputDataWarning(reason)
      ? reason
      : `socket unhealthy: ${reason}`;
    restartStuckJob(
      decl,
      proc,
      why,
      `${tag(id)} (${labelOf(id)}) ${why}, killing pid=${proc.pid}`,
      (sourceText) => buildSocketWatchdogError(id, proc, reason, sourceText),
    );
    return true;
  }

  // A Job in any state but idle: it has a process, a start in progress, a
  // pending retry or re-check, or waits for another process to exit.
  function isActive(id: string): boolean {
    return (
      processes.has(id) ||
      startLocks.has(id) ||
      waitingOnExit.has(id) ||
      Boolean(retryState.get(id)?.timer)
    );
  }

  function activeIds(): string[] {
    const known = new Set([
      ...processes.keys(),
      ...startLocks.keys(),
      ...waitingOnExit,
      ...retryState.keys(),
    ]);
    return [...known].filter(isActive);
  }

  // Jobs that should be running but have no process, no pending retry or
  // re-check and no start in progress. Every normal path leaves one of those
  // behind, so this only catches bugs and unexpected throws (see tryStart).
  // A Job must look orphaned on two passes in a row, so Jobs about to be
  // started by the health poll's staggered restart are left to it.
  let orphansSeen = new Set<string>();
  function startOrphanedJobs(): void {
    if (shuttingDown) return;
    const orphans = new Set<string>();
    let kicked = 0;
    for (const owner of owners) {
      for (const decl of owner.list()) {
        if (!decl.wanted || isActive(decl.id)) continue;
        if (inputDown(decl)) continue;
        if (!orphansSeen.has(decl.id)) {
          orphans.add(decl.id);
          continue;
        }
        console.warn(
          yellow(
            `${tag(decl.id)} (${decl.label}) should be running but nothing was starting it; starting it`,
          ),
        );
        logEvent("job-restarted-by-backstop", decl.id, {
          [owner.eventKeys.label]: decl.label,
        });
        noteStartProblem(
          decl.id,
          "backstop",
          "Watchdog: it should have been running but nothing was starting it; starting it",
        );
        scheduleTryStart(decl.id, kicked++ * RESTART_STAGGER_MS);
      }
    }
    orphansSeen = orphans;
  }

  // A Job with a current crash that has since run for STABLE_RUN_MS and is
  // writing data has recovered: the crash stays in its History, marked
  // recovered, and stops being the current error (the card clears), and the
  // retry count starts over. Costs nothing for a Job without a current error.
  function noteRecovery(
    decl: JobDecl,
    startedAtMs: number,
    p: JobProgress,
    now: number,
  ): void {
    if (decl.currentErrorAtMs === null || now - startedAtMs < STABLE_RUN_MS)
      return;
    // The segment muxer (a recording) reports no total_size: its media time says it
    // writes.
    if ((p.lastTotalSize ?? p.lastOutTimeMs ?? 0) <= 0) return;
    // A crash recorded during this run is not one it has recovered from.
    if (!(decl.currentErrorAtMs < startedAtMs)) return;
    const id = decl.id;
    let crashes: number | null;
    try {
      crashes = db.markJobRecovered(id);
    } catch (err) {
      console.warn(red(`${tag(id)} could not record its recovery:`), err);
      return;
    }
    if (crashes === null) return;
    const retry = retryState.get(id);
    const failures = retry?.failures ?? 0;
    if (retry) retry.failures = 0;
    console.log(
      green(
        `${tag(id)} (${decl.label}) recovered: running for ${formatDuration(now - startedAtMs)} after ${crashes} crash${crashes === 1 ? "" : "es"}`,
      ),
    );
    logEvent("job-recovered", id, {
      ...keys(id, true),
      ...roleFields(id),
      crashes,
      failures,
      ranMs: now - startedAtMs,
    });
  }

  let lastWatchdogAtMs = Date.now();
  function checkWatchdog(): void {
    const now = Date.now();
    const sinceLastTickMs = now - lastWatchdogAtMs;
    lastWatchdogAtMs = now;
    refreshTcpSocketSnapshot();
    for (const [id, p] of progress) evaluateTimestampBurst(id, p, now);
    for (const [id, proc] of processes) {
      if (watchdogKills.has(id) || watchdogRestarting.has(id)) continue;
      const decl = ownerOf(id).get(id);
      if (!decl?.wanted) continue;
      const plan = spawned.get(id)?.plan;

      const startedAtMs = startTimes.get(id);
      const p = progress.get(id);
      if (!startedAtMs || !p || !plan) continue;
      updatePositionWarning(id, decl.pipelineId, p, now);
      if (inputDown(decl)) {
        // Not this Job's stall. After a Switcher that was away it has the whole stall time to
        // get data again. The time without an input is only left out, so an input or a server
        // status that comes and goes does not hold off the kill of a Job that hangs.
        p.stallCountsFromMs = pipelineSource.waitsForSwitcher(decl.pipelineId)
          ? now
          : Math.max(p.stallCountsFromMs, p.lastOutputProgressAtMs) +
            sinceLastTickMs;
        continue;
      }
      // A Job reading another Job reads it, not the input: while that one is
      // not ready (restarting, or about to be restarted by its own watchdog) a
      // lack of data is not this Job's fault.
      if (plan.upstream !== null && !isReady(plan.upstream)) {
        p.stallCountsFromMs = now;
        continue;
      }
      noteRecovery(decl, startedAtMs, p, now);

      const rssBytes = proc.pid == null ? null : readProcRssBytes(proc.pid);
      const limitBytes = outputMemoryLimitBytes(
        appConfig.outputWatchdog,
        plan.memoryEncoding,
        pipelineSource.isHighRes(decl.pipelineId),
      );
      if (rssBytes != null) {
        memoryUsage.set(id, { rssBytes, limitBytes });
      } else {
        memoryUsage.delete(id);
      }

      const cpuPercent =
        proc.pid == null ? null : cpuTracker.sample(id, proc.pid);
      if (cpuPercent != null) {
        cpuUsage.set(id, cpuPercent);
      } else {
        cpuUsage.delete(id);
      }

      if (now - startedAtMs >= OUTPUT_SOCKET_WARMUP_MS) {
        const socketWarning = destinationSocketWarning(
          { url: plan.destination },
          proc.pid ?? null,
          tcpSocketsByPid,
          tcpSocketSnapshotUsable,
          (p.lastTotalSize ?? 0) > 0,
        );
        if (socketWarning) {
          if (maybeKillForSocketWarning(decl, proc, socketWarning, now))
            continue;
        } else {
          socketWarnings.delete(id);
          warningEnded(id, "socket", "cleared");
        }
      }

      if (now - startedAtMs >= OUTPUT_WATCHDOG_WARMUP_MS) {
        if (rssBytes != null && rssBytes >= limitBytes) {
          addHistory(
            id,
            buildMemoryWatchdogError(id, proc, rssBytes, limitBytes, now),
            "crash",
          );
          console.warn(
            yellow(
              `${tag(id)} (${decl.label}) memory limit exceeded: rss=${formatMb(
                rssBytes / (1024 * 1024),
              )} (limit ${formatMb(
                limitBytes / (1024 * 1024),
              )}), killing pid=${proc.pid} for retry`,
            ),
          );
          killForRetry(id, proc, "memory limit exceeded", {
            rssMb: Math.round(rssBytes / (1024 * 1024)),
            limitMb: Math.round(limitBytes / (1024 * 1024)),
          });
          continue;
        }
        updateMemoryWarning(id, rssBytes, limitBytes);
      }

      const apartMs = stuckDesyncMs(p.avDesync, now);
      const lastDesyncRestart = desyncRestartAtMs.get(id);
      if (
        apartMs !== null &&
        (lastDesyncRestart === undefined ||
          now - lastDesyncRestart >= DESYNC_RESTART_INTERVAL_MS)
      ) {
        desyncRestartAtMs.set(id, now);
        restartStuckJob(
          decl,
          proc,
          "audio and video out of sync",
          `${tag(id)} (${decl.label}) audio and video about ${Math.round(apartMs / 1000)}s out of sync, killing pid=${proc.pid} for retry`,
          (sourceText) => buildDesyncError(proc, p, apartMs, sourceText),
          {
            apartMs: Math.round(apartMs),
            gapMs: p.avDesync.flood?.gapMs,
            warnings: p.avDesync.flood?.count,
          },
        );
        continue;
      }

      if (now - startedAtMs < OUTPUT_WATCHDOG_WARMUP_MS) continue;
      if (
        now - Math.max(p.lastOutputProgressAtMs, p.stallCountsFromMs) <=
        OUTPUT_WATCHDOG_STALL_MS
      )
        continue;

      const stalledSeconds = Math.round(
        (now - p.lastOutputProgressAtMs) / 1000,
      );
      restartStuckJob(
        decl,
        proc,
        "output progress stalled",
        `${tag(id)} (${decl.label}) stalled: no output progress for ${stalledSeconds}s, killing pid=${proc.pid} for retry`,
        (sourceText) => buildWatchdogError(id, proc, Date.now(), sourceText),
        { stalledSeconds },
      );
    }
  }

  // Resolves on the process's 'close', not its 'exit': the Job forgets its process
  // in startJob's close handler, which was registered first and so has run by then.
  // A kill that lands between exit and close (still in `processes`) would otherwise
  // wait for an exit that has already happened, and a waiter (retire) would act
  // before the close handler scheduled its restart.
  function killProcess(
    id: string,
    proc: ChildProcess,
    requestedStop = true,
  ): Promise<void> {
    if (requestedStop) stopRequested.add(id);
    proc.kill("SIGTERM");
    return new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }, SIGKILL_DELAY_MS);
      proc.once("close", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  // The process of another Job that publishes to `destination` and is being
  // killed, else null. A new publisher must not race the old one's teardown: the
  // platform would see two sessions on one key, and the old one's close can end
  // the new one's.
  function exitingPublisher(
    id: string,
    destination: string,
  ): ChildProcess | null {
    for (const [otherId, proc] of processes) {
      if (otherId === id) continue;
      if (spawned.get(otherId)?.plan.destination !== destination) continue;
      if (stopRequested.has(otherId) || watchdogKills.has(otherId)) return proc;
    }
    return null;
  }

  async function startJob(decl: JobDecl): Promise<void> {
    const id = decl.id;
    // shutdown() has killed every process and the kill sweep will not run again, so
    // a child spawned now would outlive the server. Not an error: the desired state
    // is untouched, and the Job starts again at the next boot.
    if (shuttingDown) {
      console.log(`${tag(id)} not started: the server is shutting down`);
      return;
    }
    const owner = ownerOf(id);
    const plan = owner.plan(decl);

    // The one place that spawns, so the one place that can promise a single
    // ffmpeg per Job whichever caller got here (start(), tryStart(), the
    // backstop) and however the checks before it interleave. A second spawn
    // would overwrite the map entry and leave the first process orphaned.
    if (processes.has(id)) {
      console.warn(
        yellow(
          `${tag(id)} (${decl.label}) already has an ffmpeg process; not starting a second one`,
        ),
      );
      logEvent("job-start-skipped", id, {
        [owner.eventKeys.label]: decl.label,
        reason: "process already registered",
      });
      return;
    }

    // Never two processes on one destination: wait for the exiting one's close
    // (its own close handler runs first and forgets it), then start.
    const blocker = exitingPublisher(id, plan.destination);
    if (blocker) {
      console.log(
        `${tag(id)} (${decl.label}) waits for pid=${blocker.pid} on the same destination to exit`,
      );
      logEvent("job-start-deferred", id, {
        [owner.eventKeys.label]: decl.label,
        reason: "destination still in use by an exiting process",
        blockerPid: blocker.pid ?? null,
      });
      waitingOnExit.add(id);
      blocker.once("close", () => {
        if (waitingOnExit.delete(id)) scheduleTryStart(id, 0);
      });
      return;
    }

    // stdout and stderr must stay as 'pipe' (not 'ignore' or 'inherit').
    // When Node.js exits for any reason — including SIGKILL or a crash — the OS
    // closes the read ends of these pipes. ffmpeg writes to stdout every ~1s via
    // '-progress pipe:1', so it receives SIGPIPE within a second and exits.
    // Using 'ignore' (i.e. /dev/null) would break this coupling and leave
    // orphaned ffmpeg processes running after the parent dies.
    const child: ChildProcess = childProcess.spawn(FFMPEG_CMD, plan.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: ffmpegEnv(),
    });

    processes.set(id, child);
    spawned.set(id, { decl, plan });
    const retry = retryState.get(id);
    if (retry) {
      retry.startFailureNoted = false;
      retry.backstopNoted = false;
    }
    const runNumber = (runCounts.get(id) ?? 0) + 1;
    runCounts.set(id, runNumber);
    runs.set(id, {
      pipelineId: decl.pipelineId,
      runId: `${subjectOf(id)}#${runNumber}`,
      pid: child.pid ?? null,
    });
    setStatus(id, "running", child.pid ?? null);
    progress.set(id, {
      lastProgressAtMs: Date.now(),
      lastOutputProgressAtMs: Date.now(),
      stallCountsFromMs: 0,
      lastOutTimeMs: null,
      lastTotalSize: null,
      lastBitrateKbps: null,
      stderrTail: "",
      monitorMediaClock:
        plan.inputUrl.startsWith("srt://") &&
        (plan.destination.startsWith("rtmp://") ||
          plan.destination.startsWith("rtmps://")),
      fastMediaSinceMs: null,
      mediaClockWarning: null,
      speedWindow: null,
      speedSettled: false,
      lastSpeed: null,
      slowWindows: 0,
      fallingBehindWarning: null,
      lastTimestampWarningAtMs: null,
      lastTimestampWarning: null,
      timestampBurst: null,
      avDesync: createAvDesyncTracker(),
      lastOutTimeWallMs: null,
    });
    console.log(green(`${tag(id)} (${decl.label}) started pid=${child.pid}`));
    logEvent("ffmpeg-started", id, {
      ...keys(id, true),
      pid: child.pid ?? null,
      ...roleFields(id),
      inputProtocol: plan.inputUrl.split(":", 1)[0],
      outputProtocol: plan.destination.split(":", 1)[0],
    });

    let buf = "";
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        noteProgress(id, line);
      }
    });

    let stderrTail = "";
    // Warnings are matched per line; a pipe read can end mid-line.
    let stderrPartial = "";
    // How this process read its input: logged once (see JobPlan.logInputInfo).
    const inputInfo = plan.logInputInfo ? createInputInfoCollector() : null;
    child.stderr?.on("data", (d: Buffer) => {
      const text = d.toString();
      stderrTail = (stderrTail + text).slice(-STDERR_TAIL_BYTES);
      const lines = (stderrPartial + text).split(/\r?\n|\r/);
      stderrPartial = (lines.pop() ?? "").slice(-STDERR_TAIL_BYTES);
      const p = progress.get(id);
      if (p) {
        p.stderrTail = stderrTail;
        if (lines.length > 0) noteTimestampWarning(id, lines.join("\n"));
      }
      if (inputInfo) {
        for (const line of lines) {
          const info = inputInfo.push(line);
          if (info) {
            logEvent("ffmpeg-input-info", id, {
              ...keys(id, true),
              ...roleFields(id),
              lines: info,
            });
          }
        }
      }
    });

    child.on("error", (err) => {
      console.warn(red(`${tag(id)} error:`), err.message);
      logEvent("ffmpeg-process-error", id, { error: err.message });
    });

    // The owner's word on an exit (JobOwner.onOwnExit). Its error is a failure of the
    // process, not of this handler.
    function ownExitNote(id: string, exit: OwnExit): string | null {
      if (!owner.onOwnExit) return null;
      try {
        return owner.onOwnExit(id, exit);
      } catch (err) {
        console.warn(red(`${tag(id)} ${owner.name} exit hook failed:`), err);
        logEvent("job-owner-hook-failed", id, {
          hook: "onOwnExit",
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? (err.stack ?? null) : null,
        });
        return null;
      }
    }

    child.on("close", (code, signal) => {
      const wasStop = stopRequested.delete(id);
      const wasWatchdog = watchdogKills.delete(id);
      const watchdogReason = watchdogReasons.get(id) ?? null;
      watchdogReasons.delete(id);
      const restartNote = restartNotes.get(id) ?? null;
      restartNotes.delete(id);
      const stopStreak = stopFailures.get(id) ?? null;
      stopFailures.delete(id);
      const startedAtMs = startTimes.get(id);
      const ranMs = startedAtMs === undefined ? 0 : Date.now() - startedAtMs;
      const label = labelOf(id);
      // Forgotten below with the process.
      const roles = roleFields(id);
      // setStatus() below drops the progress entry, so capture any open
      // timestamp-warning burst now to record it on the exit event.
      const openBurst = progress.get(id)?.timestampBurst ?? null;
      if (openBurst) recordBurstEnd(id, openBurst, "ended with ffmpeg exit");
      // 'close' comes after stdout has ended, so the final report has been read.
      const last = progress.get(id);
      if (last?.lastOutTimeMs != null && last.lastOutTimeWallMs != null) {
        owner.onExit?.(id, plan.args, {
          outTimeUs: last.lastOutTimeMs,
          atMs: last.lastOutTimeWallMs,
        });
      }
      // Asked before `wanted` is read below: the hook may change what the owner wants.
      const finishedNote =
        !wasStop && !shuttingDown
          ? ownExitNote(id, {
              clean: code === 0 && !wasWatchdog,
              stable: ranMs >= STABLE_RUN_MS,
            })
          : null;
      const finished = finishedNote !== null;
      const retry = retryState.get(id);
      if (retry && finished) {
        retry.failures = 0;
        retry.quickFailures = 0;
        retry.lastFailure = null;
      } else if (retry) {
        retry.quickFinishes = 0;
        // Also when a deliberate restart ended the run, which is no failure.
        if (ranMs >= STABLE_RUN_MS) retry.quickFailures = 0;
      }
      const status = wasStop || finished ? "stopped" : "failed";
      processes.delete(id);
      spawned.delete(id);
      setStatus(id, status, null);
      const exitColor = status === "failed" ? red : green;
      console.log(
        exitColor(
          `${tag(id)} (${label}) exited code=${code} signal=${signal} status=${status}`,
        ),
      );
      const exitStderr = stderrTail.trim();
      const stderrTailSameAsPrevious =
        exitStderr !== "" && lastExitStderr.get(id) === exitStderr;
      lastExitStderr.set(id, exitStderr);
      logEvent("ffmpeg-exited", id, {
        ...keys(id),
        [owner.eventKeys.label]: label,
        pid: child.pid ?? null,
        code,
        signal,
        status,
        ranMs,
        ...(finished ? { finished } : {}),
        ...roles,
        watchdog: wasWatchdog,
        reason: watchdogReason,
        stderrTail: stderrTailSameAsPrevious ? null : exitStderr || null,
        ...(stderrTailSameAsPrevious ? { stderrTailSameAsPrevious } : {}),
        ...(openBurst
          ? {
              timestampBurst: {
                durationMs: openBurst.lastAtMs - openBurst.startedAtMs,
                count: openBurst.count,
              },
            }
          : {}),
      });

      if (finished) {
        const detail = stderrTail.trim();
        recordStop(
          id,
          null,
          detail ? `${finishedNote}\n${detail}` : finishedNote,
        );
      } else if (!wasStop) {
        if (!wasWatchdog) {
          const detail = stderrTail.trim();
          const exitStr = `exit=${code ?? signal}`;
          addHistory(id, detail ? `${exitStr}\n${detail}` : exitStr, "crash");
        }
      } else if (!shuttingDown) {
        // Deliberate stop, not a failure. Always record a 'stopped'
        // marker — even with empty stderr — so it becomes the newest
        // history entry and immediately supersedes any earlier crash
        // (the current error is only the *latest* entry when it is a
        // crash). When ffmpeg did print something, it's also worth
        // keeping as a diagnostic breadcrumb (e.g. a run that never
        // crashed but also never made progress, and got stopped by hand
        // before any watchdog would have caught it). Skip during app
        // shutdown, which stops every running Job at once and would
        // otherwise flood each one's history with routine stop markers
        // on every restart/deploy.
        const detail = stderrTail.trim();
        recordStop(
          id,
          stopStreak,
          restartNote
            ? detail
              ? `${restartNote}\n${detail}`
              : restartNote
            : detail,
        );
      }

      // The owner hears of a failure (a shared encode restarts its readers).
      // Its error must not skip the retry below, nor escape from this handler.
      if (!wasStop && !finished && !shuttingDown && owner.onFailed) {
        const detail = stderrTail.trim();
        const what = wasWatchdog
          ? `watchdog: ${watchdogReason ?? "restarted"}`
          : `exit=${code ?? signal}`;
        try {
          owner.onFailed(id, detail ? `${what}\n${detail}` : what);
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          console.warn(
            red(`${tag(id)} ${owner.name} failure hook failed:`),
            err,
          );
          logEvent("job-owner-hook-failed", id, {
            hook: "onFailed",
            error,
            stack: err instanceof Error ? (err.stack ?? null) : null,
          });
        }
      }

      if (shuttingDown) return;
      const wanted = owner.get(id)?.wanted === true;
      if (!wasStop && !finished && wanted) {
        const r = getRetry(id);
        r.failures++;
        r.quickFailures = ranMs >= STABLE_RUN_MS ? 0 : r.quickFailures + 1;
        r.lastFailure = failureSummary(
          wasWatchdog,
          watchdogReason,
          stderrTail,
          code ?? signal,
        );
        scheduleRetry(id);
      } else if (finished && wanted) {
        startAfterFinish(id, ranMs);
      } else if (wanted) {
        // A deliberate restart (or a start that arrived while this stop's
        // kill was still in flight): start() saw status 'running' and bailed,
        // and a requested stop schedules no retry, so without this nothing
        // would respawn the process. The new process starts only now, after
        // the old one has exited. Not a failure.
        scheduleTryStart(id, 0);
      }
    });
  }

  function stop(id: string): void {
    noteStopStreak(id);
    clearRetry(id);
    const proc = processes.get(id);
    if (proc) {
      void killProcess(id, proc);
    } else {
      setStatus(id, "stopped", null);
      // No live process to kill — e.g. stopped mid retry-backoff,
      // between one crash and the next scheduled attempt. The
      // close handler (which normally records the 'stopped'
      // marker) never fires in that case, so record it here
      // instead — otherwise an earlier crash stays the newest
      // history entry forever and keeps showing as current.
      const streak = stopFailures.get(id) ?? null;
      stopFailures.delete(id);
      recordStop(id, streak, "");
    }
  }

  function restart(
    id: string,
    note: string,
    reason: string,
    how = `(${reason})`,
  ): boolean {
    const proc = processes.get(id);
    if (
      !proc ||
      statuses.get(id)?.status !== "running" ||
      stopRequested.has(id)
    ) {
      return false;
    }
    restartNotes.set(id, note);
    console.log(yellow(`${tag(id)} (${labelOf(id)}) restarted ${how}`));
    logRestart(id, proc, reason);
    void killProcess(id, proc, true);
    return true;
  }

  // Brings what runs in line with what the owners declare. A Job running or
  // retrying that is no longer wanted is stopped (a deliberate stop); a running
  // Job whose spec changed is restarted (its new process starts after the old
  // one has exited); a label change only renames it; a wanted Job that is idle
  // (no process, no pending retry or re-check, no start in progress) is started,
  // staggered, through tryStart and startJob's single-process guard. The first
  // pass only learns the declarations, so a boot does not spawn everything at
  // once (the health poll's staggered start does that). A Job whose start failed
  // before spawning is left to the backstop, so a start that keeps failing is
  // tried every 30-60 s, not on every pass.
  let firstPassDone = false;
  function reconcile(): void {
    if (shuttingDown) return;
    const wanted = new Map<string, JobDecl>();
    for (const owner of owners)
      for (const decl of owner.list())
        if (decl.wanted) wanted.set(decl.id, decl);

    for (const id of activeIds()) {
      if (wanted.has(id)) continue;
      if (stopRequested.has(id) || watchdogKills.has(id)) continue;
      // Read once more: a list and a row read a moment apart can disagree.
      if (ownerOf(id).get(id)?.wanted) continue;
      console.log(`${tag(id)} (${labelOf(id)}) no longer wanted; stopping it`);
      stop(id);
    }

    let kicked = 0;
    for (const [id, decl] of wanted) {
      const running = spawned.get(id);
      if (running && processes.has(id)) {
        if (stopRequested.has(id) || watchdogKills.has(id)) continue;
        if (!sameSpec(running.decl.spec, decl.spec)) {
          restart(id, "Restarted: settings edited", "settings edited");
        } else if (running.decl.label !== decl.label) {
          running.decl = { ...running.decl, label: decl.label };
        }
        continue;
      }
      if (
        firstPassDone &&
        !isActive(id) &&
        !retryState.get(id)?.startFailureNoted
      )
        scheduleTryStart(id, kicked++ * RESTART_STAGGER_MS);
    }
    firstPassDone = true;
  }

  const runner: JobRunner = {
    register(owner: JobOwner): void {
      owners.push(owner);
    },

    // The status check below is the cheap early exit. What guarantees a single
    // ffmpeg per Job is the processes check inside startJob(), right before
    // the spawn, so it holds even if an await is added before it.
    async start(id: string, options?: { byUser?: boolean }): Promise<void> {
      if (startLocks.has(id)) return;
      if (statuses.get(id)?.status === "running") return;
      const decl = ownerOf(id).get(id);
      if (!decl) throw new Error("Job not found");
      clearRetry(id);
      getRetry(id).failures = 0;
      // Source not ready yet — keep the Job wanted but don't spawn a doomed
      // ffmpeg. The recheck loop starts it once the source is ready.
      const gate = sourceGate(decl);
      if (options?.byUser) noteUserStart(decl, gate.ready);
      if (!gate.ready) {
        scheduleTryStart(id, gate.recheckMs);
        return;
      }
      await startJob(decl);
    },

    stop,
    restart,

    async stopAndWait(id: string): Promise<void> {
      clearRetry(id);
      const proc = processes.get(id);
      if (!proc) {
        setStatus(id, "stopped", null);
        return;
      }
      await killProcess(id, proc);
    },

    async retire(id: string): Promise<void> {
      await runner.stopAndWait(id);
      // stopAndWait resolves after the process's close handler has run, which
      // schedules a prompt restart if the owner still declared the Job wanted
      // at that moment; drop it.
      clearRetry(id);
    },

    kick(id: string, delayMs: number): boolean {
      if (statuses.get(id)?.status === "running") return false;
      const r = getRetry(id);
      r.failures = 0;
      scheduleTryStart(id, delayMs);
      return true;
    },

    failJob(id: string, reason: string, why: string): boolean {
      const proc = processes.get(id);
      if (!proc || watchdogKills.has(id) || stopRequested.has(id)) return false;
      // The source gate makes its retry wait for its source.
      console.warn(
        yellow(
          `${tag(id)} (${labelOf(id)}) restarting: ${why}, killing pid=${proc.pid}`,
        ),
      );
      killForRetry(id, proc, reason);
      return true;
    },

    stats,

    state(id: string): JobState | null {
      if (processes.has(id)) {
        return stopRequested.has(id) || watchdogKills.has(id)
          ? "stopping"
          : "running";
      }
      if (startLocks.has(id)) return "starting";
      if (waitingOnExit.has(id)) return "waiting";
      const r = retryState.get(id);
      if (r?.timer) return r.retryAtMs !== null ? "retrying" : "waiting";
      return null;
    },

    active: (prefix: string) =>
      activeIds().filter((id) => id.startsWith(prefix)),

    isReady,
    isRunning: (id: string) => processes.has(id),
    upstreamOf,
    startedAtMs: (id: string) => startTimes.get(id) ?? null,
    readersOf,

    takeInputFault(pipelineId: number): boolean {
      const at = inputFaultAt.get(pipelineId);
      inputFaultAt.delete(pipelineId);
      return at !== undefined && Date.now() - at <= INPUT_FAULT_TTL_MS;
    },

    reconcile,

    shutdown(): string[] {
      shuttingDown = true;
      const killed = [...processes.keys()];
      clearInterval(watchdogTimer);
      clearInterval(reconcileTimer);
      for (const r of retryState.values()) {
        if (r.timer) clearTimeout(r.timer);
      }
      waitingOnExit.clear();
      for (const [id, proc] of processes) {
        stopRequested.add(id);
        try {
          proc.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
      processes.clear();
      return killed;
    },
  };
  return runner;
}
