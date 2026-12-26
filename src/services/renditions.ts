import type { Db, Output } from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { buildFfmpegArgs, logsInputInfo } from "../utils/ffmpeg.ts";
import {
  ENCODE_JOB_PREFIX,
  encodeIdOf,
  encodeJobId,
  outputJobId,
} from "../utils/jobId.ts";
import { currentCrashRecord, toLastErrorString } from "../utils/lastError.ts";
import {
  encodeRecipe,
  MIN_SHARING_OUTPUTS,
  parseSharedEncodeId,
  RENDITION_IDLE_GRACE_MS,
  type Recipe,
  renditionName,
  renditionStreamName,
  renditionUrl,
  sharedEncodeId,
  sharedRecipe,
} from "../utils/renditions.ts";
import {
  type JobDecl,
  type JobOwner,
  type JobPlan,
  type JobRunner,
  type JobSource,
  type JobStats,
  restartWording,
} from "./jobs.ts";
import type { PipelineSource } from "./pipelineSource.ts";

// Shared encodes, the owner of the encode Jobs (ADR 0010). Outputs of one pipeline
// that need the same encode (utils/renditions.ts) share one FFmpeg that publishes an
// internal stream they copy. There is no row for it: this owner derives the wanted
// encodes from the outputs, so an encode exists exactly while an output wants it, and
// the Job module runs, retries and reports it like any other Job.
//
// An encode is wanted while
//   - at least two outputs are configured with its recipe and one of them is meant to
//     be running (that is what "shared" means, see sharedRecipe), or
//   - outputs still read it: they started while it was shared and would lose their feed
//     if an edit of another output ended it; they leave it on their next start, or
//   - its last wanting output stopped less than RENDITION_IDLE_GRACE_MS ago, so a quick
//     stop and start does not restart it and drop the other readers.

export interface SharedEncodeInfo {
  // `<pipelineId>:<recipe key>`; its Job is `encode:<id>`.
  id: string;
  pipelineId: number;
  name: string;
  videoEncoding: string;
  audioEncoding: string;
  // Its internal SRS stream (in the app RENDITION_APP).
  streamName: string;
  // Meant to run now (as an output's desired state), against merely still shutting down.
  wanted: boolean;
}

export interface SharedEncodeStats extends Omit<JobStats, "upstream"> {
  // Running and already writing data.
  ready: boolean;
  // The History's current error, "<ts>\n<message>", else null (as Output.lastError).
  lastError: string | null;
  hasErrorHistory: boolean;
}

export interface SharedEncodes {
  // The encodes that exist now: wanted, or still shutting down. Of one pipeline when
  // given, else of all.
  list(pipelineId?: number): SharedEncodeInfo[];
  getStats(id: string): SharedEncodeStats;
  // How many running outputs read the encode right now.
  readersOf(id: string): number;
  // Restarts the encode and, first, the outputs reading it (deliberate stops, so they
  // never see its end of stream as a failure). False when it is not running.
  restart(id: string, why?: string): boolean;
  // Whether any encode of the pipeline exists (see list): a change to the pipeline's
  // outputs waits for it to be gone.
  inUse(pipelineId: number): boolean;
  // Whether `name` is the stream of a wanted encode: SRS may let it publish in the
  // internal app.
  servesStream(name: string): boolean;
}

export function createSharedEncodes(
  db: Pick<
    Db,
    | "listOutputs"
    | "listOutputsForPipeline"
    | "getPipeline"
    | "getJobHistory"
    | "addJobHistory"
  >,
  pipelineSource: Pick<PipelineSource, "stream">,
  jobs: JobRunner,
  diagnostics?: DiagnosticsLogger,
): SharedEncodes {
  // When each encode was last wanted by an output, for the idle grace. In memory: after
  // an app restart an encode with no running output simply is not wanted. An entry is
  // dropped once its encode is neither wanted nor alive.
  const lastDemandAt = new Map<string, number>();

  function recipeOf(id: string): { pipelineId: number; recipe: Recipe } | null {
    return parseSharedEncodeId(id);
  }

  function wantedNow(
    id: string,
    recipe: Recipe,
    outputs: readonly Output[],
    now: number,
  ): boolean {
    let configured = 0;
    let running = false;
    for (const o of outputs) {
      if (encodeRecipe(o)?.key !== recipe.key) continue;
      configured++;
      if (o.desiredState === "running") running = true;
    }
    if (configured >= MIN_SHARING_OUTPUTS && running) {
      lastDemandAt.set(id, now);
      return true;
    }
    if (jobs.readersOf(encodeJobId(id)) > 0) return true;
    const last = lastDemandAt.get(id);
    return last !== undefined && now - last < RENDITION_IDLE_GRACE_MS;
  }

  function currentError(jobId: string, wanted: boolean) {
    return currentCrashRecord(
      db.getJobHistory(jobId),
      wanted ? "running" : "stopped",
    );
  }

  function declOf(
    pipelineId: number,
    recipe: Recipe,
    outputs: readonly Output[],
    now: number,
  ): JobDecl {
    const id = sharedEncodeId(pipelineId, recipe);
    const jobId = encodeJobId(id);
    const wanted = wantedNow(id, recipe, outputs, now);
    const error = currentError(jobId, wanted);
    return {
      id: jobId,
      label: renditionName(recipe),
      pipelineId,
      spec: {
        videoEncoding: recipe.videoEncoding,
        audioEncoding: recipe.audioEncoding,
      },
      wanted,
      currentErrorAtMs: error ? (error.lastTs ?? error.ts) : null,
    };
  }

  // Every encode that may exist: the recipes the outputs are configured with and the
  // ones still tracked from earlier.
  function candidates(
    only?: number,
  ): { pipelineId: number; recipe: Recipe; outputs: Output[] }[] {
    const byPipeline = new Map<number, Output[]>();
    for (const o of db.listOutputs()) {
      if (only !== undefined && o.pipelineId !== only) continue;
      const list = byPipeline.get(o.pipelineId);
      if (list) list.push(o);
      else byPipeline.set(o.pipelineId, [o]);
    }
    const found = new Map<
      string,
      { pipelineId: number; recipe: Recipe; outputs: Output[] }
    >();
    for (const [pipelineId, outputs] of byPipeline) {
      for (const o of outputs) {
        const recipe = encodeRecipe(o);
        if (recipe)
          found.set(sharedEncodeId(pipelineId, recipe), {
            pipelineId,
            recipe,
            outputs,
          });
      }
    }
    for (const id of lastDemandAt.keys()) {
      const parsed = recipeOf(id);
      if (!parsed || found.has(id)) continue;
      if (only !== undefined && parsed.pipelineId !== only) continue;
      found.set(id, {
        ...parsed,
        outputs: byPipeline.get(parsed.pipelineId) ?? [],
      });
    }
    return [...found.values()];
  }

  function infoOf(
    pipelineId: number,
    recipe: Recipe,
    wanted: boolean,
  ): SharedEncodeInfo {
    return {
      id: sharedEncodeId(pipelineId, recipe),
      pipelineId,
      name: renditionName(recipe),
      videoEncoding: recipe.videoEncoding,
      audioEncoding: recipe.audioEncoding,
      streamName: renditionStreamName(pipelineId, recipe),
      wanted,
    };
  }

  // The outputs that depend on an encode: those reading it right now (even if the
  // configuration has changed since they started), and those waiting to start that will
  // read it. An output running direct is neither, whatever its recipe: the encode's
  // failure does not concern it.
  function dependentsOf(id: string): Output[] {
    const parsed = recipeOf(id);
    if (!parsed) return [];
    const jobId = encodeJobId(id);
    const outputs = db.listOutputsForPipeline(parsed.pipelineId);
    return outputs.filter((o) => {
      if (o.desiredState !== "running") return false;
      const readerJob = outputJobId(o.id);
      if (jobs.upstreamOf(readerJob) === jobId) return true;
      if (jobs.isRunning(readerJob)) return false;
      return sharedRecipe(o, outputs)?.key === parsed.recipe.key;
    });
  }

  // An encode that dies on its own takes its readers' input with it: restart them
  // (they wait for it to be ready again) and leave each a record saying why, so their
  // cards do not just show a reconnect.
  function failDependents(id: string, reason: string): void {
    const parsed = recipeOf(id);
    if (!parsed) return;
    const name = renditionName(parsed.recipe);
    const message = `${name} failed: ${reason}`;
    const affected: number[] = [];
    const killed: number[] = [];
    for (const dep of dependentsOf(id)) {
      affected.push(dep.id);
      try {
        db.addJobHistory(outputJobId(dep.id), message, "crash");
      } catch (err) {
        // The restart below still happens; only this record is lost.
        const error = err instanceof Error ? err.message : String(err);
        console.warn(
          `[shared-encodes] ${dep.pipelineId}-${dep.id} could not record "${message}": ${error}`,
        );
        diagnostics?.event("job-history-write-failed", {
          outputId: dep.id,
          kind: "crash",
          message,
          error,
        });
      }
      if (
        jobs.failJob(
          outputJobId(dep.id),
          "shared encode failed",
          `${name} failed`,
        )
      ) {
        killed.push(dep.id);
      }
    }
    if (affected.length === 0) return;
    diagnostics?.event("rendition-dependents-restarted", {
      encodeId: id,
      outputIds: affected,
      killedIds: killed,
      reason,
    });
  }

  const owner: JobOwner = {
    prefix: ENCODE_JOB_PREFIX,
    name: "shared-encodes",
    eventKeys: { subject: "encodeId", label: "encodeName" },
    list(): JobDecl[] {
      const now = Date.now();
      const decls: JobDecl[] = [];
      for (const c of candidates()) {
        const decl = declOf(c.pipelineId, c.recipe, c.outputs, now);
        if (decl.wanted) decls.push(decl);
        else if (jobs.state(decl.id) === null) {
          lastDemandAt.delete(sharedEncodeId(c.pipelineId, c.recipe));
        }
      }
      return decls;
    },
    get(jobId: string): JobDecl | null {
      const parsed = recipeOf(encodeIdOf(jobId));
      if (!parsed || !db.getPipeline(parsed.pipelineId)) return null;
      return declOf(
        parsed.pipelineId,
        parsed.recipe,
        db.listOutputsForPipeline(parsed.pipelineId),
        Date.now(),
      );
    },
    source(): JobSource {
      return { kind: "encode" };
    },
    plan(decl: JobDecl): JobPlan {
      const parsed = recipeOf(encodeIdOf(decl.id));
      if (!parsed) throw new Error("Shared encode not found");
      const pipeline = db.getPipeline(parsed.pipelineId);
      if (!pipeline) throw new Error("Pipeline not found");
      const { recipe } = parsed;
      const { url: inputUrl, name: streamName } =
        pipelineSource.stream(pipeline);
      const destination = renditionUrl(pipeline.id, recipe);
      return {
        args: buildFfmpegArgs(
          inputUrl,
          destination,
          recipe.audioEncoding,
          recipe.videoEncoding,
        ),
        inputUrl,
        destination,
        upstream: null,
        stream: { app: "live", name: streamName },
        memoryEncoding: recipe.videoEncoding,
        logInputInfo: logsInputInfo(recipe.audioEncoding),
      };
    },
    eventFields: () => ({}),
    onFailed: (jobId: string, reason: string) =>
      failDependents(encodeIdOf(jobId), reason),
  };
  jobs.register(owner);

  const service: SharedEncodes = {
    list(pipelineId?: number): SharedEncodeInfo[] {
      const now = Date.now();
      const found: SharedEncodeInfo[] = [];
      for (const c of candidates(pipelineId)) {
        const id = sharedEncodeId(c.pipelineId, c.recipe);
        const wanted = wantedNow(id, c.recipe, c.outputs, now);
        if (wanted || jobs.state(encodeJobId(id)) !== null)
          found.push(infoOf(c.pipelineId, c.recipe, wanted));
      }
      return found;
    },

    getStats(id: string): SharedEncodeStats {
      const jobId = encodeJobId(id);
      const { upstream: _upstream, ...stats } = jobs.stats(jobId);
      const wanted = owner.get(jobId)?.wanted === true;
      return {
        ...stats,
        ready: jobs.isReady(jobId),
        lastError: toLastErrorString(currentError(jobId, wanted)),
        hasErrorHistory: db.getJobHistory(jobId).length > 0,
      };
    },

    readersOf: (id: string) => jobs.readersOf(encodeJobId(id)),

    restart(id: string, why?: string): boolean {
      const jobId = encodeJobId(id);
      if (jobs.state(jobId) !== "running") return false;
      // Readers first: marked as deliberate stops before the encode goes, so they
      // never see its end of stream as a failure. Each close handler then restarts
      // the output (desired running) and the source gate makes it wait for the encode.
      for (const dep of dependentsOf(id)) {
        jobs.restart(
          outputJobId(dep.id),
          why
            ? `Shared encode restarted: ${why}`
            : "Shared encode restarted by user",
          why
            ? `shared encode restarted: ${why}`
            : "shared encode restarted by user",
        );
      }
      return jobs.restart(jobId, ...restartWording(why));
    },

    inUse: (pipelineId: number) => service.list(pipelineId).length > 0,

    servesStream: (name: string) =>
      service.list().some((e) => e.wanted && e.streamName === name),
  };

  return service;
}
