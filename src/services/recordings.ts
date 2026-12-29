import fs from "node:fs";
import path from "node:path";
import type { Db, OutputErrorRecord, Pipeline } from "../types.ts";
import { readAppConfig } from "../utils/appConfig.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { buildRecordingArgs, isRecordingFfmpegArgs } from "../utils/ffmpeg.ts";
import {
  RECORDING_JOB_PREFIX,
  recordingJobId,
  recordingPipelineIdOf,
} from "../utils/jobId.ts";
import { currentCrashRecord } from "../utils/lastError.ts";
import {
  MEDIA_DISK_FULL_PERCENT,
  MEDIA_DISK_RESUME_PERCENT,
  mediaDiskUsedPercent,
} from "../utils/mediaFolder.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { findPidsByExecutable } from "../utils/procStats.ts";
import {
  nextDiskStop,
  recordingPattern,
  uniqueRecordingStem,
} from "../utils/recording.ts";
import {
  type JobDecl,
  type JobOwner,
  type JobPlan,
  type JobRunner,
  type JobSource,
  restartWording,
} from "./jobs.ts";
import type { PipelineSource } from "./pipelineSource.ts";

// The recording of a pipeline with Record on: one copy-mode FFmpeg that reads what the
// outputs read (services/pipelineSource.ts) and writes hourly MPEG-TS files into the media
// folder. It is not an output: no row. It is a Job of the Job module (ADR 0010),
// `recording:<pipelineId>`, and this owner only says what should run: Record on, the input
// publishing and the disk not full. An input that goes away is therefore a deliberate stop,
// not a failure, and the next publisher gets a new process, so a new file.
//
// The file being written is read from the process's open files (/proc), which is exact
// across the hourly change of file and a rename of the pipeline.

const SHORT_ERROR_CHARS = 200;

// recording: a process is writing. waiting: Record is on and there is nothing to record yet.
// retrying: failed, waiting out the back-off. disk-full: stopped for the disk.
export type RecordingState = "recording" | "waiting" | "retrying" | "disk-full";

export interface RecordingStatus {
  state: RecordingState;
  // When the running process started; null unless recording.
  startedAtMs: number | null;
  failures: number;
  nextRetryAtMs: number | null;
  lastError: string | null;
  pid: number | null;
  cpuPercent: number | null;
  memoryUsageBytes: number | null;
  memoryLimitBytes: number | null;
  warningReason: string | null;
  warningSinceMs: number | null;
  // Whether the recording has a stored History.
  hasHistory: boolean;
}

export interface RecordingDeps {
  db: Pick<
    Db,
    "getPipeline" | "listPipelines" | "appendPipelineLog" | "getJobHistory"
  >;
  // Whether the pipeline's on-air input is publishing. It keeps its last answer while the
  // server cannot be read, so a recording does not stop for that.
  input: { isLive(pipelineId: number): boolean };
  source: Pick<PipelineSource, "stream">;
  jobs: JobRunner;
  // The media folder (utils/mediaFolder.ts).
  dir: string;
  diagnostics?: DiagnosticsLogger;
  diskUsedPercent?: (dir: string) => number | null;
  openFiles?: (pid: number) => string[];
}

export interface Recordings {
  // Null when Record is off.
  status(pipeline: Pick<Pipeline, "id" | "record">): RecordingStatus | null;
  history(pipelineId: number): OutputErrorRecord[];
  // The Record setting was saved: act on it now, not at the runner's next pass.
  changed(): void;
  // Reads the disk and stops or resumes every recording (utils/recording.ts). The health
  // poll calls it.
  checkDisk(): void;
  // A new file for a recording that started before `sinceMs`: the input it reads changed.
  restartIfOlder(pipelineId: number, why: string, sinceMs: number): void;
  // The names of the files in the media folder that are being written now: one look at the
  // processes' open files for each call.
  recordingFiles(): Set<string>;
  isRecording(name: string): boolean;
  // Stops the recording, waits for its process to exit and keeps it stopped until `resume`:
  // the caller deletes the pipeline next (see Switcher.retire).
  retire(pipelineId: number): Promise<void>;
  resume(pipelineId: number): void;
}

// The files a process has open, by their real paths. Empty when it cannot be read, which
// only happens to a process that has gone.
function openFilesOf(pid: number): string[] {
  const dir = `/proc/${pid}/fd`;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((fd) => {
    try {
      return [fs.readlinkSync(path.join(dir, fd))];
    } catch {
      return []; // closed meanwhile
    }
  });
}

function shortError(message: string): string {
  const line = message.trim().split("\n").pop() ?? "";
  return line.length > SHORT_ERROR_CHARS
    ? `${line.slice(0, SHORT_ERROR_CHARS - 3)}...`
    : line;
}

export function createRecordings({
  db,
  input,
  source,
  jobs,
  dir,
  diagnostics,
  diskUsedPercent = mediaDiskUsedPercent,
  openFiles = openFilesOf,
}: RecordingDeps): Recordings {
  // Pipelines being deleted: nothing is wanted of them.
  const retiring = new Set<number>();
  // Pipelines whose log says a recording started and not yet that it stopped.
  const started = new Set<number>();
  // Pipelines whose current streak of failures has its pipeline log line already.
  const failureLogged = new Set<number>();
  let diskStopped = false;
  // The error the media folder's path last gave, so a lasting one is logged once.
  let folderFailure: string | null = null;

  // Also creates the folder, which the disk reading needs; a failure shows when a
  // recording starts.
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    diagnostics?.event("media-dir-failed", {
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  function declOf(pipeline: Pipeline): JobDecl {
    const id = recordingJobId(pipeline.id);
    const stream = source.stream(pipeline);
    const wanted =
      pipeline.record &&
      !diskStopped &&
      !retiring.has(pipeline.id) &&
      input.isLive(pipeline.id);
    const error = currentCrashRecord(
      db.getJobHistory(id),
      wanted ? "running" : "stopped",
    );
    return {
      id,
      label: "Recording",
      pipelineId: pipeline.id,
      // A backup setting or input type that changes what is read restarts it.
      spec: { stream: stream.name, protocol: stream.protocol },
      wanted,
      currentErrorAtMs: error ? (error.lastTs ?? error.ts) : null,
    };
  }

  function stoppedBecause(pipeline: Pipeline): string {
    if (!pipeline.record) return "turned off";
    if (diskStopped) return "the disk is full";
    return "the input is not publishing";
  }

  // The pipeline log's lines follow the recording as a whole, not each process: a new file
  // is not a stop, and a failing one is logged once per streak.
  function logChanges(pipeline: Pipeline, decl: JobDecl): void {
    const running = jobs.isRunning(decl.id);
    if (running && !started.has(pipeline.id)) {
      started.add(pipeline.id);
      appendPipelineLogSafe(
        db,
        pipeline.id,
        "recording_started",
        "Recording started",
      );
    } else if (!running && !decl.wanted && started.delete(pipeline.id)) {
      failureLogged.delete(pipeline.id);
      appendPipelineLogSafe(
        db,
        pipeline.id,
        "recording_stopped",
        `Recording stopped: ${stoppedBecause(pipeline)}`,
      );
    }
    if (
      running &&
      failureLogged.has(pipeline.id) &&
      jobs.stats(decl.id).failures === 0
    ) {
      failureLogged.delete(pipeline.id);
      diagnostics?.event("recording-recovered", { pipelineId: pipeline.id });
      appendPipelineLogSafe(
        db,
        pipeline.id,
        "recording_recovered",
        "Recording running again",
      );
    }
  }

  const owner: JobOwner = {
    prefix: RECORDING_JOB_PREFIX,
    name: "recording",
    eventKeys: { subject: "pipelineId", label: "recordingName" },
    list(): JobDecl[] {
      const pipelines = db.listPipelines();
      const present = new Set(pipelines.map((p) => p.id));
      for (const set of [retiring, started, failureLogged]) {
        for (const id of set) if (!present.has(id)) set.delete(id);
      }
      const decls: JobDecl[] = [];
      for (const pipeline of pipelines) {
        if (!pipeline.record && !started.has(pipeline.id)) continue;
        const decl = declOf(pipeline);
        logChanges(pipeline, decl);
        if (decl.wanted) decls.push(decl);
      }
      return decls;
    },
    get(id: string): JobDecl | null {
      const pipeline = db.getPipeline(recordingPipelineIdOf(id));
      return pipeline ? declOf(pipeline) : null;
    },
    source: (): JobSource => ({ kind: "input" }),
    plan(decl: JobDecl): JobPlan {
      const pipeline = db.getPipeline(decl.pipelineId);
      if (!pipeline) throw new Error("Pipeline not found");
      fs.mkdirSync(dir, { recursive: true });
      const stream = source.stream(pipeline);
      const destination = `file:${recordingPattern(
        dir,
        uniqueRecordingStem(pipeline, db.listPipelines()),
        new Date(),
        (name) => fs.existsSync(path.join(dir, name)),
      )}`;
      return {
        args: buildRecordingArgs(stream.url, destination),
        inputUrl: stream.url,
        destination,
        upstream: null,
        stream: { app: "live", name: stream.name },
        memoryEncoding: "copy",
        logInputInfo: false,
      };
    },
    eventFields: () => ({}),
    onFailed(id: string, reason: string): void {
      const pipelineId = recordingPipelineIdOf(id);
      if (failureLogged.has(pipelineId)) return;
      failureLogged.add(pipelineId);
      appendPipelineLogSafe(
        db,
        pipelineId,
        "recording_failed",
        `Recording stopped unexpectedly (${shortError(reason)}); restarting with back-off`,
      );
    },
  };
  jobs.register(owner);

  function readDisk(): number | null {
    const used = diskUsedPercent(dir);
    diskStopped = nextDiskStop(diskStopped, used);
    return used;
  }

  function reportDisk(used: number | null): void {
    const pipelineIds = db
      .listPipelines()
      .filter((p) => p.record)
      .map((p) => p.id);
    const event = diskStopped
      ? "recording-disk-stopped"
      : "recording-disk-resumed";
    diagnostics?.event(event, {
      usedPercent: used === null ? null : Math.round(used),
      thresholdPercent: diskStopped
        ? MEDIA_DISK_FULL_PERCENT
        : MEDIA_DISK_RESUME_PERCENT,
      pipelineIds,
    });
    console.warn(
      `[recording] ${diskStopped ? "stopped: the media folder's disk is full" : "resumed: the media folder's disk has space again"}`,
    );
  }

  // A disk that is full at start must not get a recording before the first poll.
  const atStart = readDisk();
  if (diskStopped) reportDisk(atStart);

  function recordingFiles(): Set<string> {
    const files = new Set<string>();
    const pids = jobs
      .active(RECORDING_JOB_PREFIX)
      .flatMap((id) => jobs.stats(id).pid ?? []);
    if (pids.length === 0) return files;
    // /proc names files by their real paths. With no folder there is no recording file: a
    // recording that runs then fails, and says so in its History.
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
      folderFailure = null;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (folderFailure !== error) {
        folderFailure = error;
        console.error(`[recording] cannot read the media folder ${dir}:`, err);
      }
      return files;
    }
    for (const pid of pids) {
      for (const file of openFiles(pid)) {
        if (path.dirname(file) === realDir) files.add(path.basename(file));
      }
    }
    return files;
  }

  return {
    status(pipeline) {
      if (!pipeline.record) return null;
      const id = recordingJobId(pipeline.id);
      const wanted = owner.get(id)?.wanted === true;
      const jobState = jobs.state(id);
      const state: RecordingState = diskStopped
        ? "disk-full"
        : wanted && jobState === "running"
          ? "recording"
          : wanted && jobState === "retrying"
            ? "retrying"
            : "waiting";
      const stats = jobs.stats(id);
      const history = db.getJobHistory(id);
      // An input that went away is not a failure to show: only a wanted recording has one.
      const error = wanted ? currentCrashRecord(history, "running") : null;
      return {
        state,
        startedAtMs: state === "recording" ? stats.startedAtMs : null,
        failures: stats.failures,
        nextRetryAtMs: stats.nextRetryAtMs,
        lastError: error ? shortError(error.message) : null,
        pid: stats.pid,
        cpuPercent: stats.cpuPercent,
        memoryUsageBytes: stats.memoryUsageBytes,
        memoryLimitBytes: stats.memoryLimitBytes,
        warningReason: stats.warningReason,
        warningSinceMs: stats.warningSinceMs,
        hasHistory: history.length > 0,
      };
    },

    history: (pipelineId) => db.getJobHistory(recordingJobId(pipelineId)),

    changed: () => jobs.reconcile(),

    checkDisk() {
      const before = diskStopped;
      const used = readDisk();
      if (before === diskStopped) return;
      reportDisk(used);
      jobs.reconcile();
    },

    restartIfOlder(pipelineId, why, sinceMs) {
      const id = recordingJobId(pipelineId);
      if ((jobs.startedAtMs(id) ?? Infinity) >= sinceMs) return;
      jobs.restart(id, ...restartWording(why));
    },

    recordingFiles,
    isRecording: (name) => recordingFiles().has(name),

    async retire(pipelineId) {
      retiring.add(pipelineId);
      await jobs.retire(recordingJobId(pipelineId));
    },

    resume(pipelineId) {
      retiring.delete(pipelineId);
      jobs.reconcile();
    },
  };
}

// A recording a previous instance left running would go on writing into the media folder.
// Asked to end, not waited for, like the outputs' orphans.
export function killOrphanedRecordings(diagnostics: DiagnosticsLogger): number {
  let killed = 0;
  for (const pid of findPidsByExecutable(
    readAppConfig().ffmpegPath,
    isRecordingFfmpegArgs,
  )) {
    console.warn(
      `[recording] killing orphaned ffmpeg pid=${pid} left by a previous instance`,
    );
    try {
      process.kill(pid, "SIGTERM");
      killed++;
    } catch (err) {
      diagnostics.event("recording-signal-failed", {
        pid,
        signal: "SIGTERM",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return killed;
}
