import type { Db, Output } from "../types.ts";
import { type DiagnosticsLogger, runLogged } from "../utils/diagnostics.ts";
import {
  buildFfmpegArgs,
  logsInputInfo,
  validateOutputUrl,
} from "../utils/ffmpeg.ts";
import { encodeIdOf, encodeJobId, outputJobId } from "../utils/jobId.ts";
import {
  encodeRecipe,
  RENDITION_APP,
  renditionStreamName,
  renditionUrl,
  sharedEncodeId,
  sharedRecipe,
} from "../utils/renditions.ts";
import type { InputState } from "./inputState.ts";
import {
  type JobDecl,
  type JobOwner,
  type JobPlan,
  type JobRunner,
  type JobSource,
  type JobState,
  RESTART_STAGGER_MS,
} from "./jobs.ts";
import type { SharedEncodes } from "./renditions.ts";

// Outputs, the owner of the output Jobs (ADR 0010): each output row is one Job,
// wanted while its desired state is running. The Job module (jobs.ts) runs them;
// this file says what each one runs (its FFmpeg arguments, its source, whether it
// reads a shared encode) and keeps the OutputService the API and the health poll
// call, keyed by output id.

interface OutputStats {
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
  // The shared encode (see utils/renditions.ts) a running output is currently
  // pulling, else null.
  renditionId: string | null;
}

export interface OutputService {
  getStats(outputId: string): OutputStats;
  // `byUser`: a person pressed Start; the History gets a 'started' record.
  start(outputId: string, options?: { byUser?: boolean }): Promise<void>;
  stop(outputId: string): void;
  stopAndWait(outputId: string): Promise<void>;
  // Stops a running output and starts it again, recording the restart in its
  // History as a deliberate stop (not a failure). False when it is not running.
  restart(outputId: string, why?: string): boolean;
  // The input's format changed under running outputs (an encoder reconnected with
  // other video or audio codec parameters, see inputFormatOf): restarts, one RESTART_STAGGER_MS
  // apart, the pipeline's outputs that were already running before `startedBeforeMs`
  // (the new publisher's start; later ones already read the new format). Readers of
  // a shared encode restart with it, and so do the pipeline's shared encodes that were running
  // before. Returns how many restarts were scheduled.
  restartRunningOutputs(
    pipelineId: number,
    why: string,
    startedBeforeMs: number,
  ): number;
  restartPipelineOutputs(pipelineId: number, staggerBase?: number): number;
  // What the output's Job is doing (see JobState); null when it has no process,
  // no start in progress and no retry pending.
  state(outputId: string): JobState | null;
  // Applies the owners' declarations now instead of at the runner's next tick (after
  // an edit). A failure is logged, never thrown: the tick applies it a second later.
  reconcile(): void;
  // Whether a watchdog killed one of this pipeline's outputs for getting no data from its
  // input, or for an output that stopped progressing, within the last 30 s. Reading it
  // clears it. The health poll uses it to look at the input's media again, since an
  // encoder that lost its source keeps sending and looks fine until then.
  takeInputFault(pipelineId: number): boolean;
  // Stops the output for good, ahead of deleting its row: marks it
  // desired-stopped first (or its close handler respawns it), waits for the
  // process to exit, then drops any retry its exit left behind. Safe to call
  // on an output that is not running.
  retire(outputId: string): Promise<void>;
  // Kills every Job's ffmpeg without waiting (the runner is shared); returns the output
  // ids that were running.
  shutdown(): string[];
}

const PREFIX = "output:";

function outputIdOf(jobId: string): string {
  return jobId.slice(PREFIX.length);
}

// What the Job module compares: a different url or encoding restarts a running
// output, a new name only renames it.
function declOf(output: Output): JobDecl {
  return {
    id: outputJobId(output.id),
    label: output.name,
    pipelineId: output.pipelineId,
    spec: {
      url: output.url,
      videoEncoding: output.videoEncoding,
      audioEncoding: output.audioEncoding,
    },
    wanted: output.desiredState === "running",
    // lastError is "<ts of the latest crash>\n<message>".
    currentErrorAtMs:
      output.lastError === null ? null : Number.parseInt(output.lastError, 10),
  };
}

// `jobs` is the one Job runner of the process (src/index.ts makes it); this registers the
// outputs owner with it. `sharedEncodes` is asked which encodes a pipeline's restarts cover.
export function createOutputService(
  db: Db,
  inputState: InputState,
  jobs: JobRunner,
  sharedEncodes: Pick<SharedEncodes, "list" | "restart">,
  diagnostics?: DiagnosticsLogger,
): OutputService {
  // Whether this output goes through a shared encode, and which. Decided from the saved
  // configuration each time an output starts: it shares when at least two outputs of its
  // pipeline are configured with its recipe (see sharedRecipe). A running output never
  // switches mid-run; it joins or leaves an encode the next time it starts.
  function resolveShared(
    output: Output,
  ): { encodeId: string; url: string; streamName: string } | null {
    // Plain outputs (the vast majority) skip the database read.
    if (!encodeRecipe(output)) return null;
    const recipe = sharedRecipe(
      output,
      db.listOutputsForPipeline(output.pipelineId),
    );
    if (!recipe) return null;
    return {
      encodeId: sharedEncodeId(output.pipelineId, recipe),
      url: renditionUrl(output.pipelineId, recipe),
      streamName: renditionStreamName(output.pipelineId, recipe),
    };
  }

  // A shared output (see utils/renditions.ts) copies its encode's internal stream;
  // every other output pulls the input back the same way it was published (default
  // RTMP until known).
  function plan(decl: JobDecl): JobPlan {
    const output = db.getOutput(outputIdOf(decl.id));
    if (!output) throw new Error("Output not found");
    if (!validateOutputUrl(output.url)) throw new Error("Invalid output URL");
    const pipeline = db.getPipeline(output.pipelineId);
    if (!pipeline) throw new Error("Pipeline not found");
    const shared = resolveShared(output);
    const inputUrl = shared
      ? shared.url
      : inputState.pullUrl(pipeline.id, pipeline.streamKey);
    return {
      args: shared
        ? buildFfmpegArgs(inputUrl, output.url, "copy", "copy")
        : buildFfmpegArgs(
            inputUrl,
            output.url,
            output.audioEncoding,
            output.videoEncoding,
          ),
      inputUrl,
      destination: output.url,
      upstream: shared ? encodeJobId(shared.encodeId) : null,
      stream: shared
        ? { app: RENDITION_APP, name: shared.streamName }
        : { app: "live", name: pipeline.streamKey },
      // A shared output only copies, whatever preset its recipe names.
      memoryEncoding: shared ? "copy" : output.videoEncoding,
      // Only an audio transcode logs how it read its input.
      logInputInfo: !shared && logsInputInfo(output.audioEncoding),
    };
  }

  const owner: JobOwner = {
    prefix: PREFIX,
    name: "outputs",
    eventKeys: { subject: "outputId", label: "outputName" },
    list: () =>
      db
        .listOutputs()
        .filter((o) => o.desiredState === "running")
        .map(declOf),
    get(id: string): JobDecl | null {
      const output = db.getOutput(outputIdOf(id));
      return output ? declOf(output) : null;
    },
    source(decl: JobDecl): JobSource {
      const output = db.getOutput(outputIdOf(decl.id));
      const shared = output ? resolveShared(output) : null;
      if (!shared) return { kind: "input" };
      return { kind: "job", jobId: encodeJobId(shared.encodeId) };
    },
    plan,
    eventFields(decl: JobDecl, upstream: string | null) {
      // `upstream` is the encode Job's subject, which is the encode id.
      return upstream ? { renditionId: upstream } : {};
    },
  };
  jobs.register(owner);

  const service: OutputService = {
    getStats(outputId: string): OutputStats {
      const jobId = outputJobId(outputId);
      const { upstream, ...stats } = jobs.stats(jobId);
      return {
        ...stats,
        renditionId: upstream === null ? null : encodeIdOf(upstream),
      };
    },

    async start(
      outputId: string,
      options?: { byUser?: boolean },
    ): Promise<void> {
      const jobId = outputJobId(outputId);
      if (jobs.isRunning(jobId)) return;
      const output = db.getOutput(outputId);
      if (!output) throw new Error("Output not found");
      if (!validateOutputUrl(output.url)) throw new Error("Invalid output URL");
      await jobs.start(jobId, options);
    },

    stop(outputId: string): void {
      jobs.stop(outputJobId(outputId));
    },

    restart(outputId: string, why?: string): boolean {
      const jobId = outputJobId(outputId);
      if (!db.getOutput(outputId) || jobs.state(jobId) !== "running")
        return false;
      return jobs.restart(
        jobId,
        why ? `Restarted: ${why}` : "Restarted by user",
        why ?? "restarted by user",
        why ? `(${why})` : "by user",
      );
    },

    stopAndWait(outputId: string): Promise<void> {
      return jobs.stopAndWait(outputJobId(outputId));
    },

    restartRunningOutputs(
      pipelineId: number,
      why: string,
      startedBeforeMs: number,
    ): number {
      let scheduled = 0;
      // Shared encodes first: their readers restart with them.
      for (const encode of sharedEncodes.list(pipelineId)) {
        const startedAt = jobs.startedAtMs(encodeJobId(encode.id));
        if ((startedAt ?? Infinity) >= startedBeforeMs) continue;
        setTimeout(
          () =>
            runLogged(
              `restart-encode-${encode.id}`,
              () => sharedEncodes.restart(encode.id, why),
              diagnostics,
            ),
          scheduled * RESTART_STAGGER_MS,
        );
        scheduled++;
      }
      for (const output of db.listOutputsForPipeline(pipelineId)) {
        if (output.desiredState !== "running") continue;
        const jobId = outputJobId(output.id);
        // A reader goes down with its shared encode (see SharedEncodes.restart).
        if (jobs.upstreamOf(jobId) !== null) continue;
        if ((jobs.startedAtMs(jobId) ?? Infinity) >= startedBeforeMs) continue;
        setTimeout(
          () =>
            runLogged(
              `restart-${output.id}`,
              () => service.restart(output.id, why),
              diagnostics,
            ),
          scheduled * RESTART_STAGGER_MS,
        );
        scheduled++;
      }
      return scheduled;
    },

    takeInputFault(pipelineId: number): boolean {
      return jobs.takeInputFault(pipelineId);
    },

    state: (outputId: string) => jobs.state(outputJobId(outputId)),

    reconcile(): void {
      runLogged("reconcile-after-edit", () => jobs.reconcile(), diagnostics);
    },

    restartPipelineOutputs(pipelineId: number, staggerBase = 0): number {
      let scheduled = 0;
      for (const encode of sharedEncodes.list(pipelineId)) {
        const delayMs = (staggerBase + scheduled) * RESTART_STAGGER_MS;
        if (jobs.kick(encodeJobId(encode.id), delayMs)) scheduled++;
      }
      for (const output of db.listOutputsForPipeline(pipelineId)) {
        if (output.desiredState !== "running") continue;
        const delayMs = (staggerBase + scheduled) * RESTART_STAGGER_MS;
        if (jobs.kick(outputJobId(output.id), delayMs)) scheduled++;
      }
      return scheduled;
    },

    async retire(outputId: string): Promise<void> {
      if (db.getOutput(outputId)?.desiredState === "running") {
        db.setOutputDesiredState(outputId, "stopped");
      }
      await jobs.retire(outputJobId(outputId));
    },

    shutdown(): string[] {
      return jobs
        .shutdown()
        .filter((id) => id.startsWith(PREFIX))
        .map(outputIdOf);
    },
  };
  return service;
}
