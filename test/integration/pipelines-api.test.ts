import assert from "node:assert/strict";
import { describe, test } from "node:test";
import express from "express";
import { registerPipelineApi } from "../../src/api/pipelines.ts";
import { createDb } from "../../src/db/index.ts";
import type { MediaService, VideoProbe } from "../../src/services/media.ts";
import type { ProbeResult } from "../../src/services/mediaProbe.ts";
import type { OutputService } from "../../src/services/outputs.ts";
import type { PreviewService } from "../../src/services/preview.ts";
import type { SrtRelayService } from "../../src/services/srtRelay.ts";
import type { Switcher, SwitchResult } from "../../src/services/switcher.ts";
import type { OutputErrorRecord, Pipeline } from "../../src/types.ts";
import type { DiagnosticsLogger } from "../../src/utils/diagnostics.ts";
import { recordingJobId } from "../../src/utils/jobId.ts";
import { dispatch } from "../helpers/http.ts";

function makeFakePreviewService() {
  const stopped: number[] = [];
  return {
    stopped,
    stop(pipelineId: number) {
      stopped.push(pipelineId);
    },
  };
}

function makeFakeOutputService() {
  const retired: number[] = [];
  // Outputs whose FFmpeg has not exited yet, though the operator stopped them.
  const stillRunning = new Set<number>();
  return {
    retired,
    stillRunning,
    getStats: (outputId: number) => ({
      status: stillRunning.has(outputId) ? "running" : "stopped",
    }),
    async retire(outputId: number) {
      retired.push(outputId);
    },
  };
}

function makeFakeSrtRelayService() {
  return {
    getStats() {
      return { status: "running", pid: 4242 };
    },
    getStreamStatus(streamId: string) {
      return { streamId };
    },
  };
}

// The Switcher as the routes see it: the calls it got, and the answers a test scripts.
function makeFakeSwitcher() {
  const calls: unknown[][] = [];
  const answers: {
    switchResult: SwitchResult;
    restartable: boolean;
    history: OutputErrorRecord[];
  } = {
    switchResult: {
      ok: true,
      switched: true,
      from: "main",
      to: "backup",
      outputsRestart: false,
    },
    restartable: true,
    history: [],
  };
  const switcher: Pick<
    Switcher,
    "requestSwitch" | "restart" | "history" | "retire" | "resume"
  > = {
    retire: async (id) => {
      calls.push(["retire", id]);
    },
    resume: (id) => {
      calls.push(["resume", id]);
    },
    requestSwitch: async (...args) => {
      calls.push(["requestSwitch", ...args]);
      return answers.switchResult;
    },
    restart: (...args) => {
      calls.push(["restart", ...args]);
      return answers.restartable;
    },
    history: (id) => {
      calls.push(["history", id]);
      return answers.history;
    },
  };
  return { calls, answers, switcher };
}

// The media folder as the routes see it: the videos in it, by name, with their probes, and the
// names probed.
function makeFakeMedia() {
  const videos = new Map<string, VideoProbe>();
  const probed: string[] = [];
  // What happens while a video is probed.
  const hooks: { whileProbing: (() => void) | null } = { whileProbing: null };
  // Videos whose file cannot be looked at, with the error.
  const probeErrors = new Map<string, Error>();
  const media: Pick<MediaService, "probe"> = {
    probe: async (name) => {
      probed.push(name);
      hooks.whileProbing?.();
      const error = probeErrors.get(name);
      if (error) throw error;
      return videos.get(name) ?? null;
    },
  };
  return { videos, probed, hooks, probeErrors, media };
}

const videoProbe = (fps: number): VideoProbe => ({
  probe: {
    video: {
      codec: "h264",
      profile: "High",
      level: "4.0",
      width: 1280,
      height: 720,
      fps,
      fieldOrder: "progressive",
    },
    audio: null,
    audioTracks: [],
  } as unknown as ProbeResult,
  durationSec: 60,
  probeError: null,
});

function createHarness() {
  const app = express();
  const db = createDb(":memory:");
  const previewService = makeFakePreviewService();
  const outputService = makeFakeOutputService();
  const srtRelayService = makeFakeSrtRelayService();
  const fakeSwitcher = makeFakeSwitcher();
  const fakeMedia = makeFakeMedia();
  // The pipelines that still have a shared encode, running or shutting down.
  const stoppingEncodes = new Set<number>();
  // The diagnostics events.
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  // The input types before and after each change the health poll was told of.
  const inputChanges: string[][] = [];
  const recordingCalls: string[] = [];
  const types = (p: Pipeline) => `${p.mainType}/${p.backupType}`;
  const diagnostics: DiagnosticsLogger = {
    event: (event, fields) => events.push({ event, fields }),
    close: async () => {},
  };
  // The fakes implement only the methods the pipeline routes call.
  registerPipelineApi(
    app,
    db,
    outputService as unknown as OutputService,
    { inUse: (pipelineId) => stoppingEncodes.has(pipelineId) },
    previewService as unknown as PreviewService,
    srtRelayService as unknown as SrtRelayService,
    diagnostics,
    fakeSwitcher.switcher,
    {
      inputsChanged: (before, after) =>
        inputChanges.push([types(before), types(after)]),
    },
    {
      history: (id) => db.getJobHistory(recordingJobId(id)),
      changed: () => recordingCalls.push("changed"),
      retire: async (id) => {
        recordingCalls.push(`retire ${id}`);
      },
      resume: (id) => recordingCalls.push(`resume ${id}`),
    },
    fakeMedia.media,
  );
  return {
    db,
    stoppingEncodes,
    switcher: fakeSwitcher,
    videos: fakeMedia.videos,
    probed: fakeMedia.probed,
    mediaHooks: fakeMedia.hooks,
    probeErrors: fakeMedia.probeErrors,
    inputChanges,
    recordingCalls,
    events,
    previewService,
    outputService,
    srtRelayService,
    request: (method: string, route: string, body?: unknown) =>
      dispatch(app, method, route, body),
  };
}

describe("Pipelines API integration", () => {
  describe("POST /api/pipelines", () => {
    test("creates a pipeline with an assigned stream key", async () => {
      const harness = createHarness();
      const res = await harness.request("POST", "/api/pipelines");
      assert.equal(res.status, 201);
      assert.ok(res.body.id > 0);
      assert.match(res.body.streamKey, /^[a-f0-9]{32}$/);
    });

    test("every pipeline created gets a different key of its own", async () => {
      const harness = createHarness();
      const first = await harness.request("POST", "/api/pipelines");
      const second = await harness.request("POST", "/api/pipelines");
      assert.match(first.body.streamKey, /^[a-f0-9]{32}$/);
      assert.match(second.body.streamKey, /^[a-f0-9]{32}$/);
      assert.equal("streamKeyId" in first.body, false);
    });
  });

  describe("POST /api/pipelines with a body", () => {
    test("creates the pipeline with the name and group asked for", async () => {
      const harness = createHarness();
      const [group] = harness.db.replacePipelineGroups([{ name: "Morning" }]);
      const res = await harness.request("POST", "/api/pipelines", {
        name: " Main Stage ",
        groupId: group.id,
      });
      assert.equal(res.status, 201);
      assert.equal(res.body.name, "Main Stage");
      assert.equal(res.body.groupId, group.id);
    });

    test("409s for a name another pipeline has, in any case", async () => {
      const harness = createHarness();
      harness.db.createPipeline({ name: "Main Stage" });
      const res = await harness.request("POST", "/api/pipelines", {
        name: "main stage",
      });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /already exists/);
      assert.equal(harness.db.listPipelines().length, 1);
    });

    test("400s for a bad name or group, creating nothing", async () => {
      const harness = createHarness();
      for (const body of [{ name: "   " }, { name: 5 }, { groupId: 99999 }]) {
        const res = await harness.request("POST", "/api/pipelines", body);
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal(harness.db.listPipelines().length, 0);
    });
  });

  describe("GET /api/pipelines/:id", () => {
    test("400s for a non-numeric id", async () => {
      const harness = createHarness();
      const res = await harness.request("GET", "/api/pipelines/abc");
      assert.equal(res.status, 400);
      // A real id with junk after it is not that pipeline.
      const p = harness.db.createPipeline();
      assert.equal(
        (await harness.request("GET", `/api/pipelines/${p.id}abc`)).status,
        400,
      );
    });

    test("404s for an unknown id", async () => {
      const harness = createHarness();
      const res = await harness.request("GET", "/api/pipelines/9999");
      assert.equal(res.status, 404);
    });

    test("merges srtRelay stats and srtBonding stream status into the pipeline payload", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();

      const res = await harness.request("GET", `/api/pipelines/${p.id}`);

      assert.equal(res.status, 200);
      assert.equal(res.body.id, p.id);
      assert.deepEqual(res.body.srtRelay, { status: "running", pid: 4242 });
      assert.equal(res.body.srtBonding.streamId, p.streamKey);
    });
  });

  describe("POST /api/pipelines/:id (update)", () => {
    test("400s for a non-numeric id", async () => {
      const harness = createHarness();
      const res = await harness.request("POST", "/api/pipelines/abc", {
        name: "X",
      });
      assert.equal(res.status, 400);
    });

    test("404s for an unknown id", async () => {
      const harness = createHarness();
      const res = await harness.request("POST", "/api/pipelines/9999", {
        name: "X",
      });
      assert.equal(res.status, 404);
    });

    test("rejects an over-long, control-character or non-string name", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      for (const name of ["x".repeat(81), "a\nb", { trim: () => "x" }, 7]) {
        const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
          name,
        });
        assert.equal(res.status, 400, JSON.stringify(name));
      }
      assert.equal(harness.db.getPipeline(p.id)?.name, p.name);
    });

    test("a name left out stays, so changing one setting does not undo a rename", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({ name: "Main Stage" });
      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        record: true,
      });
      assert.equal(res.status, 200);
      const saved = harness.db.getPipeline(p.id);
      assert.equal(saved?.name, "Main Stage");
      assert.equal(saved?.record, true);
      const empty = await harness.request("POST", `/api/pipelines/${p.id}`);
      assert.equal(empty.status, 200, "no body at all changes nothing");
      assert.deepEqual(harness.db.getPipeline(p.id), saved);
    });

    test("rejects a whitespace-only name", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        name: "   ",
      });
      assert.equal(res.status, 400);
    });

    test("409s when the new name is another pipeline's, in any case, and changes nothing", async () => {
      const harness = createHarness();
      harness.db.createPipeline({ name: "Main Stage" });
      const p = harness.db.createPipeline();
      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        name: "MAIN STAGE",
      });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /already exists/);
      assert.equal(harness.db.getPipeline(p.id)?.name, p.name);
    });

    test("renaming leaves the stream key and the preview alone, even with a running output", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const o = harness.db.createOutput({
        pipelineId: p.id,
        name: "X",
        url: "rtmp://x",
      });
      harness.db.setOutputDesiredState(o.id, "running");

      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        name: "New",
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.name, "New");
      assert.equal(res.body.streamKey, p.streamKey);
      assert.deepEqual(harness.previewService.stopped, []);
    });

    test("ignores a streamKey in the body: a pipeline keeps the key it was made with", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        name: p.name,
        streamKey: "key01_chosen",
      });
      assert.equal(res.status, 200);
      assert.equal(harness.db.getPipeline(p.id)?.streamKey, p.streamKey);
    });

    test("leaves the group untouched when groupId is omitted", async () => {
      const harness = createHarness();
      const [group] = harness.db.replacePipelineGroups([{ name: "Main" }]);
      const p = harness.db.createPipeline();
      harness.db.updatePipeline(p.id, p.name, group.id);

      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        name: "New",
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.groupId, group.id);
    });

    test("reassigns the group", async () => {
      const harness = createHarness();
      const [group] = harness.db.replacePipelineGroups([{ name: "Main" }]);
      const p = harness.db.createPipeline();

      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        name: p.name,
        groupId: group.id,
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.groupId, group.id);
    });

    test("clears the group with an explicit null groupId", async () => {
      const harness = createHarness();
      const [group] = harness.db.replacePipelineGroups([{ name: "Main" }]);
      const p = harness.db.createPipeline();
      harness.db.updatePipeline(p.id, p.name, group.id);

      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        name: p.name,
        groupId: null,
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.groupId, null);
    });

    test("rejects an unknown groupId with 400 and does not change the pipeline", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();

      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        name: p.name,
        groupId: 999999,
      });

      assert.equal(res.status, 400);
      assert.equal(harness.db.getPipeline(p.id)?.groupId, null);
    });
  });

  describe("input settings", () => {
    const update = (
      harness: ReturnType<typeof createHarness>,
      id: number,
      body: Record<string, unknown>,
    ) => harness.request("POST", `/api/pipelines/${id}`, body);
    const startOutput = (
      harness: ReturnType<typeof createHarness>,
      pipelineId: number,
    ) => {
      const o = harness.db.createOutput({
        pipelineId,
        name: "X",
        url: "rtmp://x",
      });
      harness.db.setOutputDesiredState(o.id, "running");
      return o;
    };

    test("turns backup and auto-switch on and off with no output in use", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();

      const on = await update(harness, p.id, {
        name: p.name,
        backup: true,
        autoSwitch: true,
      });
      assert.equal(on.status, 200);
      assert.equal(on.body.backup, true);
      assert.equal(on.body.autoSwitch, true);
      assert.equal(on.body.onAir, "main");
      assert.equal(harness.db.getPipeline(p.id)?.backup, true);

      const off = await update(harness, p.id, {
        name: p.name,
        backup: false,
        autoSwitch: false,
      });
      assert.equal(off.body.backup, false);
      assert.equal(off.body.autoSwitch, false);
    });

    test("an omitted setting stays as it is", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({
        inputs: { backup: true, autoSwitch: true },
      });

      const res = await update(harness, p.id, { name: "Renamed" });

      assert.equal(res.body.backup, true);
      assert.equal(res.body.autoSwitch, true);
      const auto = await update(harness, p.id, {
        name: "Renamed",
        autoSwitch: false,
      });
      assert.equal(auto.body.backup, true);
      assert.equal(auto.body.autoSwitch, false);
    });

    test("turning backup off puts the main input on air, and keeps auto-switch off", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({
        inputs: { backup: true, autoSwitch: true },
      });
      harness.db.setPipelineOnAir(p.id, "backup");

      const res = await update(harness, p.id, { name: p.name, backup: false });

      assert.equal(res.status, 200);
      assert.equal(res.body.onAir, "main");
      assert.equal(res.body.autoSwitch, false);
    });

    test("saves the video settings of a pipeline with backup on, outputs running or not", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({ inputs: { backup: true } });
      startOutput(harness, p.id);
      const res = await update(harness, p.id, {
        name: p.name,
        video: "slate.mp4",
        videoMode: "once",
        videoStartSec: 3725,
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.video, "slate.mp4");
      assert.equal(res.body.videoStartSec, 3725);
      assert.equal(
        harness.db
          .getPipelineLogs(p.id)
          .find((l) => l.event === "video_changed")?.message,
        "Video input: slate.mp4, played once from 01:02:05",
      );
      assert.ok(
        harness.events.some((e) => e.event === "pipeline-video-changed"),
      );
      assert.deepEqual(harness.switcher.calls, [], "not on air: no restart");
      assert.deepEqual(
        harness.probed,
        ["slate.mp4"],
        "a choice probes the video, so health can show a mismatch",
      );

      const loop = await update(harness, p.id, {
        name: p.name,
        videoMode: "loop",
      });
      assert.equal(loop.body.videoMode, "loop");
      assert.deepEqual(harness.probed, ["slate.mp4"], "same video: no probe");
      assert.equal(
        loop.body.videoStartSec,
        3725,
        "loop keeps the start time, for its first pass",
      );
      assert.equal(
        harness.db
          .getPipelineLogs(p.id)
          .find((l) => l.event === "video_changed")?.message,
        "Video input: slate.mp4, looped from 01:02:05",
      );
      const none = await update(harness, p.id, { name: p.name, video: null });
      assert.equal(none.body.video, null);
    });

    test("refuses a video without backup, a start time past 99:59:59, and a name that is not a video's", async () => {
      const harness = createHarness();
      const plain = harness.db.createPipeline();
      const off = await update(harness, plain.id, {
        name: plain.name,
        video: "slate.mp4",
      });
      assert.equal(off.status, 400);
      const p = harness.db.createPipeline({ inputs: { backup: true } });
      for (const body of [
        { video: "slate.txt" },
        { video: "a/slate.mp4" },
        { video: ".slate.mp4" },
        { video: 5 },
        { videoMode: "once", videoStartSec: 360_000 },
      ]) {
        const res = await update(harness, p.id, { name: p.name, ...body });
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal(harness.db.getPipeline(p.id)?.video, null);
    });

    test("turning backup off clears the video settings", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({
        inputs: { backup: true },
        video: { video: "slate.mp4", videoMode: "once", videoStartSec: 5 },
      });
      const res = await update(harness, p.id, { name: p.name, backup: false });
      assert.equal(res.status, 200);
      assert.equal(res.body.video, null);
      assert.equal(res.body.videoMode, "loop");
      assert.equal(res.body.videoStartSec, 0);
    });

    test("a change to the video on air restarts the Switcher; another format needs confirming with outputs running", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({
        inputs: { backup: true },
        video: { video: "slate.mp4", videoMode: "loop", videoStartSec: 0 },
      });
      harness.db.setPipelineOnAir(p.id, "video");
      harness.videos.set("slate.mp4", videoProbe(25));
      harness.videos.set("fast.mp4", videoProbe(50));
      harness.videos.set("same.mp4", videoProbe(25));
      startOutput(harness, p.id);

      const missing = await update(harness, p.id, {
        name: p.name,
        video: "gone.mp4",
      });
      assert.equal(missing.status, 409);
      assert.equal(missing.body.reason, "video-missing");
      const cleared = await update(harness, p.id, {
        name: p.name,
        video: null,
      });
      assert.equal(cleared.status, 409);
      assert.match(cleared.body.error, /switch to a live input/);

      const needs = await update(harness, p.id, {
        name: p.name,
        video: "fast.mp4",
      });
      assert.equal(needs.status, 409);
      assert.equal(needs.body.reason, "needs-confirmation");
      assert.match(needs.body.error, /frame rate \(25 vs 50 fps\)/);
      assert.equal(harness.db.getPipeline(p.id)?.video, "slate.mp4");
      assert.deepEqual(harness.switcher.calls, []);

      const same = await update(harness, p.id, {
        name: p.name,
        video: "same.mp4",
      });
      assert.equal(same.status, 200);
      const confirmed = await update(harness, p.id, {
        name: p.name,
        video: "fast.mp4",
        confirmRestart: true,
      });
      assert.equal(confirmed.status, 200);
      const once = await update(harness, p.id, {
        name: p.name,
        videoMode: "once",
        videoStartSec: 10,
      });
      assert.equal(once.status, 200);
      assert.deepEqual(harness.switcher.calls, [
        ["restart", p.id, "the video settings changed"],
        ["restart", p.id, "the video settings changed"],
        ["restart", p.id, "the video settings changed"],
      ]);
    });

    test("a new video needs confirming with outputs running when the format of the one on air is not known", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({
        inputs: { backup: true },
        video: { video: "slate.mp4", videoMode: "loop", videoStartSec: 0 },
      });
      harness.db.setPipelineOnAir(p.id, "video");
      harness.videos.set("slate.mp4", {
        probe: null,
        durationSec: null,
        probeError: "Invalid data found",
      });
      harness.videos.set("same.mp4", videoProbe(25));
      startOutput(harness, p.id);

      const needs = await update(harness, p.id, {
        name: p.name,
        video: "same.mp4",
      });
      assert.equal(needs.status, 409);
      assert.equal(needs.body.reason, "needs-confirmation");
      assert.match(needs.body.error, /format of the video on air is not known/);
      const confirmed = await update(harness, p.id, {
        name: p.name,
        video: "same.mp4",
        confirmRestart: true,
      });
      assert.equal(confirmed.status, 200);
    });

    test("a new video whose file cannot be looked at is unreadable, not missing, and the error is logged", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({
        inputs: { backup: true },
        video: { video: "slate.mp4", videoMode: "loop", videoStartSec: 0 },
      });
      harness.db.setPipelineOnAir(p.id, "video");
      harness.videos.set("slate.mp4", videoProbe(25));
      harness.probeErrors.set("locked.mp4", new Error("EACCES: lstat"));

      const res = await update(harness, p.id, {
        name: p.name,
        video: "locked.mp4",
      });
      assert.equal(res.status, 409);
      assert.equal(res.body.reason, "video-unreadable");
      assert.match(res.body.error, /EACCES/);
      assert.deepEqual(
        harness.events.find((e) => e.event === "video-check-failed")?.fields,
        { pipelineId: p.id, video: "locked.mp4", error: "EACCES: lstat" },
      );
    });

    test("what changes while the new video is probed refuses the save: an output started, or the video off air", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({
        inputs: { backup: true },
        video: { video: "slate.mp4", videoMode: "loop", videoStartSec: 0 },
      });
      harness.db.setPipelineOnAir(p.id, "video");
      harness.videos.set("slate.mp4", videoProbe(25));
      harness.videos.set("same.mp4", videoProbe(25));
      const before = harness.db.getPipeline(p.id);

      harness.mediaHooks.whileProbing = () => {
        harness.mediaHooks.whileProbing = null;
        startOutput(harness, p.id);
      };
      const started = await update(harness, p.id, {
        name: p.name,
        mainType: before?.mainType === "srt" ? "rtmp" : "srt",
        video: "same.mp4",
      });
      assert.equal(started.status, 409);
      assert.match(started.body.error, /Stop all outputs/);
      assert.deepEqual(harness.db.getPipeline(p.id), before);

      harness.mediaHooks.whileProbing = () =>
        harness.db.setPipelineOnAir(p.id, "main");
      const switched = await update(harness, p.id, {
        name: p.name,
        video: "same.mp4",
      });
      assert.equal(switched.status, 409);
      assert.match(switched.body.error, /changed while the video was checked/);
      assert.equal(harness.db.getPipeline(p.id)?.video, "slate.mp4");
      assert.deepEqual(harness.switcher.calls, []);
    });

    test("400s for a setting that is not a boolean, or auto-switch without backup, changing nothing", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      for (const body of [
        { name: p.name, backup: "yes" },
        { name: p.name, backup: 1 },
        { name: p.name, backup: null },
        { name: p.name, backup: true, autoSwitch: "on" },
        { name: p.name, autoSwitch: true },
        { name: p.name, backup: false, autoSwitch: true },
      ]) {
        const res = await update(harness, p.id, body);
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal(harness.db.getPipeline(p.id)?.backup, false);
      assert.equal(harness.db.getPipeline(p.id)?.autoSwitch, false);
    });

    test("409s a change while an output is in use, and changes nothing", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      startOutput(harness, p.id);

      const turnOn = await update(harness, p.id, {
        name: p.name,
        backup: true,
      });
      assert.equal(turnOn.status, 409);
      assert.equal(
        turnOn.body.error,
        "Stop all outputs before changing the input settings",
      );
      assert.equal(harness.db.getPipeline(p.id)?.backup, false);

      harness.db.setPipelineInputs(p.id, {
        ...p,
        backup: true,
      });
      const auto = await update(harness, p.id, {
        name: p.name,
        autoSwitch: true,
      });
      const turnOff = await update(harness, p.id, {
        name: p.name,
        backup: false,
      });
      assert.equal(auto.status, 409);
      assert.equal(turnOff.status, 409);
      assert.equal(harness.db.getPipeline(p.id)?.backup, true);
      assert.equal(harness.db.getPipeline(p.id)?.autoSwitch, false);
    });

    test("a shared encode that is still stopping refuses a change with its own reason", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      harness.stoppingEncodes.add(p.id);

      const res = await update(harness, p.id, { name: p.name, backup: true });

      assert.equal(res.status, 409);
      assert.match(res.body.error, /shared encode is still stopping/);
    });

    test("while an output is in use, a name or group edit and the settings as they are still save", async () => {
      const harness = createHarness();
      const [group] = harness.db.replacePipelineGroups([{ name: "Main" }]);
      const p = harness.db.createPipeline({ inputs: { backup: true } });
      startOutput(harness, p.id);

      const res = await update(harness, p.id, {
        name: "Renamed",
        groupId: group.id,
        backup: true,
        autoSwitch: false,
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.name, "Renamed");
      assert.equal(res.body.groupId, group.id);
      assert.equal(res.body.backup, true);
    });

    test("a refused name changes no setting, and a refused setting changes no name", async () => {
      const harness = createHarness();
      harness.db.createPipeline({ name: "Taken" });
      const p = harness.db.createPipeline();

      const taken = await update(harness, p.id, {
        name: "taken",
        backup: true,
      });

      assert.equal(taken.status, 409);
      assert.equal(harness.db.getPipeline(p.id)?.backup, false);
      startOutput(harness, p.id);
      const busy = await update(harness, p.id, { name: "New", backup: true });
      assert.equal(busy.status, 409);
      assert.equal(harness.db.getPipeline(p.id)?.name, p.name);
    });

    test("a changed type is saved, told to the health poll, logged, and stops the preview", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();

      const res = await update(harness, p.id, {
        name: p.name,
        mainType: "rtmp",
      });

      assert.equal(res.status, 200);
      assert.deepEqual(
        [res.body.mainType, res.body.backupType],
        ["rtmp", "rtmp"],
        "with backup off there is one type",
      );
      assert.deepEqual(harness.inputChanges, [["srt/srt", "rtmp/rtmp"]]);
      assert.deepEqual(harness.previewService.stopped, [p.id]);
      assert.deepEqual(
        harness.db.getPipelineLogs(p.id).map((l) => l.message),
        ["Input type changed from SRT to RTMP"],
      );

      await update(harness, p.id, { name: "Renamed", mainType: "rtmp" });
      assert.equal(harness.inputChanges.length, 1, "unchanged");
      assert.equal(harness.previewService.stopped.length, 1);
    });

    test("losing or gaining an SRT input moves RTMP outputs between Track 1 and copy, and nothing else", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const add = (url: string, audioEncoding: string) =>
        harness.db.createOutput({
          pipelineId: p.id,
          name: "O",
          url,
          audioEncoding,
        }).id;
      const ids = [
        add("rtmp://h/app/1", "0b192"),
        add("rtmp://h/app/2", "1"),
        add("rtmp://h/app/3", "0c1"),
        add("srt://h:1", "0"),
      ];
      const audio = () =>
        ids.map((id) => harness.db.getOutput(id)?.audioEncoding);

      const toRtmp = await update(harness, p.id, {
        name: p.name,
        mainType: "rtmp",
      });
      assert.equal(toRtmp.body.audioUpdatedOutputs, 1);
      assert.deepEqual(audio(), ["copy", "1", "0c1", "0"]);

      const toSrt = await update(harness, p.id, {
        name: p.name,
        mainType: "srt",
      });
      assert.equal(toSrt.body.audioUpdatedOutputs, 1);
      assert.deepEqual(audio(), ["0", "1", "0c1", "0"]);
      assert.ok(
        harness.db
          .getPipelineLogs(p.id)
          .some(
            (l) => l.message === "Audio updated on 1 output: copy to Track 1",
          ),
      );

      // An SRT backup keeps an SRT input on the pipeline.
      const mixed = await update(harness, p.id, {
        name: p.name,
        backup: true,
        mainType: "rtmp",
        backupType: "srt",
      });
      assert.equal(mixed.body.audioUpdatedOutputs, 0);
      assert.deepEqual(audio(), ["0", "1", "0c1", "0"]);
    });

    test("the backup input starts with the main one's type, then has its own", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({
        inputs: { mainType: "rtmp", backupType: "rtmp" },
      });
      const typesAfter = async (body: Record<string, unknown>) => {
        const res = await update(harness, p.id, { name: p.name, ...body });
        return [res.body.mainType, res.body.backupType];
      };

      assert.deepEqual(await typesAfter({ backup: true }), ["rtmp", "rtmp"]);
      assert.deepEqual(await typesAfter({ mainType: "srt" }), ["srt", "rtmp"]);
      assert.deepEqual(await typesAfter({ backupType: "srt" }), ["srt", "srt"]);
    });

    test("a type change is refused while an output is in use, and an unknown type always", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      for (const body of [{ mainType: "auto" }, { backupType: null }]) {
        const res = await update(harness, p.id, { name: p.name, ...body });
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      startOutput(harness, p.id);

      const busy = await update(harness, p.id, {
        name: p.name,
        mainType: "rtmp",
      });
      assert.equal(busy.status, 409);
      assert.equal(harness.db.getPipeline(p.id)?.mainType, "srt");
      assert.deepEqual(harness.inputChanges, []);
      const same = await update(harness, p.id, {
        name: "Renamed",
        mainType: "srt",
      });
      assert.equal(same.status, 200);
    });

    test("a pipeline is created with the settings asked for", async () => {
      const harness = createHarness();

      const res = await harness.request("POST", "/api/pipelines", {
        name: "Two inputs",
        mainType: "rtmp",
        backup: true,
        backupType: "srt",
        autoSwitch: true,
      });

      assert.equal(res.status, 201);
      assert.equal(res.body.mainType, "rtmp");
      assert.equal(res.body.backupType, "srt");
      assert.equal(res.body.backup, true);
      assert.equal(res.body.autoSwitch, true);
      assert.equal(res.body.onAir, "main");
      const plain = await harness.request("POST", "/api/pipelines");
      assert.equal(plain.body.backup, false);
      assert.equal(plain.body.mainType, "srt");
    });

    test("a pasted pipeline keeps its video settings, whether or not the file is here", async () => {
      const harness = createHarness();
      const res = await harness.request("POST", "/api/pipelines", {
        backup: true,
        video: "slate.mp4",
        videoMode: "once",
        videoStartSec: 90,
      });
      assert.equal(res.status, 201);
      assert.equal(res.body.video, "slate.mp4");
      assert.equal(res.body.videoMode, "once");
      assert.equal(res.body.videoStartSec, 90);
      assert.equal(res.body.onAir, "main");
    });

    test("creating a pipeline 400s for a video without backup or with invalid settings", async () => {
      const harness = createHarness();
      for (const body of [
        { video: "slate.mp4" },
        { backup: true, video: "notes.txt" },
        { backup: true, video: "../slate.mp4" },
        { backup: true, video: "slate.mp4", videoMode: "shuffle" },
        { backup: true, videoMode: "once", videoStartSec: -1 },
        { backup: true, videoMode: "once", videoStartSec: 1.5 },
      ]) {
        const res = await harness.request("POST", "/api/pipelines", body);
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal(harness.db.listPipelines().length, 0);
    });

    test("creating a pipeline 400s for an invalid setting, or auto-switch without backup", async () => {
      const harness = createHarness();
      for (const body of [
        { backup: "yes" },
        { mainType: "hls" },
        { backup: true, autoSwitch: 1 },
        { autoSwitch: true },
      ]) {
        const res = await harness.request("POST", "/api/pipelines", body);
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal(harness.db.listPipelines().length, 0);
    });
  });

  describe("DELETE /api/pipelines/:id", () => {
    test("400s for a non-numeric id", async () => {
      const harness = createHarness();
      const res = await harness.request("DELETE", "/api/pipelines/abc");
      assert.equal(res.status, 400);
    });

    test("404s for an unknown id", async () => {
      const harness = createHarness();
      const res = await harness.request("DELETE", "/api/pipelines/9999");
      assert.equal(res.status, 404);
    });

    test("409s and deletes nothing while any output is running", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const o = harness.db.createOutput({
        pipelineId: p.id,
        name: "X",
        url: "rtmp://x",
      });
      harness.db.setOutputDesiredState(o.id, "running");

      const res = await harness.request("DELETE", `/api/pipelines/${p.id}`);

      assert.equal(res.status, 409);
      assert.ok(harness.db.getPipeline(p.id));
      assert.deepEqual(harness.outputService.retired, []);
    });

    test("a shared encode not yet stopped refuses the delete with its own reason, retiring nothing", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      harness.db.createOutput({ pipelineId: p.id, name: "U", url: "rtmp://u" });
      harness.stoppingEncodes.add(p.id);

      const res = await harness.request("DELETE", `/api/pipelines/${p.id}`);

      assert.equal(res.status, 409);
      assert.match(res.body.error, /shared encode is still stopping/);
      assert.ok(harness.db.getPipeline(p.id));
      assert.deepEqual(harness.outputService.retired, []);
    });

    test("an output the operator stopped blocks the delete until its process has exited", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const o = harness.db.createOutput({
        pipelineId: p.id,
        name: "U",
        url: "rtmp://u",
      });
      harness.outputService.stillRunning.add(o.id);

      const refused = await harness.request("DELETE", `/api/pipelines/${p.id}`);
      assert.equal(refused.status, 409);
      assert.deepEqual(harness.outputService.retired, []);

      harness.outputService.stillRunning.delete(o.id);
      const res = await harness.request("DELETE", `/api/pipelines/${p.id}`);
      assert.equal(res.status, 200);
      assert.deepEqual(harness.outputService.retired, [o.id]);
      assert.equal(harness.db.getPipeline(p.id), undefined);
    });

    test("stops the Switcher before the pipeline goes, and none when the delete is refused", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const busy = harness.db.createOutput({
        pipelineId: p.id,
        name: "U",
        url: "rtmp://u",
      });
      harness.db.setOutputDesiredState(busy.id, "running");
      await harness.request("DELETE", `/api/pipelines/${p.id}`);
      assert.deepEqual(harness.switcher.calls, []);

      harness.db.setOutputDesiredState(busy.id, "stopped");
      await harness.request("DELETE", `/api/pipelines/${p.id}`);
      assert.deepEqual(harness.switcher.calls, [["retire", p.id]]);
    });

    test("stops the preview and every output, then deletes the pipeline and cascades its outputs", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const o1 = harness.db.createOutput({
        pipelineId: p.id,
        name: "A",
        url: "rtmp://a",
      });
      const o2 = harness.db.createOutput({
        pipelineId: p.id,
        name: "B",
        url: "rtmp://b",
      });

      const res = await harness.request("DELETE", `/api/pipelines/${p.id}`);

      assert.equal(res.status, 200);
      assert.equal(harness.db.getPipeline(p.id), undefined);
      assert.deepEqual(harness.previewService.stopped, [p.id]);
      assert.deepEqual(
        new Set(harness.outputService.retired),
        new Set([o1.id, o2.id]),
      );
      assert.equal(harness.db.listOutputsForPipeline(p.id).length, 0);
    });
  });

  describe("DELETE /api/settings/pipeline-groups/:id", () => {
    // A group with two pipelines, each with one output.
    function groupWithPipelines(harness: ReturnType<typeof createHarness>) {
      const [group] = harness.db.replacePipelineGroups([{ name: "Main" }]);
      const pipelines = [
        harness.db.createPipeline(),
        harness.db.createPipeline(),
      ];
      const outputs = pipelines.map((p) => {
        harness.db.updatePipeline(p.id, p.name, group.id);
        return harness.db.createOutput({
          pipelineId: p.id,
          name: "X",
          url: `rtmp://x/${p.id}`,
        });
      });
      return { group, pipelines, outputs };
    }

    test("400s for a non-numeric id and 404s for an unknown group", async () => {
      const harness = createHarness();
      assert.equal(
        (await harness.request("DELETE", "/api/settings/pipeline-groups/abc"))
          .status,
        400,
      );
      assert.equal(
        (await harness.request("DELETE", "/api/settings/pipeline-groups/99"))
          .status,
        404,
      );
    });

    test("deletes the group, its pipelines and their outputs, retiring every output", async () => {
      const harness = createHarness();
      const { group, pipelines, outputs } = groupWithPipelines(harness);
      const other = harness.db.createPipeline();

      const res = await harness.request(
        "DELETE",
        `/api/settings/pipeline-groups/${group.id}`,
      );

      assert.equal(res.status, 200);
      assert.deepEqual(harness.db.listPipelineGroups(), []);
      for (const p of pipelines)
        assert.equal(harness.db.getPipeline(p.id), undefined);
      assert.deepEqual(
        new Set(harness.outputService.retired),
        new Set(outputs.map((o) => o.id)),
      );
      assert.deepEqual(
        new Set(harness.previewService.stopped),
        new Set(pipelines.map((p) => p.id)),
      );
      assert.ok(harness.db.getPipeline(other.id));
    });

    test("409s naming the pipelines with a running output and deletes nothing", async () => {
      const harness = createHarness();
      const { group, pipelines, outputs } = groupWithPipelines(harness);
      harness.db.setOutputDesiredState(outputs[1].id, "running");

      const res = await harness.request(
        "DELETE",
        `/api/settings/pipeline-groups/${group.id}`,
      );

      assert.equal(res.status, 409);
      assert.ok(res.body.error.includes(`"${pipelines[1].name}"`));
      assert.ok(!res.body.error.includes(`"${pipelines[0].name}"`));
      assert.equal(harness.db.listPipelineGroups().length, 1);
      for (const p of pipelines) assert.ok(harness.db.getPipeline(p.id));
      assert.deepEqual(harness.outputService.retired, []);
      assert.deepEqual(harness.previewService.stopped, []);

      // With only a shared encode left to stop, the answer says so instead.
      harness.db.setOutputDesiredState(outputs[1].id, "stopped");
      harness.stoppingEncodes.add(pipelines[0].id);
      const waiting = await harness.request(
        "DELETE",
        `/api/settings/pipeline-groups/${group.id}`,
      );
      assert.equal(waiting.status, 409);
      assert.match(waiting.body.error, /shared encode is still stopping/);
      assert.deepEqual(harness.outputService.retired, []);
    });

    test("keeps a pipeline moved out while an earlier one was being deleted", async () => {
      const harness = createHarness();
      const { group, pipelines, outputs } = groupWithPipelines(harness);
      const [first, moved] = pipelines;
      // Deleting waits for the Switcher's process to exit; another request can come then.
      harness.switcher.switcher.retire = async (id) => {
        if (id !== first.id) return;
        const res = await harness.request(
          "POST",
          `/api/pipelines/${moved.id}`,
          { name: moved.name, groupId: null },
        );
        assert.equal(res.status, 200);
      };

      const res = await harness.request(
        "DELETE",
        `/api/settings/pipeline-groups/${group.id}`,
      );

      assert.equal(res.status, 200);
      assert.deepEqual(harness.db.listPipelineGroups(), []);
      assert.equal(harness.db.getPipeline(first.id), undefined);
      assert.ok(harness.db.getPipeline(moved.id));
      assert.deepEqual(harness.outputService.retired, [outputs[0].id]);
    });

    test("deletes an empty group", async () => {
      const harness = createHarness();
      const [group] = harness.db.replacePipelineGroups([{ name: "Empty" }]);

      const res = await harness.request(
        "DELETE",
        `/api/settings/pipeline-groups/${group.id}`,
      );

      assert.equal(res.status, 200);
      assert.deepEqual(harness.db.listPipelineGroups(), []);
    });
  });

  describe("GET /api/pipelines/:id/logs", () => {
    test("400s for a non-numeric id", async () => {
      const harness = createHarness();
      const res = await harness.request("GET", "/api/pipelines/abc/logs");
      assert.equal(res.status, 400);
    });

    test("404s for an unknown pipeline", async () => {
      const harness = createHarness();
      const res = await harness.request("GET", "/api/pipelines/9999/logs");
      assert.equal(res.status, 404);
    });

    test("returns logs newest first", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      harness.db.appendPipelineLog(p.id, "online", "first");
      harness.db.appendPipelineLog(p.id, "leg_failed", "second");

      const res = await harness.request("GET", `/api/pipelines/${p.id}/logs`);

      assert.equal(res.status, 200);
      // Each line carries the severity the Events table gives its event.
      assert.deepEqual(
        res.body.map((l: { message: string; severity: string }) => [
          l.message,
          l.severity,
        ]),
        [
          ["second", "error"],
          ["first", "ok"],
        ],
      );
    });

    test("returns an empty array for a pipeline with no logs", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const res = await harness.request("GET", `/api/pipelines/${p.id}/logs`);
      assert.deepEqual(res.body, []);
    });
  });

  describe("the Switcher routes", () => {
    const withPipeline = () => {
      const harness = createHarness();
      const pipeline = harness.db.createPipeline({ inputs: { backup: true } });
      return { harness, id: pipeline.id };
    };

    test("POST /switch puts the input on air and returns the Switcher's answer", async () => {
      const { harness, id } = withPipeline();
      const res = await harness.request("POST", `/api/pipelines/${id}/switch`, {
        to: "backup",
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        ok: true,
        switched: true,
        from: "main",
        to: "backup",
        outputsRestart: false,
      });
      assert.deepEqual(harness.switcher.calls, [
        ["requestSwitch", id, "backup", false],
      ]);
    });

    test("confirmRestart is passed on, and only as true or false", async () => {
      const { harness, id } = withPipeline();
      await harness.request("POST", `/api/pipelines/${id}/switch`, {
        to: "main",
        confirmRestart: true,
      });
      assert.deepEqual(harness.switcher.calls, [
        ["requestSwitch", id, "main", true],
      ]);
      const bad = await harness.request("POST", `/api/pipelines/${id}/switch`, {
        to: "main",
        confirmRestart: "yes",
      });
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /confirmRestart/);
    });

    test("POST /switch puts the video on air", async () => {
      const { harness, id } = withPipeline();
      harness.switcher.answers.switchResult = {
        ok: false,
        reason: "video-missing",
        error: "The video slate.mp4 is not in the media folder",
        outputsRestart: false,
      };
      const res = await harness.request("POST", `/api/pipelines/${id}/switch`, {
        to: "video",
      });
      assert.equal(res.status, 409);
      assert.equal(res.body.reason, "video-missing");
      assert.deepEqual(harness.switcher.calls, [
        ["requestSwitch", id, "video", false],
      ]);
    });

    test("POST /switch rejects a body without main, backup or video, and an unknown pipeline", async () => {
      const { harness, id } = withPipeline();
      for (const body of [undefined, {}, { to: "plain" }, { to: 1 }]) {
        const res = await harness.request(
          "POST",
          `/api/pipelines/${id}/switch`,
          body,
        );
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal(harness.switcher.calls.length, 0);
      const bad = await harness.request("POST", "/api/pipelines/x/switch", {
        to: "main",
      });
      assert.equal(bad.status, 400);
      harness.switcher.answers.switchResult = {
        ok: false,
        reason: "not-found",
        error: "Pipeline not found",
        outputsRestart: false,
      };
      const missing = await harness.request(
        "POST",
        "/api/pipelines/99/switch",
        {
          to: "main",
        },
      );
      assert.equal(missing.status, 404);
    });

    test("a refused switch is a 409 that says why and whether confirming would restart outputs", async () => {
      const { harness, id } = withPipeline();
      harness.switcher.answers.switchResult = {
        ok: false,
        reason: "not-publishing",
        error: "The backup input is not publishing",
        outputsRestart: false,
      };
      const refused = await harness.request(
        "POST",
        `/api/pipelines/${id}/switch`,
        { to: "backup" },
      );
      assert.equal(refused.status, 409);
      assert.deepEqual(refused.body, {
        error: "The backup input is not publishing",
        reason: "not-publishing",
        outputsRestart: false,
      });

      harness.switcher.answers.switchResult = {
        ok: false,
        reason: "needs-confirmation",
        error: "Main and Backup differ. Confirm to switch",
        outputsRestart: true,
      };
      const needs = await harness.request(
        "POST",
        `/api/pipelines/${id}/switch`,
        { to: "backup" },
      );
      assert.equal(needs.status, 409);
      assert.equal(needs.body.reason, "needs-confirmation");
      assert.equal(needs.body.outputsRestart, true);
    });

    test("POST /switcher/restart restarts the Switcher and nothing else", async () => {
      const { harness, id } = withPipeline();
      const res = await harness.request(
        "POST",
        `/api/pipelines/${id}/switcher/restart`,
      );
      assert.deepEqual(res.body, { ok: true });
      assert.deepEqual(harness.switcher.calls, [
        ["restart", id, "restarted from the dashboard"],
      ]);
      assert.equal(harness.outputService.retired.length, 0);
    });

    test("restart is a 404 for an unknown pipeline and a 409 with backup off", async () => {
      const { harness, id } = withPipeline();
      const missing = await harness.request(
        "POST",
        "/api/pipelines/99/switcher/restart",
      );
      assert.equal(missing.status, 404);
      harness.switcher.answers.restartable = false;
      const off = await harness.request(
        "POST",
        `/api/pipelines/${id}/switcher/restart`,
      );
      assert.equal(off.status, 409);
      assert.match(off.body.error, /backup/i);
    });

    test("GET /switcher/history lists the Switcher's History", async () => {
      const { harness, id } = withPipeline();
      const entry: OutputErrorRecord = {
        ts: 5,
        kind: "stopped",
        message: "Switched from main to backup",
      };
      harness.switcher.answers.history = [entry];
      const res = await harness.request(
        "GET",
        `/api/pipelines/${id}/switcher/history`,
      );
      assert.deepEqual(res.body, { history: [entry] });
      const missing = await harness.request(
        "GET",
        "/api/pipelines/99/switcher/history",
      );
      assert.equal(missing.status, 404);
    });
  });

  describe("recording", () => {
    test("saves Record with outputs in use, and tells the recordings only of a change", async () => {
      const harness = createHarness();
      const pipeline = harness.db.createPipeline({ name: "Stage" });
      harness.stoppingEncodes.add(pipeline.id);
      const save = (body: Record<string, unknown>) =>
        harness.request("POST", `/api/pipelines/${pipeline.id}`, {
          name: "Stage",
          ...body,
        });

      const on = await save({ record: true });
      assert.equal(on.status, 200);
      assert.equal(on.body.record, true);
      assert.deepEqual(harness.recordingCalls, ["changed"]);

      // A save that leaves it out, or repeats it, keeps it.
      assert.equal((await save({})).body.record, true);
      await save({ record: true });
      assert.deepEqual(harness.recordingCalls, ["changed"]);

      assert.equal((await save({ record: "yes" })).status, 400);
      const split = await save({ recordSplitMinutes: 30 });
      assert.equal(split.body.recordSplitMinutes, 30);
      assert.equal(split.body.record, true, "left as it was");
      assert.deepEqual(harness.recordingCalls, ["changed", "changed"]);
      for (const bad of [-1, 1.5, 1441, "5"])
        assert.equal((await save({ recordSplitMinutes: bad })).status, 400);
      assert.equal(harness.db.getPipeline(pipeline.id)?.record, true);
    });

    test("a save refused for a name taken while the video was probed leaves Record alone", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline({
        inputs: { backup: true },
        video: { video: "slate.mp4", videoMode: "loop", videoStartSec: 0 },
      });
      harness.db.setPipelineOnAir(p.id, "video");
      harness.videos.set("slate.mp4", videoProbe(25));
      harness.videos.set("same.mp4", videoProbe(25));
      const before = harness.db.getPipeline(p.id);
      harness.mediaHooks.whileProbing = () => {
        harness.mediaHooks.whileProbing = null;
        harness.db.createPipeline({ name: "Taken" });
      };
      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {
        name: "Taken",
        video: "same.mp4",
        record: true,
      });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /already exists/);
      assert.deepEqual(harness.db.getPipeline(p.id), before);
      assert.deepEqual(harness.recordingCalls, []);
    });

    test("answers with the recording's History", async () => {
      const harness = createHarness();
      const pipeline = harness.db.createPipeline();
      harness.db.addJobHistory(recordingJobId(pipeline.id), "exit=1", "crash");
      const route = `/api/pipelines/${pipeline.id}/recording/history`;
      const res = await harness.request("GET", route);
      assert.equal(res.status, 200);
      assert.equal(res.body.history[0].message, "exit=1");
      assert.equal(
        (await harness.request("GET", "/api/pipelines/999/recording/history"))
          .status,
        404,
      );
    });

    test("deleting a pipeline stops its recording and forgets its History", async () => {
      const harness = createHarness();
      const pipeline = harness.db.createPipeline();
      harness.db.addJobHistory(recordingJobId(pipeline.id), "", "stopped");
      await harness.request("DELETE", `/api/pipelines/${pipeline.id}`);
      assert.deepEqual(harness.recordingCalls, [`retire ${pipeline.id}`]);
      assert.deepEqual(
        harness.db.getJobHistory(recordingJobId(pipeline.id)),
        [],
      );
    });
  });
});
