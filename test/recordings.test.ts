import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  after,
  afterEach,
  beforeEach,
  describe,
  type TestContext,
  test,
} from "node:test";
import { createDb } from "../src/db/index.ts";
import { recordingJobId } from "../src/utils/jobId.ts";
import { recordingTime } from "../src/utils/recording.ts";
import { fakeSrtRelay } from "./helpers/fakeSrtRelay.ts";
import { freshImport } from "./helpers/freshImport.ts";

// The recording's Job through the real Job module: what it declares given the Record
// setting, the input and the disk, and what that does to the process.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-recordings-"));
const originalCwd = process.cwd();
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
beforeEach(() => process.chdir(tempDir));
afterEach(() => process.chdir(originalCwd));

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exited = false;
  readonly pid: number;
  readonly args: string[];
  constructor(pid: number, args: string[]) {
    super();
    this.pid = pid;
    this.args = args;
  }
  kill() {
    queueMicrotask(() => this.exit(null, "SIGTERM"));
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

async function setup(t: TestContext, { disk = 50 } = {}) {
  fs.writeFileSync(
    path.join(tempDir, "bunryu.json"),
    JSON.stringify({
      port: 8080,
      database_path: "./db.sqlite",
      srs_config_path: "./srs.conf",
      ffmpeg_path: "/nonexistent/bunryu-test-ffmpeg",
      ffprobe_path: "ffprobe",
    }),
  );
  fs.writeFileSync(
    path.join(tempDir, "srs.conf"),
    "listen 1935;\nhttp_api {\n    listen 1985;\n}\n",
  );
  t.mock.timers.enable({
    apis: ["Date", "setTimeout", "setInterval"],
    now: 1_000_000,
  });
  const procs: FakeProc[] = [];
  t.mock.method(childProcess, "spawn", (_cmd: string, args: string[]) => {
    const proc = new FakeProc(900_000 + procs.length, args);
    procs.push(proc);
    return proc;
  });
  t.mock.method(
    childProcess,
    "execFile",
    (_c: string, _a: string[], _o: unknown, cb: (err: Error) => void) =>
      queueMicrotask(() => cb(new Error("no ss in tests"))),
  );
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "log", () => {});

  const db = createDb(":memory:");
  const pipeline = db.createPipeline({ name: "Stage" });
  const state = { live: true, disk };
  const { createJobRunner } = await freshImport<
    typeof import("../src/services/jobs.ts")
  >("../src/services/jobs.ts", import.meta.url);
  const { createRecordings } = await freshImport<
    typeof import("../src/services/recordings.ts")
  >("../src/services/recordings.ts", import.meta.url);
  const jobs = createJobRunner({
    db,
    pipelineSource: {
      isReady: () => state.live,
      isReadyForSharedEncode: () => state.live,
      waitsForSwitcher: () => false,
      isHighRes: () => false,
    },
    fetchStreams: () => Promise.reject(new Error("no SRS")),
    fetchClients: () => Promise.reject(new Error("no SRS")),
    srtRelay: fakeSrtRelay(),
  });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tempDir, "media-")));
  const open = new Map<number, string[]>();
  const recordings = createRecordings({
    db,
    input: { isLive: () => state.live },
    source: {
      stream: (p) => ({
        name: p.streamKey,
        protocol: "rtmp",
        url: `rtmp://127.0.0.1/live/${p.streamKey}`,
      }),
    },
    jobs,
    dir,
    diskUsedPercent: () => state.disk,
    openFiles: (pid) => open.get(pid) ?? [],
  });
  // A new Job starts from a timer the runner's pass set.
  const pass = async () => {
    jobs.reconcile();
    await flush();
    t.mock.timers.tick(1);
    await flush();
    jobs.reconcile();
    await flush();
  };
  await pass();
  const record = async (on: boolean) => {
    db.setPipelineRecording(pipeline.id, on, 0);
    await pass();
  };
  const running = () => procs.filter((p) => !p.exited).length;
  const logs = () =>
    db
      .getPipelineLogs(pipeline.id)
      .map((l) => l.event)
      .reverse();
  const status = () => {
    const saved = db.getPipeline(pipeline.id);
    assert.ok(saved);
    return recordings.status(saved);
  };
  return {
    db,
    pipeline,
    state,
    jobs,
    recordings,
    procs,
    open,
    dir,
    pass,
    record,
    running,
    logs,
    status,
  };
}

describe("recordings", () => {
  test("record only with Record on and the input publishing; a returning input gets a new process", async (t) => {
    const h = await setup(t);
    assert.equal(h.procs.length, 0);
    assert.equal(h.status(), null);

    await h.record(true);
    assert.equal(h.running(), 1);
    assert.equal(h.status()?.state, "recording");
    assert.match(
      h.procs[0].args.at(-1) ?? "",
      /\/Stage_%Y-%m-%d_%H-%M-%S\.ts$/,
    );

    h.state.live = false;
    await h.pass();
    assert.equal(h.running(), 0);
    assert.equal(h.status()?.state, "waiting");
    assert.equal(h.status()?.lastError, null);

    h.state.live = true;
    await h.pass();
    assert.equal(h.running(), 1);
    assert.equal(h.procs.length, 2);

    await h.record(false);
    assert.equal(h.running(), 0);
    assert.deepEqual(h.logs(), [
      "recording_started",
      "recording_stopped",
      "recording_started",
      "recording_stopped",
    ]);
  });

  test("stops for a full disk and resumes by itself once below 90%", async (t) => {
    const h = await setup(t);
    await h.record(true);

    h.state.disk = 96;
    h.recordings.checkDisk();
    await h.pass();
    assert.equal(h.running(), 0);
    assert.equal(h.status()?.state, "disk-full");

    h.state.disk = 92;
    h.recordings.checkDisk();
    await h.pass();
    assert.equal(h.running(), 0);

    h.state.disk = 80;
    h.recordings.checkDisk();
    await h.pass();
    assert.equal(h.running(), 1);
    assert.equal(h.status()?.state, "recording");
  });

  test("a disk full at start records nothing", async (t) => {
    const h = await setup(t, { disk: 97 });
    await h.record(true);
    assert.equal(h.procs.length, 0);
    assert.equal(h.status()?.state, "disk-full");
  });

  test("a failed process is retried, and logged once per streak", async (t) => {
    const h = await setup(t);
    await h.record(true);
    for (let i = 0; i < 2; i++) {
      h.procs.at(-1)?.exit(1);
      await flush();
      assert.equal(h.status()?.state, "retrying");
      t.mock.timers.tick(20_000);
      await flush();
    }
    assert.equal(h.status()?.failures, 2);
    assert.equal(
      h.logs().filter((event) => event === "recording_failed").length,
      1,
    );
  });

  test("starts a new file only for a process older than the change it is told of", async (t) => {
    const h = await setup(t);
    await h.record(true);
    h.recordings.restartIfOlder(h.pipeline.id, "why", 0);
    await flush();
    assert.equal(h.procs.length, 1);

    t.mock.timers.tick(1000);
    h.recordings.restartIfOlder(h.pipeline.id, "why", Date.now());
    await flush();
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.procs.length, 2);
    assert.equal(h.running(), 1);
  });

  test("a new process in the second its last file started gets a name of its own", async (t) => {
    const h = await setup(t);
    await h.record(true);
    // What FFmpeg made of the first process's pattern.
    fs.writeFileSync(
      path.join(h.dir, `Stage_${recordingTime(new Date())}.ts`),
      "x",
    );
    h.recordings.restartIfOlder(h.pipeline.id, "why", Date.now() + 1);
    await flush();
    t.mock.timers.tick(1);
    await flush();
    assert.equal(h.procs.length, 2);
    assert.match(
      h.procs[1].args.at(-1) ?? "",
      /\/Stage_%Y-%m-%d_%H-%M-%S-2\.ts$/,
    );
  });

  test("names the files being written from the process's open files", async (t) => {
    const h = await setup(t);
    await h.record(true);
    const file = "Stage_2026-01-01_10-00-00.ts";
    h.open.set(h.procs[0].pid, [path.join(h.dir, file), "/dev/null"]);
    assert.deepEqual([...h.recordings.recordingFiles()], [file]);
    assert.equal(h.recordings.isRecording(file), true);
    assert.equal(h.recordings.isRecording("other.ts"), false);

    await h.record(false);
    assert.equal(h.recordings.isRecording(file), false);
  });

  test("with the media folder gone, no file is being recorded", async (t) => {
    const h = await setup(t);
    await h.record(true);
    h.open.set(h.procs[0].pid, [path.join(h.dir, "Stage.ts")]);
    fs.rmSync(h.dir, { recursive: true });
    assert.deepEqual([...h.recordings.recordingFiles()], []);
    assert.equal(h.recordings.isRecording("Stage.ts"), false);
  });

  test("a retired recording stays stopped until resumed", async (t) => {
    const h = await setup(t);
    await h.record(true);
    await h.recordings.retire(h.pipeline.id);
    await h.pass();
    assert.equal(h.running(), 0);
    h.recordings.resume(h.pipeline.id);
    await h.pass();
    assert.equal(h.running(), 1);
    assert.equal(h.jobs.isRunning(recordingJobId(h.pipeline.id)), true);
  });
});
