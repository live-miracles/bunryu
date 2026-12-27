import type { Express } from "express";
import {
  pipelineBusyReason,
  wantRunning,
  wantStopped,
} from "../services/outputDesiredState.ts";
import type { OutputService } from "../services/outputs.ts";
import type { SharedEncodes } from "../services/renditions.ts";
import type { Db, Output } from "../types.ts";
import { cyan } from "../utils/ansiColor.ts";
import {
  checkOutputDestination,
  isInternalAppDestination,
} from "../utils/destination.ts";
import {
  isKnownEncoding,
  validateAudioEncoding,
  validateOutputUrl,
} from "../utils/ffmpeg.ts";
import { parseName, parseWatchUrl } from "../utils/inputLimits.ts";
import { encodeJobId, outputJobId } from "../utils/jobId.ts";
import { parseId } from "../utils/parseId.ts";
import { parseSharedEncodeId } from "../utils/renditions.ts";

// Validate an output's destination from the request body. It needs a valid URL
// and audio track selection; multiple tracks are only valid for an SRT
// destination since FLV/RTMP carries a single audio stream.
function parseDestination(
  body: unknown,
): { url: string; audioEncoding: string } | { error: string } {
  const b = body as Record<string, unknown> | null | undefined;
  const url = typeof b?.url === "string" ? b.url.trim() : undefined;
  if (!url || !validateOutputUrl(url)) {
    return {
      error:
        'a valid url is required (rtmp://, rtmps://, srt://; no spaces or < > " characters)',
    };
  }
  const audioEncoding = validateAudioEncoding(b?.audioEncoding);
  if (audioEncoding === null) {
    return {
      error:
        'invalid audioEncoding (use "copy", a track such as "0", one channel of a track such as "0c1", or a track list such as "0,1"; for another bitrate than 160 kbps add "b96", "b128", "b192", "b256" or "b320")',
    };
  }
  if (!url.startsWith("srt://") && audioEncoding.includes(",")) {
    return { error: "multiple audio tracks require an SRT destination" };
  }
  return { url, audioEncoding };
}

const RESTART_LOCKOUT_MS = 5000;
const RESERVED_APP_ERROR = "the internal app is reserved for shared encodes";

interface OutputConfig {
  name: string;
  videoEncoding: string;
  url: string;
  audioEncoding: string;
  watchUrl: string;
}

// An output's settings from a request body, checked in the order the dashboard
// reports them. `kind` says which check failed, for the bulk route's messages:
// 'policy' errors (reserved app, blocked destination) are about the destination
// an operator pasted, so a bulk request names the output they belong to.
type ParsedOutputConfig =
  | { config: OutputConfig }
  | { error: string; kind: "name" | "policy" | "field"; name: string };

async function parseOutputConfig(body: unknown): Promise<ParsedOutputConfig> {
  const b = body as Record<string, unknown> | null | undefined;
  const parsedName = parseName(b?.name);
  if ("error" in parsedName)
    return { error: parsedName.error, kind: "name", name: "" };
  const { name } = parsedName;
  const rawEncoding = b?.videoEncoding ?? "copy";
  const videoEncoding =
    typeof rawEncoding === "string"
      ? rawEncoding.trim() || "copy"
      : rawEncoding;
  if (typeof videoEncoding !== "string" || !isKnownEncoding(videoEncoding)) {
    return {
      error: `unknown videoEncoding: ${String(videoEncoding)}`,
      kind: "field",
      name,
    };
  }
  const destination = parseDestination(b);
  if ("error" in destination)
    return { error: destination.error, kind: "field", name };
  if (await isInternalAppDestination(destination.url)) {
    return { error: RESERVED_APP_ERROR, kind: "policy", name };
  }
  const blockedReason = await checkOutputDestination(destination.url);
  if (blockedReason) return { error: blockedReason, kind: "policy", name };
  const watch = parseWatchUrl(b?.watchUrl);
  if ("error" in watch) return { error: watch.error, kind: "field", name };
  return { config: { name, videoEncoding, ...destination, ...watch } };
}

// The output a route names, only when it exists and belongs to the pipeline in the URL.
function ownedOutput(db: Db, pipelineId: string, outId: string): Output | null {
  const id = parseId(outId);
  const output = id === null ? null : db.getOutput(id);
  return output && output.pipelineId === parseId(pipelineId) ? output : null;
}

export function registerOutputApi(
  app: Express,
  db: Db,
  outputService: OutputService,
  sharedEncodes: SharedEncodes,
): void {
  app.post("/api/pipelines/:pipelineId/outputs", async (req, res) => {
    const pipelineId = parseId(req.params.pipelineId);
    if (pipelineId === null)
      return res.status(400).json({ error: "invalid pipelineId" });
    if (!db.getPipeline(pipelineId))
      return res.status(404).json({ error: "Pipeline not found" });

    const parsed = await parseOutputConfig(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });

    let output: ReturnType<Db["createOutput"]>;
    try {
      output = db.createOutput({ pipelineId, ...parsed.config });
    } catch (error) {
      console.error("[outputs] failed to create output:", error);
      return res.status(500).json({
        error:
          error instanceof Error ? error.message : "could not create output",
      });
    }
    console.log(
      cyan(
        `[outputs] user add requested: ${output.pipelineId}-${output.id} (${output.name})`,
      ),
    );
    return res.status(201).json(output);
  });

  app.post("/api/pipelines/:pipelineId/outputs/bulk", async (req, res) => {
    const pipelineId = parseId(req.params.pipelineId);
    if (pipelineId === null)
      return res.status(400).json({ error: "invalid pipelineId" });
    if (!db.getPipeline(pipelineId))
      return res.status(404).json({ error: "Pipeline not found" });

    const rawOutputs = req.body?.outputs;
    if (!Array.isArray(rawOutputs) || rawOutputs.length === 0)
      return res.status(400).json({ error: "outputs array is required" });

    const validated: OutputConfig[] = [];
    for (const item of rawOutputs) {
      const parsed = await parseOutputConfig(item);
      if ("error" in parsed) {
        const error =
          parsed.kind === "name"
            ? `each output needs a valid name: ${parsed.error}`
            : parsed.kind === "policy"
              ? `${parsed.name}: ${parsed.error}`
              : parsed.error;
        return res.status(400).json({ error });
      }
      validated.push(parsed.config);
    }

    let created: ReturnType<Db["createOutputs"]>;
    try {
      created = db.createOutputs(validated.map((v) => ({ pipelineId, ...v })));
    } catch (error) {
      console.error("[outputs] failed to create outputs:", error);
      return res.status(500).json({
        error:
          error instanceof Error ? error.message : "could not create outputs",
      });
    }
    console.log(
      cyan(
        `[outputs] user add-bulk requested: pipeline=${pipelineId} count=${created.length}`,
      ),
    );
    return res.status(201).json(created);
  });

  app.post("/api/pipelines/:pipelineId/outputs/start-all", (req, res) => {
    const pipelineId = parseId(req.params.pipelineId);
    if (pipelineId === null)
      return res.status(400).json({ error: "invalid pipelineId" });
    if (!db.getPipeline(pipelineId))
      return res.status(404).json({ error: "Pipeline not found" });

    db.setDesiredStateForPipeline(pipelineId, "running");
    const scheduled = outputService.restartPipelineOutputs(pipelineId, 0);
    console.log(
      cyan(
        `[outputs] user start-all requested: pipeline=${pipelineId} scheduled=${scheduled}`,
      ),
    );
    return res.json({ ok: true, scheduled });
  });

  app.post("/api/pipelines/:pipelineId/outputs/stop-all", (req, res) => {
    const pipelineId = parseId(req.params.pipelineId);
    if (pipelineId === null)
      return res.status(400).json({ error: "invalid pipelineId" });
    if (!db.getPipeline(pipelineId))
      return res.status(404).json({ error: "Pipeline not found" });

    const outputs = db.listOutputsForPipeline(pipelineId);
    for (const o of outputs) wantStopped(db, outputService, o.id);
    console.log(
      cyan(
        `[outputs] user stop-all requested: pipeline=${pipelineId} count=${outputs.length}`,
      ),
    );
    return res.json({ ok: true });
  });

  app.post("/api/pipelines/:pipelineId/outputs/:outId", async (req, res) => {
    const { pipelineId, outId } = req.params;
    const output = ownedOutput(db, pipelineId, outId);
    if (!output) {
      return res.status(404).json({ error: "Output not found" });
    }

    // Like name and videoEncoding, a field left out keeps its stored value,
    // so a script sending only { name } can't silently reset the audio tracks.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = await parseOutputConfig({
      name: body.name === undefined ? output.name : body.name,
      videoEncoding: body.videoEncoding ?? output.videoEncoding,
      url: body.url === undefined ? output.url : body.url,
      audioEncoding:
        body.audioEncoding === undefined
          ? output.audioEncoding
          : body.audioEncoding,
      watchUrl: body.watchUrl === undefined ? output.watchUrl : body.watchUrl,
    });
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const { name } = parsed.config;
    // A changed destination or encoding restarts a running process: the Job module
    // sees the new spec, stops the process, waits for it to exit and starts it
    // again. An output wanted running without a process (waiting for its input or
    // a retry) just starts with the new settings; one being stopped is not
    // restarted. A new name or watch link never restarts.
    const restarted =
      output.desiredState === "running" &&
      outputService.state(output.id) === "running" &&
      (parsed.config.url !== output.url ||
        parsed.config.videoEncoding !== output.videoEncoding ||
        parsed.config.audioEncoding !== output.audioEncoding);

    let updated: ReturnType<Db["updateOutput"]>;
    try {
      updated = db.updateOutput(output.id, parsed.config);
    } catch (error) {
      console.error("[outputs] failed to update output:", error);
      return res.status(500).json({
        error:
          error instanceof Error ? error.message : "could not update output",
      });
    }
    console.log(
      cyan(
        `[outputs] user update requested: ${output.pipelineId}-${output.id} (${name})${restarted ? " restarting" : ""}`,
      ),
    );
    outputService.reconcile();
    return res.json({ ...updated, restarted });
  });

  app.delete("/api/pipelines/:pipelineId/outputs", async (req, res) => {
    const pipelineId = parseId(req.params.pipelineId);
    if (pipelineId === null)
      return res.status(400).json({ error: "invalid pipelineId" });
    if (!db.getPipeline(pipelineId))
      return res.status(404).json({ error: "Pipeline not found" });

    const busy = pipelineBusyReason(
      db,
      outputService,
      sharedEncodes,
      pipelineId,
      "Stop all outputs before clearing them",
    );
    if (busy) return res.status(409).json({ error: busy });

    for (const o of db.listOutputsForPipeline(pipelineId))
      await outputService.retire(o.id);
    db.deleteOutputsForPipeline(pipelineId);
    return res.json({ ok: true });
  });

  app.delete("/api/pipelines/:pipelineId/outputs/:outId", async (req, res) => {
    const { pipelineId, outId } = req.params;
    const output = ownedOutput(db, pipelineId, outId);
    if (!output) {
      return res.status(404).json({ error: "Output not found" });
    }

    console.log(
      cyan(
        `[outputs] user delete requested: ${output.pipelineId}-${output.id} (${output.name})`,
      ),
    );
    await outputService.retire(output.id);
    db.deleteOutput(output.id);
    return res.json({ ok: true });
  });

  app.get("/api/pipelines/:pipelineId/outputs/:outId/errors", (req, res) => {
    const { pipelineId, outId } = req.params;
    const output = ownedOutput(db, pipelineId, outId);
    if (!output) {
      return res.status(404).json({ error: "Output not found" });
    }

    return res.json(db.getJobHistory(outputJobId(output.id)));
  });

  app.post(
    "/api/pipelines/:pipelineId/outputs/:outId/start",
    async (req, res) => {
      const { pipelineId, outId } = req.params;
      const output = ownedOutput(db, pipelineId, outId);
      if (!output) {
        return res.status(404).json({ error: "Output not found" });
      }

      console.log(
        cyan(
          `[outputs] user start requested: ${output.pipelineId}-${output.id} (${output.name})`,
        ),
      );
      try {
        await wantRunning(db, outputService, output.id, { byUser: true });
        const stats = outputService.getStats(output.id);
        return res.json({ ok: true, status: stats });
      } catch (err) {
        return res.status(400).json({ error: (err as Error).message });
      }
    },
  );

  // A double click (or two operators) must not restart the same output twice in a
  // row: every restart interrupts the destination. In-memory is enough, the
  // lockout is five seconds.
  const lastRestartAt = new Map<number | string, number>();
  app.post("/api/pipelines/:pipelineId/outputs/:outId/restart", (req, res) => {
    const { pipelineId, outId } = req.params;
    const output = ownedOutput(db, pipelineId, outId);
    if (!output) {
      return res.status(404).json({ error: "Output not found" });
    }
    if (outputService.getStats(output.id).status !== "running") {
      return res.status(409).json({ error: "Output is not running" });
    }
    const now = Date.now();
    for (const [id, at] of lastRestartAt) {
      if (now - at >= RESTART_LOCKOUT_MS) lastRestartAt.delete(id);
    }
    if (lastRestartAt.has(output.id)) {
      return res.status(409).json({
        error:
          "Restarted moments ago; wait a few seconds before restarting again",
      });
    }
    if (!outputService.restart(output.id)) {
      return res.status(409).json({ error: "Output is not running" });
    }
    lastRestartAt.set(output.id, now);
    console.log(
      cyan(
        `[outputs] user restart requested: ${output.pipelineId}-${output.id} (${output.name})`,
      ),
    );
    return res.json({ ok: true });
  });

  // A shared encode is not an output row: the pipeline's encodes are named by their
  // recipe key ("720p_a1"), and only one that exists now can be read or restarted.
  const sharedEncodeOf = (pipelineId: string, encodeKey: string) => {
    const pid = parseId(pipelineId);
    const id = pid === null ? null : `${pid}:${encodeKey}`;
    if (id === null || parseSharedEncodeId(id) === null) return null;
    return (
      sharedEncodes.list(pid ?? undefined).find((e) => e.id === id) ?? null
    );
  };

  app.get(
    "/api/pipelines/:pipelineId/shared-encodes/:encodeKey/errors",
    (req, res) => {
      const encode = sharedEncodeOf(
        req.params.pipelineId,
        req.params.encodeKey,
      );
      if (!encode)
        return res.status(404).json({ error: "Shared encode not found" });
      return res.json(db.getJobHistory(encodeJobId(encode.id)));
    },
  );

  app.post(
    "/api/pipelines/:pipelineId/shared-encodes/:encodeKey/restart",
    (req, res) => {
      const encode = sharedEncodeOf(
        req.params.pipelineId,
        req.params.encodeKey,
      );
      if (!encode)
        return res.status(404).json({ error: "Shared encode not found" });
      const now = Date.now();
      for (const [id, at] of lastRestartAt) {
        if (now - at >= RESTART_LOCKOUT_MS) lastRestartAt.delete(id);
      }
      if (lastRestartAt.has(encode.id)) {
        return res.status(409).json({
          error:
            "Restarted moments ago; wait a few seconds before restarting again",
        });
      }
      if (!sharedEncodes.restart(encode.id)) {
        return res.status(409).json({ error: "Shared encode is not running" });
      }
      lastRestartAt.set(encode.id, now);
      console.log(
        cyan(`[outputs] user restart requested: shared encode ${encode.id}`),
      );
      return res.json({ ok: true });
    },
  );

  app.post(
    "/api/pipelines/:pipelineId/outputs/:outId/stop",
    async (req, res) => {
      const { pipelineId, outId } = req.params;
      const output = ownedOutput(db, pipelineId, outId);
      if (!output) {
        return res.status(404).json({ error: "Output not found" });
      }

      console.log(
        cyan(
          `[outputs] user stop requested: ${output.pipelineId}-${output.id} (${output.name})`,
        ),
      );
      wantStopped(db, outputService, output.id);
      return res.json({ ok: true });
    },
  );
}
