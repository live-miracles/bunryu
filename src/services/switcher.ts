import type {
  Db,
  InputProtocol,
  OutputErrorRecord,
  Pipeline,
  PipelineInput,
} from "../types.ts";
import { readAppConfig } from "../utils/appConfig.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import {
  buildSwitcherArgs,
  isSwitcherFfmpegArgs,
  switcherOffsetSec,
} from "../utils/ffmpeg.ts";
import {
  inputStreamName,
  inputTypeOf,
  switcherStreamName,
} from "../utils/inputKeys.ts";
import {
  SWITCHER_JOB_PREFIX,
  switcherJobId,
  switcherPipelineIdOf,
} from "../utils/jobId.ts";
import { currentCrashRecord } from "../utils/lastError.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { findPidsByExecutable } from "../utils/procStats.ts";
import { readRelayConfig } from "../utils/relayConfig.ts";
import {
  rtmpPublishUrl,
  rtmpPullUrl,
  srtPublishUrl,
  srtPullUrl,
} from "../utils/srs.ts";
import type {
  JobDecl,
  JobOwner,
  JobPlan,
  JobRunner,
  JobSource,
} from "./jobs.ts";
import type { PipelineInputs } from "./pipelineInputs.ts";

// The Switcher of a pipeline with backup on: one copy-mode FFmpeg that reads the on-air input
// (`<key>` or `back_<key>`) from the server that carries it, SRS or Goryu, and publishes it to
// the same one onto the Switcher stream, `swch_<key>`. Outputs, shared encodes and the default
// preview read that stream whichever input is on air (services/pipelineSource.ts), so a switch
// is, to them, an encoder reconnecting (ADR 0012).
//
// It is not an output: no row, no desired state. It is a Job of the Job module (ADR 0010),
// `switcher:<pipelineId>`, and this owner only says what should run: backup on and the on-air
// input publishing, whether or not outputs run. The spec is the input and its type, so a
// switch is a spec change, which the runner carries out as stop, wait for the exit, start:
// never two publishers on the stream (both servers refuse a second one). Retries with back-off, the
// stall, socket and memory watchdogs, History and the stats are the Job module's.

// The timestamp offset counts from the pipeline's epoch, the start of its first process. The
// timestamps after it follow the encoder's clock, not this server's: when the last process
// ended ahead of the server's clock, the next one starts from that end. With
// no process for this long the readers of the stream have had a gap longer than any swap, so a
// new epoch starts: the offset must not grow for ever (FLV timestamps wrap at 49 days).
const EPOCH_IDLE_RESET_MS = 60_000;
// Drift is seconds a day, and the burst an RTMP reader starts with adds a GOP per switch. An
// end further ahead than this is an input's broken timestamps, which the next process must not
// carry on: it returns to the clock.
const MAX_AHEAD_SEC = 60;
const SHORT_ERROR_CHARS = 200;

// running: a process on the on-air input. switching: a swap is under way (old one stopping,
// new one starting). retrying: failed, waiting out the back-off. idle: nothing to run
// (the on-air input is not publishing).
export type SwitcherState = "running" | "switching" | "retrying" | "idle";

export interface SwitcherStatus {
  state: SwitcherState;
  onAir: PipelineInput;
  // The input the process reads; null while there is none.
  input: PipelineInput | null;
  pid: number | null;
  startedAtMs: number | null;
  // Processes started since the server did.
  starts: number;
  // Failures in a row (a stable run ends the streak).
  failures: number;
  nextRetryAtMs: number | null;
  lastError: string | null;
  // The Job module's measurements and warning, as an output's.
  bitrateKbps: number | null;
  cpuPercent: number | null;
  memoryUsageBytes: number | null;
  memoryLimitBytes: number | null;
  warningReason: string | null;
  warningSinceMs: number | null;
  // Whether the Switcher has a stored History.
  hasHistory: boolean;
}

export type SwitchRefusal =
  | "not-found"
  | "backup-off"
  | "not-publishing"
  | "needs-confirmation";

export type SwitchResult =
  | {
      ok: true;
      // False when the input asked for was on air already.
      switched: boolean;
      from: PipelineInput;
      to: PipelineInput;
      // The running outputs restart once, because the two inputs differ.
      outputsRestart: boolean;
    }
  | {
      ok: false;
      reason: SwitchRefusal;
      error: string;
      outputsRestart: boolean;
    };

export interface SwitcherUrls {
  // Where a process reads the stream `name` from, and publishes it to, over `protocol`.
  pull(name: string, protocol: InputProtocol): string;
  publish(name: string, protocol: InputProtocol): string;
}

export interface SwitcherDeps {
  db: Pick<
    Db,
    | "getPipeline"
    | "listPipelines"
    | "setPipelineOnAir"
    | "listOutputsForPipeline"
    | "appendPipelineLog"
    | "getJobHistory"
  >;
  inputs: Pick<PipelineInputs, "isLive" | "isReady" | "mismatch">;
  urls: SwitcherUrls;
  jobs: JobRunner;
  diagnostics?: DiagnosticsLogger;
}

// The Switcher stream as its readers find it. SRS keeps the first publisher's protocol in its
// stream stats while a stream has readers, so the protocol is known here, not read from SRS.
export interface SwitcherStream {
  // What the latest process was started on; null before the first.
  input: PipelineInput | null;
  protocol: InputProtocol | null;
  // When the running process started; null while there is none.
  startedAtMs: number | null;
  // The process runs on the on-air input as its type is now, is not being stopped and has
  // published data.
  ready: boolean;
}

export interface Switcher {
  // Puts `to` on air. `confirmRestart` says the caller knows that inputs which differ restart
  // the running outputs once: without it that switch is refused.
  requestSwitch(
    pipelineId: number,
    to: PipelineInput,
    confirmRestart: boolean,
  ): SwitchResult;
  // The switch the auto-switch decides on (services/autoSwitch.ts): the same, confirmed (inputs
  // that differ restart the running outputs once) and marked in the History, the pipeline log
  // and the diagnostics as automatic, with `reason`.
  requestAutoSwitch(
    pipelineId: number,
    to: PipelineInput,
    reason: string,
  ): SwitchResult;
  // Replaces the process by a new one on the same input: nothing downstream restarts. False
  // when the pipeline has no Switcher (no such pipeline, or backup off).
  restart(pipelineId: number, why: string): boolean;
  // What the Switcher stream carries now; null when the pipeline has no Switcher (backup off).
  stream(pipelineId: number): SwitcherStream | null;
  // Stops the Switcher and waits for its process to exit, and keeps it stopped until
  // `resume`: the caller deletes the pipeline next, and a stop that came after the delete
  // would leave a History row for a pipeline id the next new pipeline is given.
  retire(pipelineId: number): Promise<void>;
  resume(pipelineId: number): void;
  // Null when the pipeline has no Switcher (backup off).
  status(
    pipeline: Pick<Pipeline, "id" | "backup" | "onAir">,
  ): SwitcherStatus | null;
  // The stored History of the Switcher, as an output's.
  history(pipelineId: number): OutputErrorRecord[];
}

function isNoSuchProcess(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ESRCH";
}

function shortError(message: string): string {
  const line = message.trim().split("\n").pop() ?? "";
  return line.length > SHORT_ERROR_CHARS
    ? `${line.slice(0, SHORT_ERROR_CHARS - 3)}...`
    : line;
}

// The input the latest process was planned on, for the status and `stream`.
interface Planned {
  input: PipelineInput;
  protocol: InputProtocol;
  starts: number;
}

// Where the Switcher stream's timestamps had got to, and when.
interface TimelineEnd {
  sec: number;
  atMs: number;
}

export function createSwitcher({
  db,
  inputs,
  urls,
  jobs,
  diagnostics,
}: SwitcherDeps): Switcher {
  const planned = new Map<number, Planned>();
  const epochMs = new Map<number, number>();
  const ends = new Map<number, TimelineEnd>();
  const lastRunningAt = new Map<number, number>();
  // Pipelines being deleted: nothing is wanted of them (see Switcher.retire).
  const retiring = new Set<number>();
  // Pipelines whose current streak of failures has its pipeline log line already.
  const failureLogged = new Set<number>();

  const labelOf = (input: PipelineInput) =>
    `Switcher (${input === "main" ? "Main" : "Backup"})`;

  function currentError(
    jobId: string,
    wanted: boolean,
  ): OutputErrorRecord | null {
    return currentCrashRecord(
      db.getJobHistory(jobId),
      wanted ? "running" : "stopped",
    );
  }

  // What should run for a pipeline: its on-air input, while it publishes.
  function declOf(pipeline: Pipeline): JobDecl {
    const id = switcherJobId(pipeline.id);
    const input = pipeline.onAir;
    const wanted =
      pipeline.backup &&
      !retiring.has(pipeline.id) &&
      inputs.isLive(pipeline.id, input);
    const error = currentError(id, wanted);
    return {
      id,
      label: labelOf(input),
      pipelineId: pipeline.id,
      spec: { input, protocol: inputTypeOf(pipeline, input) },
      wanted,
      currentErrorAtMs: error ? (error.lastTs ?? error.ts) : null,
    };
  }

  // Nothing waits for the runner's next pass after a switch or a restart: a Job that is
  // not running starts now, a retrying one does not wait out its back-off, nor one that
  // waits for its old input's server the re-check. The runner still starts one process.
  function nudge(pipelineId: number): void {
    const id = switcherJobId(pipelineId);
    const state = jobs.state(id);
    if (state === "retrying" || state === "waiting") jobs.kick(id, 0);
    else if (state === null) jobs.reconcile();
  }

  const owner: JobOwner = {
    prefix: SWITCHER_JOB_PREFIX,
    name: "switcher",
    eventKeys: { subject: "pipelineId", label: "switcherName" },
    list(): JobDecl[] {
      const pipelines = db.listPipelines();
      const present = new Set(pipelines.map((p) => p.id));
      for (const map of [planned, epochMs, ends, lastRunningAt]) {
        for (const id of map.keys()) if (!present.has(id)) map.delete(id);
      }
      for (const id of retiring) if (!present.has(id)) retiring.delete(id);
      for (const id of failureLogged)
        if (!present.has(id)) failureLogged.delete(id);
      const decls: JobDecl[] = [];
      for (const pipeline of pipelines) {
        if (!pipeline.backup) continue;
        const id = switcherJobId(pipeline.id);
        if (jobs.isRunning(id)) lastRunningAt.set(pipeline.id, Date.now());
        if (
          failureLogged.has(pipeline.id) &&
          jobs.isRunning(id) &&
          jobs.stats(id).failures === 0
        ) {
          recovered(pipeline.id);
        }
        const decl = declOf(pipeline);
        if (decl.wanted) decls.push(decl);
      }
      return decls;
    },
    get(id: string): JobDecl | null {
      const pipeline = db.getPipeline(switcherPipelineIdOf(id));
      return pipeline?.backup ? declOf(pipeline) : null;
    },
    source(decl: JobDecl): JobSource {
      const input = decl.spec.input as PipelineInput;
      return { kind: "direct", ready: inputs.isReady(decl.pipelineId, input) };
    },
    plan(decl: JobDecl): JobPlan {
      const pipeline = db.getPipeline(decl.pipelineId);
      if (!pipeline) throw new Error("Pipeline not found");
      const input = decl.spec.input as PipelineInput;
      const protocol = decl.spec.protocol as InputProtocol;
      const at = Date.now();
      const last = lastRunningAt.get(pipeline.id);
      let epoch = epochMs.get(pipeline.id);
      if (
        epoch === undefined ||
        (last !== undefined && at - last > EPOCH_IDLE_RESET_MS)
      ) {
        epoch = at;
        epochMs.set(pipeline.id, epoch);
        ends.delete(pipeline.id);
      }
      lastRunningAt.set(pipeline.id, at);
      // The time since the last report is added: that far the old process may have got
      // without saying so, and the gap stays in the timeline.
      const end = ends.get(pipeline.id);
      const clockSec = (at - epoch) / 1000;
      const endSec = end ? end.sec + (at - end.atMs) / 1000 : 0;
      const broken = endSec - clockSec > MAX_AHEAD_SEC;
      if (broken) {
        ends.delete(pipeline.id);
        diagnostics?.event("switcher-timeline-reset", {
          pipelineId: pipeline.id,
          aheadSec: Math.round(endSec - clockSec),
          maxAheadSec: MAX_AHEAD_SEC,
        });
      }
      const offsetSec = broken ? clockSec : Math.max(clockSec, endSec);
      const streamName = inputStreamName(pipeline.streamKey, input);
      const inputUrl = urls.pull(streamName, protocol);
      const destination = urls.publish(
        switcherStreamName(pipeline.streamKey),
        protocol,
      );
      planned.set(pipeline.id, {
        input,
        protocol,
        starts: (planned.get(pipeline.id)?.starts ?? 0) + 1,
      });
      return {
        args: buildSwitcherArgs(inputUrl, destination, offsetSec),
        inputUrl,
        destination,
        upstream: null,
        stream: { app: "live", name: streamName },
        memoryEncoding: "copy",
        logInputInfo: false,
      };
    },
    eventFields: () => ({}),
    onExit(id, args, reached): void {
      ends.set(switcherPipelineIdOf(id), {
        sec: switcherOffsetSec(args) + reached.outTimeUs / 1_000_000,
        atMs: reached.atMs,
      });
    },
    onFailed(id: string, reason: string): void {
      const pipelineId = switcherPipelineIdOf(id);
      if (failureLogged.has(pipelineId)) return;
      failureLogged.add(pipelineId);
      appendPipelineLogSafe(
        db,
        pipelineId,
        "switcher_failed",
        `Switcher stopped unexpectedly (${shortError(reason)}); restarting with back-off`,
      );
    },
  };
  jobs.register(owner);

  function recovered(pipelineId: number): void {
    failureLogged.delete(pipelineId);
    diagnostics?.event("switcher-recovered", { pipelineId });
    appendPipelineLogSafe(
      db,
      pipelineId,
      "switcher_recovered",
      "Switcher running again",
    );
  }

  function switchTo(
    pipelineId: number,
    to: PipelineInput,
    confirmRestart: boolean,
    automaticReason: string | null,
  ): SwitchResult {
    const pipeline = db.getPipeline(pipelineId);
    const refuse = (
      reason: SwitchRefusal,
      error: string,
      outputsRestart = false,
    ): SwitchResult => ({ ok: false, reason, error, outputsRestart });
    if (!pipeline) return refuse("not-found", "Pipeline not found");
    if (!pipeline.backup)
      return refuse("backup-off", "Backup input is off for this pipeline");
    const from = pipeline.onAir;
    if (to === from) {
      return {
        ok: true,
        switched: false,
        from,
        to,
        outputsRestart: false,
      };
    }
    if (!inputs.isLive(pipelineId, to)) {
      return refuse("not-publishing", `The ${to} input is not publishing`);
    }
    // The Switcher would leave the input it reads and could not start on the other one.
    if (!inputs.isReady(pipelineId, to)) {
      return refuse(
        "not-publishing",
        `The server that carries the ${to} input cannot be read now`,
      );
    }
    const differ = inputs.mismatch(pipeline);
    const running = db
      .listOutputsForPipeline(pipelineId)
      .some((o) => o.desiredState === "running");
    const outputsRestart = differ !== null && running;
    if (outputsRestart && !confirmRestart) {
      return refuse(
        "needs-confirmation",
        `${differ}. Switching restarts the running outputs: confirm to switch`,
        true,
      );
    }
    db.setPipelineOnAir(pipelineId, to);
    const how =
      automaticReason === null ? "" : ` automatically: ${automaticReason}`;
    const restartNote = outputsRestart
      ? `; the running outputs restart. ${differ}`
      : "";
    const text = `Switched from ${from} to ${to}${how}${restartNote}`;
    diagnostics?.event("switcher-switched", {
      pipelineId,
      from,
      to,
      outputsRestart,
      ...(outputsRestart ? { differences: differ } : {}),
      automatic: automaticReason !== null,
      ...(automaticReason === null ? {} : { reason: automaticReason }),
    });
    appendPipelineLogSafe(
      db,
      pipelineId,
      automaticReason === null ? "switched" : "switched_auto",
      text,
    );
    // The new input is a new spec: the process on the old one is stopped, its exit waited
    // for, and the next one started. The restart's note is the History record of the switch.
    if (!jobs.restart(switcherJobId(pipelineId), text, "switch")) {
      nudge(pipelineId);
    }
    return { ok: true, switched: true, from, to, outputsRestart };
  }

  return {
    requestSwitch: (pipelineId, to, confirmRestart) =>
      switchTo(pipelineId, to, confirmRestart, null),

    requestAutoSwitch: (pipelineId, to, reason) =>
      switchTo(pipelineId, to, true, reason),

    restart(pipelineId, why) {
      const pipeline = db.getPipeline(pipelineId);
      if (!pipeline?.backup) return false;
      diagnostics?.event("switcher-restarted", {
        pipelineId,
        input: pipeline.onAir,
        why,
      });
      appendPipelineLogSafe(
        db,
        pipelineId,
        "switcher_restarted",
        `Switcher restarted: ${why}`,
      );
      if (!jobs.restart(switcherJobId(pipelineId), `Restarted: ${why}`, why)) {
        nudge(pipelineId);
      }
      return true;
    },

    async retire(pipelineId) {
      retiring.add(pipelineId);
      await jobs.retire(switcherJobId(pipelineId));
    },

    resume(pipelineId) {
      retiring.delete(pipelineId);
      // The runner's pass would not start it: it never saw the Switcher unwanted.
      jobs.kick(switcherJobId(pipelineId), 0);
    },

    stream(pipelineId) {
      const pipeline = db.getPipeline(pipelineId);
      if (!pipeline?.backup) return null;
      const id = switcherJobId(pipelineId);
      const plan = planned.get(pipelineId);
      return {
        input: plan?.input ?? null,
        protocol: plan?.protocol ?? null,
        startedAtMs: jobs.startedAtMs(id),
        ready:
          jobs.state(id) === "running" &&
          jobs.isReady(id) &&
          plan?.input === pipeline.onAir &&
          plan.protocol === inputTypeOf(pipeline, plan.input),
      };
    },

    status(pipeline) {
      if (!pipeline.backup) return null;
      const id = switcherJobId(pipeline.id);
      const decl = owner.get(id);
      const wanted = decl?.wanted === true;
      const jobState = jobs.state(id);
      const alive = jobs.isRunning(id) || jobState === "stopping";
      const plan = planned.get(pipeline.id);
      let state: SwitcherState;
      if (!wanted) state = alive ? "switching" : "idle";
      else if (jobState === "running" && plan?.input === pipeline.onAir)
        state = "running";
      else if (jobState === "retrying") state = "retrying";
      else state = "switching";
      const stats = jobs.stats(id);
      const history = db.getJobHistory(id);
      // An input that went away is not a failure to show: only a wanted Switcher has one.
      const error = wanted ? currentCrashRecord(history, "running") : null;
      return {
        state,
        onAir: pipeline.onAir,
        input: alive ? (plan?.input ?? null) : null,
        pid: stats.pid,
        startedAtMs: stats.startedAtMs,
        starts: plan?.starts ?? 0,
        failures: stats.failures,
        nextRetryAtMs: stats.nextRetryAtMs,
        lastError: error ? shortError(error.message) : null,
        bitrateKbps: stats.bitrateKbps,
        cpuPercent: stats.cpuPercent,
        memoryUsageBytes: stats.memoryUsageBytes,
        memoryLimitBytes: stats.memoryLimitBytes,
        warningReason: stats.warningReason,
        warningSinceMs: stats.warningSinceMs,
        hasHistory: history.length > 0,
      };
    },

    history: (pipelineId) => db.getJobHistory(switcherJobId(pipelineId)),
  };
}

// The Switcher with this host's servers: SRS for RTMP, Goryu for SRT.
export const localSwitcherUrls: SwitcherUrls = {
  pull: (name, protocol) =>
    protocol === "srt" ? srtPullUrl(name) : rtmpPullUrl(name),
  publish: (name, protocol) =>
    protocol === "srt"
      ? srtPublishUrl(name, "127.0.0.1", readRelayConfig().passphrase)
      : rtmpPublishUrl(name, "127.0.0.1"),
};

// A Switcher a previous instance of the server left running would hold its pipeline's Switcher stream
// against the new one. Asked to end, not waited for, like the outputs' orphans.
export function killOrphanedSwitchers(diagnostics: DiagnosticsLogger): number {
  let killed = 0;
  for (const pid of findPidsByExecutable(
    readAppConfig().ffmpegPath,
    isSwitcherFfmpegArgs,
  )) {
    console.warn(
      `[switcher] killing orphaned ffmpeg pid=${pid} left by a previous instance`,
    );
    try {
      process.kill(pid, "SIGTERM");
      killed++;
    } catch (err) {
      if (isNoSuchProcess(err)) continue;
      diagnostics.event("switcher-signal-failed", {
        pid,
        signal: "SIGTERM",
        error: err instanceof Error ? err.message : String(err),
        orphan: true,
      });
    }
  }
  return killed;
}
