import type { Db, Output } from "../types.ts";
import { type DiagnosticsLogger, runLogged } from "../utils/diagnostics.ts";
import {
  buildFfmpegArgs,
  logsInputInfo,
  validateOutputUrl,
} from "../utils/ffmpeg.ts";
import { outputJobId } from "../utils/jobId.ts";
import {
  encodeRecipe,
  isRenditionOutput,
  RENDITION_APP,
  renditionUrl,
  sharedRecipe,
} from "../utils/renditions.ts";
import {
  fetchSrsClientsForHealth,
  fetchSrsStreams,
  type SrsClient,
  type SrsStream,
} from "../utils/srs.ts";
import type { InputState } from "./inputState.ts";
import {
  createJobRunner,
  type JobDecl,
  type JobOwner,
  type JobPlan,
  type JobSource,
  RESTART_STAGGER_MS,
} from "./jobs.ts";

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
  // 'rendition' for a shared-encode row (see utils/renditions.ts), else 'output'.
  role: "rendition" | "output";
  // The rendition a running shared output is currently pulling, else null.
  renditionId: string | null;
  // Renditions only: running and already writing data (null for other outputs).
  ready: boolean | null;
}

export interface OutputService {
  getStats(outputId: string): OutputStats;
  // `byUser`: a person pressed Start; the History gets a 'started' record.
  start(outputId: string, options?: { byUser?: boolean }): Promise<void>;
  stop(outputId: string): void;
  stopAndWait(outputId: string): Promise<void>;
  // Stops a running output and starts it again, recording the restart in its
  // History as a deliberate stop (not a failure). Restarting a rendition
  // also restarts the outputs pulling from it. False when it is not running.
  restart(outputId: string, why?: string): boolean;
  // The input's format changed under running outputs (an encoder reconnected with
  // other video or audio codec parameters, see inputFormatOf): restarts, one RESTART_STAGGER_MS
  // apart, the pipeline's outputs that were already running before `startedBeforeMs`
  // (the new publisher's start; later ones already read the new format). Readers of
  // a shared encode restart with it. Returns how many restarts were scheduled.
  restartRunningOutputs(
    pipelineId: number,
    why: string,
    startedBeforeMs: number,
  ): number;
  // How many running outputs are reading this shared encode right now.
  readersOf(renditionId: string): number;
  restartPipelineOutputs(pipelineId: number, staggerBase?: number): number;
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
  // Kills every ffmpeg without waiting; returns the ids that were running.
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

export function createOutputService(
  db: Db,
  inputState: InputState,
  diagnostics?: DiagnosticsLogger,
  fetchStreams: () => Promise<SrsStream[]> = fetchSrsStreams,
  fetchClients: () => Promise<SrsClient[]> = fetchSrsClientsForHealth,
): OutputService {
  const jobs = createJobRunner({
    db,
    inputState,
    diagnostics,
    fetchStreams,
    fetchClients,
  });

  // Whether this output goes through a shared encode, and which rendition row
  // that is. Decided from the saved configuration each time an output starts: it
  // shares when at least two outputs of its pipeline are configured with its
  // recipe (see sharedRecipe). A running output never switches mid-run; it joins
  // or leaves an encode the next time it starts. `rendition` is null while the
  // reconciler has not created the row yet.
  function resolveShared(output: Output): { rendition: Output | null } | null {
    // Plain outputs (the vast majority) skip the database read.
    if (!encodeRecipe(output)) return null;
    const outputs = db.listOutputsForPipeline(output.pipelineId);
    const recipe = sharedRecipe(output, outputs);
    if (!recipe) return null;
    const url = renditionUrl(output.pipelineId, recipe);
    return { rendition: outputs.find((o) => o.url === url) ?? null };
  }

  // A shared output (see utils/renditions.ts) copies its rendition's internal
  // stream; every other output, including the rendition itself, pulls the input
  // back the same way it was published (default RTMP until known).
  function plan(decl: JobDecl): JobPlan {
    const output = db.getOutput(outputIdOf(decl.id));
    if (!output) throw new Error("Output not found");
    if (!validateOutputUrl(output.url)) throw new Error("Invalid output URL");
    const pipeline = db.getPipeline(output.pipelineId);
    if (!pipeline) throw new Error("Pipeline not found");
    const shared = resolveShared(output);
    const rendition = shared?.rendition ?? null;
    if (shared && !rendition) throw new Error("Shared encode not found");
    const inputUrl = rendition
      ? rendition.url
      : inputState.pullUrl(pipeline.id, pipeline.streamKey);
    return {
      args: rendition
        ? buildFfmpegArgs(inputUrl, output.url, "copy", "copy")
        : buildFfmpegArgs(
            inputUrl,
            output.url,
            output.audioEncoding,
            output.videoEncoding,
          ),
      inputUrl,
      destination: output.url,
      upstream: rendition ? outputJobId(rendition.id) : null,
      stream: rendition
        ? {
            app: RENDITION_APP,
            name: rendition.url.slice(rendition.url.lastIndexOf("/") + 1),
          }
        : { app: "live", name: pipeline.streamKey },
      // A shared output only copies, whatever preset its recipe names.
      memoryEncoding: rendition ? "copy" : output.videoEncoding,
      // Only an audio transcode logs how it read its input.
      logInputInfo: !rendition && logsInputInfo(output.audioEncoding),
    };
  }

  // The outputs meant to be running that depend on this rendition: those reading
  // it right now (even if the configuration has changed since they started), and
  // those waiting to start that will read it. An output running direct is neither,
  // whatever its recipe: the rendition's failure does not concern it.
  function dependentsOf(rendition: Output): Output[] {
    const renditionJob = outputJobId(rendition.id);
    const outputs = db.listOutputsForPipeline(rendition.pipelineId);
    return outputs.filter((o) => {
      if (isRenditionOutput(o) || o.desiredState !== "running") return false;
      const jobId = outputJobId(o.id);
      if (jobs.upstreamOf(jobId) === renditionJob) return true;
      if (jobs.isRunning(jobId)) return false;
      const recipe = sharedRecipe(o, outputs);
      return (
        recipe !== null && renditionUrl(o.pipelineId, recipe) === rendition.url
      );
    });
  }

  // A rendition that dies on its own takes its readers' input with it: restart
  // them (they wait for it to be ready again) and leave each a record saying why,
  // so their cards do not just show a reconnect.
  function failDependents(rendition: Output, reason: string): void {
    const message = `${rendition.name} failed: ${reason}`;
    const affected: string[] = [];
    const killed: string[] = [];
    for (const dep of dependentsOf(rendition)) {
      affected.push(dep.id);
      try {
        db.addJobHistory(outputJobId(dep.id), message, "crash");
      } catch {
        /* non-critical */
      }
      if (
        jobs.failJob(
          outputJobId(dep.id),
          "shared encode failed",
          `${rendition.name} failed`,
        )
      ) {
        killed.push(dep.id);
      }
    }
    if (affected.length === 0) return;
    diagnostics?.event("rendition-dependents-restarted", {
      renditionId: rendition.id,
      outputIds: affected,
      killedIds: killed,
      reason,
    });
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
      return {
        kind: "job",
        jobId: shared.rendition ? outputJobId(shared.rendition.id) : null,
      };
    },
    plan,
    eventFields(decl: JobDecl, upstream: string | null) {
      return {
        role: isRenditionOutput({ url: String(decl.spec.url) })
          ? "rendition"
          : "output",
        ...(upstream ? { renditionId: upstream } : {}),
      };
    },
    onFailed(id: string, reason: string): void {
      const output = db.getOutput(outputIdOf(id));
      if (output && isRenditionOutput(output)) failDependents(output, reason);
    },
  };
  jobs.register(owner);

  const service: OutputService = {
    getStats(outputId: string): OutputStats {
      const jobId = outputJobId(outputId);
      const { upstream, ...stats } = jobs.stats(jobId);
      const row = db.getOutput(outputId);
      const role = row && isRenditionOutput(row) ? "rendition" : "output";
      return {
        ...stats,
        role,
        renditionId: upstream === null ? null : outputIdOf(upstream),
        ready: role === "rendition" ? jobs.isReady(jobId) : null,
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

    readersOf(renditionId: string): number {
      return jobs.readersOf(outputJobId(renditionId));
    },

    restart(outputId: string, why?: string): boolean {
      const jobId = outputJobId(outputId);
      const output = db.getOutput(outputId);
      if (!output || jobs.state(jobId) !== "running") return false;
      // Readers first: marked as deliberate stops before the rendition goes, so
      // they never see its end-of-stream as a failure. Each close handler then
      // restarts the output (desired running) and the source gate makes it
      // wait for the rendition.
      if (isRenditionOutput(output)) {
        for (const dep of dependentsOf(output)) {
          jobs.restart(
            outputJobId(dep.id),
            "Shared encode restarted by user",
            "shared encode restarted by user",
          );
        }
      }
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
      for (const output of db.listOutputsForPipeline(pipelineId)) {
        if (output.desiredState !== "running") continue;
        const jobId = outputJobId(output.id);
        // A reader goes down with its shared encode (see restart()).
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

    restartPipelineOutputs(pipelineId: number, staggerBase = 0): number {
      let scheduled = 0;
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
      return jobs.shutdown().map(outputIdOf);
    },
  };
  return service;
}
