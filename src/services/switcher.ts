import type {
  Db,
  OutputErrorRecord,
  Pipeline,
  PipelineInput,
} from "../types.ts";
import { readAppConfig } from "../utils/appConfig.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { buildSwitcherArgs, isSwitcherFfmpegArgs } from "../utils/ffmpeg.ts";
import { inputStreamName } from "../utils/inputKeys.ts";
import { switcherJobId } from "../utils/jobId.ts";
import { currentCrashRecord } from "../utils/lastError.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { findPidsByExecutable } from "../utils/procStats.ts";
import {
  rtmpPublishUrl,
  rtmpPullUrl,
  srtPublishUrl,
  srtPullUrl,
} from "../utils/srs.ts";
import { readSrsConfigValues } from "../utils/srsConfig.ts";
import type { InputProtocol } from "./inputState.ts";
import type {
  JobDecl,
  JobOwner,
  JobPlan,
  JobRunner,
  JobSource,
} from "./jobs.ts";
import type { PipelineInputs } from "./pipelineInputs.ts";

// The Switcher of a pipeline with backup on: one copy-mode FFmpeg that reads the on-air input
// (`main_<key>` or `back_<key>`) from SRS and publishes it onto the pipeline's own stream
// key, over the same protocol. Outputs, shared encodes, the preview and the probes read that
// key as they always did, so a switch is, to them, an encoder reconnecting (ADR 0009).
//
// It is not an output: no row, no desired state. It is a Job of the Job module (ADR 0010),
// `switcher:<pipelineId>`, and this owner only says what should run: backup on and the on-air
// input publishing, whether or not outputs run. The spec is the input and its protocol, so a
// switch is a spec change, which the runner carries out as stop, wait for the exit, start:
// never two publishers on the key (SRS refuses a second one). Retries with back-off, the
// stall, socket and memory watchdogs, History and the stats are the Job module's.

// The timestamp offset counts from the pipeline's epoch, the start of its first process. With
// no process for this long the readers of the key have had a gap longer than any swap, so a
// new epoch starts: the offset must not grow for ever (FLV timestamps wrap at 49 days).
const EPOCH_IDLE_RESET_MS = 60_000;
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
  inputs: Pick<
    PipelineInputs,
    "isLive" | "getProtocol" | "mismatch" | "observations"
  >;
  urls: SwitcherUrls;
  jobs: JobRunner;
  diagnostics?: DiagnosticsLogger;
}

export interface Switcher {
  // Puts `to` on air. `confirmRestart` says the caller knows that inputs which differ restart
  // the running outputs once: without it that switch is refused.
  requestSwitch(
    pipelineId: number,
    to: PipelineInput,
    confirmRestart: boolean,
  ): SwitchResult;
  // The switch the auto-switch decides on (services/autoSwitch.ts): the same, marked in the
  // History, the pipeline log and the diagnostics as automatic, with `reason`. It never
  // confirms a restart of the outputs: a switch that needs one is refused.
  requestAutoSwitch(
    pipelineId: number,
    to: PipelineInput,
    reason: string,
  ): SwitchResult;
  // Replaces the process by a new one on the same input: nothing downstream restarts. False
  // when the pipeline has no Switcher (no such pipeline, or backup off).
  restart(pipelineId: number, why: string): boolean;
  // How long ago the pipeline's publisher began to be swapped (a switch or restart Bunryu
  // made, or a crash of the process while its input still publishes), for the input
  // lifecycle's hold rule; null if never. An exit caused by the input going away is no swap.
  swapAgeMs(pipelineId: number): number | null;
  // The protocol the pipeline's plain key is published with: its latest process's, kept while
  // there is none, null with backup off or before the first. SRS keeps the first publisher's
  // protocol in its stream stats while the key has readers, so after a swap to an input of
  // the other protocol its own report is stale (ADR 0009).
  publishProtocol(pipelineId: number): InputProtocol | null;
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

function pipelineIdOf(jobId: string): number {
  return Number(jobId.slice("switcher:".length));
}

// The input the latest process was planned on, for the status and the hold rule.
interface Planned {
  input: PipelineInput;
  protocol: InputProtocol;
  starts: number;
}

// A process that failed on its own: whether it is a swap of the key's publisher or only the
// input ending is told by whether that input still publishes (see swapAgeMs).
interface Crash {
  at: number;
  input: PipelineInput;
}

export function createSwitcher({
  db,
  inputs,
  urls,
  jobs,
  diagnostics,
}: SwitcherDeps): Switcher {
  const planned = new Map<number, Planned>();
  const crashes = new Map<number, Crash>();
  // When a swap of the publisher of the plain key last began (a switch Bunryu made, a
  // restart it asked for): see SWITCH_HOLD_MS.
  const switchStartedAt = new Map<number, number>();
  const epochMs = new Map<number, number>();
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
    const protocol = inputs.getProtocol(pipeline.id, input);
    const wanted =
      pipeline.backup &&
      !retiring.has(pipeline.id) &&
      inputs.isLive(pipeline.id, input) &&
      protocol !== null;
    const error = currentError(id, wanted);
    return {
      id,
      label: labelOf(input),
      pipelineId: pipeline.id,
      spec: { input, protocol },
      wanted,
      currentErrorAtMs: error ? (error.lastTs ?? error.ts) : null,
    };
  }

  // Nothing waits for the runner's next pass after a switch or a restart: a Job that is
  // not running starts now, a retrying one does not wait out its back-off.
  function nudge(pipelineId: number): void {
    const id = switcherJobId(pipelineId);
    const state = jobs.state(id);
    if (state === "retrying") jobs.kick(id, 0);
    else if (state === null) jobs.reconcile();
  }

  const owner: JobOwner = {
    prefix: "switcher:",
    name: "switcher",
    eventKeys: { subject: "pipelineId", label: "switcherName" },
    list(): JobDecl[] {
      const pipelines = db.listPipelines();
      const present = new Set(pipelines.map((p) => p.id));
      for (const map of [
        planned,
        crashes,
        switchStartedAt,
        epochMs,
        lastRunningAt,
      ]) {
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
      const pipeline = db.getPipeline(pipelineIdOf(id));
      return pipeline?.backup ? declOf(pipeline) : null;
    },
    source(): JobSource {
      return { kind: "direct" };
    },
    plan(decl: JobDecl): JobPlan {
      const pipeline = db.getPipeline(decl.pipelineId);
      if (!pipeline) throw new Error("Pipeline not found");
      const input = decl.spec.input as PipelineInput;
      const protocol = decl.spec.protocol as InputProtocol | null;
      if (protocol === null)
        throw new Error(`The ${input} input has no known protocol`);
      const at = Date.now();
      const last = lastRunningAt.get(pipeline.id);
      let epoch = epochMs.get(pipeline.id);
      if (
        epoch === undefined ||
        (last !== undefined && at - last > EPOCH_IDLE_RESET_MS)
      ) {
        epoch = at;
        epochMs.set(pipeline.id, epoch);
      }
      lastRunningAt.set(pipeline.id, at);
      const offsetSec = (at - epoch) / 1000;
      const streamName = inputStreamName(pipeline.streamKey, input);
      const inputUrl = urls.pull(streamName, protocol);
      const destination = urls.publish(pipeline.streamKey, protocol);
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
    onFailed(id: string, reason: string): void {
      const pipelineId = pipelineIdOf(id);
      const input = planned.get(pipelineId)?.input;
      if (input) crashes.set(pipelineId, { at: Date.now(), input });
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
    switchStartedAt.set(pipelineId, Date.now());
    const how =
      automaticReason === null ? "" : ` automatically: ${automaticReason}`;
    const text = `Switched from ${from} to ${to}${how}`;
    diagnostics?.event("switcher-switched", {
      pipelineId,
      from,
      to,
      outputsRestart,
      automatic: automaticReason !== null,
      ...(automaticReason === null ? {} : { reason: automaticReason }),
    });
    appendPipelineLogSafe(
      db,
      pipelineId,
      automaticReason === null ? "switched" : "switched_auto",
      `${text}${outputsRestart ? "; the running outputs restart (the inputs differ)" : ""}`,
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
      switchTo(pipelineId, to, false, reason),

    restart(pipelineId, why) {
      const pipeline = db.getPipeline(pipelineId);
      if (!pipeline?.backup) return false;
      switchStartedAt.set(pipelineId, Date.now());
      crashes.delete(pipelineId);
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

    swapAgeMs(pipelineId) {
      // A crash is a swap only while its input still publishes.
      const crash = crashes.get(pipelineId);
      const crashedAt =
        crash && inputs.isLive(pipelineId, crash.input) ? crash.at : null;
      const switchedAt = switchStartedAt.get(pipelineId) ?? null;
      const startedAt =
        crashedAt === null || switchedAt === null
          ? (crashedAt ?? switchedAt)
          : Math.max(crashedAt, switchedAt);
      return startedAt === null ? null : Date.now() - startedAt;
    },

    publishProtocol: (pipelineId) =>
      db.getPipeline(pipelineId)?.backup
        ? (planned.get(pipelineId)?.protocol ?? null)
        : null,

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

// The Switcher with SRS on this host.
export const srsSwitcherUrls: SwitcherUrls = {
  pull: (name, protocol) =>
    protocol === "srt" ? srtPullUrl(name) : rtmpPullUrl(name),
  publish: (name, protocol) => {
    const srs = readSrsConfigValues();
    return protocol === "srt"
      ? srtPublishUrl(name, srs.rtmpHost, srs.srtPassphrase)
      : rtmpPublishUrl(name, srs.rtmpHost);
  },
};

// A Switcher a previous instance of the server left running would hold its pipeline's key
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
