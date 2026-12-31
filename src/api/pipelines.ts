import { isDeepStrictEqual } from "node:util";
import type { Express } from "express";
import type { HealthService } from "../services/health.ts";
import type { MediaService } from "../services/media.ts";
import { pipelineBusyReason } from "../services/outputDesiredState.ts";
import type { OutputService } from "../services/outputs.ts";
import type { PreviewService } from "../services/preview.ts";
import type { Recordings } from "../services/recordings.ts";
import type { SharedEncodes } from "../services/renditions.ts";
import {
  inputStreamStatus,
  type SrtRelayService,
} from "../services/srtRelay.ts";
import type { Switcher } from "../services/switcher.ts";
import { checkVideo, videoRefusal } from "../services/videoCheck.ts";
import type {
  CreatePipelineOptions,
  Db,
  InputSettings,
  Pipeline,
  VideoSettings,
} from "../types.ts";
import { pipelineEventSeverity } from "../utils/activityFeed.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { audioEncodingForInputChange } from "../utils/ffmpeg.ts";
import {
  clockOf,
  INPUT_LABELS,
  inputTypeOf,
  isOnAirInput,
  isVideoMode,
  MAX_VIDEO_START_SEC,
  onAirInputType,
  onAirStreamName,
  PIPELINE_INPUTS,
} from "../utils/inputKeys.ts";
import { parseName } from "../utils/inputLimits.ts";
import { inputSettingsOver } from "../utils/inputSettings.ts";
import { formatDifferences } from "../utils/inputShape.ts";
import { isPlainFileName, isVideoName } from "../utils/mediaFolder.ts";
import { parseId } from "../utils/parseId.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { MAX_RECORD_SPLIT_MINUTES } from "../utils/recording.ts";

// The input settings a request asks for, over `current` (a new pipeline's when left out).
function parseInputSettings(
  body: Record<string, unknown>,
  current?: InputSettings,
): InputSettings | { error: string } {
  const asked: Partial<InputSettings> = {};
  for (const key of ["backup", "autoSwitch"] as const) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (typeof value !== "boolean")
      return { error: `${key} must be true or false` };
    asked[key] = value;
  }
  for (const key of ["mainType", "backupType"] as const) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (value !== "srt" && value !== "rtmp")
      return { error: `${key} must be "srt" or "rtmp"` };
    asked[key] = value;
  }
  const settings = inputSettingsOver(asked, current);
  if (asked.autoSwitch && !settings.backup)
    return { error: "autoSwitch needs the backup input to be on" };
  return settings;
}

// The video settings a request asks for, over `current` (none when left out): the video's file
// name or null, its mode and its start time.
function parseVideoSettings(
  body: Record<string, unknown>,
  current: VideoSettings = NO_VIDEO,
): VideoSettings | { error: string } {
  const settings = { ...current };
  if (Object.hasOwn(body, "video")) {
    const value = body.video;
    if (
      value !== null &&
      (typeof value !== "string" ||
        !isPlainFileName(value) ||
        !isVideoName(value))
    )
      return {
        error: "video must be the name of a video in the media folder, or null",
      };
    settings.video = value;
  }
  if (Object.hasOwn(body, "videoMode")) {
    const value = body.videoMode;
    if (!isVideoMode(value))
      return { error: 'videoMode must be "loop" or "once"' };
    settings.videoMode = value;
  }
  if (Object.hasOwn(body, "videoStartSec")) {
    const value = body.videoStartSec;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > MAX_VIDEO_START_SEC
    )
      return {
        error: `videoStartSec must be a whole number of seconds from 0 to ${MAX_VIDEO_START_SEC}`,
      };
    settings.videoStartSec = value;
  }
  return settings;
}

const NO_VIDEO: VideoSettings = {
  video: null,
  videoMode: "loop",
  videoStartSec: 0,
};

const sameVideoSettings = (a: VideoSettings, b: VideoSettings): boolean =>
  a.video === b.video &&
  a.videoMode === b.videoMode &&
  a.videoStartSec === b.videoStartSec;

// A request with backup off that still names a video.
const namesVideo = (body: Record<string, unknown>): boolean =>
  body.video !== undefined && body.video !== null;

const hasSrtInput = (settings: InputSettings): boolean =>
  inputTypeOf(settings, "main") === "srt" ||
  (settings.backup && inputTypeOf(settings, "backup") === "srt");

// The outputs whose audio a change of input settings rewrites (audioEncodingForInputChange):
// none unless the pipeline gains or loses its last SRT input. None is in use then, which the
// route checks first, so no running FFmpeg is concerned.
function outputAudioChanges(
  db: Db,
  pipelineId: number,
  before: InputSettings,
  after: InputSettings,
) {
  const hasSrt = hasSrtInput(after);
  if (hasSrt === hasSrtInput(before)) return [];
  return db.listOutputsForPipeline(pipelineId).flatMap((output) => {
    const audioEncoding = audioEncodingForInputChange(
      output.audioEncoding,
      output.url,
      hasSrt,
    );
    return audioEncoding === output.audioEncoding
      ? []
      : [{ id: output.id, audioEncoding }];
  });
}

export function registerPipelineApi(
  app: Express,
  db: Db,
  outputService: OutputService,
  sharedEncodes: Pick<SharedEncodes, "inUse">,
  previewService: PreviewService,
  srtRelayService: SrtRelayService,
  diagnostics: DiagnosticsLogger,
  switcher: Pick<
    Switcher,
    "requestSwitch" | "restart" | "history" | "retire" | "resume"
  >,
  // Told of saved input settings, so what it knows of a stream no longer read is dropped.
  health: Pick<HealthService, "inputsChanged">,
  recordings: Pick<Recordings, "history" | "changed" | "retire" | "resume">,
  // The video input's file: whether it is there, and its format before a change on air.
  media: Pick<MediaService, "probe">,
): void {
  // A pipeline always gets a stream key of its own. With no body it is named
  // "Pipeline <id>"; the dashboard's configuration paste sends a name, a group and the
  // input settings.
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
    const settings = parseInputSettings(body);
    if ("error" in settings)
      return res.status(400).json({ error: settings.error });
    opts.inputs = settings;
    // The configuration paste carries the video settings. The file need not be here: the
    // pipeline then shows "video missing" until it is.
    const video = parseVideoSettings(body);
    if ("error" in video) return res.status(400).json({ error: video.error });
    if (!settings.backup && !sameVideoSettings(video, NO_VIDEO))
      return res
        .status(400)
        .json({ error: "The video input needs the backup input to be on" });
    opts.video = video;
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
    return res.json({
      ...pipeline,
      srtRelay: srtRelayService.getStats(),
      srtBonding: inputStreamStatus(
        srtRelayService,
        onAirStreamName(pipeline),
        onAirInputType(pipeline),
      ),
    });
  });

  app.post("/api/pipelines/:id", async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    const existing = db.getPipeline(id);
    if (!existing) return res.status(404).json({ error: "Pipeline not found" });

    const body = (req.body ?? {}) as Record<string, unknown>;
    // Like every setting here, a name left out stays: a save of something else cannot undo a
    // rename made meanwhile.
    const parsedName =
      body.name === undefined ? { name: existing.name } : parseName(body.name);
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
    if (Object.hasOwn(body, "groupId")) {
      const raw = body.groupId;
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

    const settings = parseInputSettings(body, existing);
    if ("error" in settings)
      return res.status(400).json({ error: settings.error });
    // Turning backup off clears the video input, so the settings are not checked then.
    const video = settings.backup
      ? parseVideoSettings(body, existing)
      : NO_VIDEO;
    if ("error" in video) return res.status(400).json({ error: video.error });
    if (!settings.backup && namesVideo(body))
      return res
        .status(400)
        .json({ error: "The video input needs the backup input to be on" });
    const videoChanged = !sameVideoSettings(video, existing);
    // The recording settings are not input settings: saved whatever the outputs do.
    const record: unknown = body.record ?? existing.record;
    if (typeof record !== "boolean")
      return res.status(400).json({ error: "record must be true or false" });
    const splitMinutes: unknown =
      body.recordSplitMinutes ?? existing.recordSplitMinutes;
    if (
      typeof splitMinutes !== "number" ||
      !Number.isInteger(splitMinutes) ||
      splitMinutes < 0 ||
      splitMinutes > MAX_RECORD_SPLIT_MINUTES
    )
      return res.status(400).json({
        error: `recordSplitMinutes must be a whole number from 0 to ${MAX_RECORD_SPLIT_MINUTES}`,
      });
    // The stream the outputs read, and what the Switcher does, would change under running
    // outputs: only with none in use. Saving the settings as they are always works, so a
    // name or group edit does not depend on them.
    const typesChanged = PIPELINE_INPUTS.filter(
      (input) => inputTypeOf(settings, input) !== inputTypeOf(existing, input),
    );
    const settingsChanged =
      settings.backup !== existing.backup ||
      settings.autoSwitch !== existing.autoSwitch ||
      typesChanged.length > 0;
    // The video on air plays as its settings say: a change restarts the Switcher on it.
    const videoOnAir =
      videoChanged && settings.backup && existing.onAir === "video";
    if (videoOnAir) {
      const refusal = await videoChangeRefusal(
        id,
        existing,
        video,
        body.confirmRestart === true,
      );
      if (refusal) return res.status(409).json(refusal);
      // The videos were probed meanwhile: what was checked above must still hold.
      const now = db.getPipeline(id);
      if (!now) return res.status(404).json({ error: "Pipeline not found" });
      if (!isDeepStrictEqual(now, existing)) {
        return res.status(409).json({
          error:
            "The pipeline was changed while the video was checked: try again",
        });
      }
    }
    // After the wait for the probes, so no output can start between this check and the save.
    if (settingsChanged) {
      const busy = pipelineBusyReason(
        db,
        outputService,
        sharedEncodes,
        id,
        "Stop all outputs before changing the input settings",
      );
      if (busy) return res.status(409).json({ error: busy });
    }

    try {
      // First: it refuses a name taken since the check above, and then nothing is saved.
      let updated = db.updatePipeline(id, name, groupId);
      if (
        updated &&
        (record !== existing.record ||
          splitMinutes !== existing.recordSplitMinutes)
      ) {
        updated = db.setPipelineRecording(id, record, splitMinutes);
        diagnostics.event("pipeline-record-changed", {
          pipelineId: id,
          record,
          recordSplitMinutes: splitMinutes,
        });
        recordings.changed();
      }
      if (updated && !settingsChanged) {
        if (videoChanged) updated = saveVideo(existing, video, videoOnAir);
        return updated
          ? res.json(updated)
          : res.status(404).json({ error: "Pipeline not found" });
      }
      const audioChanges = outputAudioChanges(db, id, existing, settings);
      let saved = updated && db.setPipelineInputs(id, settings, audioChanges);
      // Backup turned on with a video in the same request; backup off clears it.
      if (saved && settings.backup && videoChanged)
        saved = saveVideo(existing, video, videoOnAir);
      if (!saved) return res.status(404).json({ error: "Pipeline not found" });
      health.inputsChanged(existing, saved);
      // The preview shows a stream that is not read any more: it is started again by hand.
      if (settings.backup !== existing.backup || typesChanged.length > 0)
        previewService.stop(id);
      diagnostics.event("pipeline-inputs-changed", {
        pipelineId: id,
        ...settings,
        audioUpdatedOutputIds: audioChanges.map((output) => output.id),
      });
      for (const input of typesChanged) {
        // With backup off there is one input, and `backupType` only follows it.
        if (input === "backup" && !settings.backup) continue;
        appendPipelineLogSafe(
          db,
          id,
          "input_type",
          `${settings.backup ? `${INPUT_LABELS[input]} input` : "Input"} type changed from ${inputTypeOf(existing, input).toUpperCase()} to ${inputTypeOf(settings, input).toUpperCase()}`,
        );
      }
      if (audioChanges.length > 0) {
        const count = audioChanges.length;
        appendPipelineLogSafe(
          db,
          id,
          "input_type",
          `Audio updated on ${count} output${count === 1 ? "" : "s"}: ${hasSrtInput(settings) ? "copy to Track 1" : "Track 1 to copy"}`,
        );
      }
      return res.json({ ...saved, audioUpdatedOutputs: audioChanges.length });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "could not save pipeline";
      return res.status(409).json({ error: message });
    }
  });

  // Why the video settings may not change while the video is on air, or null. A video that is
  // not in the media folder cannot go on air; one of another format restarts the running outputs,
  // which the request confirms as a switch does.
  async function videoChangeRefusal(
    id: number,
    existing: VideoSettings,
    video: VideoSettings,
    confirmRestart: boolean,
  ): Promise<Record<string, unknown> | null> {
    if (video.video === null) {
      return {
        error: "The video is on air: switch to a live input before removing it",
      };
    }
    if (video.video === existing.video) return null;
    const [before, after] = await Promise.all([
      existing.video === null
        ? null
        : checkVideo(media, diagnostics, id, existing.video),
      checkVideo(media, diagnostics, id, video.video),
    ]);
    const refusal = videoRefusal(after);
    if (refusal) return refusal;
    const running = db
      .listOutputsForPipeline(id)
      .some((o) => o.desiredState === "running");
    if (!running || confirmRestart) return null;
    // The old video is gone or unreadable: what the outputs carry is not known, so the change
    // is confirmed as one that may restart them.
    const from = before?.probe?.probe;
    const to = after.probe?.probe;
    if (!from || !to) {
      return {
        error:
          "The format of the video on air is not known, so the new video may differ from it. Changing it may restart the running outputs: confirm to change it",
        reason: "needs-confirmation",
        outputsRestart: true,
      };
    }
    const differences = formatDifferences(from, to);
    if (differences.length === 0) return null;
    return {
      error: `The new video differs from the one on air in ${differences.join(", ")}. Changing it restarts the running outputs: confirm to change it`,
      reason: "needs-confirmation",
      outputsRestart: true,
    };
  }

  // Saves the video settings, logs the change, and restarts the Switcher when the video is on
  // air.
  function saveVideo(
    before: Pipeline,
    video: VideoSettings,
    onAir: boolean,
  ): Pipeline | null {
    const after = db.setPipelineVideo(before.id, video);
    if (!after) return null;
    const from =
      after.videoStartSec > 0 ? ` from ${clockOf(after.videoStartSec)}` : "";
    const how =
      after.video === null
        ? "none"
        : `${after.video}, ${after.videoMode === "loop" ? "looped" : "played once"}${from}`;
    diagnostics.event("pipeline-video-changed", {
      pipelineId: after.id,
      from: before.video,
      video: after.video,
      videoMode: after.videoMode,
      videoStartSec: after.videoStartSec,
    });
    appendPipelineLogSafe(db, after.id, "video_changed", `Video input: ${how}`);
    // Choosing a video is one of the moments it is probed (ADR 0016), so the health poll can
    // show a mismatch before the switch. The media service logs a failed probe; this only
    // catches a file that went away meanwhile, which health shows as missing.
    if (after.video !== null && after.video !== before.video) {
      media.probe(after.video).catch(() => {});
    }
    if (onAir) switcher.restart(after.id, "the video settings changed");
    return after;
  }

  // Puts the main or the backup input on air. The Switcher republishes it onto its
  // stream, which to the outputs is an encoder reconnecting. When the two inputs differ in protocol
  // or format that restarts the running outputs, so it is refused (409, reason
  // "needs-confirmation", outputsRestart true) until the request says confirmRestart.
  app.post("/api/pipelines/:id/switch", async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const to = body.to;
    if (!isOnAirInput(to)) {
      return res
        .status(400)
        .json({ error: 'to must be "main", "backup" or "video"' });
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
    const result = await switcher.requestSwitch(
      id,
      to,
      body.confirmRestart === true,
    );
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

  app.get("/api/pipelines/:id/recording/history", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: "invalid id" });
    if (!db.getPipeline(id))
      return res.status(404).json({ error: "Pipeline not found" });
    return res.json({ history: recordings.history(id) });
  });

  // The one way a pipeline is deleted (by itself or with its group): stop the preview,
  // retire every output row, delete the pipeline. Refuses while any output, shared encodes
  // included, is in use. An encoder still publishing on its key is left connected, unread; its
  // reconnect is refused as an unknown key.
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
    await recordings.retire(id);

    try {
      db.deletePipeline(id);
      diagnostics.event("pipeline-deleted", { pipelineId: id });
      return null;
    } catch (error) {
      switcher.resume(id);
      recordings.resume(id);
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
      // Moved out of the group, or deleted, while an earlier one was being deleted.
      if (db.getPipeline(pipeline.id)?.groupId !== id) continue;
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
