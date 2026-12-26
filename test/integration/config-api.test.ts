import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import express from "express";
import { freshImport } from "../helpers/freshImport.ts";
import { dispatch } from "../helpers/http.ts";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-config-"));
const originalCwd = process.cwd();

before(() => {
  fs.writeFileSync(
    path.join(tempDir, "bunryu.json"),
    JSON.stringify(
      {
        port: 8080,
        database_path: "./db.sqlite",
        srs_config_path: "./srs.conf",
        ffmpeg_path: "ffmpeg",
        ffprobe_path: "ffprobe",
      },
      null,
      4,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(tempDir, "srs.conf"),
    ["listen 1935;", "http_api {", "    listen 1985;", "}"].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(tempDir, "goryu.json"),
    JSON.stringify(
      {
        input_host: "0.0.0.0",
        input_port: 10081,
        reader_port: 10008,
        status_port: 8081,
        passphrase: "relay-secret-pass",
      },
      null,
      4,
    ),
    "utf8",
  );
});

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

// appConfig/srsConfig/relayConfig each cache their parsed result at module
// scope, so every test needs a fully fresh require to see its own fixture.
async function loadHarness() {
  process.chdir(tempDir);
  const { registerConfigApi } = await freshImport<
    typeof import("../../src/api/config.ts")
  >("../../src/api/config.ts", import.meta.url);
  const { createDb } = await freshImport<
    typeof import("../../src/db/index.ts")
  >("../../src/db/index.ts", import.meta.url);
  const app = express();
  const db = createDb(":memory:");
  registerConfigApi(app, db);
  return { app, db, get: () => dispatch(app, "GET", "/api/config") };
}

describe("Config API integration", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  test("returns defaults with no pipelines and no custom settings", async () => {
    const { get } = await loadHarness();
    const res = await get();

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.pipelines, []);
    assert.deepEqual(res.body.outputs, []);
    assert.deepEqual(res.body.groups, []);
    assert.equal(res.body.serverName, "Bunryu");
    assert.equal(res.body.publicHost, "");
    assert.equal(res.body.backupInputOption, true);
    assert.deepEqual(res.body.layoutOrder, []);
    assert.ok(
      Array.isArray(res.body.encodings) && res.body.encodings.includes("copy"),
    );
  });

  test("each output names the shared encode it uses, and null when it reads the input directly", async () => {
    const { db, get } = await loadHarness();
    const { id: pipelineId } = db.createPipeline();
    const add = (name: string, audioEncoding: string) =>
      db.createOutput({
        pipelineId,
        name,
        url: `rtmp://example.com/live/${name}`,
        audioEncoding,
      });
    add("a", "1");
    add("b", "1");
    add("c", "0");
    const { outputs } = (await get()).body as {
      outputs: { name: string; sharedEncodeId: string | null }[];
    };
    assert.deepEqual(
      Object.fromEntries(outputs.map((o) => [o.name, o.sharedEncodeId])),
      { a: `${pipelineId}:copy_a1`, b: `${pipelineId}:copy_a1`, c: null },
    );
  });

  test("shows the Key Vault link without its secret, and null while it is off", async () => {
    const { db, get } = await loadHarness();
    assert.equal((await get()).body.keyVault, null);

    db.setSetting(
      "keyVault",
      JSON.stringify({
        url: "https://kv.example.invalid/ingest",
        token: "fake-ingest-token-0123456789",
        hashSecret: "fake-hash-secret-0123456789",
      }),
    );
    const res = await get();
    assert.deepEqual(res.body.keyVault, {
      url: "https://kv.example.invalid/ingest",
      secretSet: true,
    });
    const wire = JSON.stringify(res.body);
    assert.ok(!wire.includes("fake-ingest-token"));
    assert.ok(!wire.includes("fake-hash-secret"));

    // A value that cannot be used (edited by hand) is shown as off, not as an error.
    db.setSetting("keyVault", "{not json");
    const broken = await get();
    assert.equal(broken.status, 200);
    assert.equal(broken.body.keyVault, null);
  });

  test("pipeline publish URLs use the public host, local variants always use localhost", async () => {
    const { db, get } = await loadHarness();
    db.setSetting("publicHost", "stream.example.com");
    const p = db.createPipeline();

    const res = await get();
    const pipeline = res.body.pipelines.find(
      (x: { id: unknown }) => x.id === p.id,
    );

    assert.match(pipeline.rtmpPublishUrl, /stream\.example\.com/);
    assert.match(pipeline.srtPublishUrl, /stream\.example\.com/);
    assert.match(pipeline.rtmpPublishUrlLocal, /localhost/);
    assert.match(pipeline.srtPublishUrlLocal, /localhost/);
    assert.doesNotMatch(pipeline.rtmpPublishUrlLocal, /stream\.example\.com/);
  });

  test("each pipeline carries its backup settings and the publish URLs of its main and backup inputs", async () => {
    const { db, get } = await loadHarness();
    db.setSetting("publicHost", "stream.example.com");
    const p = db.createPipeline({
      inputs: {
        backup: true,
        autoSwitch: true,
        mainType: "srt",
        backupType: "rtmp",
      },
    });

    const [pipeline] = (await get()).body.pipelines;

    assert.equal(pipeline.backup, true);
    assert.equal(pipeline.autoSwitch, true);
    assert.equal(pipeline.mainType, "srt");
    assert.equal(pipeline.backupType, "rtmp");
    assert.equal(pipeline.onAir, "main");
    for (const [input, prefix] of [
      ["main", ""],
      ["backup", "back_"],
    ]) {
      const urls = pipeline.inputs[input];
      assert.match(
        urls.rtmpPublishUrl,
        new RegExp(
          `^rtmp://stream\\.example\\.com:\\d+/live/${prefix}${p.streamKey}$`,
        ),
      );
      const srt = `streamid=${prefix}${p.streamKey}&passphrase=relay-secret-pass&pbkeylen=16`;
      assert.equal(urls.srtPublishUrl, `srt://stream.example.com:10081?${srt}`);
      assert.equal(urls.srtPublishUrlLocal, `srt://localhost:10081?${srt}`);
      assert.equal(
        urls.rtmpPublishUrlLocal,
        `rtmp://localhost:${new URL(urls.rtmpPublishUrl).port}/live/${prefix}${p.streamKey}`,
      );
    }
    assert.ok(
      pipeline.rtmpPublishUrl.endsWith(`/live/${p.streamKey}`),
      "the plain key's URL is unchanged",
    );
  });

  test("publish URLs fall back to localhost while the public host is unset", async () => {
    const { db, get } = await loadHarness();
    db.createPipeline();

    const res = await get();
    assert.equal(res.body.publicHost, "");
    assert.match(res.body.pipelines[0].rtmpPublishUrl, /^rtmp:\/\/localhost:/);
    assert.match(res.body.pipelines[0].srtPublishUrl, /^srt:\/\/localhost:/);
  });

  test("srtPassphrasePending turns true once goryu.json holds another passphrase than the one read at startup", async () => {
    const { get } = await loadHarness();
    const first = await get();
    assert.equal(first.body.srtPassphrasePending, false);

    const relayConf = path.join(tempDir, "goryu.json");
    const original = fs.readFileSync(relayConf, "utf8");
    fs.writeFileSync(
      relayConf,
      original.replace("relay-secret-pass", "reset-pass-1234"),
    );
    try {
      const res = await get();
      assert.equal(res.body.srtPassphrasePending, true);
      // Still the value Goryu runs with until it restarts.
      assert.equal(res.body.srtPassphrase, "relay-secret-pass");
    } finally {
      fs.writeFileSync(relayConf, original);
    }
  });

  test("configRev increments as the db is mutated", async () => {
    const { db, get } = await loadHarness();
    const before = await get();
    db.createPipeline();
    const after = await get();
    assert.ok(after.body.configRev > before.body.configRev);
  });

  test("the backup input option is off once turned off in Settings", async () => {
    const { db, get } = await loadHarness();
    db.setSetting("backupInputOption", "false");

    const res = await get();
    assert.equal(res.body.backupInputOption, false);
  });

  test("valid layoutOrder JSON round-trips through the config response", async () => {
    const { db, get } = await loadHarness();
    const order = [{ id: 1, outs: [1, 2] }];
    db.setSetting("layoutOrder", JSON.stringify(order));

    const res = await get();
    assert.deepEqual(res.body.layoutOrder, order);
  });

  test("corrupt (non-JSON) layoutOrder falls back to an empty array instead of crashing", async () => {
    const { db, get } = await loadHarness();
    db.setSetting("layoutOrder", "not json{{{");

    const res = await get();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.layoutOrder, []);
  });

  test("layoutOrder that is valid JSON but not an array falls back to an empty array", async () => {
    const { db, get } = await loadHarness();
    db.setSetting("layoutOrder", JSON.stringify({ id: 1, outs: [] }));

    const res = await get();
    assert.deepEqual(res.body.layoutOrder, []);
  });

  test("layoutOrder entries with the wrong shape fall back to an empty array", async () => {
    const { db, get } = await loadHarness();
    for (const bad of [
      [{ id: "1", outs: [] }], // id not an integer
      [{ id: 1, outs: "nope" }], // outs not an array
      [{ id: 1, outs: ["1-1"] }], // outs entries not integers
      [{ id: 1 }], // missing outs
      ["not-an-object"],
    ]) {
      db.setSetting("layoutOrder", JSON.stringify(bad));
      const res = await get();
      assert.deepEqual(
        res.body.layoutOrder,
        [],
        `expected [] for ${JSON.stringify(bad)}`,
      );
    }
  });

  test('an empty-string layoutOrder setting is treated as "none set"', async () => {
    const { db, get } = await loadHarness();
    db.setSetting("layoutOrder", "");
    const res = await get();
    assert.deepEqual(res.body.layoutOrder, []);
  });

  test("pipeline groups are present in the response, ordered by position", async () => {
    const { db, get } = await loadHarness();
    const [backup, main] = db.replacePipelineGroups([
      { name: "Backup" },
      { name: "Main" },
    ]);
    // Reorder so 'Main' comes first — position follows array order.
    db.replacePipelineGroups([
      { id: main.id, name: main.name },
      { id: backup.id, name: backup.name },
    ]);

    const res = await get();
    assert.deepEqual(
      res.body.groups.map((g: { name: string }) => g.name),
      ["Main", "Backup"],
    );
  });

  test("multiple pipelines and outputs are all present in the response", async () => {
    const { db, get } = await loadHarness();
    const p1 = db.createPipeline();
    const p2 = db.createPipeline();
    db.createOutput({ pipelineId: p1.id, name: "A", url: "rtmp://a" });
    db.createOutput({ pipelineId: p2.id, name: "B", url: "rtmp://b" });

    const res = await get();
    assert.equal(res.body.pipelines.length, 2);
    assert.equal(res.body.outputs.length, 2);
  });
});
