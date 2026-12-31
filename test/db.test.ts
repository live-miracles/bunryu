import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import BetterSqlite3 from "better-sqlite3";
import { createDb } from "../src/db/index.ts";
import type { InputSettings } from "../src/types.ts";
import { outputJobId, switcherJobId } from "../src/utils/jobId.ts";

const require = createRequire(import.meta.url);

// Each helper creates a fresh isolated in-memory DB
const makeDb = () => createDb(":memory:");

// A row the test expects to exist; it fails here, with a clear message, when it does not.
function must<T>(row: T | null | undefined): T {
  assert.ok(row, "expected the row to exist");
  return row;
}

function withDbFile(fn: (file: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-db-keys-"));
  try {
    fn(path.join(dir, "test.db"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── Stream keys ───────────────────────────────────────

describe("Stream keys", () => {
  test("each new pipeline gets its own key: 32 random hex characters", () => {
    const db = makeDb();
    const keys = new Set<string>();
    for (let i = 0; i < 101; i++) {
      const key = db.createPipeline().streamKey;
      assert.match(key, /^[a-f0-9]{32}$/);
      keys.add(key);
    }
    assert.equal(keys.size, 101);
  });

  test("a deleted pipeline's id is never given to a new pipeline, and its key stays invalid", () => {
    const db = makeDb();
    const old = db.createPipeline();
    db.createPipeline();
    assert.ok(db.deletePipeline(old.id));
    const reused = db.createPipeline();
    assert.notEqual(reused.id, old.id);
    assert.ok(reused.id > old.id);
    assert.notEqual(reused.streamKey, old.streamKey);
    assert.equal(
      db.listPipelines().some((p) => p.streamKey === old.streamKey),
      false,
    );
  });

  test("the database refuses two pipelines with one key", () => {
    withDbFile((file) => {
      const db = createDb(file);
      const a = db.createPipeline();
      const b = db.createPipeline();
      const raw = new BetterSqlite3(file);
      assert.throws(
        () =>
          raw
            .prepare("UPDATE pipelines SET stream_key = ? WHERE id = ?")
            .run(a.streamKey, b.id),
        /UNIQUE/,
      );
      raw.close();
    });
  });
});

// ── Input settings ─────────────────────────────

describe("Input settings", () => {
  const settings = (over: Partial<InputSettings> = {}): InputSettings => ({
    backup: true,
    autoSwitch: true,
    mainType: "srt",
    backupType: "srt",
    ...over,
  });

  test("a new pipeline is SRT, has backup off, auto-switch off and the main input on air", () => {
    const p = makeDb().createPipeline();
    assert.equal(p.backup, false);
    assert.equal(p.autoSwitch, false);
    assert.equal(p.onAir, "main");
    assert.deepEqual([p.mainType, p.backupType], ["srt", "srt"]);
  });

  test("createPipeline can start with backup and auto-switch on", () => {
    const db = makeDb();
    const p = db.createPipeline({ inputs: { backup: true, autoSwitch: true } });
    assert.equal(p.backup, true);
    assert.equal(p.autoSwitch, true);
    assert.equal(must(db.getPipeline(p.id)).backup, true);
  });

  test("setPipelineInputs stores the settings and bumps the config revision", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const rev = db.getConfigRev();
    const saved = must(
      db.setPipelineInputs(p.id, settings({ mainType: "rtmp" })),
    );
    assert.equal(saved.backup, true);
    assert.equal(saved.autoSwitch, true);
    assert.ok(db.getConfigRev() > rev);
    const stored = must(db.getPipeline(p.id));
    assert.equal(stored.autoSwitch, true);
    assert.deepEqual([stored.mainType, stored.backupType], ["rtmp", "srt"]);
  });

  test("turning backup off puts the main input on air", () => {
    const db = makeDb();
    const p = db.createPipeline({ inputs: { backup: true } });
    must(db.setPipelineOnAir(p.id, "backup"));
    assert.equal(must(db.getPipeline(p.id)).onAir, "backup");
    const off = must(
      db.setPipelineInputs(
        p.id,
        settings({ backup: false, autoSwitch: false }),
      ),
    );
    assert.equal(off.onAir, "main");
  });

  test("turning backup on keeps the on-air input", () => {
    const db = makeDb();
    const p = db.createPipeline({ inputs: { backup: true } });
    must(db.setPipelineOnAir(p.id, "backup"));
    assert.equal(must(db.setPipelineInputs(p.id, settings())).onAir, "backup");
  });

  test("renaming or regrouping a pipeline keeps its backup settings", () => {
    const db = makeDb();
    const p = db.createPipeline({ inputs: { backup: true, autoSwitch: true } });
    must(db.setPipelineOnAir(p.id, "backup"));
    const renamed = must(db.updatePipeline(p.id, "Renamed"));
    assert.equal(renamed.backup, true);
    assert.equal(renamed.autoSwitch, true);
    assert.equal(renamed.onAir, "backup");
  });

  test("the setters return null for an unknown pipeline and change nothing", () => {
    const db = makeDb();
    const rev = db.getConfigRev();
    assert.equal(db.setPipelineInputs(9999, settings()), null);
    assert.equal(db.setPipelineOnAir(9999, "backup"), null);
    assert.equal(db.getConfigRev(), rev);
  });
});

describe("Video input settings", () => {
  const slate = {
    video: "slate.mp4",
    videoMode: "once" as const,
    videoStartSec: 30,
  };

  test("a new pipeline has no video, looped from the start", () => {
    const p = makeDb().createPipeline();
    assert.deepEqual(
      [p.video, p.videoMode, p.videoStartSec],
      [null, "loop", 0],
    );
  });

  test("createPipeline keeps the video settings only with backup on", () => {
    const db = makeDb();
    const on = db.createPipeline({ inputs: { backup: true }, video: slate });
    assert.deepEqual(
      [on.video, on.videoMode, on.videoStartSec],
      ["slate.mp4", "once", 30],
    );
    const off = db.createPipeline({ video: slate });
    assert.equal(off.video, null);
  });

  test("setPipelineVideo stores the settings of a backup pipeline and bumps the config revision", () => {
    const db = makeDb();
    const p = db.createPipeline({ inputs: { backup: true } });
    const rev = db.getConfigRev();
    assert.equal(must(db.setPipelineVideo(p.id, slate)).video, "slate.mp4");
    assert.ok(db.getConfigRev() > rev);
    const plain = db.createPipeline();
    assert.equal(db.setPipelineVideo(plain.id, slate), null);
    assert.equal(must(db.getPipeline(plain.id)).video, null);
  });

  test("turning backup off clears the video and puts main on air, even from the video", () => {
    const db = makeDb();
    const p = db.createPipeline({ inputs: { backup: true }, video: slate });
    must(db.setPipelineOnAir(p.id, "video"));
    const off = must(
      db.setPipelineInputs(p.id, {
        backup: false,
        autoSwitch: false,
        mainType: "srt",
        backupType: "srt",
      }),
    );
    assert.deepEqual(
      [off.onAir, off.video, off.videoMode, off.videoStartSec],
      ["main", null, "loop", 0],
    );
  });

  test("renamePipelineVideos moves every pipeline's reference and leaves the others", () => {
    const db = makeDb();
    const a = db.createPipeline({ inputs: { backup: true }, video: slate });
    const b = db.createPipeline({
      inputs: { backup: true },
      video: { ...slate, video: "other.mp4" },
    });
    const rev = db.getConfigRev();
    db.renamePipelineVideos("slate.mp4", "intro.mp4");
    assert.equal(must(db.getPipeline(a.id)).video, "intro.mp4");
    assert.equal(must(db.getPipeline(b.id)).video, "other.mp4");
    assert.ok(db.getConfigRev() > rev);
  });
});

// ── Pipeline CRUD ─────────────────────────────────────

describe("Pipeline CRUD", () => {
  test("createPipeline returns a pipeline with a stream key", () => {
    const p = makeDb().createPipeline();
    assert.ok(p.id > 0);
    assert.match(p.streamKey, /^[a-f0-9]{32}$/);
  });

  test("getPipeline returns the created pipeline", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const got = must(db.getPipeline(p.id));
    assert.equal(got?.name, p.name);
    assert.equal(got?.streamKey, p.streamKey);
  });

  test("getPipeline returns undefined for unknown id", () => {
    assert.equal(makeDb().getPipeline(9999), undefined);
  });

  test("listPipelines returns all created pipelines", () => {
    const db = makeDb();
    db.createPipeline();
    db.createPipeline();
    assert.equal(db.listPipelines().length, 2);
  });

  test("updatePipeline changes name", () => {
    const db = makeDb();
    const p = db.createPipeline();
    db.updatePipeline(p.id, "Renamed");
    assert.equal(db.getPipeline(p.id)?.name, "Renamed");
  });

  test("createPipeline takes a name and a group", () => {
    const db = makeDb();
    const [group] = db.replacePipelineGroups([{ name: "Morning" }]);
    const second = db.createPipeline({
      name: "Camera 2",
      groupId: group.id,
    });
    assert.equal(second.name, "Camera 2");
    assert.equal(second.groupId, group.id);
  });

  test("pipeline names are unique ignoring case and surrounding space", () => {
    const db = makeDb();
    const a = db.createPipeline({ name: "Main Stage" });
    const b = db.createPipeline();
    assert.ok(db.isPipelineNameTaken(" main stage "));
    assert.equal(db.isPipelineNameTaken("Main Stage", a.id), false);
    assert.throws(
      () => db.createPipeline({ name: "MAIN STAGE" }),
      /already exists/,
    );
    assert.throws(
      () => db.updatePipeline(b.id, "main stage"),
      /already exists/,
    );
    assert.equal(db.listPipelines().length, 2);
    assert.notEqual(must(db.getPipeline(b.id)).name, "main stage");
    // Its own name, in another case, is fine.
    assert.equal(
      must(db.updatePipeline(a.id, "MAIN STAGE")).name,
      "MAIN STAGE",
    );
  });

  test("a default name skips one an operator already gave another pipeline", () => {
    const db = makeDb();
    db.createPipeline({ name: "Pipeline 2" });
    const p = db.createPipeline();
    assert.equal(p.id, 2);
    assert.equal(p.name, "Pipeline 2 (2)");
  });

  test("a pipeline that already shares a name can be saved again unchanged", () => {
    withDbFile((file) => {
      const first = createDb(file);
      const a = first.createPipeline({ name: "One" });
      const b = first.createPipeline({ name: "Two" });
      // A database from before names were unique may hold two with one name.
      const raw = new BetterSqlite3(file);
      raw
        .prepare("UPDATE pipelines SET name = ? WHERE id = ?")
        .run("Same", b.id);
      raw
        .prepare("UPDATE pipelines SET name = ? WHERE id = ?")
        .run("Same", a.id);
      raw.close();
      const db = createDb(file);
      assert.equal(must(db.updatePipeline(a.id, "Same")).name, "Same");
      assert.throws(() => db.updatePipeline(a.id, "same"), /already exists/);
    });
  });

  test("deletePipeline removes the pipeline", () => {
    const db = makeDb();
    const p = db.createPipeline();
    assert.ok(db.deletePipeline(p.id));
    assert.equal(db.getPipeline(p.id), undefined);
  });

  test("deletePipeline returns false for an unknown id (no throw, no rev bump)", () => {
    const db = makeDb();
    const rev = db.getConfigRev();
    assert.equal(db.deletePipeline(9999), false);
    assert.equal(db.getConfigRev(), rev);
  });

  test("updatePipeline returns null for an unknown id", () => {
    const db = makeDb();
    assert.equal(db.updatePipeline(9999, "X"), null);
  });

  test("createPipeline never fills the gap left by a deleted middle id", () => {
    const db = makeDb();
    const p1 = db.createPipeline();
    const p2 = db.createPipeline();
    const p3 = db.createPipeline();
    db.deletePipeline(p2.id);
    const p4 = db.createPipeline();
    assert.ok(p4.id > p3.id);
    assert.deepEqual(
      db
        .listPipelines()
        .map((p) => p.id)
        .sort((a, b) => a - b),
      [p1.id, p3.id, p4.id].sort((a, b) => a - b),
    );
  });

  test("created pipelines start with no group", () => {
    assert.equal(makeDb().createPipeline().groupId, null);
  });

  test("updatePipeline with an omitted groupId leaves the existing group untouched", () => {
    const db = makeDb();
    const [group] = db.replacePipelineGroups([{ name: "Main" }]);
    const p = db.createPipeline();
    db.updatePipeline(p.id, p.name, group.id);
    const updated = must(db.updatePipeline(p.id, "Renamed"));
    assert.equal(updated.groupId, group.id);
  });

  test("updatePipeline with an explicit null groupId clears the group", () => {
    const db = makeDb();
    const [group] = db.replacePipelineGroups([{ name: "Main" }]);
    const p = db.createPipeline();
    db.updatePipeline(p.id, p.name, group.id);
    const updated = must(db.updatePipeline(p.id, p.name, null));
    assert.equal(updated.groupId, null);
  });

  test("updatePipeline rejects a group id that does not exist (FK constraint)", () => {
    const db = makeDb();
    const p = db.createPipeline();
    assert.throws(() => db.updatePipeline(p.id, p.name, 999999), /FOREIGN KEY/);
  });
});

// ── Output CRUD ───────────────────────────────────────

describe("Output CRUD", () => {
  test("createOutput and getOutput round-trip", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({
      pipelineId: p.id,
      name: "YouTube",
      url: "rtmp://a.rtmp.youtube.com/live2/key",
    });
    const got = db.listOutputs().find((out) => out.id === o.id);
    assert.equal(got?.name, "YouTube");
    assert.equal(got?.url, "rtmp://a.rtmp.youtube.com/live2/key");
    assert.equal(got?.audioEncoding, "copy");
    assert.equal(got?.desiredState, "stopped");
    assert.equal(got?.videoEncoding, "copy");
  });

  test("createOutput persists a custom audio encoding", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({
      pipelineId: p.id,
      name: "French track",
      url: "rtmp://fr",
      audioEncoding: "1",
    });
    const got = db.listOutputs().find((out) => out.id === o.id);
    assert.equal(got?.url, "rtmp://fr");
    assert.equal(got?.audioEncoding, "1");
  });

  test("listOutputsForPipeline scopes to the right pipeline", () => {
    const db = makeDb();
    const p1 = db.createPipeline();
    const p2 = db.createPipeline();
    db.createOutput({ pipelineId: p1.id, name: "A", url: "rtmp://a" });
    db.createOutput({ pipelineId: p2.id, name: "B", url: "rtmp://b" });
    const outs = db.listOutputsForPipeline(p1.id);
    assert.equal(outs.length, 1);
    assert.equal(outs[0].name, "A");
  });

  test("a saved order holds in every listing; what it leaves out goes last, by id", () => {
    const db = makeDb();
    const [p1, p2, p3] = [1, 2, 3].map(() => db.createPipeline().id);
    const [a, b, c] = ["A", "B", "C"].map(
      (name) =>
        db.createOutput({ pipelineId: p1, name, url: `rtmp://${name}` }).id,
    );
    const other = db.createOutput({
      pipelineId: p2,
      name: "D",
      url: "rtmp://D",
    }).id;
    const pipelineIds = () => db.listPipelines().map((p) => p.id);
    const outputIds = () => db.listOutputsForPipeline(p1).map((o) => o.id);
    const rev = db.getConfigRev();

    // 999 was deleted meanwhile, and `other` is not an output of this pipeline.
    db.saveLayoutOrder([
      { id: p3, outs: [] },
      { id: 999, outs: [999] },
      { id: p1, outs: [c, other, a, b] },
      { id: p2, outs: [] },
    ]);
    assert.deepEqual(pipelineIds(), [p3, p1, p2]);
    assert.deepEqual(outputIds(), [c, a, b]);
    assert.deepEqual(
      db.listOutputs().map((o) => o.id),
      [c, a, b, other],
    );
    assert.ok(db.getConfigRev() > rev);

    const p4 = db.createPipeline().id;
    const e = db.createOutput({
      pipelineId: p1,
      name: "E",
      url: "rtmp://E",
    }).id;
    assert.deepEqual(pipelineIds(), [p3, p1, p2, p4]);
    assert.deepEqual(outputIds(), [c, a, b, e]);

    db.saveLayoutOrder([{ id: p2, outs: [] }]);
    assert.deepEqual(pipelineIds(), [p2, p1, p3, p4]);
    assert.deepEqual(outputIds(), [a, b, c, e]);
  });

  test("multiple outputs on same pipeline get sequential seq numbers", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o1 = db.createOutput({
      pipelineId: p.id,
      name: "A",
      url: "rtmp://a",
    });
    const o2 = db.createOutput({
      pipelineId: p.id,
      name: "B",
      url: "rtmp://b",
    });
    assert.ok(o2.id > o1.id);
  });

  test("createOutputs creates a batch with ascending ids", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const revBefore = db.getConfigRev();
    const created = db.createOutputs([
      { pipelineId: p.id, name: "A", url: "rtmp://a" },
      { pipelineId: p.id, name: "B", videoEncoding: "720p", url: "rtmp://b" },
      { pipelineId: p.id, name: "C", url: "srt://c" },
    ]);
    assert.deepEqual(
      created.map((o) => o.name),
      ["A", "B", "C"],
    );
    assert.ok(created[0].id < created[1].id && created[1].id < created[2].id);
    assert.equal(created[1].videoEncoding, "720p");
    assert.equal(db.listOutputsForPipeline(p.id).length, 3);
    assert.ok(db.getConfigRev() > revBefore);
  });

  test("createOutputs rolls the whole batch back when one row fails", () => {
    const db = makeDb();
    const p = db.createPipeline();
    assert.throws(() =>
      db.createOutputs([
        { pipelineId: p.id, name: "A", url: "rtmp://a" },
        // Violates the outputs.pipeline_id NOT NULL constraint mid-batch.
        { pipelineId: null as unknown as number, name: "B", url: "rtmp://b" },
      ]),
    );
    assert.equal(db.listOutputsForPipeline(p.id).length, 0);
  });

  test("setOutputDesiredState persists the change", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });
    db.setOutputDesiredState(o.id, "running");
    assert.equal(
      db.listOutputs().find((out) => out.id === o.id)?.desiredState,
      "running",
    );
  });

  test("updateOutput persists name, encoding, and destination changes", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({
      pipelineId: p.id,
      name: "Old",
      url: "rtmp://old",
    });
    db.updateOutput(o.id, {
      name: "New",
      videoEncoding: "720p",
      url: "rtmp://new",
      audioEncoding: "2",
      watchUrl: "",
    });
    const got = db.listOutputs().find((out) => out.id === o.id);
    assert.equal(got?.name, "New");
    assert.equal(got?.videoEncoding, "720p");
    assert.equal(got?.url, "rtmp://new");
    assert.equal(got?.audioEncoding, "2");
  });

  test("updateOutput overwrites the destination rather than merging", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({
      pipelineId: p.id,
      name: "X",
      url: "rtmp://a",
      audioEncoding: "0",
    });
    db.updateOutput(o.id, {
      name: "X",
      videoEncoding: "copy",
      url: "rtmp://only",
      audioEncoding: "copy",
      watchUrl: "",
    });
    const got = db.listOutputs().find((out) => out.id === o.id);
    assert.equal(got?.url, "rtmp://only");
    assert.equal(got?.audioEncoding, "copy");
  });

  test("an output has no watch link until one is saved, and updateOutput changes it", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const plain = db.createOutput({
      pipelineId: p.id,
      name: "A",
      url: "rtmp://a",
    });
    assert.equal(plain.watchUrl, "");
    const [bulk] = db.createOutputs([
      {
        pipelineId: p.id,
        name: "B",
        url: "rtmp://b",
        watchUrl: "https://youtu.be/b",
      },
    ]);
    assert.equal(bulk.watchUrl, "https://youtu.be/b");

    db.updateOutput(plain.id, {
      name: "A",
      videoEncoding: "copy",
      url: "rtmp://a",
      audioEncoding: "copy",
      watchUrl: "https://youtu.be/a",
    });
    assert.equal(db.getOutput(plain.id)?.watchUrl, "https://youtu.be/a");
    assert.equal(
      db.listOutputs().find((o) => o.id === bulk.id)?.watchUrl,
      "https://youtu.be/b",
    );
  });

  test("deleteOutput removes the output", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });
    assert.ok(db.deleteOutput(o.id));
    assert.equal(
      db.listOutputs().find((out) => out.id === o.id),
      undefined,
    );
  });

  test("addJobHistory keeps the ten most recent errors", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });

    const names = "abcdefghijkl".split("");
    for (const n of names)
      db.addJobHistory(outputJobId(o.id), `error ${n}`, "crash");

    const history = db.getJobHistory(outputJobId(o.id));
    assert.deepEqual(
      history.map((e) => e.message),
      names.slice(2).map((n) => `error ${n}`),
    );

    const got = db.getOutput(o.id);
    assert.match(got?.lastError ?? "", /error l$/);
  });

  test("the same crash again is one record with a count and the latest time", (t) => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    const crash = (pid: number, uptime: number) =>
      `watchdog: ffmpeg received no input data; restarting process\npid=${pid}\nuptime=${uptime}s\nRestarting output: No input data (port 1935)`;

    db.addJobHistory(outputJobId(o.id), crash(100, 45), "crash");
    now += 50_000;
    db.addJobHistory(outputJobId(o.id), crash(101, 47), "crash");
    now += 50_000;
    db.addJobHistory(outputJobId(o.id), crash(102, 46), "crash");
    db.addJobHistory(outputJobId(o.id), "a timestamp warning", "warning");
    now += 50_000;
    db.addJobHistory(outputJobId(o.id), crash(103, 45), "crash");

    const history = db.getJobHistory(outputJobId(o.id));
    assert.equal(history.filter((e) => e.kind === "crash").length, 1);
    const [first] = history;
    assert.equal(
      first.message,
      crash(100, 45),
      "the first crash keeps its detail",
    );
    assert.deepEqual(
      [first.ts, first.lastTs, first.count],
      [1_000_000, 1_150_000, 4],
    );
    // The card's "since" is the latest crash.
    assert.match(db.getOutput(o.id)?.lastError ?? "", /^1150000\n/);
  });

  test("a different crash, or one after a stop or a start, is a new record", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });

    db.addJobHistory(outputJobId(o.id), "Connection refused", "crash");
    db.addJobHistory(outputJobId(o.id), "Connection timed out", "crash");
    db.addJobHistory(outputJobId(o.id), "Connection timed out", "crash");
    db.addJobHistory(outputJobId(o.id), "", "stopped");
    db.addJobHistory(outputJobId(o.id), "Connection timed out", "crash");
    db.addJobHistory(outputJobId(o.id), "Started manually", "started");
    db.addJobHistory(outputJobId(o.id), "Connection timed out", "crash");

    assert.deepEqual(
      db
        .getJobHistory(outputJobId(o.id))
        .map((e) => [e.kind, e.message, e.count]),
      [
        ["crash", "Connection refused", undefined],
        ["crash", "Connection timed out", 2],
        ["stopped", "", undefined],
        ["crash", "Connection timed out", undefined],
        ["started", "Started manually", undefined],
        ["crash", "Connection timed out", undefined],
      ],
    );
  });

  test("a recovered crash stays in the history but is no longer the current error", (t) => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });
    let now = 5_000;
    t.mock.method(Date, "now", () => now);

    assert.equal(
      db.markJobRecovered(outputJobId(o.id)),
      null,
      "nothing to recover from",
    );
    db.addJobHistory(outputJobId(o.id), "Connection refused", "crash");
    db.addJobHistory(outputJobId(o.id), "Connection refused", "crash");
    db.addJobHistory(outputJobId(o.id), "a warning", "warning");
    now = 9_000;
    assert.equal(db.markJobRecovered(outputJobId(o.id)), 2);
    assert.equal(db.markJobRecovered(outputJobId(o.id)), null, "only once");

    const got = db.getOutput(o.id);
    assert.equal(got?.lastError, null);
    assert.equal(got?.hasErrorHistory, true);
    const crash = db.getJobHistory(outputJobId(o.id))[0];
    assert.deepEqual([crash.count, crash.recoveredTs], [2, 9_000]);

    // The same failure later is a new episode, not a count on the old one.
    db.addJobHistory(outputJobId(o.id), "Connection refused", "crash");
    assert.equal(
      db.getJobHistory(outputJobId(o.id)).filter((e) => e.kind === "crash")
        .length,
      2,
    );
    assert.match(db.getOutput(o.id)?.lastError ?? "", /Connection refused$/);

    // Only a crash can be recovered from.
    db.addJobHistory(outputJobId(o.id), "Started manually", "started");
    assert.equal(db.markJobRecovered(outputJobId(o.id)), null);
  });

  test("warning entries never supersede a crash and never push crashes out", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });

    db.addJobHistory(outputJobId(o.id), "ffmpeg crashed", "crash");
    db.addJobHistory(
      outputJobId(o.id),
      "timestamp warnings stopped",
      "warning",
    );
    // A warning after the crash does not clear it as the current error.
    assert.match(db.getOutput(o.id)?.lastError ?? "", /ffmpeg crashed$/);

    for (let i = 1; i <= 20; i++)
      db.addJobHistory(outputJobId(o.id), `warning ${i}`, "warning");
    const history = db.getJobHistory(outputJobId(o.id));
    assert.equal(history.filter((e) => e.kind === "warning").length, 5);
    assert.deepEqual(
      history.filter((e) => e.kind === "warning").map((e) => e.message),
      ["warning 16", "warning 17", "warning 18", "warning 19", "warning 20"],
    );
    assert.ok(
      history.some((e) => e.message === "ffmpeg crashed"),
      "crash is retained",
    );

    // A stop still supersedes the crash even with warnings after it.
    db.addJobHistory(outputJobId(o.id), "", "stopped");
    assert.equal(db.getOutput(o.id)?.lastError, null);
  });

  test("a stopped entry after a crash supersedes it as the current error", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });

    db.addJobHistory(outputJobId(o.id), "ffmpeg crashed", "crash");
    db.addJobHistory(
      outputJobId(o.id),
      "leftover stderr from a manual stop",
      "stopped",
    );

    const history = db.getJobHistory(outputJobId(o.id));
    assert.deepEqual(
      history.map((e) => ({ message: e.message, kind: e.kind })),
      [
        { message: "ffmpeg crashed", kind: "crash" },
        { message: "leftover stderr from a manual stop", kind: "stopped" },
      ],
    );

    // A deliberate stop always writes a 'stopped' marker (even with an
    // empty message), so it becomes the newest history entry and clears
    // the "current error" — the crash is still visible in history, just
    // no longer surfaced as current.
    const got = db.getOutput(o.id);
    assert.equal(got?.lastError, null);
    assert.equal(got?.hasErrorHistory, true);
  });

  test("a manual start supersedes an earlier crash as the current error", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });

    db.addJobHistory(outputJobId(o.id), "ffmpeg crashed", "crash");
    db.addJobHistory(outputJobId(o.id), "Started manually", "started");

    assert.deepEqual(
      db.getJobHistory(outputJobId(o.id)).map((e) => [e.kind, e.message]),
      [
        ["crash", "ffmpeg crashed"],
        ["started", "Started manually"],
      ],
    );
    assert.equal(db.getOutput(o.id)?.lastError, null);

    // A crash after the start is current again.
    db.addJobHistory(outputJobId(o.id), "ffmpeg crashed again", "crash");
    assert.match(db.getOutput(o.id)?.lastError ?? "", /ffmpeg crashed again$/);
  });

  test("a stop after repeated failed attempts stays the current error until the output starts again", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });

    db.addJobHistory(outputJobId(o.id), "Connection refused", "crash");
    db.setOutputDesiredState(o.id, "stopped");
    db.addJobHistory(
      outputJobId(o.id),
      "Stopped after 5 failed attempts",
      "stopped",
      5,
    );

    const stopped = db.getOutput(o.id);
    assert.match(stopped?.lastError ?? "", /Stopped after 5 failed attempts$/);
    assert.match(
      db.listOutputs().find((out) => out.id === o.id)?.lastError ?? "",
      /Stopped after 5 failed attempts$/,
    );
    assert.equal(db.getJobHistory(outputJobId(o.id)).at(-1)?.failedAttempts, 5);

    // Starting it again hides the stop without writing anything.
    db.setOutputDesiredState(o.id, "running");
    assert.equal(db.getOutput(o.id)?.lastError, null);
    assert.equal(db.getOutput(o.id)?.hasErrorHistory, true);

    // A later plain stop supersedes it.
    db.setOutputDesiredState(o.id, "stopped");
    db.addJobHistory(outputJobId(o.id), "", "stopped");
    assert.equal(db.getOutput(o.id)?.lastError, null);
  });

  test("stopped-only diagnostics surface as history without a current error", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });

    db.addJobHistory(
      outputJobId(o.id),
      "leftover stderr from a manual stop",
      "stopped",
    );

    const got = db.getOutput(o.id);
    assert.equal(got?.lastError, null);
    assert.equal(got?.hasErrorHistory, true);

    const listed = db.listOutputs().find((out) => out.id === o.id);
    assert.equal(listed?.lastError, null);
    assert.equal(listed?.hasErrorHistory, true);
  });

  test("deleting a pipeline cascades to its outputs", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "X", url: "rtmp://x" });
    db.deletePipeline(p.id);
    assert.equal(
      db.listOutputs().find((out) => out.id === o.id),
      undefined,
    );
  });

  test("deleting a pipeline deletes its Switcher's History and no other", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const other = db.createPipeline();
    db.addJobHistory(switcherJobId(p.id), "Switched", "stopped");
    db.addJobHistory(switcherJobId(other.id), "Switched", "stopped");
    db.deletePipeline(p.id);
    assert.deepEqual(db.getJobHistory(switcherJobId(p.id)), []);
    assert.equal(db.getJobHistory(switcherJobId(other.id)).length, 1);
  });

  test("createOutput rejects a pipelineId that does not exist (FK constraint)", () => {
    const db = makeDb();
    assert.throws(
      () => db.createOutput({ pipelineId: 9999, name: "X", url: "rtmp://x" }),
      /FOREIGN KEY/,
    );
  });

  test("getOutput returns null for an unknown id", () => {
    assert.equal(makeDb().getOutput(9999), null);
  });

  test("deleteOutput returns false for an unknown id (no rev bump)", () => {
    const db = makeDb();
    const rev = db.getConfigRev();
    assert.equal(db.deleteOutput(9999), false);
    assert.equal(db.getConfigRev(), rev);
  });

  test("updateOutput returns null for an unknown id", () => {
    const db = makeDb();
    assert.equal(
      db.updateOutput(9999, {
        name: "X",
        videoEncoding: "copy",
        url: "rtmp://x",
        audioEncoding: "copy",
        watchUrl: "",
      }),
      null,
    );
  });

  test("setOutputDesiredState returns null for an unknown id", () => {
    assert.equal(makeDb().setOutputDesiredState(9999, "running"), null);
  });

  test("deleteOutputsForPipeline removes every output for that pipeline only", () => {
    const db = makeDb();
    const p1 = db.createPipeline();
    const p2 = db.createPipeline();
    db.createOutput({ pipelineId: p1.id, name: "A", url: "rtmp://a" });
    db.createOutput({ pipelineId: p1.id, name: "B", url: "rtmp://b" });
    db.createOutput({ pipelineId: p2.id, name: "C", url: "rtmp://c" });
    db.deleteOutputsForPipeline(p1.id);
    assert.equal(db.listOutputsForPipeline(p1.id).length, 0);
    assert.equal(db.listOutputsForPipeline(p2.id).length, 1);
  });

  test("deleteOutputsForPipeline on a pipeline with no outputs does not bump the config rev", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const rev = db.getConfigRev();
    db.deleteOutputsForPipeline(p.id);
    assert.equal(db.getConfigRev(), rev);
  });

  test("setDesiredStateForPipeline flips every output in that pipeline at once", () => {
    const db = makeDb();
    const p1 = db.createPipeline();
    const p2 = db.createPipeline();
    const a = db.createOutput({
      pipelineId: p1.id,
      name: "A",
      url: "rtmp://a",
    });
    const b = db.createOutput({
      pipelineId: p1.id,
      name: "B",
      url: "rtmp://b",
    });
    const c = db.createOutput({
      pipelineId: p2.id,
      name: "C",
      url: "rtmp://c",
    });
    db.setDesiredStateForPipeline(p1.id, "running");
    assert.equal(must(db.getOutput(a.id)).desiredState, "running");
    assert.equal(must(db.getOutput(b.id)).desiredState, "running");
    assert.equal(must(db.getOutput(c.id)).desiredState, "stopped");
  });

  test("a deleted output's id is never given to a new output", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o1 = db.createOutput({
      pipelineId: p.id,
      name: "A",
      url: "rtmp://a",
    });
    db.deleteOutput(o1.id);
    const o2 = db.createOutput({
      pipelineId: p.id,
      name: "B",
      url: "rtmp://b",
    });
    assert.notEqual(o2.id, o1.id);
    assert.ok(o2.id > o1.id);
  });

  test("outputs of different pipelines have distinct ids", () => {
    const db = makeDb();
    const p1 = db.createPipeline();
    const p2 = db.createPipeline();
    const a = db.createOutput({
      pipelineId: p1.id,
      name: "A",
      url: "rtmp://a",
    });
    const b = db.createOutput({
      pipelineId: p2.id,
      name: "B",
      url: "rtmp://b",
    });
    assert.notEqual(a.id, b.id);
    assert.equal(typeof a.id, "number");
  });

  test("deleting a pipeline deletes its outputs' History and leaves other pipelines'", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const other = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "A", url: "rtmp://a" });
    const oo = db.createOutput({
      pipelineId: other.id,
      name: "B",
      url: "rtmp://b",
    });
    db.addJobHistory(outputJobId(o.id), "Started", "started");
    db.addJobHistory(outputJobId(oo.id), "Started", "started");
    db.deletePipeline(p.id);
    assert.deepEqual(db.getJobHistory(outputJobId(o.id)), []);
    assert.equal(db.getJobHistory(outputJobId(oo.id)).length, 1);
  });

  test("clearing a pipeline's outputs deletes their History only", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const other = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "A", url: "rtmp://a" });
    const oo = db.createOutput({
      pipelineId: other.id,
      name: "B",
      url: "rtmp://b",
    });
    db.addJobHistory(outputJobId(o.id), "Started", "started");
    db.addJobHistory(outputJobId(oo.id), "Started", "started");
    db.deleteOutputsForPipeline(p.id);
    assert.deepEqual(db.getJobHistory(outputJobId(o.id)), []);
    assert.equal(db.getJobHistory(outputJobId(oo.id)).length, 1);
  });

  test("the default pipeline name is Pipeline <id>", () => {
    const db = makeDb();
    const p = db.createPipeline();
    assert.equal(p.name, `Pipeline ${p.id}`);
  });
});

// ── Pipeline logs ─────────────────────────────────────

describe("Pipeline logs", () => {
  test("prunes older entries once the per-pipeline cap (100) is exceeded", () => {
    const db = makeDb();
    const p = db.createPipeline();
    for (let i = 0; i < 150; i++)
      db.appendPipelineLog(p.id, "online", `msg ${i}`);
    const logs = db.getPipelineLogs(p.id, 1000);
    assert.equal(logs.length, 100);
    // Newest first; oldest surviving is msg 50 (0..49 pruned), newest is msg 149.
    assert.equal(logs[0].message, "msg 149");
    assert.equal(logs[logs.length - 1].message, "msg 50");
  });

  test("a line can be updated in place by the id its append returned", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const other = db.createPipeline();
    const id = db.appendPipelineLog(p.id, "relay_error", "boom");
    db.appendPipelineLog(p.id, "online", "later line");
    assert.equal(
      db.updatePipelineLog(p.id, id, "boom (seen 3 times over 1 min)"),
      true,
    );
    assert.deepEqual(
      db.getPipelineLogs(p.id).map((l) => l.message),
      ["later line", "boom (seen 3 times over 1 min)"],
    );
    // Another pipeline's row, or one the cap has pruned, is not touched and says so.
    assert.equal(db.updatePipelineLog(other.id, id, "x"), false);
    for (let i = 0; i < 100; i++)
      db.appendPipelineLog(p.id, "online", `msg ${i}`);
    assert.equal(db.updatePipelineLog(p.id, id, "x"), false);
  });

  test("pruning is scoped per pipeline, not global", () => {
    const db = makeDb();
    const p1 = db.createPipeline();
    const p2 = db.createPipeline();
    for (let i = 0; i < 60; i++)
      db.appendPipelineLog(p1.id, "online", `p1-${i}`);
    for (let i = 0; i < 60; i++)
      db.appendPipelineLog(p2.id, "online", `p2-${i}`);
    assert.equal(db.getPipelineLogs(p1.id, 1000).length, 60);
    assert.equal(db.getPipelineLogs(p2.id, 1000).length, 60);
  });

  test("getPipelineLogs respects a caller-supplied limit smaller than the cap", () => {
    const db = makeDb();
    const p = db.createPipeline();
    for (let i = 0; i < 10; i++)
      db.appendPipelineLog(p.id, "online", `msg ${i}`);
    const logs = db.getPipelineLogs(p.id, 3);
    assert.equal(logs.length, 3);
    assert.deepEqual(
      logs.map((l) => l.message),
      ["msg 9", "msg 8", "msg 7"],
    );
  });

  test("getPipelineLogs defaults to the 100-entry retention limit", () => {
    const db = makeDb();
    const p = db.createPipeline();
    for (let i = 0; i < 120; i++)
      db.appendPipelineLog(p.id, "online", `msg ${i}`);
    assert.equal(db.getPipelineLogs(p.id).length, 100);
  });

  test("getPipelineLogs for a pipeline with no logs returns an empty array", () => {
    const db = makeDb();
    const p = db.createPipeline();
    assert.deepEqual(db.getPipelineLogs(p.id), []);
  });
});

// ── Sessions ──────────────────────────────────────────

describe("Sessions", () => {
  test("createSession then listSessions round-trips the token", () => {
    const db = makeDb();
    db.createSession("tok-a");
    db.createSession("tok-b");
    assert.deepEqual(db.listSessions().sort(), ["tok-a", "tok-b"]);
  });

  test("creating a session with the same token twice does not duplicate it", () => {
    const db = makeDb();
    db.createSession("tok-a");
    db.createSession("tok-a");
    assert.deepEqual(db.listSessions(), ["tok-a"]);
  });

  test("deleteSession removes only the matching token", () => {
    const db = makeDb();
    db.createSession("tok-a");
    db.createSession("tok-b");
    db.deleteSession("tok-a");
    assert.deepEqual(db.listSessions(), ["tok-b"]);
  });

  test("deleteSession on an unknown token is a no-op", () => {
    const db = makeDb();
    db.createSession("tok-a");
    db.deleteSession("does-not-exist");
    assert.deepEqual(db.listSessions(), ["tok-a"]);
  });

  test("pruneExpiredSessions removes only sessions older than maxAgeMs", async () => {
    const db = makeDb();
    db.createSession("old");
    await new Promise((r) => setTimeout(r, 20));
    db.createSession("new");
    db.pruneExpiredSessions(10);
    assert.deepEqual(db.listSessions(), ["new"]);
  });

  test("pruneExpiredSessions with a huge maxAgeMs keeps everything", () => {
    const db = makeDb();
    db.createSession("tok-a");
    db.pruneExpiredSessions(1000 * 60 * 60 * 24 * 365);
    assert.deepEqual(db.listSessions(), ["tok-a"]);
  });

  test("pruneExpiredSessions with maxAgeMs <= 0 prunes anything created before the call", async () => {
    const db = makeDb();
    db.createSession("tok-a");
    db.createSession("tok-b");
    // created_at is millisecond-resolution and the cutoff comparison is
    // strict '<', so a 0ms maxAge only prunes sessions whose creation
    // timestamp is strictly in the past relative to the prune call.
    await new Promise((r) => setTimeout(r, 5));
    db.pruneExpiredSessions(0);
    assert.deepEqual(db.listSessions(), []);
  });
});

// ── Pipeline groups ────────────────────────────────────

describe("Pipeline groups", () => {
  test("listPipelineGroups is empty by default", () => {
    assert.deepEqual(makeDb().listPipelineGroups(), []);
  });

  test("replacePipelineGroups creates new groups in array order", () => {
    const db = makeDb();
    const saved = db.replacePipelineGroups([
      { name: "Main" },
      { name: "Backup" },
    ]);
    assert.deepEqual(
      saved.map((g) => g.name),
      ["Main", "Backup"],
    );
    assert.deepEqual(
      saved.map((g) => g.position),
      [0, 1],
    );
    assert.ok(saved[0].id > 0);
    assert.notEqual(saved[0].id, saved[1].id);
  });

  test("replacePipelineGroups keeps the same id for a group that survives the save", () => {
    const db = makeDb();
    const [first] = db.replacePipelineGroups([{ name: "Main" }]);
    const [renamed] = db.replacePipelineGroups([
      { id: first.id, name: "Renamed" },
    ]);
    assert.equal(renamed.id, first.id);
    assert.equal(renamed.name, "Renamed");
  });

  test("replacePipelineGroups reorders by array position", () => {
    const db = makeDb();
    const [a, b] = db.replacePipelineGroups([{ name: "A" }, { name: "B" }]);
    const reordered = db.replacePipelineGroups([
      { id: b.id, name: "B" },
      { id: a.id, name: "A" },
    ]);
    assert.deepEqual(
      reordered.map((g) => g.id),
      [b.id, a.id],
    );
    assert.deepEqual(
      reordered.map((g) => g.position),
      [0, 1],
    );
  });

  test("replacePipelineGroups deletes a group left out of the array", () => {
    const db = makeDb();
    const [a, b] = db.replacePipelineGroups([{ name: "A" }, { name: "B" }]);
    const remaining = db.replacePipelineGroups([{ id: a.id, name: "A" }]);
    assert.deepEqual(
      remaining.map((g) => g.id),
      [a.id],
    );
    assert.equal(
      db.listPipelineGroups().some((g) => g.id === b.id),
      false,
    );
  });

  test("deleting a group unassigns its member pipelines (ON DELETE SET NULL)", () => {
    const db = makeDb();
    const [group] = db.replacePipelineGroups([{ name: "Main" }]);
    const p = db.createPipeline();
    db.updatePipeline(p.id, p.name, group.id);
    assert.equal(must(db.getPipeline(p.id)).groupId, group.id);

    db.replacePipelineGroups([]);
    assert.equal(must(db.getPipeline(p.id)).groupId, null);
  });

  test("replacePipelineGroups bumps the config revision", () => {
    const db = makeDb();
    const rev = db.getConfigRev();
    db.replacePipelineGroups([{ name: "Main" }]);
    assert.ok(db.getConfigRev() > rev);
  });
});

// ── Settings ──────────────────────────────────────────

describe("Settings", () => {
  test("getSetting returns null for unknown key", () => {
    assert.equal(makeDb().getSetting("nonexistent"), null);
  });

  test("setSetting and getSetting round-trip", () => {
    const db = makeDb();
    db.setSetting("serverName", "My Server");
    assert.equal(db.getSetting("serverName"), "My Server");
  });

  test("setSetting overwrites existing value", () => {
    const db = makeDb();
    db.setSetting("key", "first");
    db.setSetting("key", "second");
    assert.equal(db.getSetting("key"), "second");
  });
});

// ── Config revision ───────────────────────────────────

describe("Config revision", () => {
  test("starts positive and is monotonic across config writes", () => {
    const db = makeDb();
    const rev0 = db.getConfigRev();
    assert.ok(rev0 > 0);

    const p = db.createPipeline();
    const rev1 = db.getConfigRev();
    assert.ok(rev1 > rev0);

    const o = db.createOutput({ pipelineId: p.id, name: "A", url: "rtmp://a" });
    const rev2 = db.getConfigRev();
    assert.ok(rev2 > rev1);

    db.setOutputDesiredState(o.id, "running");
    assert.ok(db.getConfigRev() > rev2);
  });

  test("does not bump on lastError or pipeline-log writes", () => {
    const db = makeDb();
    const p = db.createPipeline();
    const o = db.createOutput({ pipelineId: p.id, name: "A", url: "rtmp://a" });
    const rev = db.getConfigRev();

    db.addJobHistory(outputJobId(o.id), "boom", "crash");
    db.appendPipelineLog(p.id, "online", "connected");

    assert.equal(db.getConfigRev(), rev);
  });
});

describe("schema version stamp", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const Database = require("better-sqlite3") as typeof import("better-sqlite3");
  const { SCHEMA_VERSION, DatabaseSchemaError, checkSchemaVersion } =
    require("../src/db/schema.ts") as typeof import("../src/db/schema.ts");

  function withDbFile(fn: (file: string) => void) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-db-version-"));
    try {
      fn(path.join(dir, "test.db"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  function userVersion(file: string) {
    const raw = new Database(file);
    try {
      return raw.pragma("user_version", { simple: true });
    } finally {
      raw.close();
    }
  }

  test("a new database is stamped with the current version", () => {
    withDbFile((file) => {
      createDb(file);
      assert.equal(userVersion(file), SCHEMA_VERSION);
    });
  });

  test("a database with tables but no stamp is refused and left untouched", () => {
    withDbFile((file) => {
      const db = createDb(file);
      db.createPipeline();
      const raw = new Database(file);
      raw.pragma("user_version = 0");
      raw.close();

      assert.throws(
        () => createDb(file),
        (err) =>
          err instanceof DatabaseSchemaError &&
          /no schema version stamp/.test(err.message) &&
          /no migrations/i.test(err.message),
      );
      assert.equal(userVersion(file), 0);
    });
  });

  test("an empty database file is stamped, so a first start is not mistaken for an old database", () => {
    withDbFile((file) => {
      new Database(file).close();
      createDb(file);
      assert.equal(userVersion(file), SCHEMA_VERSION);
    });
  });

  test("a database of this version is opened without a write, so a full disk does not stop a start", () => {
    withDbFile((file) => {
      // The file change counter of the SQLite header.
      const writes = () => fs.readFileSync(file).readUInt32BE(24);
      createDb(file);
      const before = writes();
      createDb(file);
      assert.equal(writes(), before);
    });
  });

  test("checkSchemaVersion reads a database without changing it, even opened read-only", () => {
    withDbFile((file) => {
      createDb(file);
      const ok = new Database(file, { readonly: true });
      assert.doesNotThrow(() => checkSchemaVersion(ok));
      ok.close();

      const raw = new Database(file);
      raw.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
      raw.close();
      const old = new Database(file, { readonly: true });
      assert.throws(() => checkSchemaVersion(old), DatabaseSchemaError);
      old.close();
      assert.equal(userVersion(file), SCHEMA_VERSION + 1);
    });
  });

  test("a database of another schema version is refused and left untouched", () => {
    withDbFile((file) => {
      createDb(file);
      const raw = new Database(file);
      raw.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
      raw.close();

      assert.throws(
        () => createDb(file),
        (err) =>
          err instanceof DatabaseSchemaError &&
          new RegExp(`version ${SCHEMA_VERSION + 1}`).test(err.message) &&
          /no migrations/i.test(err.message),
      );
      assert.equal(userVersion(file), SCHEMA_VERSION + 1);
    });
  });
});

// ── History storage ─────────────────────────────

describe("History storage", () => {
  test("survives a restart, and goes with its output and its pipeline", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-db-"));
    const file = path.join(dir, "test.db");
    try {
      const db = createDb(file);
      const p1 = db.createPipeline();
      const kept = db.createOutput({
        pipelineId: p1.id,
        name: "Kept",
        url: "rtmp://a",
      });
      const deleted = db.createOutput({
        pipelineId: p1.id,
        name: "Deleted",
        url: "rtmp://b",
      });
      db.addJobHistory(outputJobId(kept.id), "Connection refused", "crash");
      db.addJobHistory(outputJobId(deleted.id), "boom", "crash");

      const reopened = createDb(file);
      assert.deepEqual(
        reopened
          .getJobHistory(outputJobId(kept.id))
          .map((e) => [e.kind, e.message]),
        [["crash", "Connection refused"]],
      );
      assert.match(
        must(reopened.getOutput(kept.id)).lastError ?? "",
        /Connection refused/,
      );

      // A new output never gets the deleted one's id, so it starts clean.
      reopened.deleteOutput(deleted.id);
      const again = reopened.createOutput({
        pipelineId: p1.id,
        name: "New",
        url: "rtmp://c",
      });
      assert.ok(again.id > deleted.id);
      assert.equal(again.hasErrorHistory, false);

      // Neither does a new pipeline or its outputs.
      reopened.deletePipeline(p1.id);
      const p2 = reopened.createPipeline();
      assert.ok(p2.id > p1.id);
      const reused = reopened.createOutput({
        pipelineId: p2.id,
        name: "Reused",
        url: "rtmp://d",
      });
      assert.ok(reused.id > again.id);
      assert.deepEqual(reopened.getJobHistory(outputJobId(reused.id)), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
