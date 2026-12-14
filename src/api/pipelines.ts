import type { Express } from "express";
import { pipelineBusyReason } from "../services/outputDesiredState.ts";
import type { OutputService } from "../services/outputs.ts";
import type { PreviewService } from "../services/preview.ts";
import type { SharedEncodes } from "../services/renditions.ts";
import type { SrtRelayService } from "../services/srtRelay.ts";
import type { Switcher } from "../services/switcher.ts";
import type { CreatePipelineOptions, Db } from "../types.ts";
import { pipelineEventSeverity } from "../utils/activityFeed.ts";
import type { KickStream } from "../utils/boundedKick.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import {
  inputStreamName,
  onAirStreamName,
  PIPELINE_INPUTS,
} from "../utils/inputKeys.ts";
import { parseName } from "../utils/inputLimits.ts";
import { parseId } from "../utils/parseId.ts";
import { srtPublishStreamId } from "../utils/srs.ts";

interface BackupSettings {
  backup: boolean;
  autoSwitch: boolean;
}

// The backup input settings a request asks for, over the pipeline's current ones: a setting
// left out stays. Auto-switch only exists with backup on, so turning backup off turns it off
// too, and asking for it with backup off is an error.
function parseBackupSettings(
  body: Record<string, unknown>,
  current: BackupSettings,
): BackupSettings | { error: string } {
  const read = (key: keyof BackupSettings): boolean | { error: string } => {
    if (!Object.hasOwn(body, key)) return current[key];
    const value = body[key];
    return typeof value === "boolean"
      ? value
      : { error: `${key} must be true or false` };
  };
  const backup = read("backup");
  if (typeof backup !== "boolean") return backup;
  const autoSwitch = read("autoSwitch");
  if (typeof autoSwitch !== "boolean") return autoSwitch;
  if (autoSwitch && !backup && Object.hasOwn(body, "autoSwitch")) {
    return { error: "autoSwitch needs the backup input to be on" };
  }
  return { backup, autoSwitch: backup && autoSwitch };
}

export function registerPipelineApi(
  app: Express,
  db: Db,
  outputService: OutputService,
  sharedEncodes: Pick<SharedEncodes, "inUse">,
  previewService: PreviewService,
  srtRelayService: SrtRelayService,
  kickStream: KickStream,
  diagnostics: DiagnosticsLogger,
  switcher: Pick<
    Switcher,
    "requestSwitch" | "restart" | "history" | "retire" | "resume"
  >,
): void {
  // Disconnects whoever publishes on a key the pipeline no longer has (replaced or
  // deleted): the key is no pipeline's by now, so the publisher's reconnect is refused
  // as an unknown key. That is the plain key and its main_ and back_ inputs.
  const disconnectPublisher = (oldKey: string): void => {
    kickStream("live", oldKey);
    for (const input of PIPELINE_INPUTS) {
      kickStream("live", inputStreamName(oldKey, input));
    }
  };

  // A pipeline always gets a stream key of its own. With no body it is named
  // "Pipeline <id>"; the dashboard's configuration paste sends a name, a group and the
  // backup input settings.
  app.post("/api/pipelines", (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const opts: CreatePipelineOptions = {};
    if (body.name !== undefined) {
      const parsedName = parseName(body.name);
      if ("error" in parsedName)
        return res.status(400).json({ error: parsedName.error });
      opts.name = parsedName.name;
    }
    if (body.groupId !== undefined && body.groupId !== null) {
      if (!db.listPipelineGroups().some((g) => g.id === body.groupId)) {
        return res.status(400).json({ error: "invalid groupId" });
      }
      opts.groupId = body.groupId as number;
    }
    const settings = parseBackupSettings(body, {
      backup: false,
      autoSwitch: false,
    });
    if ("error" in settings)
      return res.status(400).json({ error: settings.error });
    opts.backup = settings.backup;
    opts.autoSwitch = settings.autoSwitch;
    try {
      return res.status(201).json(db.createPipeline(opts));
    } catch (error) {
      // Expected when the name is taken, so not a server error.
      const message =
        error instanceof Error ? error.message : "could not create pipeline";
      return res.status(409).json({ error: message });
    }
  });

  app.get("/api/pipelines/:id", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    const pipeline = db.getPipeline(id);
    if (!pipeline) return res.status(404).json({ error: "Pipeline not found" });
    const streamId = srtPublishStreamId(onAirStreamName(pipeline));
    return res.json({
      ...pipeline,
      srtRelay: srtRelayService.getStats(),
      srtBonding: srtRelayService.getStreamStatus(streamId),
    });
  });

  app.post("/api/pipelines/:id", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    const existing = db.getPipeline(id);
    if (!existing) return res.status(404).json({ error: "Pipeline not found" });

    const parsedName = parseName(req.body?.name);
    if ("error" in parsedName)
      return res.status(400).json({ error: parsedName.error });
    const name = parsedName.name;
    // Saving the name a pipeline already has is always fine.
    if (name !== existing.name && db.isPipelineNameTaken(name, id)) {
      return res
        .status(409)
        .json({ error: `A pipeline named "${name}" already exists` });
    }
    // groupId is tri-state: the key may be absent (leave the pipeline's
    // group untouched), explicit null (clear it), or a number (reassign).
    let groupId: number | null | undefined;
    if (Object.hasOwn(req.body ?? {}, "groupId")) {
      const raw = req.body.groupId;
      if (raw === null) {
        groupId = null;
      } else {
        const n = Number(raw);
        if (
          !Number.isInteger(n) ||
          !db.listPipelineGroups().some((g) => g.id === n)
        ) {
          return res.status(400).json({ error: "invalid groupId" });
        }
        groupId = n;
      }
    }

    const settings = parseBackupSettings(req.body, existing);
    if ("error" in settings)
      return res.status(400).json({ error: settings.error });
    // The inputs encoders publish to, and what the Switcher does, change under running
    // outputs: only with none in use. Saving the settings as they are always works, so a
    // name or group edit does not depend on them.
    const settingsChanged =
      settings.backup !== existing.backup ||
      settings.autoSwitch !== existing.autoSwitch;
    if (settingsChanged) {
      const busy = pipelineBusyReason(
        db,
        outputService,
        sharedEncodes,
        id,
        "Stop all outputs before changing the backup input",
      );
      if (busy) return res.status(409).json({ error: busy });
    }

    try {
      const updated = db.updatePipeline(id, name, groupId);
      if (!updated || !settingsChanged) return res.json(updated);
      const saved = db.setPipelineBackup(
        id,
        settings.backup,
        settings.autoSwitch,
      );
      // Whoever publishes to a name the pipeline no longer takes is disconnected, so its
      // reconnect is refused with the reason: the plain key from outside when backup turns
      // on, the inputs when it turns off.
      if (settings.backup !== existing.backup) {
        if (settings.backup) {
          kickStream("live", existing.streamKey);
        } else {
          for (const input of PIPELINE_INPUTS) {
            kickStream("live", inputStreamName(existing.streamKey, input));
          }
        }
      }
      diagnostics.event("pipeline-backup-changed", {
        pipelineId: id,
        backup: settings.backup,
        autoSwitch: settings.autoSwitch,
      });
      return res.json(saved);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "could not save pipeline";
      return res.status(409).json({ error: message });
    }
  });

  // Puts the main or the backup input on air. The Switcher republishes it onto the plain key,
  // which to the outputs is an encoder reconnecting. When the two inputs differ in protocol
  // or format that restarts the running outputs, so it is refused (409, reason
  // "needs-confirmation", outputsRestart true) until the request says confirmRestart.
  app.post("/api/pipelines/:id/switch", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const to = body.to;
    if (to !== "main" && to !== "backup") {
      return res.status(400).json({ error: 'to must be "main" or "backup"' });
    }
    if (
      Object.hasOwn(body, "confirmRestart") &&
      typeof body.confirmRestart !== "boolean"
    ) {
      return res
        .status(400)
        .json({ error: "confirmRestart must be true or false" });
    }
    if (!db.getPipeline(id))
      return res.status(404).json({ error: "Pipeline not found" });
    const result = switcher.requestSwitch(id, to, body.confirmRestart === true);
    if (result.ok) return res.json(result);
    if (result.reason === "not-found")
      return res.status(404).json({ error: result.error });
    return res.status(409).json({
      error: result.error,
      reason: result.reason,
      outputsRestart: result.outputsRestart,
    });
  });

  // Replaces the pipeline's Switcher process by a new one on the same input. Nothing
  // downstream restarts: to the outputs it is an encoder reconnecting.
  app.post("/api/pipelines/:id/switcher/restart", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    if (!db.getPipeline(id))
      return res.status(404).json({ error: "Pipeline not found" });
    if (!switcher.restart(id, "restarted from the dashboard")) {
      return res
        .status(409)
        .json({ error: "Backup input is off for this pipeline" });
    }
    return res.json({ ok: true });
  });

  app.get("/api/pipelines/:id/switcher/history", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    if (!db.getPipeline(id))
      return res.status(404).json({ error: "Pipeline not found" });
    return res.json({ history: switcher.history(id) });
  });

  // Replaces the random part of the pipeline's stream key. Every output and shared encode
  // pulls the input by its key: with none in use, the next start of each reads the new
  // one. The input may be live: its publisher is disconnected, and its reconnect is refused
  // until the encoder is given the new key.
  app.post("/api/pipelines/:id/regenerate-key", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    const existing = db.getPipeline(id);
    if (!existing) return res.status(404).json({ error: "Pipeline not found" });
    const busy = pipelineBusyReason(
      db,
      outputService,
      sharedEncodes,
      id,
      "Stop all outputs before regenerating the stream key",
    );
    if (busy) return res.status(409).json({ error: busy });

    // The preview pulls a fixed stream key and has no retry loop, so it would stay
    // pinned to the old key. Stop it; the user can play it again on the new key.
    previewService.stop(id);
    const pipeline = db.regeneratePipelineKey(id);
    if (!pipeline) return res.status(404).json({ error: "Pipeline not found" });
    disconnectPublisher(existing.streamKey);
    console.log(
      `[pipelines] stream key of pipeline ${id} regenerated; its publisher on the old key is disconnected`,
    );
    diagnostics.event("pipeline-key-regenerated", { pipelineId: id });
    return res.json(pipeline);
  });

  // The one way a pipeline is deleted (by itself or with its group): stop the preview,
  // retire every output row, delete the pipeline, then disconnect its publisher. Refuses
  // while any output, shared encodes included, is in use.
  async function removePipeline(id: number): Promise<{ error: string } | null> {
    const busy = pipelineBusyReason(
      db,
      outputService,
      sharedEncodes,
      id,
      "Stop all outputs before deleting this pipeline",
    );
    if (busy) return { error: busy };

    previewService.stop(id);
    const outputs = db.listOutputsForPipeline(id);
    await Promise.all(outputs.map((o) => outputService.retire(o.id)));
    await switcher.retire(id);

    // The key is read before the row goes, and its publisher is disconnected after, so
    // the reconnect is refused.
    const streamKey = db.getPipeline(id)?.streamKey;
    try {
      db.deletePipeline(id);
      if (streamKey !== undefined) disconnectPublisher(streamKey);
      diagnostics.event("pipeline-deleted", { pipelineId: id });
      return null;
    } catch (error) {
      switcher.resume(id);
      return {
        error:
          error instanceof Error ? error.message : "could not delete pipeline",
      };
    }
  }

  app.delete("/api/pipelines/:id", async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    if (!db.getPipeline(id))
      return res.status(404).json({ error: "Pipeline not found" });

    const failure = await removePipeline(id);
    if (failure) return res.status(409).json(failure);
    return res.json({ ok: true });
  });

  // Deleting a group deletes the pipelines in it, under the rule for deleting one pipeline:
  // if any has an output that is not stopped, nothing is deleted and the answer names them
  // (stop the outputs or move the pipelines to another group first).
  app.delete("/api/settings/pipeline-groups/:id", async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    const group = db.listPipelineGroups().find((g) => g.id === id);
    if (!group) return res.status(404).json({ error: "Group not found" });

    const members = db.listPipelines().filter((p) => p.groupId === id);
    const STOP_FIRST = "stop";
    const busy = members
      .map((p) => ({
        p,
        reason: pipelineBusyReason(
          db,
          outputService,
          sharedEncodes,
          p.id,
          STOP_FIRST,
        ),
      }))
      .filter((b) => b.reason !== null);
    const running = busy.filter((b) => b.reason === STOP_FIRST).map((b) => b.p);
    if (running.length > 0) {
      const names = running.map((p) => `"${p.name}"`).join(", ");
      return res.status(409).json({
        error: `Stop the outputs of ${names}, or move ${running.length === 1 ? "it" : "them"} out of the group, before deleting "${group.name}"`,
      });
    }
    if (busy.length > 0) return res.status(409).json({ error: busy[0].reason });

    for (const pipeline of members) {
      // An output may have been started since the check above; stop at the first
      // pipeline that refuses and keep the group with what is left in it.
      const failure = await removePipeline(pipeline.id);
      if (failure) {
        return res.status(409).json({
          error: `"${pipeline.name}" was not deleted: ${failure.error}. The group was kept`,
        });
      }
    }

    db.replacePipelineGroups(
      db
        .listPipelineGroups()
        .filter((g) => g.id !== id)
        .map(({ id: keptId, name }) => ({ id: keptId, name })),
    );
    return res.json({ ok: true });
  });

  app.get("/api/pipelines/:id/logs", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    if (!db.getPipeline(id))
      return res.status(404).json({ error: "Pipeline not found" });
    return res.json(
      db
        .getPipelineLogs(id)
        .map((log) => ({ ...log, severity: pipelineEventSeverity(log.event) })),
    );
  });
}
