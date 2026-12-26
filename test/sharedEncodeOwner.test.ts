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
import { createInputState } from "../src/services/inputState.ts";
import type { JobRunner } from "../src/services/jobs.ts";
import { createPipelineSource } from "../src/services/pipelineSource.ts";
import type { SharedEncodes } from "../src/services/renditions.ts";
import { fakeSrtRelay } from "./helpers/fakeSrtRelay.ts";
import { freshImport } from "./helpers/freshImport.ts";

// The shared-encode owner through the Job module: which encode Jobs exist for a set of
// outputs, when they start and stop, and what a restart or a failure does to the
// outputs reading them. ffmpeg is a fake whose exit the test controls.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-encodes-"));
const originalCwd = process.cwd();
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
beforeEach(() => process.chdir(tempDir));
afterEach(() => process.chdir(originalCwd));

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killSignals: Array<NodeJS.Signals | undefined> = [];
  exited = false;
  readonly pid: number;
  readonly args: string[];
  constructor(pid: number, args: string[]) {
    super();
    this.pid = pid;
    this.args = args;
  }
  kill(signal?: NodeJS.Signals) {
    this.killSignals.push(signal);
    return true;
  }
  exit(code: number | null = null, signal: NodeJS.Signals | null = "SIGTERM") {
    this.exited = true;
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const ENCODE = "1:720p_acopy";
const JOB = `encode:${ENCODE}`;

async function setup(t: TestContext) {
  fs.writeFileSync(
    path.join(tempDir, "bunryu.json"),
    JSON.stringify({
      port: 8080,
      database_path: "./db.sqlite",
      srs_config_path: "./srs.conf",
      ffmpeg_path: "/nonexistent/bunryu-test-ffmpeg",
      ffprobe_path: "ffprobe",
      output_watchdog: {
        warmup_ms: 60_000,
        stall_ms: 60_000,
        interval_ms: 10,
        socket_warmup_ms: 60_000,
        socket_grace_ms: 60_000,
      },
    }),
  );
  fs.writeFileSync(
    path.join(tempDir, "srs.conf"),
    "listen 1935;\nhttp_api {\n    listen 1985;\n}\n",
  );
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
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
  t.mock.method(Math, "random", () => 1);

  const db = createDb(":memory:");
  const events: Array<{ event: string } & Record<string, unknown>> = [];
  const inputState = createInputState();
  inputState.setReadable("rtmp", true);
  inputState.setReadable("srt", true);
  const diagnostics = {
    event: (event: string, fields: Record<string, unknown>) =>
      events.push({ event, ...fields }),
    close: async () => {},
  } as never;
  const { createJobRunner } = await freshImport<
    typeof import("../src/services/jobs.ts")
  >("../src/services/jobs.ts", import.meta.url);
  const { createSharedEncodes } = await freshImport<
    typeof import("../src/services/renditions.ts")
  >("../src/services/renditions.ts", import.meta.url);
  const pipelineSource = createPipelineSource(inputState, () => null);
  const jobs: JobRunner = createJobRunner({
    db,
    pipelineSource,
    diagnostics,
    fetchStreams: () => Promise.reject(new Error("no SRS")),
    fetchClients: () => Promise.reject(new Error("no SRS")),
    srtRelay: fakeSrtRelay(),
  });
  const encodes: SharedEncodes = createSharedEncodes(
    db,
    pipelineSource,
    jobs,
    diagnostics,
  );
  t.after(() => jobs.shutdown());

  const pipeline = db.createPipeline();
  inputState.setPipelineState(pipeline.id, true, "rtmp");
  // The runner's first pass only learns what is declared; later ones start it.
  jobs.reconcile();
  // An output; a recipe is only shared once two outputs have it.
  const addOutput = (desired: "running" | "stopped", video = "720p") => {
    const o = db.createOutput({
      pipelineId: pipeline.id,
      name: `${video}-${Math.random().toString(36).slice(2, 6)}`,
      url: `rtmp://dest.example/live/${Math.random().toString(36).slice(2)}`,
      videoEncoding: video,
      audioEncoding: "copy",
    });
    if (desired === "running") db.setOutputDesiredState(o.id, "running");
    return o;
  };
  // Lets the runner react to the database: a reconcile, then the starts it schedules.
  const settle = async () => {
    jobs.reconcile();
    await sleep(30);
  };
  const live = () => procs.filter((p) => !p.exited);
  return {
    db,
    inputState,
    pipeline,
    jobs,
    encodes,
    procs,
    events,
    addOutput,
    settle,
    live,
  };
}

describe("shared encode owner", () => {
  test("a recipe on a single output has no encode; the second output makes one", async (t) => {
    const h = await setup(t);
    const a = h.addOutput("running");
    await h.settle();
    assert.deepEqual(h.encodes.list(), []);
    assert.equal(h.procs.length, 0);

    h.addOutput("stopped");
    await h.settle();
    await h.settle();

    assert.deepEqual(
      h.encodes.list().map((e) => e.id),
      [ENCODE],
    );
    assert.equal(h.live().length, 1, "one encode process");
    assert.ok(a);
  });

  test("with both outputs stopped no encode exists", async (t) => {
    const h = await setup(t);
    h.addOutput("stopped");
    h.addOutput("stopped");
    await h.settle();

    assert.deepEqual(h.encodes.list(), []);
    assert.equal(h.procs.length, 0);
  });

  test("it runs while one output wants it and ends with the last; in use until its process exits", async (t) => {
    const h = await setup(t);
    const a = h.addOutput("running");
    const b = h.addOutput("running");
    await h.settle();
    await h.settle();
    assert.equal(h.live().length, 1);

    h.db.setOutputDesiredState(a.id, "stopped");
    await h.settle();
    assert.deepEqual(h.procs[0].killSignals, []);

    h.db.setOutputDesiredState(b.id, "stopped");
    await h.settle();
    assert.deepEqual(h.procs[0].killSignals, ["SIGTERM"]);
    // No output has its recipe any more, but its process still runs.
    for (const o of [a, b]) h.db.deleteOutput(o.id);
    assert.equal(h.encodes.inUse(h.pipeline.id), true);

    h.procs[0].exit();
    await h.settle();
    assert.equal(h.encodes.inUse(h.pipeline.id), false);
    assert.equal(h.procs.length, 1);
  });

  test("an output started again while the encode is stopping gets a new one after the exit, never two at once", async (t) => {
    const h = await setup(t);
    const a = h.addOutput("running");
    h.addOutput("stopped");
    await h.settle();
    await h.settle();

    h.db.setOutputDesiredState(a.id, "stopped");
    await h.settle();
    h.db.setOutputDesiredState(a.id, "running");
    await h.settle();
    assert.equal(h.procs.length, 1);

    h.procs[0].exit();
    await h.settle();
    await h.settle();
    assert.equal(h.procs.length, 2);
    assert.equal(h.live().length, 1);
  });

  test("an encode of an SRT input waits for both servers, and runs on when one cannot be read", async (t) => {
    const h = await setup(t);
    h.inputState.setPipelineState(h.pipeline.id, true, "srt");
    h.addOutput("running");
    h.addOutput("running");
    for (const down of ["rtmp", "srt"] as const) {
      h.inputState.setReadable(down, false);
      await h.settle();
      await h.settle();
      assert.equal(h.procs.length, 0, `${down} server down`);
      h.inputState.setReadable(down, true);
    }
    // What its recheck does within 5 s.
    await h.jobs.start(JOB);
    assert.equal(h.procs.length, 1);

    h.inputState.setReadable("rtmp", false);
    await h.settle();
    h.inputState.setReadable("rtmp", true);
    await h.settle();
    assert.equal(h.procs.length, 1);
    assert.deepEqual(h.procs[0].killSignals, []);
  });

  test("an encode that fails leaves each running output a record and one event", async (t) => {
    const h = await setup(t);
    const a = h.addOutput("running");
    const b = h.addOutput("running");
    await h.settle();
    await h.settle();
    const encode = h.procs[0];

    encode.exit(1, null);
    await sleep(30);

    for (const o of [a, b]) {
      const crashes = h.db
        .getJobHistory(`output:${o.id}`)
        .filter((r) => r.kind === "crash");
      assert.equal(crashes.length, 1, String(o.id));
      assert.match(crashes[0].message, /^Shared encode 720p failed: /);
    }
    const restarted = h.events.filter(
      (e) => e.event === "rendition-dependents-restarted",
    );
    assert.equal(restarted.length, 1);
    assert.equal(restarted[0].encodeId, ENCODE);
    assert.deepEqual(
      [...(restarted[0].outputIds as string[])].sort(),
      [a.id, b.id].sort(),
    );
  });

  test("restarting an encode that is not running does nothing", async (t) => {
    const h = await setup(t);
    assert.equal(h.encodes.restart(ENCODE), false);
    assert.equal(h.procs.length, 0);
  });

  test("an operator restart is kept in the encode's own History", async (t) => {
    const h = await setup(t);
    h.addOutput("running");
    h.addOutput("running");
    await h.settle();
    await h.settle();
    assert.equal(h.live().length, 1);

    assert.equal(h.encodes.restart(ENCODE), true);
    h.procs[0].exit();
    await sleep(30);

    const records = h.db.getJobHistory(JOB);
    assert.deepEqual(
      records.map((r) => [r.kind, r.message]),
      [["stopped", "Restarted by user"]],
    );
    assert.equal(h.encodes.getStats(ENCODE).hasErrorHistory, true);
  });
});
