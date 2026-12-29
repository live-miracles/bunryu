import type { Express, Response } from "express";
import express from "express";
import { MediaError, type MediaService } from "../services/media.ts";
import { filePreviewKey, type PreviewService } from "../services/preview.ts";
import type { MediaErrorCode } from "../types.ts";
import { MAX_AUDIO_TRACKS } from "../utils/inputLimits.ts";
import { MEDIA_CHUNK_MAX_BYTES } from "../utils/mediaFolder.ts";

const STATUS: Record<MediaErrorCode, number> = {
  invalid: 400,
  "not-found": 404,
  "in-use": 409,
  exists: 409,
  offset: 409,
  "disk-full": 507,
};

function refuse(res: Response, err: unknown): void {
  if (err instanceof MediaError) {
    res.status(STATUS[err.code]).json({
      error: err.message,
      ...(err.offset === undefined ? {} : { offset: err.offset }),
    });
    return;
  }
  console.error("[media] request failed:", err);
  res.status(500).json({ error: String(err) });
}

// A query value as a byte count; NaN, which the service refuses, for anything else.
function byteCount(value: unknown): number {
  return typeof value === "string" && /^\d{1,15}$/.test(value)
    ? Number(value)
    : Number.NaN;
}

export function registerMediaApi(
  app: Express,
  media: MediaService,
  previewService: PreviewService,
): void {
  app.get("/api/media", async (_req, res) => {
    try {
      res.json(await media.list());
    } catch (err) {
      refuse(res, err);
    }
  });

  app.put(
    "/api/media/uploads/:name",
    express.raw({
      type: "application/octet-stream",
      limit: MEDIA_CHUNK_MAX_BYTES,
    }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body)) {
        return res
          .status(400)
          .json({ error: "The body must be application/octet-stream" });
      }
      const offset = byteCount(req.query.offset);
      try {
        const file = await media.upload(
          req.params.name,
          offset,
          byteCount(req.query.size),
          req.body,
        );
        return res.json(file ? { file } : { offset: offset + req.body.length });
      } catch (err) {
        return refuse(res, err);
      }
    },
  );

  app.delete("/api/media/uploads/:name", async (req, res) => {
    try {
      await media.cancelUpload(req.params.name);
      res.json({ ok: true });
    } catch (err) {
      refuse(res, err);
    }
  });

  app.get("/api/media/files/:name", (req, res) => {
    try {
      const file = media.downloadPath(req.params.name);
      // `dotfiles`: the data directory may lie under one; the name itself cannot start
      // with a dot.
      res.download(file, req.params.name, { dotfiles: "allow" }, (err) => {
        if (!err) return;
        // A browser that cancels the download is not a fault.
        if (!res.headersSent) refuse(res, err);
      });
    } catch (err) {
      refuse(res, err);
    }
  });

  app.post("/api/media/files/:name/rename", (req, res) => {
    const newName: unknown = req.body?.name;
    if (typeof newName !== "string") {
      return res.status(400).json({ error: "name must be a string" });
    }
    try {
      media.rename(req.params.name, newName);
      previewService.stop(filePreviewKey(req.params.name));
      return res.json({ ok: true });
    } catch (err) {
      return refuse(res, err);
    }
  });

  app.delete("/api/media/files/:name", (req, res) => {
    try {
      media.remove(req.params.name);
      previewService.stop(filePreviewKey(req.params.name));
      res.json({ ok: true });
    } catch (err) {
      refuse(res, err);
    }
  });

  app.post("/api/media/files/:name/preview/start", async (req, res) => {
    const startSec: unknown = req.body?.start ?? 0;
    if (
      typeof startSec !== "number" ||
      !Number.isFinite(startSec) ||
      startSec < 0
    ) {
      return res
        .status(400)
        .json({ error: "start must be a number of seconds, 0 or more" });
    }
    const { name } = req.params;
    try {
      const file = media.pathOf(name);
      const video = await media.probe(name);
      if (!video?.probe) {
        return res.status(409).json({
          error: video ? `Unreadable: ${video.probeError}` : "Not a video",
        });
      }
      if (video.durationSec !== null && startSec >= video.durationSec) {
        return res
          .status(400)
          .json({ error: "The start time is past the end of the video" });
      }
      return res.json(
        await previewService.startFile({
          name,
          path: file,
          startSec,
          audioTrackCount: Math.min(
            MAX_AUDIO_TRACKS,
            Math.max(1, video.probe.audioTracks.length),
          ),
        }),
      );
    } catch (err) {
      return refuse(res, err);
    }
  });

  app.post("/api/media/files/:name/preview/keepalive", (req, res) => {
    res.json({
      active: previewService.keepalive(filePreviewKey(req.params.name)),
    });
  });

  app.post("/api/media/files/:name/preview/stop", (req, res) => {
    previewService.stop(filePreviewKey(req.params.name));
    res.json({ ok: true });
  });
}
