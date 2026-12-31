import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import {
  createPipelineSource,
  type PipelineSource,
} from "../src/services/pipelineSource.ts";
import {
  type PreviewService,
  previewKeyOfDir,
} from "../src/services/preview.ts";
import type { Db, InputProtocol, PipelineInput } from "../src/types.ts";
import { freshImport } from "./helpers/freshImport.ts";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-preview-"));
const originalCwd = process.cwd();

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

class FakeFfmpeg extends EventEmitter {
  pid: number | undefined;
  stderr: PassThrough;
  killSignals: (NodeJS.Signals | number | undefined)[];
  // A hung ffmpeg: SIGTERM is recorded but the process does not exit.
  ignoreSigterm = false;

  constructor(pid: number | undefined = 4321) {
    super();
    this.pid = pid;
    this.stderr = new PassThrough();
    this.killSignals = [];
  }

  kill(signal?: NodeJS.Signals | number) {
    this.killSignals.push(signal);
    if (signal === "SIGTERM" && this.ignoreSigterm) return true;
    queueMicrotask(() => {
      this.emit("exit", null, signal);
      this.emit("close", null, signal);
    });
    return true;
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PipelineRow {
  id: number;
  name: string;
  streamKey: string;
  backup?: boolean;
  mainType?: InputProtocol;
  backupType?: InputProtocol;
}

// The preview service only reads pipelines, so the fake database has only getPipeline.
// The types are RTMP unless a test says.
const dbWith = (getPipeline: (id: number) => PipelineRow | undefined): Db =>
  ({
    getPipeline: (id: number) => {
      const row = getPipeline(id);
      return row && { mainType: "rtmp", backupType: "rtmp", ...row };
    },
  }) as unknown as Db;

function makeDb() {
  return dbWith((id) =>
    id === 1 ? { id: 1, name: "Live", streamKey: "stream-key" } : undefined,
  );
}

// `carries`: the protocol of the Switcher stream, for a pipeline with backup on.
function makePipelineSource(carries: "rtmp" | "srt" = "rtmp"): PipelineSource {
  return createPipelineSource(
    {
      isReady: () => true,
      isReadable: () => true,
      isHighRes: () => false,
    },
    () => ({ input: "main", protocol: carries, startedAtMs: 1, ready: true }),
  );
}

async function loadPreviewService(
  t: TestContext,
  spawnImpl: (command: string, args: string[]) => FakeFfmpeg,
) {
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

  t.mock.method(
    childProcess,
    "spawn",
    spawnImpl as unknown as typeof childProcess.spawn,
  );
  return (
    await freshImport<typeof import("../src/services/preview.ts")>(
      "../src/services/preview.ts",
      import.meta.url,
    )
  ).createPreviewService;
}

// Every start has a directory of its own: `<id>-<start>`.
function newestHlsDir(pipelineId: number): string {
  const starts = fs
    .readdirSync(path.join(tempDir, "hls"))
    .filter((dir) => dir.startsWith(`${pipelineId}-`))
    .map((dir) => Number(dir.split("-")[1]));
  return path.join(tempDir, "hls", `${pipelineId}-${Math.max(...starts)}`);
}

// start() resolves only once the playlist exists with a segment reference, so
// write it shortly after the (mocked) ffmpeg is spawned.
async function startWithPlaylist(
  service: PreviewService,
  pipelineId: number,
  audioTrackCount: number,
  input: PipelineInput | null = null,
) {
  const startPromise = service.start(pipelineId, audioTrackCount, input);
  await sleep(20);
  fs.writeFileSync(
    path.join(
      newestHlsDir(pipelineId),
      audioTrackCount > 1 ? "v0.m3u8" : "index.m3u8",
    ),
    "#EXTM3U\nseg0.ts\n",
    "utf8",
  );
  return startPromise;
}

describe("preview lifecycle", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(async () => {
    // Drain the async fs.rm cleanup triggered by process-exit handlers so
    // it cannot delete the HLS dir the next test just created.
    await sleep(30);
    process.chdir(originalCwd);
  });

  test("passes -rw_timeout to the preview ffmpeg input", async (t) => {
    const proc = new FakeFfmpeg();
    let spawnArgs = null as string[] | null;
    const createPreviewService = await loadPreviewService(t, (_cmd, args) => {
      spawnArgs = args;
      return proc;
    });
    const service = createPreviewService(makeDb(), makePipelineSource());

    const { hlsUrl } = await startWithPlaylist(service, 1, 1);

    assert.equal(hlsUrl, "/hls/1-1/index.m3u8");
    assert.ok(spawnArgs);
    const rwIdx = spawnArgs.indexOf("-rw_timeout");
    const inIdx = spawnArgs.indexOf("-i");
    assert.notEqual(rwIdx, -1, "ffmpeg args should include -rw_timeout");
    assert.ok(
      rwIdx < inIdx,
      "-rw_timeout must precede -i to apply to the input",
    );

    service.shutdown();
  });

  // Re-encoding video took ~80% of a core per open preview (1080p input),
  // which saturates a 2 vCPU server. Video is copied; only audio is encoded.
  test("copies video and encodes only audio", async (t) => {
    const proc = new FakeFfmpeg();
    let spawnArgs = null as string[] | null;
    const createPreviewService = await loadPreviewService(t, (_cmd, args) => {
      spawnArgs = args;
      return proc;
    });
    const service = createPreviewService(makeDb(), makePipelineSource());

    await startWithPlaylist(service, 1, 1);

    assert.ok(spawnArgs);
    const cv = spawnArgs.indexOf("-c:v");
    assert.notEqual(cv, -1, "ffmpeg args should set -c:v");
    assert.equal(spawnArgs[cv + 1], "copy");
    assert.ok(!spawnArgs.includes("libx264"), "video must not be re-encoded");
    assert.ok(!spawnArgs.includes("-vf"), "video must not be filtered");
    const ca = spawnArgs.indexOf("-c:a");
    assert.equal(spawnArgs[ca + 1], "aac");

    service.shutdown();
  });

  test("copies video for a multi-track preview too", async (t) => {
    const proc = new FakeFfmpeg();
    let spawnArgs = null as string[] | null;
    const createPreviewService = await loadPreviewService(t, (_cmd, args) => {
      spawnArgs = args;
      return proc;
    });
    const service = createPreviewService(makeDb(), makePipelineSource());

    const { hlsUrl } = await startWithPlaylist(service, 1, 2);

    assert.equal(hlsUrl, "/hls/1-1/master.m3u8");
    assert.ok(spawnArgs);
    assert.equal(spawnArgs[spawnArgs.indexOf("-c:v") + 1], "copy");
    assert.ok(!spawnArgs.includes("libx264"), "video must not be re-encoded");
    assert.deepEqual(
      spawnArgs.filter((a) => a.startsWith("0:a:")),
      ["0:a:0", "0:a:1"],
    );

    service.shutdown();
  });

  // TTL values must exceed start()'s playlist-poll cadence (200ms) so the
  // preview is fully started before the reaper is allowed to consider it.
  test("reaps a preview that receives no keepalive within the TTL", async (t) => {
    const proc = new FakeFfmpeg();
    const createPreviewService = await loadPreviewService(t, () => proc);
    const service = createPreviewService(makeDb(), makePipelineSource(), {
      ttlMs: 400,
      reapIntervalMs: 50,
    });

    await startWithPlaylist(service, 1, 1);
    assert.equal(service.keepalive(1), true);

    await sleep(700);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.equal(service.keepalive(1), false);

    service.shutdown();
  });

  test("a stopped preview whose ffmpeg ignores SIGTERM is SIGKILLed after the delay", async (t) => {
    const proc = new FakeFfmpeg();
    proc.ignoreSigterm = true;
    const createPreviewService = await loadPreviewService(t, () => proc);
    const service = createPreviewService(makeDb(), makePipelineSource(), {
      killDelayMs: 100,
    });

    await startWithPlaylist(service, 1, 1);
    service.stop(1);
    assert.deepEqual(proc.killSignals, ["SIGTERM"]);

    await sleep(200);
    assert.deepEqual(proc.killSignals, ["SIGTERM", "SIGKILL"]);

    service.shutdown();
  });

  test("keepalives keep a preview running past the TTL", async (t) => {
    const proc = new FakeFfmpeg();
    const createPreviewService = await loadPreviewService(t, () => proc);
    const service = createPreviewService(makeDb(), makePipelineSource(), {
      ttlMs: 400,
      reapIntervalMs: 50,
    });

    await startWithPlaylist(service, 1, 1);
    for (let i = 0; i < 8; i++) {
      await sleep(100);
      assert.equal(service.keepalive(1), true);
    }

    assert.deepEqual(proc.killSignals, []);

    service.shutdown();
  });

  test("second start returns the running preview URL, not a recomputed one", async (t) => {
    const proc = new FakeFfmpeg();
    let spawnCount = 0;
    const createPreviewService = await loadPreviewService(t, () => {
      spawnCount++;
      return proc;
    });
    const service = createPreviewService(makeDb(), makePipelineSource());

    const first = await startWithPlaylist(service, 1, 1);
    assert.equal(first.hlsUrl, "/hls/1-1/index.m3u8");

    // A second client asks for a multi-track preview while the single-track
    // one is still running: it must get the playlist the running ffmpeg
    // actually writes, and no second process may be spawned.
    const second = await service.start(1, 3, null);
    assert.equal(second.hlsUrl, "/hls/1-1/index.m3u8");
    assert.equal(spawnCount, 1);

    service.shutdown();
  });

  test("a pipeline with backup on previews the input asked for, over the protocol it publishes with", async (t) => {
    const spawned: string[][] = [];
    const createPreviewService = await loadPreviewService(t, (_cmd, args) => {
      spawned.push(args);
      return new FakeFfmpeg();
    });
    fs.writeFileSync(path.join(tempDir, "srs.conf"), "listen 1935;\n");
    fs.writeFileSync(path.join(tempDir, "goryu.json"), "{}");
    const service = createPreviewService(
      dbWith((id) =>
        id === 1
          ? {
              id: 1,
              name: "Live",
              streamKey: "stream-key",
              backup: true,
              backupType: "srt",
            }
          : undefined,
      ),
      makePipelineSource("srt"),
    );
    const inputOf = (args: string[]) => args[args.indexOf("-i") + 1];

    await startWithPlaylist(service, 1, 1, "main");
    assert.equal(inputOf(spawned[0]), "rtmp://127.0.0.1:1935/live/stream-key");

    // Another input replaces the running preview, the same one is not started twice.
    await startWithPlaylist(service, 1, 1, "backup");
    assert.equal(spawned.length, 2);
    assert.match(inputOf(spawned[1]), /^srt:\/\/.*back_stream-key/);
    await service.start(1, 1, "backup");
    assert.equal(spawned.length, 2);

    // With no input asked for it shows what the outputs read.
    await startWithPlaylist(service, 1, 1, null);
    assert.match(inputOf(spawned[2]), /^srt:\/\/.*swch_stream-key/);

    service.shutdown();
  });

  test("a replaced preview's last playlist is not taken for the new one's", async (t) => {
    const procs: { proc: FakeFfmpeg; playlist: string }[] = [];
    const createPreviewService = await loadPreviewService(t, (_cmd, args) => {
      const proc = new FakeFfmpeg();
      proc.ignoreSigterm = true;
      procs.push({ proc, playlist: args.at(-1) ?? "" });
      return proc;
    });
    fs.mkdirSync(path.join(tempDir, "hls", "9-9"), { recursive: true });
    const service = createPreviewService(makeDb(), makePipelineSource());
    assert.equal(
      fs.existsSync(path.join(tempDir, "hls", "9-9")),
      false,
      "a directory of the last run is removed",
    );
    const first = await startWithPlaylist(service, 1, 1);
    service.stop(1);
    let ready = false;
    const second = service.start(1, 1, null).then((started) => {
      ready = true;
      return started;
    });
    // The stopping ffmpeg still writes.
    fs.writeFileSync(procs[0].playlist, "#EXTM3U\nold.ts\n", "utf8");
    await sleep(300);
    assert.equal(ready, false);
    fs.writeFileSync(procs[1].playlist, "#EXTM3U\nnew.ts\n", "utf8");
    const { hlsUrl } = await second;
    assert.notEqual(hlsUrl, first.hlsUrl);
    assert.equal(previewKeyOfDir(hlsUrl.split("/")[2]), "1");
    service.shutdown();
  });

  test("a video is read in real time from the start time, and its playlist outlives its ffmpeg", async (t) => {
    const procs: FakeFfmpeg[] = [];
    let args: string[] = [];
    const createPreviewService = await loadPreviewService(
      t,
      (_cmd, spawned) => {
        args = spawned;
        const proc = new FakeFfmpeg();
        procs.push(proc);
        return proc;
      },
    );
    const service = createPreviewService(makeDb(), makePipelineSource());
    const request = {
      name: "show.ts",
      path: "/media/show.ts",
      startSec: 90,
      audioTrackCount: 1,
    };
    const start = async () => {
      const count = procs.length;
      const started = service.startFile(request);
      await sleep(20);
      // The directory of the preview just spawned, named by a hash of the file name.
      if (procs.length > count) {
        fs.writeFileSync(args.at(-1) ?? "", "#EXTM3U\nseg0.ts\n", "utf8");
      }
      return started;
    };

    const { hlsUrl } = await start();
    assert.match(hlsUrl, /^\/hls\/file-[0-9a-f]+-1\/index\.m3u8$/);
    const input = args.indexOf("-i");
    assert.equal(args[input + 1], "/media/show.ts");
    for (const flag of ["-re", "-ss"]) {
      assert.ok(args.indexOf(flag) >= 0 && args.indexOf(flag) < input, flag);
    }
    assert.equal(args[args.indexOf("-ss") + 1], "90");
    assert.equal(args[args.indexOf("-c:v") + 1], "copy");

    const key = hlsUrl.split("/")[2].replace(/-\d+$/, "");
    const playlist = path.join(tempDir, hlsUrl);
    procs[0].emit("close", 0, null);
    await sleep(30);
    assert.equal(fs.existsSync(playlist), true);
    assert.equal(service.keepalive(key), true);

    // Started again after its end: a new ffmpeg in a directory of its own, so neither the
    // finished playlist nor one still being written by a stopping ffmpeg is taken for it.
    const again = await start();
    assert.equal(procs.length, 2);
    assert.notEqual(again.hlsUrl, hlsUrl);
    procs[1].emit("close", 0, null);
    service.stop(key);
    await sleep(30);
    assert.equal(fs.existsSync(path.join(tempDir, again.hlsUrl)), false);

    service.shutdown();
  });

  test("a start replaced before it was ready fails without stopping its replacement", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const createPreviewService = await loadPreviewService(t, () => {
      const proc = new FakeFfmpeg();
      procs.push(proc);
      return proc;
    });
    fs.writeFileSync(path.join(tempDir, "srs.conf"), "listen 1935;\n");
    const service = createPreviewService(
      dbWith((id) => ({ id, name: "Live", streamKey: "key", backup: true })),
      makePipelineSource(),
    );

    // Ids no other test uses: a late cleanup of theirs must not remove these directories.
    // Replaced by the other input.
    const main = assert.rejects(service.start(3, 1, "main"), /exited/);
    await startWithPlaylist(service, 3, 1, "backup");
    await main;
    assert.deepEqual(procs[1].killSignals, []);
    assert.equal(service.keepalive(3), true);

    // Stopped, then the same input started again.
    const stopped = assert.rejects(service.start(4, 1, "main"), /exited/);
    service.stop(4);
    await startWithPlaylist(service, 4, 1, "main");
    await stopped;
    assert.deepEqual(procs[3].killSignals, []);
    assert.equal(service.keepalive(4), true);

    service.shutdown();
  });

  test("an input asked for while backup is off is refused and never spawns", async (t) => {
    let spawnCount = 0;
    const createPreviewService = await loadPreviewService(t, () => {
      spawnCount++;
      return new FakeFfmpeg();
    });
    const service = createPreviewService(makeDb(), makePipelineSource());

    await assert.rejects(
      () => service.start(1, 1, "backup"),
      /no backup input/,
    );
    assert.equal(spawnCount, 0);

    service.shutdown();
  });

  test("start() rejects for a pipeline that does not exist and never spawns", async (t) => {
    let spawnCount = 0;
    const createPreviewService = await loadPreviewService(t, () => {
      spawnCount++;
      return new FakeFfmpeg();
    });
    const service = createPreviewService(makeDb(), makePipelineSource());

    await assert.rejects(
      () => service.start(9999, 1, null),
      /Pipeline not found/,
    );
    assert.equal(spawnCount, 0);

    service.shutdown();
  });

  test("shutdown SIGKILLs an active preview process and clears its state", async (t) => {
    const proc = new FakeFfmpeg();
    const createPreviewService = await loadPreviewService(t, () => proc);
    const service = createPreviewService(makeDb(), makePipelineSource());

    await startWithPlaylist(service, 1, 1);
    service.shutdown();

    assert.deepEqual(proc.killSignals, ["SIGKILL"]);
    // A subsequent start on the same pipeline must not think one is
    // still running (shutdown cleared the in-memory preview map).
    assert.equal(service.keepalive(1), false);
  });

  test("an ffmpeg crash (not a deliberate stop) still removes it from the running map and cleans up its HLS dir", async (t) => {
    const proc = new FakeFfmpeg();
    const createPreviewService = await loadPreviewService(t, () => proc);
    const service = createPreviewService(makeDb(), makePipelineSource());

    await startWithPlaylist(service, 1, 1);
    const outDir = newestHlsDir(1);
    assert.ok(fs.existsSync(outDir));

    // Simulate ffmpeg dying on its own (nonzero exit, no signal) rather
    // than being killed via stop()/shutdown().
    proc.emit("exit", 1, null);
    proc.emit("close", 1, null);
    await sleep(30);

    assert.equal(service.keepalive(1), false);
    assert.equal(
      fs.existsSync(outDir),
      false,
      "the crashed preview HLS dir should be swept",
    );

    service.shutdown();
  });

  test("starting a second pipeline after one crashes does not disturb the first outDir cleanup", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const createPreviewService = await loadPreviewService(t, () => {
      const p = new FakeFfmpeg(9000 + procs.length);
      procs.push(p);
      return p;
    });
    const db = dbWith((id) => {
      if (id === 1) return { id: 1, name: "A", streamKey: "key1" };
      if (id === 2) return { id: 2, name: "B", streamKey: "key2" };
      return undefined;
    });
    const service = createPreviewService(db, makePipelineSource());

    await startWithPlaylist(service, 1, 1);
    await startWithPlaylist(service, 2, 1);
    assert.equal(procs.length, 2);

    procs[0].emit("exit", 1, null);
    procs[0].emit("close", 1, null);
    await sleep(30);

    assert.equal(service.keepalive(1), false);
    assert.equal(service.keepalive(2), true);
    assert.equal(fs.existsSync(newestHlsDir(2)), true);

    service.shutdown();
  });
});

describe("preview spawn failure", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(async () => {
    await sleep(30);
    process.chdir(originalCwd);
  });

  // A failed spawn (ENOENT, EAGAIN) emits 'error' and 'close' but never 'exit'.
  function failingSpawn(spawned: FakeFfmpeg[]) {
    return () => {
      const proc = new FakeFfmpeg();
      proc.pid = undefined;
      spawned.push(proc);
      queueMicrotask(() => {
        proc.emit("error", new Error("spawn ffmpeg EAGAIN"));
        proc.emit("close", -11, null);
      });
      return proc;
    };
  }

  test("a failed spawn rejects start promptly and leaves no stuck preview", async (t) => {
    const spawned: FakeFfmpeg[] = [];
    const createPreviewService = await loadPreviewService(
      t,
      failingSpawn(spawned),
    );
    const service = createPreviewService(makeDb(), makePipelineSource());

    const startedAt = Date.now();
    await assert.rejects(service.start(1, 1, null), /EAGAIN/);
    assert.ok(
      Date.now() - startedAt < 2000,
      "must not wait for the playlist timeout",
    );
    assert.equal(
      service.keepalive(1),
      false,
      "no preview entry may be left behind",
    );

    await assert.rejects(service.start(1, 1, null), /EAGAIN/);
    assert.equal(spawned.length, 2, "a retry must spawn again");
    service.shutdown();
  });
});
