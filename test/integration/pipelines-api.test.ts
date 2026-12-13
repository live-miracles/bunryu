import assert from "node:assert/strict";
import { describe, test } from "node:test";
import express from "express";
import { registerPipelineApi } from "../../src/api/pipelines.ts";
import { createDb } from "../../src/db/index.ts";
import type { OutputService } from "../../src/services/outputs.ts";
import type { PreviewService } from "../../src/services/preview.ts";
import type { SrtRelayService } from "../../src/services/srtRelay.ts";
import type { DiagnosticsLogger } from "../../src/utils/diagnostics.ts";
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
  const retired: string[] = [];
  // Outputs whose FFmpeg has not exited yet, though the operator stopped them.
  const stillRunning = new Set<string>();
  return {
    retired,
    stillRunning,
    getStats: (outputId: string) => ({
      status: stillRunning.has(outputId) ? "running" : "stopped",
    }),
    async retire(outputId: string) {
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
      return { streamId, acceptedBySrs: false };
    },
  };
}

function createHarness() {
  const app = express();
  const db = createDb(":memory:");
  const previewService = makeFakePreviewService();
  const outputService = makeFakeOutputService();
  const srtRelayService = makeFakeSrtRelayService();
  // The "app/stream" names the routes asked to disconnect, and the diagnostics events.
  const kicks: string[] = [];
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const diagnostics: DiagnosticsLogger = {
    event: (event, fields) => events.push({ event, fields }),
    close: async () => {},
  };
  // The fakes implement only the methods the pipeline routes call.
  registerPipelineApi(
    app,
    db,
    outputService as unknown as OutputService,
    previewService as unknown as PreviewService,
    srtRelayService as unknown as SrtRelayService,
    (hookApp, stream) => kicks.push(`${hookApp}/${stream}`),
    diagnostics,
  );
  return {
    db,
    kicks,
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
      assert.ok(res.body.streamKey.startsWith("key"));
    });

    test("every pipeline created gets a different key of its own, named for its id", async () => {
      const harness = createHarness();
      const first = await harness.request("POST", "/api/pipelines");
      const second = await harness.request("POST", "/api/pipelines");
      assert.match(first.body.streamKey, /^key01_[a-f0-9]{32}$/);
      assert.match(second.body.streamKey, /^key02_[a-f0-9]{32}$/);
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
      assert.equal(
        res.body.srtBonding.streamId,
        `#!::r=live/${p.streamKey},m=publish`,
      );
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

    test("rejects a missing name", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const res = await harness.request("POST", `/api/pipelines/${p.id}`, {});
      assert.equal(res.status, 400);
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
      assert.deepEqual(harness.kicks, []);
    });

    test("ignores a streamKey in the body: a key is changed only by regenerating it", async () => {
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

  describe("POST /api/pipelines/:id/regenerate-key", () => {
    const regenerate = (
      harness: ReturnType<typeof createHarness>,
      id: number | string,
    ) => harness.request("POST", `/api/pipelines/${id}/regenerate-key`);

    test("400s for a non-numeric id and 404s for an unknown pipeline", async () => {
      const harness = createHarness();
      assert.equal((await regenerate(harness, "abc")).status, 400);
      assert.equal((await regenerate(harness, 9999)).status, 404);
      assert.deepEqual(harness.kicks, []);
    });

    test("replaces the random part of the key, keeping its prefix and every other pipeline's key", async () => {
      const harness = createHarness();
      const a = harness.db.createPipeline();
      const b = harness.db.createPipeline();

      const res = await regenerate(harness, b.id);

      assert.equal(res.status, 200);
      assert.match(res.body.streamKey, /^key02_[a-f0-9]{32}$/);
      assert.notEqual(res.body.streamKey, b.streamKey);
      assert.equal(harness.db.getPipeline(b.id)?.streamKey, res.body.streamKey);
      assert.equal(harness.db.getPipeline(a.id)?.streamKey, a.streamKey);
      assert.deepEqual(harness.events, [
        { event: "pipeline-key-regenerated", fields: { pipelineId: b.id } },
      ]);
    });

    test("disconnects whoever publishes on the old key, and only that key, and stops the preview", async () => {
      const harness = createHarness();
      const a = harness.db.createPipeline();
      const b = harness.db.createPipeline();

      const res = await regenerate(harness, a.id);

      assert.equal(res.status, 200);
      assert.deepEqual(harness.kicks, [`live/${a.streamKey}`]);
      assert.notEqual(harness.kicks[0], `live/${res.body.streamKey}`);
      assert.deepEqual(harness.previewService.stopped, [a.id]);
      assert.equal(harness.db.getPipeline(b.id)?.streamKey, b.streamKey);
    });

    test("409s while any output is running, and changes, kicks and stops nothing", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const o = harness.db.createOutput({
        pipelineId: p.id,
        name: "X",
        url: "rtmp://x",
      });
      harness.db.setOutputDesiredState(o.id, "running");

      const res = await regenerate(harness, p.id);

      assert.equal(res.status, 409);
      assert.equal(
        res.body.error,
        "Stop all outputs before regenerating the stream key",
      );
      assert.equal(harness.db.getPipeline(p.id)?.streamKey, p.streamKey);
      assert.deepEqual(harness.kicks, []);
      assert.deepEqual(harness.previewService.stopped, []);
      assert.deepEqual(harness.events, []);
    });

    test("a shared encode that is still stopping refuses it with its own reason, and the key changes once it has exited", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      harness.db.createOutput({ pipelineId: p.id, name: "U", url: "rtmp://u" });
      const r = harness.db.createOutput({
        pipelineId: p.id,
        name: "Shared encode 720p · track 0",
        url: "rtmp://127.0.0.1:21935/internal/r1_720p_a0",
        videoEncoding: "720p",
        audioEncoding: "0",
      });
      harness.db.setOutputDesiredState(r.id, "running");

      const refused = await regenerate(harness, p.id);
      assert.equal(refused.status, 409);
      assert.match(refused.body.error, /shared encode is still stopping/);
      assert.equal(harness.db.getOutput(r.id)?.desiredState, "running");

      harness.db.setOutputDesiredState(r.id, "stopped");
      harness.outputService.stillRunning.add(r.id);
      assert.equal((await regenerate(harness, p.id)).status, 409);
      harness.outputService.stillRunning.delete(r.id);

      assert.equal((await regenerate(harness, p.id)).status, 200);
      assert.deepEqual(harness.kicks, [`live/${p.streamKey}`]);
    });

    test("an output the operator stopped blocks it until its process has exited", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const o = harness.db.createOutput({
        pipelineId: p.id,
        name: "U",
        url: "rtmp://u",
      });
      harness.outputService.stillRunning.add(o.id);

      assert.equal((await regenerate(harness, p.id)).status, 409);

      harness.outputService.stillRunning.delete(o.id);
      assert.equal((await regenerate(harness, p.id)).status, 200);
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
      const r = harness.db.createOutput({
        pipelineId: p.id,
        name: "Shared encode 720p · track 0",
        url: "rtmp://127.0.0.1:21935/internal/r1_720p_a0",
        videoEncoding: "720p",
        audioEncoding: "0",
      });
      harness.db.setOutputDesiredState(r.id, "running");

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

    test("disconnects the publisher on the deleted pipeline's key, after the pipeline is gone", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const other = harness.db.createPipeline();

      const res = await harness.request("DELETE", `/api/pipelines/${p.id}`);

      assert.equal(res.status, 200);
      assert.deepEqual(harness.kicks, [`live/${p.streamKey}`]);
      assert.equal(
        harness.db.listPipelines().some((x) => x.streamKey === p.streamKey),
        false,
      );
      assert.ok(harness.db.getPipeline(other.id));
    });

    test("a refused delete disconnects nobody", async () => {
      const harness = createHarness();
      const p = harness.db.createPipeline();
      const o = harness.db.createOutput({
        pipelineId: p.id,
        name: "X",
        url: "rtmp://x",
      });
      harness.db.setOutputDesiredState(o.id, "running");

      assert.equal(
        (await harness.request("DELETE", `/api/pipelines/${p.id}`)).status,
        409,
      );
      assert.deepEqual(harness.kicks, []);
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
      assert.deepEqual(
        new Set(harness.kicks),
        new Set(pipelines.map((p) => `live/${p.streamKey}`)),
      );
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
      const r = harness.db.createOutput({
        pipelineId: pipelines[0].id,
        name: "Shared encode 720p · track 0",
        url: "rtmp://127.0.0.1:21935/internal/r1_720p_a0",
        videoEncoding: "720p",
        audioEncoding: "0",
      });
      harness.db.setOutputDesiredState(r.id, "running");
      const waiting = await harness.request(
        "DELETE",
        `/api/settings/pipeline-groups/${group.id}`,
      );
      assert.equal(waiting.status, 409);
      assert.match(waiting.body.error, /shared encode is still stopping/);
      assert.deepEqual(harness.outputService.retired, []);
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
});
