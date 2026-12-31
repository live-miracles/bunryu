import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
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
import type { InputState } from "../src/services/inputState.ts";
import type { JobRunner } from "../src/services/jobs.ts";
import type { OutputService } from "../src/services/outputs.ts";
import { createPipelineSource } from "../src/services/pipelineSource.ts";
import type { SharedEncodes } from "../src/services/renditions.ts";
import type {
  Db,
  InputProtocol,
  Output,
  OutputErrorKind,
} from "../src/types.ts";
import type { DiagnosticsLogger } from "../src/utils/diagnostics.ts";
import type { SrsClient, SrsStream } from "../src/utils/srs.ts";
import { fakeSrtRelay } from "./helpers/fakeSrtRelay.ts";
import { freshImport } from "./helpers/freshImport.ts";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-outputs-"));
const originalCwd = process.cwd();
// The options of the most recent spawn() through loadOutputService's mock.
let lastSpawnOptions: SpawnOptions | null = null;

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

class FakeFfmpeg extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  killSignals: Array<NodeJS.Signals | undefined>;

  constructor(pid = 1234) {
    super();
    this.pid = pid;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killSignals = [];
  }

  kill(signal?: NodeJS.Signals) {
    this.killSignals.push(signal);
    queueMicrotask(() => {
      this.emit("exit", null, signal);
      this.emit("close", null, signal);
    });
    return true;
  }
}

// Like FakeFfmpeg, but kill() only records the signal — the test controls when
// the process actually exits, so it can interleave calls into the window
// between SIGTERM and the real process exit.
class ManualExitFfmpeg extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  killSignals: Array<NodeJS.Signals | undefined>;

  constructor(pid = 1234) {
    super();
    this.pid = pid;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killSignals = [];
  }

  kill(signal?: NodeJS.Signals) {
    this.killSignals.push(signal);
    return true;
  }

  exit(signal: NodeJS.Signals = "SIGTERM") {
    this.emit("exit", null, signal);
    this.emit("close", null, signal);
  }
}

// The unmocked fs functions take many overloads; the pass-through only forwards its arguments.
const passthrough = (fn: unknown) => fn as (...args: unknown[]) => unknown;

// A row or entry the test needs: a missing one fails here, with a message, not with a TypeError.
function rowOf(db: Db, id: number): Output {
  const row = db.getOutput(id);
  assert.ok(row, `no output ${id}`);
  return row;
}

function lastOf<T>(items: T[]): T {
  const item = items.at(-1);
  assert.ok(item, "expected at least one entry");
  return item;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

interface ErrorRecord {
  message: string;
  kind?: string | null;
  failedAttempts?: number;
}

// `mainType`: the type of the pipeline's input.
function makeDb(mainType: InputProtocol = "rtmp") {
  const output: Partial<Output> = {
    id: 1,
    pipelineId: 1,
    name: "YouTube",
    desiredState: "running",
    videoEncoding: "copy",
    url: "rtmp://youtube.example/live/key",
    audioEncoding: "copy",
    lastError: null,
  };
  const db = {
    lastError: null as string | null,
    lastErrorKind: null as string | null | undefined,
    // Output warnings must stay out of the pipeline log (input issues only).
    appendPipelineLog() {
      throw new Error("outputs must not write to the pipeline log");
    },
    getPipeline(id: number) {
      return id === 1
        ? {
            id: 1,
            name: "Live",
            streamKey: "stream-key",
            mainType,
          }
        : null;
    },
    getOutput(id: number) {
      return id === output.id ? output : null;
    },
    listOutputsForPipeline() {
      return [output];
    },
    listOutputs() {
      return [output];
    },
    setOutputDesiredState(id: number, desiredState: Output["desiredState"]) {
      if (id !== output.id) return null;
      output.desiredState = desiredState;
      return output;
    },
    errorRecords: [] as ErrorRecord[],
    addJobHistory(
      _jobId: string,
      message: string,
      kind?: string | null,
      failedAttempts?: number,
    ) {
      db.errorRecords.push({ message, kind, failedAttempts });
      if (kind === "warning") return;
      db.lastError = `${Date.now()}\n${message}`;
      db.lastErrorKind = kind;
    },
  };
  return db as unknown as Db &
    Pick<typeof db, "lastError" | "lastErrorKind" | "errorRecords">;
}

type ExecFileCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

interface FakeProcess {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  kill(signal?: NodeJS.Signals): boolean;
}

interface LoadOptions {
  progressStallMs?: number;
  socketWarmupMs?: number;
  socketGraceMs?: number;
  memoryLimitMb?: number;
  random?: number;
  ssError?: Error;
  ssOutput?: string;
  fetchStreams?: () => Promise<SrsStream[]>;
  fetchClients?: () => Promise<SrsClient[]>;
  srtRelay?: ReturnType<typeof fakeSrtRelay>;
}

async function loadOutputService(
  t: TestContext,
  fakeProc: FakeProcess | ((args: string[]) => FakeProcess),
  options: LoadOptions = {},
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
        output_watchdog: {
          warmup_ms: 10,
          stall_ms: options.progressStallMs ?? 20,
          interval_ms: 10,
          socket_warmup_ms: options.socketWarmupMs ?? 15_000,
          socket_grace_ms: options.socketGraceMs ?? 30_000,
          ...(options.memoryLimitMb !== undefined
            ? { memory_limit_mb: options.memoryLimitMb }
            : {}),
        },
      },
      null,
      4,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(tempDir, "srs.conf"),
    "listen 1935;\nhttp_api {\n    listen 1985;\n}\n",
    "utf8",
  );

  t.mock.method(
    childProcess,
    "spawn",
    (_cmd: string, args: string[], spawnOptions: SpawnOptions) => {
      lastSpawnOptions = spawnOptions;
      return typeof fakeProc === "function" ? fakeProc(args) : fakeProc;
    },
  );
  // No retry jitter unless a test asks for it, so back-off steps are exact.
  t.mock.method(Math, "random", () => options.random ?? 0);
  if (options.ssError) {
    t.mock.method(
      childProcess,
      "execFile",
      (_cmd: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        queueMicrotask(() => cb(options.ssError ?? null, "", ""));
      },
    );
  } else if (options.ssOutput !== undefined) {
    t.mock.method(
      childProcess,
      "execFile",
      (_cmd: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        queueMicrotask(() => cb(null, options.ssOutput ?? "", ""));
      },
    );
  }
  const { createOutputService } = await freshImport<
    typeof import("../src/services/outputs.ts")
  >("../src/services/outputs.ts", import.meta.url);
  const { createJobRunner } = await freshImport<
    typeof import("../src/services/jobs.ts")
  >("../src/services/jobs.ts", import.meta.url);
  const { createSharedEncodes } = await freshImport<
    typeof import("../src/services/renditions.ts")
  >("../src/services/renditions.ts", import.meta.url);
  // The watchdog describes the input's SRS stream before it restarts an output;
  // a test supplies the streams, or SRS is unreachable.
  const unreachable = () => Promise.reject(new Error("SRS API unreachable"));
  // The service plus what the shared-encode tests also drive: the Job runner it
  // shares with the shared-encode owner, and that owner.
  return (
    db: Db,
    inputState: InputState,
    diagnostics?: DiagnosticsLogger,
    fetchStreams?: () => Promise<SrsStream[]>,
    fetchClients?: () => Promise<SrsClient[]>,
  ): OutputService & { jobs: JobRunner; encodes: SharedEncodes } => {
    // No pipeline here has backup on: the outputs read the main input.
    const pipelineSource = createPipelineSource(inputState, () => null);
    const jobs = createJobRunner({
      db,
      pipelineSource,
      diagnostics,
      fetchStreams: fetchStreams ?? options.fetchStreams ?? unreachable,
      fetchClients: fetchClients ?? options.fetchClients ?? unreachable,
      srtRelay: options.srtRelay ?? fakeSrtRelay(),
    });
    const encodes = createSharedEncodes(db, pipelineSource, jobs, diagnostics);
    const service = createOutputService(
      db,
      pipelineSource,
      jobs,
      encodes,
      diagnostics,
    );
    return Object.assign(service, { jobs, encodes });
  };
}

function makeReadyInputState(options: { highRes?: boolean } = {}): InputState {
  return {
    isReady() {
      return true;
    },
    isReadable() {
      return true;
    },
    isHighRes() {
      return options.highRes ?? false;
    },
  } as unknown as InputState;
}

describe("output watchdog", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  test("does not spawn an ffmpeg once the service is shutting down", async (t) => {
    let spawned = 0;
    const db = makeDb();
    const createOutputService = await loadOutputService(t, () => {
      spawned++;
      return new FakeFfmpeg();
    });
    const service = createOutputService(db, makeReadyInputState());

    service.jobs.shutdown();
    // A Start request or a health restart landing in the flush window.
    await service.start(1);
    service.restartPipelineOutputs(1, 0);
    await sleep(700);

    assert.equal(spawned, 0, "no ffmpeg may outlive the kill sweep");
    assert.notEqual(service.getStats(1).status, "running");
  });

  test("kills and retries a running output when ffmpeg output progress stalls", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc);
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    proc.stderr.write("Connection reset by peer\n");

    await sleep(80);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.equal(service.getStats(1).status, "failed");
    assert.equal(service.getStats(1).failures, 1);
    assert.match(
      String(db.lastError),
      /watchdog: ffmpeg output stalled; restarting process/,
    );
    assert.match(String(db.lastError), /last_total_size=4096/);
    assert.match(String(db.lastError), /last_out_time_us=1000000/);
    assert.match(String(db.lastError), /last_bitrate_kbps=3200/);
    assert.match(String(db.lastError), /Connection reset by peer/);
    assert.match(
      String(db.lastError),
      /Restarting output: no ffmpeg output progress for \d+s/,
    );

    service.jobs.shutdown();
  });

  test("the time an input is down does not count towards its outputs' stall time", async (t) => {
    const proc = new FakeFfmpeg();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 300,
    });
    let ready = true;
    const service = createOutputService(makeDb(), {
      ...makeReadyInputState(),
      isReady: () => ready,
    });
    await service.start(1);
    proc.stdout.write("total_size=4096\nout_time_ms=1000000\n");
    await sleep(30);
    ready = false;
    await sleep(400);
    ready = true;
    await sleep(100);
    assert.deepEqual(proc.killSignals, []);
    await sleep(350);
    assert.deepEqual(proc.killSignals, ["SIGTERM"], "one that stays stuck");
    service.jobs.shutdown();
  });

  test("an input that comes and goes does not hold off the kill of an output that hangs", async (t) => {
    const proc = new FakeFfmpeg();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 300,
    });
    let ready = true;
    const service = createOutputService(makeDb(), {
      ...makeReadyInputState(),
      isReady: () => ready,
    });
    await service.start(1);
    proc.stdout.write("total_size=4096\nout_time_ms=1000000\n");
    for (let i = 0; i < 8 && proc.killSignals.length === 0; i++) {
      await sleep(80);
      ready = false;
      await sleep(30);
      ready = true;
    }
    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    service.jobs.shutdown();
  });

  test("an ss that cannot be spawned once does not stop the socket snapshots", async (t) => {
    let calls = 0;
    const createOutputService = await loadOutputService(t, new FakeFfmpeg(), {
      progressStallMs: 60_000,
    });
    t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
      calls++;
      if (calls === 1) throw new Error("spawn ENOMEM");
      queueMicrotask(() => (args.at(-1) as ExecFileCallback)(null, "", ""));
    });
    const service = createOutputService(makeDb(), makeReadyInputState());
    await service.start(1);
    // The loop logs the failure and ticks again.
    const until = Date.now() + 5000;
    while (calls < 3 && Date.now() < until) await sleep(10);
    assert.ok(calls >= 3, `${calls} snapshots`);
    service.jobs.shutdown();
  });

  test("does not kill while ffmpeg output progress continues advancing", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc);
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write("total_size=4096\nout_time_ms=1000000\n");
    await sleep(15);
    proc.stdout.write("total_size=8192\nout_time_ms=2000000\n");
    await sleep(15);
    proc.stdout.write("total_size=12288\nout_time_ms=3000000\n");

    await sleep(15);

    assert.deepEqual(proc.killSignals, []);
    assert.equal(service.getStats(1).status, "running");
    assert.equal(db.lastError, null);

    service.jobs.shutdown();
  });

  test("still kills stalled output when recording History fails", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    db.addJobHistory = () => {
      throw new Error("database busy");
    };
    const createOutputService = await loadOutputService(t, proc);
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write("total_size=4096\nout_time_ms=1000000\n");

    await sleep(80);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.equal(service.getStats(1).status, "failed");
    assert.equal(service.getStats(1).failures, 1);

    service.jobs.shutdown();
  });

  test("marks warningReason when RSS crosses 70% of the memory limit", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      memoryLimitMb: 200,
    });
    const originalReadFileSync = fs.readFileSync;
    t.mock.method(
      fs,
      "readFileSync",
      (filePath: unknown, ...rest: unknown[]) => {
        if (String(filePath) === `/proc/${proc.pid}/status`) {
          return "VmRSS:  150000 kB\n"; // ~146MB, 73% of the 200MB limit
        }
        return passthrough(originalReadFileSync)(filePath, ...rest);
      },
    );
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    await sleep(60);

    assert.equal(service.getStats(1).status, "running");
    assert.deepEqual(proc.killSignals, []);
    assert.match(service.getStats(1).warningReason || "", /High memory usage/);
    assert.equal(service.getStats(1).memoryUsageBytes, 150000 * 1024);
    assert.equal(service.getStats(1).memoryLimitBytes, 200 * 1024 * 1024);

    service.jobs.shutdown();
  });

  test("clears memory warningReason once RSS drops back below the threshold", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      memoryLimitMb: 200,
    });
    let rssKb = 150000; // ~73% of the 200MB limit
    const originalReadFileSync = fs.readFileSync;
    t.mock.method(
      fs,
      "readFileSync",
      (filePath: unknown, ...rest: unknown[]) => {
        if (String(filePath) === `/proc/${proc.pid}/status`) {
          return `VmRSS:  ${rssKb} kB\n`;
        }
        return passthrough(originalReadFileSync)(filePath, ...rest);
      },
    );
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    await sleep(40);
    assert.match(service.getStats(1).warningReason || "", /High memory usage/);

    rssKb = 50000; // ~24% of the limit
    await sleep(40);
    assert.equal(service.getStats(1).warningReason, null);
    assert.equal(service.getStats(1).memoryUsageBytes, 50000 * 1024);
    assert.deepEqual(proc.killSignals, []);

    service.jobs.shutdown();
  });

  test("doubles the memory limit for a high-res (4K) input", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      memoryLimitMb: 200,
    });
    const originalReadFileSync = fs.readFileSync;
    t.mock.method(
      fs,
      "readFileSync",
      (filePath: unknown, ...rest: unknown[]) => {
        if (String(filePath) === `/proc/${proc.pid}/status`) {
          return "VmRSS:  300000 kB\n"; // ~293MB: over the 200MB base limit, under the doubled 400MB limit
        }
        return passthrough(originalReadFileSync)(filePath, ...rest);
      },
    );
    const service = createOutputService(
      db,
      makeReadyInputState({ highRes: true }),
    );

    await service.start(1);
    await sleep(60);

    assert.equal(service.getStats(1).status, "running");
    assert.deepEqual(proc.killSignals, []);
    assert.equal(service.getStats(1).memoryLimitBytes, 200 * 1024 * 1024 * 2);
    assert.match(service.getStats(1).warningReason || "", /High memory usage/);

    service.jobs.shutdown();
  });

  test("warns when RTMP destination socket is closing before grace elapses", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const ssOutput =
      'CLOSE-WAIT 57 0 10.160.0.30:47178 192.178.174.134:1935 users:(("ffmpeg",pid=1234,fd=6))\n';
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      socketWarmupMs: 10,
      socketGraceMs: 500,
      ssOutput,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(40);

    assert.equal(service.getStats(1).status, "running");
    assert.match(service.getStats(1).warningReason || "", /CLOSE-WAIT/);
    assert.deepEqual(proc.killSignals, []);

    service.jobs.shutdown();
  });

  test("does not turn ss failures into missing socket kills", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssError: new Error("ss failed"),
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(80);

    assert.equal(service.getStats(1).warningReason, null);
    assert.deepEqual(proc.killSignals, []);
    assert.equal(db.lastError, null);

    service.jobs.shutdown();
  });

  test("progress watchdog still kills while socket warning grace is open", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const ssOutput =
      'CLOSE-WAIT 57 0 10.160.0.30:47178 192.178.174.134:1935 users:(("ffmpeg",pid=1234,fd=6))\n';
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 20,
      socketWarmupMs: 10,
      socketGraceMs: 500,
      ssOutput,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(80);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.match(
      String(db.lastError),
      /watchdog: ffmpeg output stalled; restarting process/,
    );

    service.jobs.shutdown();
  });

  test("kills and retries when RTMP destination socket stays unhealthy", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const ssOutput =
      'CLOSE-WAIT 57 0 10.160.0.30:47178 192.178.174.134:1935 users:(("ffmpeg",pid=1234,fd=6))\n';
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(80);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.equal(service.getStats(1).status, "failed");
    assert.equal(service.getStats(1).failures, 1);
    assert.match(String(db.lastError), /destination socket unhealthy/);
    assert.match(String(db.lastError), /CLOSE-WAIT/);
    assert.match(
      String(db.lastError),
      /socket_warning=RTMP socket CLOSE-WAIT on destination port 1935/,
    );
    assert.match(String(db.lastError), /socket_snapshot:/);
    assert.match(
      String(db.lastError),
      /CLOSE-WAIT peer=192\.178\.174\.134:1935/,
    );
    assert.match(String(db.lastError), /last_bitrate_kbps=3200/);
    assert.match(
      String(db.lastError),
      /Restarting output: RTMP socket CLOSE-WAIT on destination port 1935/,
    );

    service.jobs.shutdown();
  });

  // Only the input pull is connected: ffmpeg opened the stream from SRS and then
  // never got far enough to open the destination (2026-10-25 incident).
  const INPUT_ONLY_SS =
    'ESTAB 0 0 127.0.0.1:50100 127.0.0.1:21935 users:(("ffmpeg",pid=1234,fd=5))\n';
  const SRS_STREAM = {
    id: "vid-1",
    name: "stream-key",
    app: "live",
    vhost: "v",
    live_ms: 0,
    publish: { active: true },
    kbps: { recv_30s: 2638, send_30s: 5259 },
    clients: 3,
    video_frames: 292442,
    recv_bytes: 0,
    send_bytes: 0,
    video: {
      codec: "H264",
      profile: "Main",
      level: "3.1",
      width: 1280,
      height: 720,
    },
    audio: { codec: "AAC", sample_rate: 44100, channel: 2, profile: "LC" },
  };

  test("an output that never connected to its destination is reported as waiting for input data", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput: INPUT_ONLY_SS,
      fetchStreams: async () => [SRS_STREAM],
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    await sleep(100);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.match(
      String(db.lastError),
      /watchdog: ffmpeg received no input data; restarting process/,
    );
    assert.doesNotMatch(String(db.lastError), /destination socket unhealthy/);
    assert.match(
      String(db.lastError),
      /socket_warning=No input data: ffmpeg has written nothing/,
    );
    assert.match(String(db.lastError), /ESTAB peer=127\.0\.0\.1:21935/);
    assert.match(String(db.lastError), /input_source: live\/stream-key/);
    assert.match(
      String(db.lastError),
      /srs_stream: publish=active clients=3 recv_30s=2638kbps send_30s=5259kbps frames=292442 video=H264 1280x720 audio=AAC/,
    );
    const restart = diagnostics.events.find(
      (e) => e.event === "ffmpeg-restart",
    );
    assert.ok(restart);
    assert.match(restart.reason, /^No input data: /);
    assert.equal(restart.inputSource.stream, "live/stream-key");
    assert.equal(restart.inputSource.srs.publishing, true);
    assert.equal(restart.inputSource.srs.recvKbps, 2638);
    const warning = diagnostics.events.find(
      (e) => e.event === "ffmpeg-warning-started",
    );
    assert.ok(warning);
    assert.match(warning.message, /^No input data: /);

    service.jobs.shutdown();
  });

  const readerOf = (over: Record<string, unknown>) => ({
    id: "c1",
    ip: "127.0.0.1",
    name: "stream-key",
    tcUrl: "rtmp://127.0.0.1:1935/live",
    type: "rtmp-play",
    publish: false,
    alive: 47.2,
    send_bytes: 0,
    recv_bytes: 3539,
    kbps: { recv_30s: 0, send_30s: 0 },
    ...over,
  });

  test("the restart record lists each reader of the stream with what SRS sent it", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput: INPUT_ONLY_SS,
      fetchStreams: async () => [SRS_STREAM],
      fetchClients: async () => [
        readerOf({
          id: "c2",
          alive: 300,
          send_bytes: 18_874_368,
          kbps: { send_30s: 3100 },
        }),
        readerOf({ id: "c1" }),
        // Not readers of this stream: its publisher, another stream, another app.
        readerOf({ id: "p", publish: true, type: "rtmp-publish" }),
        readerOf({ id: "o", name: "other-key" }),
        readerOf({ id: "a", tcUrl: "rtmp://127.0.0.1:1935/internal" }),
      ],
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    await sleep(100);

    assert.match(
      String(db.lastError),
      /srs_readers: 2 playing\n {2}reader alive=47s sent=0B send_30s=0kbps/,
    );
    assert.match(
      String(db.lastError),
      / {2}reader alive=300s sent=18\.0MB send_30s=3100kbps/,
    );
    const restart = diagnostics.events.find(
      (e) => e.event === "ffmpeg-restart",
    );
    assert.ok(restart);
    assert.deepEqual(restart.inputSource.readers, {
      count: 2,
      list: [
        { aliveSec: 47, sendBytes: 0, sendKbps: 0 },
        { aliveSec: 300, sendBytes: 18_874_368, sendKbps: 3100 },
      ],
    });

    service.jobs.shutdown();
  });

  test("readers are capped in the record and counted", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput: INPUT_ONLY_SS,
      fetchStreams: async () => [SRS_STREAM],
      // The last in SRS's order has been sent the least, and must still be listed.
      fetchClients: async () =>
        Array.from({ length: 13 }, (_, i) =>
          readerOf({
            id: `c${i}`,
            alive: 100 + i,
            send_bytes: (13 - i) * 1000,
          }),
        ),
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    await sleep(100);

    assert.match(String(db.lastError), /srs_readers: 13 playing/);
    assert.equal(db.lastError?.match(/ {2}reader alive=/g)?.length, 10);
    assert.match(String(db.lastError), / {2}\.\.\. and 3 more/);
    assert.match(String(db.lastError), /reader alive=112s sent=1000B/);
    assert.doesNotMatch(String(db.lastError), /reader alive=100s/);

    service.jobs.shutdown();
  });

  test("streams and readers can fail independently", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput: INPUT_ONLY_SS,
      fetchStreams: async () => [SRS_STREAM],
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    await sleep(100);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.match(String(db.lastError), /srs_stream: publish=active/);
    assert.match(
      String(db.lastError),
      /srs_readers: unavailable \(SRS API unreachable\)/,
    );

    service.jobs.shutdown();
  });

  test("outputs found stuck together share one request to SRS", async (t) => {
    const procs = [new FakeFfmpeg(1234), new FakeFfmpeg(1235)];
    let spawned = 0;
    const db = makeDb();
    const first = rowOf(db, 1);
    const second = { ...first, id: 2, seq: 2, name: "Facebook" };
    db.getOutput = (id: number) =>
      id === 1 ? first : id === 2 ? second : null;
    db.listOutputsForPipeline = () => [first, second];
    db.listOutputs = () => [first, second];
    let streamCalls = 0;
    let clientCalls = 0;
    const createOutputService = await loadOutputService(
      t,
      () => procs[spawned++ % 2],
      {
        progressStallMs: 1e9,
        socketWarmupMs: 10,
        socketGraceMs: 20,
        ssOutput:
          'ESTAB 0 0 127.0.0.1:50100 127.0.0.1:21935 users:(("ffmpeg",pid=1234,fd=5))\n' +
          'ESTAB 0 0 127.0.0.1:50101 127.0.0.1:21935 users:(("ffmpeg",pid=1235,fd=5))\n',
        fetchStreams: async () => {
          streamCalls++;
          return [SRS_STREAM];
        },
        fetchClients: async () => {
          clientCalls++;
          return [];
        },
      },
    );
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    await service.start(2);
    await sleep(150);

    assert.deepEqual(procs[0].killSignals, ["SIGTERM"]);
    assert.deepEqual(procs[1].killSignals, ["SIGTERM"]);
    assert.deepEqual([streamCalls, clientCalls], [1, 1]);

    service.jobs.shutdown();
  });

  test("a destination socket lost after data was written keeps the destination wording", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput: INPUT_ONLY_SS,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(100);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.match(
      String(db.lastError),
      /destination socket unhealthy; restarting process/,
    );
    assert.match(
      String(db.lastError),
      /RTMP socket missing \(destination port 1935 not established\)/,
    );
    assert.doesNotMatch(String(db.lastError), /No input data/);

    service.jobs.shutdown();
  });

  test("the restart goes ahead and says so when SRS does not answer", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput: INPUT_ONLY_SS,
      fetchStreams: () => new Promise(() => {}),
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    await sleep(100);
    assert.deepEqual(proc.killSignals, [], "waits for SRS first");

    await sleep(2100);
    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.match(
      String(db.lastError),
      /srs_stream: unavailable \(no answer in 2000 ms\)/,
    );
    assert.equal(
      diagnostics.events.find((e) => e.event === "ffmpeg-restart")?.inputSource
        .srs.error,
      "no answer in 2000 ms",
    );

    service.jobs.shutdown();
  });

  test("the source of an SRT input is described by Goryu, the reader that lost most first", async (t) => {
    const reader = (secAgo: number, bytesSent: number, dropped: number) => ({
      connectedAt: Date.now() - secAgo * 1000,
      bytesSent,
      packetsDropped: dropped,
    });
    const restarted = async (srtRelay: ReturnType<typeof fakeSrtRelay>) => {
      const proc = new FakeFfmpeg();
      const db = makeDb("srt");
      const diagnostics = makeDiagnosticsSpy();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 1e9,
        socketWarmupMs: 10,
        socketGraceMs: 20,
        ssOutput: INPUT_ONLY_SS,
        srtRelay,
      });
      const service = createOutputService(
        db,
        makeReadyInputState(),
        diagnostics,
      );
      await service.start(1);
      await sleep(100);
      service.jobs.shutdown();
      t.mock.restoreAll();
      const event = diagnostics.events.find(
        (e) => e.event === "ffmpeg-restart",
      );
      return { text: String(db.lastError), source: event?.inputSource };
    };

    const up = await restarted(
      fakeSrtRelay({ readers: [reader(50, 4096, 0), reader(20, 2048, 7)] }),
    );
    assert.match(up.text, /input_source: live\/stream-key/);
    assert.match(
      up.text,
      /goryu_stream: publish=active legs=2 recv=6012kbps last_packet_age=0s/,
    );
    assert.match(
      up.text,
      /goryu_readers: 2 attached\n {2}reader alive=20s sent=2\.0KB dropped=7\n {2}reader alive=50s sent=4\.0KB dropped=0/,
    );
    assert.doesNotMatch(up.text, /srs_/);
    assert.equal(up.source.goryu.recvKbps, 6012);
    assert.equal(up.source.readers.count, 2);

    const down = await restarted(fakeSrtRelay({ error: "ECONNREFUSED" }));
    assert.match(down.text, /goryu_stream: unavailable \(ECONNREFUSED\)/);
    assert.equal(down.source.goryu.error, "ECONNREFUSED");
  });

  test("an output stopped while the watchdog waits for SRS is not killed again", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput: INPUT_ONLY_SS,
      fetchStreams: () => sleep(150).then(() => [SRS_STREAM]),
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    await sleep(80);
    rowOf(db, 1).desiredState = "stopped";
    await service.stopAndWait(1);
    const signals = [...proc.killSignals];
    await sleep(250);

    assert.deepEqual(proc.killSignals, signals);
    assert.doesNotMatch(db.lastError ?? "", /watchdog/);

    service.jobs.shutdown();
  });

  test("the progress watchdog restart records the input source too", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      fetchStreams: async () => [SRS_STREAM],
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(80);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.match(
      String(db.lastError),
      /watchdog: ffmpeg output stalled; restarting process/,
    );
    assert.match(String(db.lastError), /input_source: live\/stream-key/);
    assert.match(String(db.lastError), /srs_stream: publish=active/);

    service.jobs.shutdown();
  });

  // The health poll asks whether a watchdog found an output's input stuck, so it can
  // re-check the input's media (an encoder that keeps sending after its source is gone).
  test("a no-input-data restart is recorded as an input fault, once", async (t) => {
    const proc = new FakeFfmpeg();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput: INPUT_ONLY_SS,
      fetchStreams: async () => [SRS_STREAM],
    });
    const service = createOutputService(makeDb(), makeReadyInputState());

    assert.equal(
      service.takeInputFault(1),
      false,
      "nothing before a watchdog fires",
    );
    await service.start(1);
    await sleep(100);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.equal(service.takeInputFault(2), false, "another pipeline has none");
    assert.equal(service.takeInputFault(1), true);
    assert.equal(service.takeInputFault(1), false, "taking it clears it");

    service.jobs.shutdown();
  });

  test("a progress stall restart is recorded as an input fault", async (t) => {
    const proc = new FakeFfmpeg();
    const createOutputService = await loadOutputService(t, proc);
    const service = createOutputService(makeDb(), makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(80);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.equal(service.takeInputFault(1), true);

    service.jobs.shutdown();
  });

  test("a destination socket restart is not an input fault", async (t) => {
    const proc = new FakeFfmpeg();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput:
        'CLOSE-WAIT 57 0 10.160.0.30:47178 192.178.174.134:1935 users:(("ffmpeg",pid=1234,fd=6))\n',
    });
    const service = createOutputService(makeDb(), makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(80);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.equal(service.takeInputFault(1), false);

    service.jobs.shutdown();
  });

  test("an input fault older than 30 s is dropped, not acted on at the next connect", async (t) => {
    const proc = new FakeFfmpeg();
    const createOutputService = await loadOutputService(t, proc);
    const service = createOutputService(makeDb(), makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(80);
    assert.deepEqual(proc.killSignals, ["SIGTERM"]);

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 31_000 });
    assert.equal(service.takeInputFault(1), false);
    service.jobs.shutdown();
  });

  test("ignores local RTMP outputs in socket watchdog", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    rowOf(db, 1).url = "rtmp://localhost/live/downstream";
    const ssOutput =
      'CLOSE-WAIT 0 0 127.0.0.1:50100 127.0.0.1:1935 users:(("ffmpeg",pid=1234,fd=5))\n';
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(80);

    assert.equal(service.getStats(1).warningReason, null);
    assert.deepEqual(proc.killSignals, []);
    assert.equal(db.lastError, null);

    service.jobs.shutdown();
  });

  test("ignores IPv6 localhost RTMP outputs in socket watchdog", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    rowOf(db, 1).url = "rtmp://[::1]:1935/live/downstream";
    const ssOutput =
      'CLOSE-WAIT 0 0 [::1]:50100 [::1]:1935 users:(("ffmpeg",pid=1234,fd=5))\n';
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(80);

    assert.equal(service.getStats(1).warningReason, null);
    assert.deepEqual(proc.killSignals, []);
    assert.equal(db.lastError, null);

    service.jobs.shutdown();
  });

  test("keeps RTMP output healthy when remote destination socket is established", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const ssOutput =
      'ESTAB 0 0 10.160.0.30:50532 192.178.174.134:1935 users:(("ffmpeg",pid=1234,fd=6))\n';
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 500,
      socketWarmupMs: 10,
      socketGraceMs: 20,
      ssOutput,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    await sleep(40);

    assert.equal(service.getStats(1).warningReason, null);
    assert.deepEqual(proc.killSignals, []);

    service.jobs.shutdown();
  });
});

describe("output ffmpeg environment", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  test("spawns ffmpeg without the app secrets in its environment", async (t) => {
    const saved = process.env.BUNRYU_DASHBOARD_PASSWORD;
    process.env.BUNRYU_DASHBOARD_PASSWORD = "not-for-ffmpeg";
    t.after(() => {
      if (saved === undefined) delete process.env.BUNRYU_DASHBOARD_PASSWORD;
      else process.env.BUNRYU_DASHBOARD_PASSWORD = saved;
    });
    const proc = new FakeFfmpeg();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(makeDb(), makeReadyInputState());

    await service.start(1);

    const env = lastSpawnOptions?.env;
    assert.ok(env, "ffmpeg must be spawned with an explicit environment");
    assert.equal(env.BUNRYU_DASHBOARD_PASSWORD, undefined);
    assert.equal(env.PATH, process.env.PATH);

    service.jobs.shutdown();
  });
});

describe("output stop/start race", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  test("restarts an output when start arrives while a stop kill is in flight", async (t) => {
    const procs: ManualExitFfmpeg[] = [];
    const spawnNext = () => {
      const proc = new ManualExitFfmpeg(1000 + procs.length);
      procs.push(proc);
      return proc;
    };
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(t, spawnNext, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    assert.equal(procs.length, 1);
    assert.equal(service.getStats(1).status, "running");

    // Operator clicks Stop: desiredState flips first (API order), then the
    // kill is issued. The process has not exited yet.
    output.desiredState = "stopped";
    service.stop(1);
    assert.deepEqual(procs[0].killSignals, ["SIGTERM"]);
    assert.equal(service.getStats(1).status, "running");

    // Operator clicks Start again before ffmpeg finishes dying. start()
    // still sees status 'running' and returns without spawning.
    output.desiredState = "running";
    await service.start(1);
    assert.equal(procs.length, 1);

    // The old process now exits from the SIGTERM. The requested-stop exit
    // must notice desiredState is 'running' again and respawn.
    procs[0].exit();
    await sleep(30);

    assert.equal(
      procs.length,
      2,
      "a replacement ffmpeg should have been spawned",
    );
    assert.equal(service.getStats(1).status, "running");
    assert.equal(service.getStats(1).failures, 0);

    service.jobs.shutdown();
  });

  test("does not restart when the output stays stopped", async (t) => {
    const procs: ManualExitFfmpeg[] = [];
    const spawnNext = () => {
      const proc = new ManualExitFfmpeg(1000 + procs.length);
      procs.push(proc);
      return proc;
    };
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(t, spawnNext, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    output.desiredState = "stopped";
    service.stop(1);
    procs[0].exit();
    await sleep(30);

    assert.equal(procs.length, 1);
    assert.equal(service.getStats(1).status, "stopped");

    service.jobs.shutdown();
  });

  test("stopping during a retry backoff (no live process) still records a stopped marker", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    // Simulate ffmpeg crashing on its own (not via kill()) — the close
    // handler records a 'crash' entry, clears `processes`, and schedules
    // a retry a second or two out. No SIGTERM was sent, so this differs
    // from the SIGTERM-in-flight race covered above.
    proc.emit("close", 1, null);

    assert.equal(db.lastErrorKind, "crash");
    assert.equal(service.getStats(1).status, "failed");

    // Operator clicks Stop while the output sits in that retry-backoff
    // gap — there's no live process for service.stop() to kill, so the
    // close handler (which normally writes the 'stopped' marker) never
    // runs. stop() must record it directly, or the crash above stays
    // the newest history entry forever and keeps showing as current.
    output.desiredState = "stopped";
    service.stop(1);

    assert.equal(service.getStats(1).status, "stopped");
    assert.equal(db.lastErrorKind, "stopped");
    assert.match(String(db.lastError), /\n$/);

    service.jobs.shutdown();
  });

  test("an audio transcode logs how FFmpeg read its input once; a copy logs nothing", async (t) => {
    const block = [
      "Input #0, mpegts, from 'srt://127.0.0.1:10008?streamid=key08_secret':\n",
      "  Stream #0:1[0x101]: Audio: aac (LC), 48000 Hz, stereo, fltp, 130 kb/s\n",
      "Stream mapping:\n",
      "Press [q] to stop, [?] for help\n",
      "Input #0, mpegts, from again:\n",
    ];
    const infoLines = async (audioEncoding: string) => {
      const proc = new FakeFfmpeg();
      const db = makeDb();
      const output = db.getOutput(1);
      assert.ok(output);
      output.audioEncoding = audioEncoding;
      const diagnostics = makeDiagnosticsSpy();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 60_000,
      });
      const service = createOutputService(
        db,
        makeReadyInputState(),
        diagnostics,
      );
      await service.start(1);
      proc.stderr.write(block.join(""));
      await sleep(10);
      service.jobs.shutdown();
      return diagnostics.events.filter((e) => e.event === "ffmpeg-input-info");
    };

    const transcode = await infoLines("0");
    assert.equal(transcode.length, 1);
    assert.equal(transcode[0].outputId, 1);
    assert.deepEqual(transcode[0].lines, [
      "Input #0, mpegts, from '<input>':",
      "  Stream #0:1[0x101]: Audio: aac (LC), 48000 Hz, stereo, fltp, 130 kb/s",
      "Stream mapping:",
    ]);
    assert.equal((await infoLines("copy")).length, 0);
  });

  test("stopping after repeated failed attempts records the count and the last failure", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    for (let i = 0; i < 5; i++) {
      proc.stderr.write(
        "Connection to tcp://youtube.example:1935 failed: Connection refused\n",
      );
      await sleep(5);
      proc.emit("close", 1, null);
    }
    assert.equal(service.getStats(1).failures, 5);

    output.desiredState = "stopped";
    service.stop(1);

    const stop = lastOf(db.errorRecords);
    assert.ok(stop);
    assert.equal(stop.kind, "stopped");
    assert.equal(stop.failedAttempts, 5);
    assert.equal(
      stop.message,
      "Stopped after 5 failed attempts. Last error: Connection to tcp://youtube.example:1935 failed: Connection refused",
    );

    service.jobs.shutdown();
  });

  test("stopping after fewer failed attempts is a plain stop", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    for (let i = 0; i < 4; i++) {
      proc.emit("close", 1, null);
    }

    output.desiredState = "stopped";
    service.stop(1);

    const stop = lastOf(db.errorRecords);
    assert.ok(stop);
    assert.equal(stop.kind, "stopped");
    assert.equal(stop.failedAttempts, undefined);
    assert.equal(stop.message, "");

    service.jobs.shutdown();
  });

  test("a run that stays up for a minute breaks the streak of failed attempts", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(
      t,
      () => {
        const proc = new FakeFfmpeg(1000 + procs.length);
        procs.push(proc);
        return proc;
      },
      { progressStallMs: 1e9, socketWarmupMs: 1e9 },
    );
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    for (const delayMs of [1000, 2000, 4000, 8000]) {
      lastOf(procs).emit("close", 1, null);
      t.mock.timers.tick(delayMs);
      await settle();
    }

    // The fifth attempt runs for over a minute before it dies, then one more
    // quick failure: the streak restarts, so 4 + 1 does not reach 5.
    t.mock.timers.tick(61_000);
    lastOf(procs).emit("close", 1, null);
    t.mock.timers.tick(1000);
    await settle();
    lastOf(procs).emit("close", 1, null);

    output.desiredState = "stopped";
    service.stop(1);
    await settle();

    assert.equal(lastOf(db.errorRecords).kind, "stopped");
    assert.equal(lastOf(db.errorRecords).failedAttempts, undefined);

    service.jobs.shutdown();
  });

  test("getStats reports when the next retry is due, and nothing once it ran or was stopped", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const createOutputService = await loadOutputService(
      t,
      () => {
        const proc = new FakeFfmpeg(1000 + procs.length);
        procs.push(proc);
        return proc;
      },
      { progressStallMs: 1e9, socketWarmupMs: 1e9 },
    );
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const db = makeDb();
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    assert.equal(service.getStats(1).nextRetryAtMs, null);

    lastOf(procs).emit("close", 1, null);
    assert.equal(service.getStats(1).nextRetryAtMs, 1_000_000 + 1000);

    t.mock.timers.tick(1000);
    await settle();
    assert.equal(procs.length, 2, "the retry spawned");
    assert.equal(service.getStats(1).nextRetryAtMs, null);

    lastOf(procs).emit("close", 1, null);
    assert.equal(service.getStats(1).nextRetryAtMs, 1_001_000 + 2000);
    rowOf(db, 1).desiredState = "stopped";
    service.stop(1);
    assert.equal(service.getStats(1).nextRetryAtMs, null);

    service.jobs.shutdown();
  });

  test("the retry delay starts over after a run that stayed up", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(
      t,
      () => {
        const proc = new FakeFfmpeg(1000 + procs.length);
        procs.push(proc);
        return proc;
      },
      { progressStallMs: 1e9, socketWarmupMs: 1e9 },
    );
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const service = createOutputService(
      makeDb(),
      makeReadyInputState(),
      diagnostics,
    );

    await service.start(1);
    // Five quick failures walk the back-off up to its 16 s cap...
    for (const delayMs of [1000, 2000, 4000, 8000, 16000]) {
      lastOf(procs).emit("close", 1, null);
      t.mock.timers.tick(delayMs);
      await settle();
    }
    // ...then a run that stays up for two minutes before dropping.
    t.mock.timers.tick(120_000);
    lastOf(procs).emit("close", 1, null);
    await settle();

    const retries = diagnostics.events.filter(
      (e) => e.event === "ffmpeg-retry-scheduled",
    );
    assert.equal(retries.length, 6);
    assert.ok(
      retries[4].delayMs > 8000,
      "the fifth quick failure waits the longest",
    );
    assert.ok(
      retries[5].delayMs <= 1000,
      `a drop after a stable run must retry fast, got ${retries[5].delayMs} ms`,
    );
    assert.equal(
      service.getStats(1).failures,
      6,
      "failures still counts every exit",
    );

    service.jobs.shutdown();
  });

  test("retry delays are shortened by up to a quarter at random", async (t) => {
    const proc = new FakeFfmpeg();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      random: 0.999,
    });
    const service = createOutputService(
      makeDb(),
      makeReadyInputState(),
      diagnostics,
    );

    await service.start(1);
    proc.emit("close", 1, null);

    const retry = diagnostics.events.find(
      (e) => e.event === "ffmpeg-retry-scheduled",
    );
    assert.ok(retry);
    assert.equal(retry.delayMs, 750);

    service.jobs.shutdown();
  });

  test("an output left with nothing driving it is started again by the backstop", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(
      t,
      () => {
        const proc = new FakeFfmpeg(1000 + procs.length);
        procs.push(proc);
        return proc;
      },
      { progressStallMs: 1e9, socketWarmupMs: 1e9 },
    );
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    // The retry's start throws (a transient DB error), which leaves the
    // output desired-running with no process and no timer.
    const getPipeline = db.getPipeline;
    db.getPipeline = () => {
      db.getPipeline = getPipeline;
      throw new Error("database is locked");
    };
    procs[0].emit("close", 1, null);
    await sleep(1500);

    assert.equal(
      procs.length,
      2,
      "the backstop must start the orphaned output",
    );
    assert.ok(diagnostics.events.some((e) => e.event === "job-start-failed"));
    assert.ok(
      diagnostics.events.some((e) => e.event === "job-restarted-by-backstop"),
    );

    service.jobs.shutdown();
  });

  test("a start that fails before spawning leaves one History record per episode", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const db = makeDb();
    const createOutputService = await loadOutputService(
      t,
      () => {
        const proc = new FakeFfmpeg(1000 + procs.length);
        procs.push(proc);
        return proc;
      },
      { progressStallMs: 1e9, socketWarmupMs: 1e9 },
    );
    const service = createOutputService(db, makeReadyInputState());
    const started = () =>
      db.errorRecords.filter((r) => /^Start failed/.test(r.message));
    const watchdog = () =>
      db.errorRecords.filter((r) => /^Watchdog: /.test(r.message));

    await service.start(1);
    const getPipeline = db.getPipeline;
    db.getPipeline = () => {
      throw new Error("database is locked");
    };
    procs[0].emit("close", 1, null);
    // The retry fails, then the backstop kicks and fails again, repeatedly.
    await sleep(1700);

    assert.equal(
      started().length,
      1,
      "every failed attempt must not add a record",
    );
    assert.equal(started()[0].kind, "crash");
    assert.match(started()[0].message, /database is locked/);
    assert.equal(watchdog().length, 1);
    assert.equal(watchdog()[0].kind, "warning");

    // Once it spawns again the episode is over: the next one is recorded.
    db.getPipeline = getPipeline;
    await sleep(400);
    assert.equal(
      procs.length,
      2,
      "the backstop must start the output once it can",
    );
    db.getPipeline = () => {
      throw new Error("database is locked");
    };
    procs[1].emit("close", 1, null);
    // Its retry waits 2 s: the second quick failure in a row.
    await sleep(2400);

    assert.equal(started().length, 2);

    service.jobs.shutdown();
  });

  test("stopping a live attempt after repeated failed attempts records the count and the last failure", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(
      t,
      () => {
        const proc = new FakeFfmpeg(1000 + procs.length);
        procs.push(proc);
        return proc;
      },
      { progressStallMs: 60_000 },
    );
    // Only timeouts are mocked, so the retry back-off (1, 2, 4, 8 s) can be
    // stepped through instantly; setImmediate still lets the retry's awaits settle.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    for (const delayMs of [1000, 2000, 4000, 8000]) {
      lastOf(procs).stderr.write("Connection refused\n");
      await settle();
      lastOf(procs).emit("close", 1, null);
      t.mock.timers.tick(delayMs);
      await settle();
    }
    // The fifth attempt fails too and the sixth is running when Stop is pressed.
    lastOf(procs).stderr.write("Connection refused\n");
    await settle();
    lastOf(procs).emit("close", 1, null);
    t.mock.timers.tick(16_000);
    await settle();
    assert.equal(procs.length, 6);
    assert.equal(service.getStats(1).status, "running");
    assert.equal(service.getStats(1).failures, 5);

    output.desiredState = "stopped";
    service.stop(1);
    await settle();

    assert.deepEqual(lastOf(procs).killSignals, ["SIGTERM"]);
    const stop = lastOf(db.errorRecords);
    assert.ok(stop);
    assert.equal(stop.kind, "stopped");
    assert.equal(stop.failedAttempts, 5);
    assert.equal(
      stop.message,
      "Stopped after 5 failed attempts. Last error: Connection refused",
    );
    assert.equal(service.getStats(1).status, "stopped");

    service.jobs.shutdown();
  });

  test("stopping an output that recovered and has stayed up for a minute is a plain stop", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(
      t,
      () => {
        const proc = new FakeFfmpeg(1000 + procs.length);
        procs.push(proc);
        return proc;
      },
      { progressStallMs: 1e9, socketWarmupMs: 1e9 },
    );
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    for (const delayMs of [1000, 2000, 4000, 8000, 16_000]) {
      lastOf(procs).emit("close", 1, null);
      t.mock.timers.tick(delayMs);
      await settle();
    }

    // The sixth attempt connects and runs healthily; the failed attempts are
    // behind it.
    assert.equal(procs.length, 6);
    t.mock.timers.tick(61_000);

    output.desiredState = "stopped";
    service.stop(1);
    await settle();

    assert.equal(lastOf(db.errorRecords).kind, "stopped");
    assert.equal(lastOf(db.errorRecords).failedAttempts, undefined);

    service.jobs.shutdown();
  });

  test("stopping an output with pending stderr records it as a stopped-kind diagnostic entry", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stderr.write("Connection stuck, retrying handshake...\n");
    await sleep(15);

    output.desiredState = "stopped";
    service.stop(1);
    await sleep(15);

    assert.equal(service.getStats(1).status, "stopped");
    assert.equal(db.lastErrorKind, "stopped");
    assert.match(String(db.lastError), /Connection stuck, retrying handshake/);

    service.jobs.shutdown();
  });

  test("stopping a clean output still records an empty stopped-kind marker", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    await sleep(15);

    output.desiredState = "stopped";
    service.stop(1);
    await sleep(15);

    // Written unconditionally (even with no stderr) so it becomes the
    // newest history entry and immediately supersedes any earlier crash,
    // instead of leaving a stale crash as the "current" error.
    assert.equal(service.getStats(1).status, "stopped");
    assert.equal(db.lastErrorKind, "stopped");
    assert.match(String(db.lastError), /\n$/);

    service.jobs.shutdown();
  });

  test("shutdown does not record diagnostic entries even with pending stderr", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stderr.write("some routine warning\n");
    await sleep(15);

    service.jobs.shutdown();
    await sleep(15);

    assert.equal(db.lastError, null);
  });
});

describe("output service control surface", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  test("a high-memory episode is recorded once, in the output History, when it clears", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
      memoryLimitMb: 200,
    });
    let rssKb = 150000; // ~73% of the 200MB limit
    const originalReadFileSync = fs.readFileSync;
    t.mock.method(
      fs,
      "readFileSync",
      (filePath: unknown, ...rest: unknown[]) => {
        if (String(filePath) === `/proc/${proc.pid}/status`) {
          return `VmRSS:  ${rssKb} kB\n`;
        }
        return passthrough(originalReadFileSync)(filePath, ...rest);
      },
    );
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    await sleep(40);
    assert.match(service.getStats(1).warningReason || "", /High memory usage/);
    assert.equal(
      db.errorRecords.length,
      0,
      "nothing is recorded while the episode is open",
    );

    rssKb = 50000; // ~24% of the limit: the episode ends
    await sleep(40);
    assert.deepEqual(
      db.errorRecords.map((r) => r.kind),
      ["warning"],
    );
    assert.match(
      db.errorRecords[0].message,
      /High memory usage: \d+MB.*lasted \d+s\)/,
    );
    assert.deepEqual(
      diagnostics.events
        .filter((e) => e.event.startsWith("ffmpeg-warning-"))
        .map((e) => [e.event, e.kind]),
      [
        ["ffmpeg-warning-started", "memory"],
        ["ffmpeg-warning-ended", "memory"],
      ],
    );

    // An episode still open when the process stops is closed on exit, and a
    // second one inside the 10 min limit is not recorded as another warning.
    rssKb = 150000;
    await sleep(40);
    output.desiredState = "stopped";
    service.stop(1);
    await sleep(15);
    assert.equal(db.errorRecords.filter((r) => r.kind === "warning").length, 1);
    const ended = diagnostics.events.filter(
      (e) => e.event === "ffmpeg-warning-ended",
    );
    assert.equal(lastOf(ended).reason, "ended with ffmpeg exit");

    service.jobs.shutdown();
  });

  test("an unhealthy destination socket episode that clears by itself is recorded", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 1e9,
      ssOutput:
        'CLOSE-WAIT 57 0 10.160.0.30:47178 192.178.174.134:1935 users:(("ffmpeg",pid=1234,fd=6))\n',
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    await sleep(80);
    assert.match(String(service.getStats(1).warningReason), /CLOSE-WAIT/);
    assert.equal(db.errorRecords.length, 0);

    await service.stopAndWait(1);
    const warning = db.errorRecords.find((r) => r.kind === "warning");
    assert.ok(warning);
    assert.match(
      warning.message,
      /Destination socket unhealthy: .*CLOSE-WAIT.*lasted/,
    );
    assert.ok(
      diagnostics.events.some((e) => e.event === "ffmpeg-warning-started"),
    );
    assert.ok(
      diagnostics.events.some((e) => e.event === "ffmpeg-warning-ended"),
    );

    service.jobs.shutdown();
  });

  test("a media clock running-fast episode is recorded when pacing returns to realtime", async (t) => {
    const clock = { now: Date.now() };
    t.mock.method(Date, "now", () => clock.now);
    const proc = new FakeFfmpeg();
    const db = makeDb("srt");
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    let outTimeUs = 1_000_000;
    const progress = async (wallMs: number, mediaUs: number) => {
      clock.now += wallMs;
      outTimeUs += mediaUs;
      proc.stdout.write(`out_time_ms=${outTimeUs}\n`);
      await sleep(10);
    };
    await progress(0, 0);
    for (let i = 0; i < 12; i++) await progress(1000, 2_000_000);
    assert.match(String(service.getStats(1).warningReason), /running fast/);
    assert.equal(db.errorRecords.length, 0);

    await progress(1000, 1_000_000);
    assert.equal(service.getStats(1).warningReason, null);
    assert.deepEqual(
      db.errorRecords.map((r) => r.kind),
      ["warning"],
    );
    assert.match(
      db.errorRecords[0].message,
      /media clock is running fast.*lasted/,
    );

    service.jobs.shutdown();
  });

  test("the card shows the last measured bitrate, and none while FFmpeg reports N/A or 0", async (t) => {
    const proc = new FakeFfmpeg();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
    });
    const service = createOutputService(makeDb("srt"), makeReadyInputState());

    await service.start(1);
    const bitrate = async (value: number | string) => {
      proc.stdout.write(`bitrate=${value}\n`);
      await sleep(10);
      return service.getStats(1).bitrateKbps;
    };
    assert.equal(await bitrate("3200.5kbits/s"), 3200.5);
    assert.equal(await bitrate("N/A"), null);
    assert.equal(await bitrate("4100.0kbits/s"), 4100);
    assert.equal(await bitrate("0.0kbits/s"), null);
    assert.equal(await bitrate("garbage"), null);

    service.jobs.shutdown();
  });

  test("a total_size that goes back or is N/A is not progress, so the stall error keeps the largest", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb("srt");
    const createOutputService = await loadOutputService(t, proc);
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    proc.stdout.write("total_size=8192\nout_time_ms=1000000\n");
    proc.stdout.write("total_size=4096\ntotal_size=N/A\nout_time_ms=500000\n");

    await sleep(80);

    assert.deepEqual(proc.killSignals, ["SIGTERM"]);
    assert.match(String(db.lastError), /last_total_size=8192/);
    assert.match(String(db.lastError), /last_out_time_us=1000000/);

    service.jobs.shutdown();
  });

  test("a media clock that stops for 15 s shows a stalled warning with its age", async (t) => {
    const clock = { now: Date.now() };
    t.mock.method(Date, "now", () => clock.now);
    const proc = new FakeFfmpeg();
    // The mocked clock jumps 16 s, past the default 15 s socket warm-up, so the
    // watchdog's next 10 ms tick would run the socket check and, on a host where `ss`
    // answers before the last assertion, show "RTMP socket missing" instead of the
    // timing warning under test. Keep the socket check out of this test.
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      socketWarmupMs: 1e9,
      ssOutput: "",
    });
    const service = createOutputService(makeDb("srt"), makeReadyInputState());

    await service.start(1);
    proc.stdout.write("out_time_ms=1000000\n");
    await sleep(10);
    clock.now += 14_000;
    assert.equal(service.getStats(1).warningReason, null);
    clock.now += 2_000;
    assert.match(
      String(service.getStats(1).warningReason),
      /FFmpeg media progress has stalled for 16s\./,
    );
    proc.stdout.write("out_time_ms=2000000\n");
    await sleep(10);
    assert.equal(service.getStats(1).warningReason, null);

    service.jobs.shutdown();
  });

  test("the card shows one warning at a time: socket, then memory, then timing, then falling behind", async (t) => {
    const clock = { now: Date.now() };
    t.mock.method(Date, "now", () => clock.now);
    const proc = new FakeFfmpeg();
    const healthySocket =
      'ESTAB 0 0 10.160.0.30:47178 192.178.174.134:1935 users:(("ffmpeg",pid=1234,fd=6))\n';
    const closingSocket = healthySocket.replace("ESTAB", "CLOSE-WAIT");
    const options = {
      progressStallMs: 1e9,
      socketWarmupMs: 10,
      socketGraceMs: 1e9,
      memoryLimitMb: 200,
      ssOutput: healthySocket,
    };
    let rssKb = 10_000;
    const originalReadFileSync = fs.readFileSync;
    t.mock.method(
      fs,
      "readFileSync",
      (filePath: unknown, ...rest: unknown[]) =>
        String(filePath) === `/proc/${proc.pid}/status`
          ? `VmRSS:  ${rssKb} kB\n`
          : passthrough(originalReadFileSync)(filePath, ...rest),
    );
    const createOutputService = await loadOutputService(t, proc, options);
    const service = createOutputService(makeDb("srt"), makeReadyInputState());
    const reason = () => service.getStats(1).warningReason;

    await service.start(1);
    proc.stdout.write("total_size=4096\n");
    let outTimeUs = 1_000_000;
    const progress = async (wallMs: number, mediaUs: number) => {
      clock.now += wallMs;
      outTimeUs += mediaUs;
      proc.stdout.write(`out_time_ms=${outTimeUs}\n`);
      await sleep(5);
    };
    await progress(0, 0);
    assert.equal(reason(), null);

    // Running at half speed for a minute and a bit: falling behind.
    for (let i = 0; i < 70; i++) await progress(1000, 500_000);
    assert.match(String(reason()), /falling behind/);

    // Progress stops for 16 s: the stall shows instead.
    clock.now += 16_000;
    assert.match(String(reason()), /FFmpeg media progress has stalled for 16s/);

    // High memory outranks the stall.
    rssKb = 150_000;
    await sleep(40);
    assert.match(String(reason()), /High memory usage/);

    // A closing destination socket outranks everything.
    options.ssOutput = closingSocket;
    await sleep(40);
    assert.match(String(reason()), /CLOSE-WAIT/);

    // And each one gives way to the next as it clears.
    options.ssOutput = healthySocket;
    await sleep(40);
    assert.match(String(reason()), /High memory usage/);
    rssKb = 10_000;
    await sleep(40);
    assert.match(String(reason()), /FFmpeg media progress has stalled/);

    service.jobs.shutdown();
  });

  describe("falling behind realtime", () => {
    // Feeds -progress lines on a fake clock: `wallMs` of wall time passes and
    // the output's media clock advances by `mediaUs`.
    async function setup(t: TestContext) {
      const clock = { now: Date.now() };
      t.mock.method(Date, "now", () => clock.now);
      const proc = new FakeFfmpeg();
      const db = makeDb("srt");
      const diagnostics = makeDiagnosticsSpy();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 1e9,
        socketWarmupMs: 1e9,
      });
      const service = createOutputService(
        db,
        makeReadyInputState(),
        diagnostics,
      );
      await service.start(1);
      let outTimeUs = 1_000_000;
      const progress = async (wallMs: number, mediaUs: number) => {
        clock.now += wallMs;
        outTimeUs += mediaUs;
        proc.stdout.write(`out_time_ms=${outTimeUs}\n`);
        await sleep(5);
      };
      await progress(0, 0);
      return { service, db, diagnostics, progress, clock };
    }

    test("two slow 30 s windows raise a warning, and one good window clears it", async (t) => {
      const { service, db, diagnostics, progress } = await setup(t);

      for (let i = 0; i < 70; i++) await progress(1000, 500_000);
      assert.match(
        String(service.getStats(1).warningReason),
        /0\.50x realtime.*falling behind/,
      );
      assert.ok(
        diagnostics.events.some(
          (e) =>
            e.event === "ffmpeg-warning-started" && e.kind === "falling-behind",
        ),
      );
      assert.equal(
        db.errorRecords.length,
        0,
        "recorded when it ends, not when it starts",
      );

      for (let i = 0; i < 65; i++) await progress(1000, 1_000_000);
      assert.equal(service.getStats(1).warningReason, null);
      assert.deepEqual(
        db.errorRecords.map((r) => r.kind),
        ["warning"],
      );
      assert.match(db.errorRecords[0].message, /falling behind.*lasted/);

      service.jobs.shutdown();
    });

    test("reports when the warning started, and nothing once it clears", async (t) => {
      const { service, progress, clock } = await setup(t);
      const startedAt = clock.now;
      assert.equal(service.getStats(1).warningSinceMs, null);

      for (let i = 0; i < 70; i++) await progress(1000, 500_000);
      // The second slow window closed 60 s after the first sample.
      assert.equal(service.getStats(1).warningSinceMs, startedAt + 60_000);

      for (let i = 0; i < 65; i++) await progress(1000, 1_000_000);
      assert.equal(service.getStats(1).warningSinceMs, null);
      service.jobs.shutdown();
    });

    test("reports the speed of each finished window, skipping the first after a start", async (t) => {
      const { service, progress } = await setup(t);
      assert.equal(service.getStats(1).speed, null);

      // First 30 s window (probe data reads fast after a start): not reported.
      for (let i = 0; i < 30; i++) await progress(1000, 2_000_000);
      assert.equal(service.getStats(1).speed, null);

      for (let i = 0; i < 30; i++) await progress(1000, 500_000);
      assert.equal(service.getStats(1).speed, 0.5);

      // Above realtime (a backlog draining) is reported as well.
      for (let i = 0; i < 30; i++) await progress(1000, 1_200_000);
      assert.equal(service.getStats(1).speed, 1.2);
      service.jobs.shutdown();
    });

    test("the speed is dropped once progress pauses", async (t) => {
      const { service, progress, clock } = await setup(t);
      for (let i = 0; i < 61; i++) await progress(1000, 1_000_000);
      assert.equal(service.getStats(1).speed, 1);

      clock.now += 11_000;
      assert.equal(service.getStats(1).speed, null);
      await progress(0, 1_000_000);
      assert.equal(service.getStats(1).speed, null, "the window restarted");
      service.jobs.shutdown();
    });

    test("one slow window (a brief input hiccup) does not warn", async (t) => {
      const { service, progress } = await setup(t);

      for (let i = 0; i < 30; i++) await progress(1000, 500_000);
      for (let i = 0; i < 90; i++) await progress(1000, 1_000_000);

      assert.equal(service.getStats(1).warningReason, null);
      service.jobs.shutdown();
    });

    test("realtime pacing never warns", async (t) => {
      const { service, diagnostics, progress } = await setup(t);

      for (let i = 0; i < 120; i++) await progress(1000, 1_000_000);

      assert.equal(service.getStats(1).warningReason, null);
      assert.ok(!diagnostics.events.some((e) => e.kind === "falling-behind"));
      service.jobs.shutdown();
    });

    test("a long gap in progress ends the warning instead of leaving it stale", async (t) => {
      const { service, progress } = await setup(t);

      for (let i = 0; i < 70; i++) await progress(1000, 500_000);
      assert.match(String(service.getStats(1).warningReason), /falling behind/);

      // Nothing advances for a minute (input down, stall watchdog's case),
      // then media flows again: the old slow windows no longer apply.
      await progress(60_000, 1_000_000);
      assert.equal(service.getStats(1).warningReason, null);
      service.jobs.shutdown();
    });
  });

  test("start() throws for an unknown output id and never spawns", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await assert.rejects(() => service.start(99), /Output not found/);
    assert.equal(service.getStats(99).status, "stopped");

    service.jobs.shutdown();
  });

  test("start() throws for an invalid destination URL and never spawns", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    rowOf(db, 1).url = "not-a-url";
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await assert.rejects(() => service.start(1), /Invalid output URL/);
    assert.equal(service.getStats(1).status, "stopped");

    service.jobs.shutdown();
  });

  test("start() does not spawn while the input is not ready, and getStats stays stopped", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const notReady = {
      isReady: () => false,
      isHighRes: () => false,
    } as unknown as InputState;
    const service = createOutputService(db, notReady);

    await service.start(1);

    assert.equal(service.getStats(1).status, "stopped");
    assert.equal(service.getStats(1).pid, null);

    service.jobs.shutdown();
  });

  test("a second concurrent start() while one is already running does not spawn twice", async (t) => {
    let spawnCount = 0;
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, () => {
      spawnCount++;
      return proc;
    });
    const service = createOutputService(db, makeReadyInputState());

    await Promise.all([service.start(1), service.start(1)]);

    assert.equal(spawnCount, 1);
    assert.equal(service.getStats(1).status, "running");

    service.jobs.shutdown();
  });

  test("getStats for an output that was never started returns stopped defaults", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    const stats = service.getStats(1);
    assert.deepEqual(stats, {
      status: "stopped",
      pid: null,
      bitrateKbps: null,
      startedAtMs: null,
      failures: 0,
      nextRetryAtMs: null,
      warningReason: null,
      warningSinceMs: null,
      memoryUsageBytes: null,
      memoryLimitBytes: null,
      cpuPercent: null,
      speed: null,
      lastOutTimeUs: null,
      lastTotalSizeBytes: null,
      progressAgeMs: null,
      outputProgressAgeMs: null,
      renditionId: null,
    });

    service.jobs.shutdown();
  });

  test("stopAndWait resolves only after the process actually exits", async (t) => {
    const proc = new ManualExitFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    let resolved = false;
    const p = service.stopAndWait(1).then(() => {
      resolved = true;
    });

    await sleep(15);
    assert.equal(resolved, false, "must not resolve before the process exits");
    assert.deepEqual(proc.killSignals, ["SIGTERM"]);

    proc.exit();
    await p;
    assert.equal(resolved, true);
    assert.equal(service.getStats(1).status, "stopped");

    service.jobs.shutdown();
  });

  test("stopAndWait on an already-stopped output resolves immediately", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.stopAndWait(1);
    assert.equal(service.getStats(1).status, "stopped");

    service.jobs.shutdown();
  });

  test("retire marks the output desired-stopped before the kill and waits for the exit", async (t) => {
    const proc = new ManualExitFfmpeg();
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    let spawns = 0;
    const createOutputService = await loadOutputService(
      t,
      () => {
        spawns++;
        return proc;
      },
      { progressStallMs: 60_000 },
    );
    const service = createOutputService(db, makeReadyInputState());
    await service.start(1);
    const desiredAtKill: string[] = [];
    const realKill = proc.kill.bind(proc);
    proc.kill = (signal) => {
      desiredAtKill.push(output.desiredState);
      return realKill(signal);
    };

    let retired = false;
    const p = service.retire(1).then(() => {
      retired = true;
    });
    await sleep(15);
    assert.deepEqual(
      desiredAtKill,
      ["stopped"],
      "close handler must not respawn it",
    );
    assert.equal(retired, false, "must not resolve before the process exits");

    proc.exit();
    await p;
    await sleep(30);
    assert.equal(service.getStats(1).status, "stopped");
    assert.equal(spawns, 1, "not respawned after the kill");

    service.jobs.shutdown();
  });

  test("retire drops a pending retry so it never fires", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    // Crash: schedules a retry ~1s out via RETRY_DELAYS_MS[0].
    proc.emit("close", 1, null);
    assert.equal(service.getStats(1).status, "failed");
    assert.notEqual(service.getStats(1).nextRetryAtMs, null);

    await service.retire(1);

    assert.equal(service.getStats(1).nextRetryAtMs, null);
    assert.equal(service.getStats(1).status, "stopped");
    assert.equal(rowOf(db, 1).desiredState, "stopped");

    service.jobs.shutdown();
  });

  test("retire on an output that never ran just marks it desired-stopped", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.retire(1);

    assert.equal(service.getStats(1).status, "stopped");
    assert.equal(rowOf(db, 1).desiredState, "stopped");

    service.jobs.shutdown();
  });
});

describe("restartPipelineOutputs", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  function makeMultiDb(outputs: Output[]) {
    const byId = new Map(outputs.map((o) => [o.id, o]));
    const db = {
      lastError: null as string | null,
      lastErrorKind: null as string | null | undefined,
      getPipeline(id: number) {
        return id === 1
          ? { id: 1, name: "Live", streamKey: "stream-key", mainType: "rtmp" }
          : null;
      },
      getOutput(id: number) {
        return byId.get(id) ?? null;
      },
      listOutputsForPipeline(pipelineId: number) {
        return outputs.filter((o) => o.pipelineId === pipelineId);
      },
      listOutputs() {
        return outputs;
      },
      addJobHistory(_jobId: string, message: string, kind?: string | null) {
        db.lastError = `${Date.now()}\n${message}`;
        db.lastErrorKind = kind;
      },
    };
    return db as unknown as Db & Pick<typeof db, "lastError" | "lastErrorKind">;
  }

  function makeOutput(id: number, overrides: Partial<Output> = {}): Output {
    return {
      id,
      pipelineId: 1,
      name: String(id),
      desiredState: "running",
      videoEncoding: "copy",
      url: "rtmp://youtube.example/live/key",
      audioEncoding: "copy",
      lastError: null,
      ...overrides,
    } as Output;
  }

  test("only schedules outputs whose desiredState is running, and returns that count", async (t) => {
    const spawned: FakeFfmpeg[] = [];
    const createOutputService = await loadOutputService(
      t,
      () => {
        const p = new FakeFfmpeg(1000 + spawned.length);
        spawned.push(p);
        return p;
      },
      { progressStallMs: 60_000 },
    );
    const db = makeMultiDb([
      makeOutput(1, { desiredState: "running" }),
      makeOutput(2, { desiredState: "stopped" }),
      makeOutput(3, { desiredState: "running" }),
    ]);
    const service = createOutputService(db, makeReadyInputState());

    const scheduled = service.restartPipelineOutputs(1, 0);
    assert.equal(scheduled, 2);

    await sleep(700);
    assert.equal(service.getStats(1).status, "running");
    assert.equal(service.getStats(2).status, "stopped");
    assert.equal(service.getStats(3).status, "running");

    service.jobs.shutdown();
  });

  test("skips outputs already actively running instead of double-spawning", async (t) => {
    const spawned: FakeFfmpeg[] = [];
    const createOutputService = await loadOutputService(
      t,
      () => {
        const p = new FakeFfmpeg(1000 + spawned.length);
        spawned.push(p);
        return p;
      },
      { progressStallMs: 60_000 },
    );
    const db = makeMultiDb([makeOutput(1, { desiredState: "running" })]);
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    assert.equal(spawned.length, 1);

    const scheduled = service.restartPipelineOutputs(1, 0);
    assert.equal(scheduled, 0);

    await sleep(300);
    assert.equal(
      spawned.length,
      1,
      "must not spawn a second ffmpeg for an already-running output",
    );

    service.jobs.shutdown();
  });

  test("staggers restarts and resets each failure counter to 0", async (t) => {
    const spawned: FakeFfmpeg[] = [];
    const createOutputService = await loadOutputService(
      t,
      () => {
        const p = new FakeFfmpeg(1000 + spawned.length);
        spawned.push(p);
        return p;
      },
      { progressStallMs: 60_000 },
    );
    const db = makeMultiDb([
      makeOutput(1, { desiredState: "running" }),
      makeOutput(2, { desiredState: "running" }),
    ]);
    const service = createOutputService(db, makeReadyInputState());

    // Give 'a' a prior failure (simulating an earlier crash, not a
    // deliberate stop) so we can confirm the restart resets its counter.
    await service.start(1);
    spawned[0].emit("close", 1, null);
    assert.equal(service.getStats(1).status, "failed");
    assert.equal(service.getStats(1).failures, 1);

    const scheduled = service.restartPipelineOutputs(1, 0);
    assert.equal(scheduled, 2);

    // Immediately after scheduling, staggering means not everything has
    // spawned yet (spacing is on the order of hundreds of ms).
    await sleep(10);
    assert.ok(
      spawned.length < 3,
      "restarts should be staggered, not instantaneous",
    );

    await sleep(700);
    assert.equal(service.getStats(1).status, "running");
    assert.equal(service.getStats(1).failures, 0);
    assert.equal(service.getStats(2).status, "running");
    assert.equal(service.getStats(2).failures, 0);

    service.jobs.shutdown();
  });

  test("a nonexistent pipeline schedules nothing and does not throw", async (t) => {
    const proc = new FakeFfmpeg();
    const createOutputService = await loadOutputService(t, proc);
    const db = makeMultiDb([]);
    const service = createOutputService(db, makeReadyInputState());

    const scheduled = service.restartPipelineOutputs(9999, 0);
    assert.equal(scheduled, 0);

    service.jobs.shutdown();
  });
});

// A diagnostics event has whatever fields the code under test logged, and the tests read
// them by name.
// oxlint-disable-next-line typescript/no-explicit-any
type DiagEvent = { event: string; [field: string]: any };

function makeDiagnosticsSpy() {
  const events: DiagEvent[] = [];
  return {
    events,
    event(event: string, fields: Record<string, unknown> = {}) {
      events.push({ event, ...fields });
    },
    close() {},
  } as unknown as DiagnosticsLogger & { events: DiagEvent[] };
}

describe("output diagnostics events", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  test("emits started, timestamp-warning, restart, exited, and retry-scheduled events across a stall/kill/retry cycle", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc);
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    proc.stderr.write(
      "[vost#0:0/copy @ 0x5c4063a05240] Non-monotonic DTS; previous: 11121, current: 11106; changing to 11121. This may result in incorrect timestamps in the output file.\n",
    );

    await sleep(80);

    assert.deepEqual(
      diagnostics.events.map((e) => e.event),
      [
        "ffmpeg-started",
        "ffmpeg-timestamp-warning",
        "ffmpeg-restart",
        "ffmpeg-exited",
        "ffmpeg-retry-scheduled",
      ],
    );

    const started = diagnostics.events[0];
    assert.equal(started.outputId, 1);
    assert.equal(started.outputName, "YouTube");
    assert.equal(started.pid, proc.pid);
    assert.equal(started.inputProtocol, "rtmp");
    assert.equal(started.outputProtocol, "rtmp");

    const warning = diagnostics.events[1];
    assert.equal(warning.outputId, 1);
    assert.match(warning.line, /Non-monotonic DTS/);

    const restart = diagnostics.events[2];
    assert.equal(restart.outputId, 1);
    assert.equal(restart.reason, "output progress stalled");
    assert.equal(restart.pid, proc.pid);

    const exited = diagnostics.events[3];
    assert.equal(exited.outputId, 1);
    assert.equal(exited.signal, "SIGTERM");
    assert.equal(exited.status, "failed");
    assert.equal(exited.watchdog, true);

    const retry = diagnostics.events[4];
    assert.equal(retry.outputId, 1);
    assert.equal(retry.attempt, 1);
    assert.equal(retry.delayMs, 1000);

    service.jobs.shutdown();
  });

  test("the log tag reads <pipeline>-<output>; diagnostics carry the bare output id and the pipelineId", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const output = db.getOutput(1);
    assert.ok(output);
    output.id = 7;
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc);
    const warned: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(7);
    proc.emit("close", 1, null);
    await sleep(30);

    assert.ok(
      warned.some((line) => line.includes("[outputs] 1-7")),
      warned.join("\n"),
    );
    const events = diagnostics.events.filter((e) => e.outputId === 7);
    assert.ok(events.length > 0);
    assert.ok(events.every((e) => e.pipelineId === 1));
    service.jobs.shutdown();
  });

  test("tags every event of one run with the pipeline, a run id and the pid", async (t) => {
    const proc = new FakeFfmpeg();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc);
    const service = createOutputService(
      makeDb(),
      makeReadyInputState(),
      diagnostics,
    );

    await service.start(1);
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
    proc.stderr.write(
      "[vost#0:0/copy @ 0x5c4063a05240] Non-monotonic DTS; previous: 11121, current: 11106; changing to 11121. This may result in incorrect timestamps in the output file.\n",
    );
    await sleep(80);

    const runEvents = diagnostics.events.filter((e) => e.outputId === 1);
    assert.ok(runEvents.length >= 5);
    for (const e of runEvents) {
      assert.equal(e.pipelineId, 1, `${e.event} lacks pipelineId`);
      assert.equal(e.runId, "1#1", `${e.event} lacks runId`);
      assert.equal(e.pid, proc.pid, `${e.event} lacks pid`);
    }
    const exited = runEvents.find((e) => e.event === "ffmpeg-exited");
    assert.ok(exited);
    assert.equal(typeof exited.ranMs, "number");

    service.jobs.shutdown();
  });

  test("a timestamp warning split across two stderr reads is still recognized", async (t) => {
    const proc = new FakeFfmpeg();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(
      makeDb(),
      makeReadyInputState(),
      diagnostics,
    );

    await service.start(1);
    proc.stderr.write("[vost#0:0/copy @ 0x5c4063a05240] Non-monoton");
    await sleep(5);
    proc.stderr.write(
      "ic DTS; previous: 11121, current: 11106; changing to 11121.\n",
    );
    await sleep(15);

    const warnings = diagnostics.events.filter(
      (e) => e.event === "ffmpeg-timestamp-warning",
    );
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0].line,
      /^\[vost#0:0.*Non-monotonic DTS; .*changing to 11121\.$/,
    );

    service.jobs.shutdown();
  });

  test("an exit with the same stderr tail as the previous exit does not repeat it", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(
      t,
      () => {
        const proc = new FakeFfmpeg(1000 + procs.length);
        procs.push(proc);
        return proc;
      },
      { progressStallMs: 60_000 },
    );
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const service = createOutputService(
      makeDb(),
      makeReadyInputState(),
      diagnostics,
    );

    await service.start(1);
    for (const [delayMs, line] of [
      [1000, "Connection refused"],
      [2000, "Connection refused"],
      [4000, "Broken pipe"],
    ] as Array<[number, string]>) {
      lastOf(procs).stderr.write(`${line}\n`);
      await settle();
      lastOf(procs).emit("close", 1, null);
      t.mock.timers.tick(delayMs);
      await settle();
    }

    const exits = diagnostics.events.filter((e) => e.event === "ffmpeg-exited");
    assert.equal(exits.length, 3);
    assert.equal(exits[0].stderrTail, "Connection refused");
    assert.equal(exits[1].stderrTail, null);
    assert.equal(exits[1].stderrTailSameAsPrevious, true);
    assert.equal(exits[2].stderrTail, "Broken pipe");
    assert.deepEqual(
      exits.map((e) => e.runId),
      ["1#1", "1#2", "1#3"],
    );

    service.jobs.shutdown();
  });

  test("does not emit a second media-clock-recovered event when media pacing was never flagged as fast", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    proc.stdout.write("total_size=4096\nout_time_ms=1000000\n");
    await sleep(15);
    proc.stdout.write("total_size=8192\nout_time_ms=2000000\n");
    await sleep(15);

    assert.ok(
      !diagnostics.events.some((e) => e.event.startsWith("ffmpeg-media-clock")),
      "realtime-paced progress must not emit any media-clock diagnostics event",
    );

    service.jobs.shutdown();
  });

  test("does not emit a diagnostics event for unstructured stderr that matches no known warning pattern", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 60_000,
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    proc.stderr.write("Connection reset by peer\n");
    await sleep(15);

    assert.ok(
      !diagnostics.events.some((e) => e.event === "ffmpeg-timestamp-warning"),
      "routine stderr noise must not be classified as a timestamp warning",
    );

    service.jobs.shutdown();
  });
  describe("timestamp warning bursts", () => {
    const audioLine = (n: number) =>
      `[aist#0:0/aac @ 0x5c4063a05240] timestamp discontinuity (stream id=256): -14980000, new offset= -${5160000 + n}\n`;
    const videoLine = (n: number) =>
      `[vist#0:1/h264 @ 0x62c407ef8200] timestamp discontinuity (stream id=257): 14980000, new offset= -${20140000 + n}\n`;
    const flood = (pairs: number) =>
      Array.from({ length: pairs }, (_, i) => audioLine(i) + videoLine(i)).join(
        "",
      );
    const eventsNamed = (diagnostics: { events: DiagEvent[] }, name: string) =>
      diagnostics.events.filter((e) => e.event === name);

    // Real timers drive the watchdog tick and stream delivery; only Date.now
    // is controlled, so minutes of burst history can be simulated instantly.
    function startWithClock(t: TestContext) {
      const clock = { now: Date.now() };
      t.mock.method(Date, "now", () => clock.now);
      return clock;
    }

    test("folds a flood into one event per kind, then a summary and a recovery", async (t) => {
      const clock = startWithClock(t);
      const t0 = clock.now;
      const proc = new FakeFfmpeg();
      const diagnostics = makeDiagnosticsSpy();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 1e9,
        socketWarmupMs: 1e9,
      });
      const service = createOutputService(
        makeDb(),
        makeReadyInputState(),
        diagnostics,
      );

      await service.start(1);
      proc.stderr.write(flood(200));
      await sleep(25);

      assert.equal(
        eventsNamed(diagnostics, "ffmpeg-timestamp-warning").length,
        2,
        "400 lines of two kinds (audio/video) log one event each, not one per line",
      );
      assert.equal(
        eventsNamed(diagnostics, "ffmpeg-timestamp-warning-summary").length,
        0,
      );

      // Every gap stays under the 30 s quiet window, and the assertions
      // allow the watchdog tick to run just before or after each chunk
      // is delivered (it runs on a real timer while only Date.now is mocked).
      clock.now = t0 + 29_000;
      proc.stderr.write(flood(50));
      await sleep(25);
      assert.equal(
        eventsNamed(diagnostics, "ffmpeg-timestamp-warning-summary").length,
        0,
      );

      clock.now = t0 + 58_000;
      proc.stderr.write(flood(1));
      await sleep(25);
      const summaries = eventsNamed(
        diagnostics,
        "ffmpeg-timestamp-warning-summary",
      );
      assert.ok(
        summaries.length >= 1,
        "a summary follows 30 s of suppressed lines",
      );
      for (const summary of summaries) {
        assert.equal(
          Object.values<number>(summary.kinds).reduce((a, b) => a + b, 0),
          summary.count,
        );
      }
      assert.match(
        String(service.getStats(1).warningReason),
        /^FFmpeg reported: .*timestamp discontinuity/,
      );

      clock.now = t0 + 58_000 + 31_000;
      await sleep(25);
      const recovered = eventsNamed(diagnostics, "ffmpeg-timestamp-recovered");
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].durationMs, 58_000);
      assert.equal(recovered[0].count, 502);
      assert.equal(
        eventsNamed(diagnostics, "ffmpeg-timestamp-warning-summary").reduce(
          (total: number, summary: DiagEvent) => total + summary.count,
          0,
        ),
        500,
        "every suppressed line (502 total minus the 2 logged individually) is counted",
      );
      const after = service.getStats(1);
      assert.equal(after.warningReason, null);

      service.jobs.shutdown();
    });

    test("an output stuck out of sync after a video gap is restarted, at most once per interval; the same flood without a gap is not", async (t) => {
      const clock = startWithClock(t);
      const procs: FakeFfmpeg[] = [];
      const diagnostics = makeDiagnosticsSpy();
      const db = makeDb();
      const createOutputService = await loadOutputService(
        t,
        () => {
          const proc = new FakeFfmpeg(1234 + procs.length);
          procs.push(proc);
          return proc;
        },
        { progressStallMs: 1e9, socketWarmupMs: 1e9 },
      );
      const service = createOutputService(
        db,
        makeReadyInputState(),
        diagnostics,
      );
      let size = 0;
      let position = 0;
      // 15 s in which the output's position stands still, then 16 s of flood.
      const fault = async (proc: FakeFfmpeg, { gap }: { gap: boolean }) => {
        for (let i = 0; i < 7; i++) {
          clock.now += 3000;
          if (gap || i < 2) size += 50_000;
          if (i < 2) position += 3_000_000;
          proc.stdout.write(
            `total_size=${size}\nout_time_ms=${position}\nprogress=continue\n`,
          );
          await sleep(5);
        }
        for (let i = 0; i < 5; i++) {
          proc.stderr.write(flood(30));
          await sleep(5);
          clock.now += 4000;
        }
        proc.stderr.write(flood(1));
        await sleep(40);
      };

      await service.start(1);
      await fault(procs[0], { gap: false });
      assert.deepEqual(procs[0].killSignals, [], "only a warning");
      assert.match(
        String(service.getStats(1).warningReason),
        /^Audio and video may be out of sync\. Check, and restart "YouTube" only/,
      );

      await fault(procs[0], { gap: true });
      assert.deepEqual(procs[0].killSignals, ["SIGTERM"]);
      const [restart] = eventsNamed(diagnostics, "ffmpeg-restart");
      assert.equal(restart.reason, "audio and video out of sync");
      assert.equal(restart.apartMs, 14_980);
      const crash = db.errorRecords.find((r) => r.kind === "crash");
      assert.match(String(crash?.message), /about 15s out of sync/);

      await sleep(1200);
      assert.equal(procs.length, 2, "started again");
      await fault(procs[1], { gap: true });
      assert.deepEqual(procs[1].killSignals, [], "not again so soon");
      clock.now += 10 * 60_000;
      await fault(procs[1], { gap: true });
      assert.deepEqual(procs[1].killSignals, ["SIGTERM"]);

      service.jobs.shutdown();
    });

    test("decode errors alone are logged, shown on the card only once sustained", async (t) => {
      const clock = startWithClock(t);
      const proc = new FakeFfmpeg();
      const diagnostics = makeDiagnosticsSpy();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 1e9,
        socketWarmupMs: 1e9,
      });
      const db = makeDb();
      const service = createOutputService(
        db,
        makeReadyInputState(),
        diagnostics,
      );

      await service.start(1);
      proc.stderr.write(
        "[h264 @ 0x580060534940] non-existing PPS 0 referenced\n[h264 @ 0x580060534940] decode_slice_header error\n",
      );
      await sleep(25);

      assert.equal(
        eventsNamed(diagnostics, "ffmpeg-timestamp-warning").length,
        2,
      );
      // Brief join noise is not shown on the output card...
      assert.equal(service.getStats(1).warningReason, null);
      assert.equal(db.errorRecords.length, 0);

      // ...but a burst that persists past the grace period is.
      clock.now += 11_000;
      proc.stderr.write("[h264 @ 0x580060534940] decode_slice_header error\n");
      await sleep(25);
      assert.match(
        String(service.getStats(1).warningReason),
        /decode_slice_header error/,
      );

      // The finished burst is recorded in the output's own History.
      clock.now += 31_000;
      await sleep(40);
      assert.equal(db.errorRecords.length, 1);
      assert.equal(db.errorRecords[0].kind, "warning");
      assert.match(
        db.errorRecords[0].message,
        /decode warnings stopped.*First: .*non-existing PPS/,
      );
      assert.equal(db.lastErrorKind, null, "a warning is not the output error");

      service.jobs.shutdown();
    });

    test("brief join-noise bursts are never written to the output History", async (t) => {
      const clock = startWithClock(t);
      const proc = new FakeFfmpeg();
      const diagnostics = makeDiagnosticsSpy();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 1e9,
        socketWarmupMs: 1e9,
      });
      const db = makeDb();
      const service = createOutputService(
        db,
        makeReadyInputState(),
        diagnostics,
      );
      const noise = "[h264 @ 0x580060534940] non-existing PPS 0 referenced\n";

      await service.start(1);
      proc.stderr.write(noise);
      await sleep(25);
      clock.now += 31_000;
      await sleep(40);
      assert.equal(
        eventsNamed(diagnostics, "ffmpeg-timestamp-recovered").length,
        1,
      );

      // Also when the burst is cut short by the output being stopped.
      proc.stderr.write(noise);
      await sleep(25);
      await service.stopAndWait(1);

      assert.deepEqual(
        db.errorRecords.map((r) => r.kind),
        ["stopped"],
      );

      service.jobs.shutdown();
    });

    test("a timestamp burst is recorded once, at its end, in the output History", async (t) => {
      const clock = startWithClock(t);
      const proc = new FakeFfmpeg();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 1e9,
        socketWarmupMs: 1e9,
      });
      const db = makeDb();
      const service = createOutputService(
        db,
        makeReadyInputState(),
        makeDiagnosticsSpy(),
      );

      await service.start(1);
      proc.stderr.write(flood(50));
      await sleep(25);
      assert.equal(
        db.errorRecords.length,
        0,
        "nothing while the burst is still open",
      );

      clock.now += 31_000;
      await sleep(40);
      assert.deepEqual(
        db.errorRecords.map((r) => r.kind),
        ["warning"],
      );
      assert.match(
        db.errorRecords[0].message,
        /timestamp warnings stopped.*100 warnings/,
      );

      service.jobs.shutdown();
    });

    test("timestamp bursts reach the output History at most once per interval", async (t) => {
      const clock = startWithClock(t);
      const proc = new FakeFfmpeg();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 1e9,
        socketWarmupMs: 1e9,
      });
      const db = makeDb();
      const service = createOutputService(
        db,
        makeReadyInputState(),
        makeDiagnosticsSpy(),
      );

      await service.start(1);
      proc.stderr.write(flood(5));
      await sleep(25);
      clock.now += 31_000;
      await sleep(40);
      assert.equal(db.errorRecords.length, 1);

      // A flapping input: another burst inside the interval writes nothing.
      proc.stderr.write(flood(5));
      await sleep(25);
      clock.now += 31_000;
      await sleep(40);
      assert.equal(db.errorRecords.length, 1);

      // After the interval a new burst is recorded again.
      clock.now += 10 * 60_000;
      proc.stderr.write(flood(5));
      await sleep(25);
      clock.now += 31_000;
      await sleep(40);
      assert.equal(db.errorRecords.length, 2);

      service.jobs.shutdown();
    });

    test("a timestamp burst cut short by an output stop is recorded before the stop marker", async (t) => {
      startWithClock(t);
      const proc = new FakeFfmpeg();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 1e9,
        socketWarmupMs: 1e9,
      });
      const db = makeDb();
      const service = createOutputService(
        db,
        makeReadyInputState(),
        makeDiagnosticsSpy(),
      );

      await service.start(1);
      proc.stderr.write(flood(5));
      await sleep(25);
      await service.stopAndWait(1);

      assert.deepEqual(
        db.errorRecords.map((r) => r.kind),
        ["warning", "stopped"],
      );
      assert.match(db.errorRecords[0].message, /ended with ffmpeg exit/);

      service.jobs.shutdown();
    });

    test("records an open burst on the ffmpeg-exited event", async (t) => {
      startWithClock(t);
      const proc = new FakeFfmpeg();
      const diagnostics = makeDiagnosticsSpy();
      const createOutputService = await loadOutputService(t, proc, {
        progressStallMs: 1e9,
        socketWarmupMs: 1e9,
      });
      const service = createOutputService(
        makeDb(),
        makeReadyInputState(),
        diagnostics,
      );

      await service.start(1);
      proc.stderr.write(flood(1));
      await sleep(25);
      await service.stopAndWait(1);

      const exited = eventsNamed(diagnostics, "ffmpeg-exited")[0];
      assert.deepEqual(exited.timestampBurst, { durationMs: 0, count: 2 });

      service.jobs.shutdown();
    });
  });
});

// ── Shared renditions ──────────────────────────────────────────────────────
describe("shared renditions", async () => {
  const { buildFfmpegArgs } = await freshImport<
    typeof import("../src/utils/ffmpeg.ts")
  >("../src/utils/ffmpeg.ts", import.meta.url);
  const RENDITION_URL = "rtmp://127.0.0.1:1935/internal/r1_720p_a1";
  // The encode's id and Job id (its Job is started through the service's runner).
  const ENCODE = "1:720p_a1";
  const ENCODE_JOB = `encode:${ENCODE}`;
  const OTHER_ENCODE_JOB = "encode:1:copy_a0";
  const YOUTUBE = "rtmp://youtube.example/live/key";
  const TWITCH = "rtmp://twitch.example/live/key";

  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  interface FleetErrorRecord {
    id: number | string;
    message: string;
    kind?: string | null;
  }

  interface FleetSpawn {
    args: string[];
    proc: FakeFfmpeg;
    dest: string;
  }

  // A pipeline with two outputs sharing the 720p/track-1 encode (ids 2 and 3); the
  // encode itself is no row. Rows can be replaced to build other shapes.
  function makeFleetDb(rows?: Array<Partial<Output> & { id: number }>) {
    const outputs = new Map<number, Output>();
    const add = (o: Partial<Output> & { id: number }) =>
      outputs.set(o.id, {
        pipelineId: 1,
        desiredState: "running",
        videoEncoding: "copy",
        audioEncoding: "copy",
        lastError: null,
        ...o,
      } as Output);
    for (const row of rows ?? [
      {
        id: 2,
        name: "YouTube",
        url: YOUTUBE,
        videoEncoding: "720p",
        audioEncoding: "1",
      },
      {
        id: 3,
        name: "Twitch",
        url: TWITCH,
        videoEncoding: "720p",
        audioEncoding: "1",
      },
    ]) {
      add(row);
    }
    const db = {
      mainType: "rtmp" as InputProtocol,
      outputs,
      errorRecords: [] as FleetErrorRecord[],
      appendPipelineLog() {
        throw new Error("outputs must not write to the pipeline log");
      },
      getPipeline: (id: number) =>
        id === 1
          ? {
              id: 1,
              name: "Live",
              streamKey: "stream-key",
              mainType: db.mainType,
            }
          : null,
      getOutput: (id: number) => outputs.get(id) ?? null,
      listOutputsForPipeline: () => [...outputs.values()],
      listOutputs: () => [...outputs.values()],
      getJobHistory: (jobId: string) =>
        db.errorRecords
          .filter((r) => String(r.id) === jobId)
          .map((r) => ({
            ts: Date.now(),
            message: r.message,
            kind: (r.kind ?? "crash") as OutputErrorKind,
          })),
      addJobHistory(jobId: string, message: string, kind?: string | null) {
        db.errorRecords.push({
          id: jobId.startsWith("output:")
            ? Number(jobId.slice("output:".length))
            : jobId,
          message,
          kind,
        });
      },
      recordsFor(id: number | string, kind?: string) {
        return db.errorRecords.filter(
          (r) => r.id === id && (!kind || r.kind === kind),
        );
      },
    };
    return db as unknown as Db &
      Pick<typeof db, "mainType" | "outputs" | "errorRecords" | "recordsFor">;
  }

  // Every spawn is recorded; each process exits when killed, like a real one.
  async function makeFleet(t: TestContext, options: LoadOptions = {}) {
    const spawned: FleetSpawn[] = [];
    let pid = 100;
    const factory = (args: string[]) => {
      const proc = new FakeFfmpeg(pid++);
      spawned.push({ args, proc, dest: args[args.length - 1] });
      return proc;
    };
    const createOutputService = await loadOutputService(t, factory, {
      progressStallMs: 1e9,
      socketWarmupMs: 1e9,
      ...options,
    });
    return {
      spawned,
      createOutputService,
      procFor: (dest: string) => {
        const proc = spawned.findLast((s) => s.dest === dest)?.proc;
        assert.ok(proc, `no ffmpeg was spawned for ${dest}`);
        return proc;
      },
      spawnsTo: (dest: string) => spawned.filter((s) => s.dest === dest),
    };
  }

  // Short, but long enough that a shared encode which wrote a moment ago still counts as ready
  // (a third of it, SOURCE_QUIET_MS in jobs.ts) on a busy CI machine.
  const FLEET_STALL_MS = 300;
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const markReady = (proc: FakeFfmpeg) =>
    proc.stdout.write("total_size=4096\nout_time_ms=1000000\n");
  const crashRecords = (
    db: ReturnType<typeof makeFleetDb>,
    id: number | string,
  ) => db.recordsFor(id, "crash");

  describe("arguments", () => {
    test("outputs that are not shared spawn with byte-identical arguments", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb([
        { id: 1, name: "plain", url: YOUTUBE },
        {
          id: 2,
          name: "multi",
          url: "srt://dest.example:9000?mode=caller",
          audioEncoding: "0,1",
        },
      ]);
      const service = fleet.createOutputService(db, makeReadyInputState());
      const srtService = fleet.createOutputService(db, makeReadyInputState());

      await service.start(1);
      db.mainType = "srt";
      await srtService.start(2);

      assert.deepEqual(fleet.spawned[0].args, [
        "-nostats",
        "-loglevel",
        "warning",
        "-stats_period",
        "3",
        "-fflags",
        "+discardcorrupt",
        "-err_detect",
        "crccheck+bitstream",
        "-rw_timeout",
        "600000000",
        "-i",
        "rtmp://127.0.0.1:1935/live/stream-key",
        "-progress",
        "pipe:1",
        "-map",
        "0:v:0?",
        "-map",
        "0:a:0?",
        "-c:v",
        "copy",
        "-c:a",
        "copy",
        "-max_interleave_delta",
        "1000000",
        "-f",
        "flv",
        // The output-side bound on a blocked destination (OUTPUT_IO_TIMEOUT_US).
        "-rw_timeout",
        "10000000",
        "rtmp://youtube.example/live/key",
      ]);
      assert.deepEqual(fleet.spawned[1].args, [
        "-nostats",
        "-loglevel",
        "info",
        "-hide_banner",
        "-stats_period",
        "3",
        "-fflags",
        "+discardcorrupt",
        "-err_detect",
        "crccheck+bitstream",
        "-rw_timeout",
        "600000000",
        "-i",
        "srt://127.0.0.1:10008?streamid=stream-key&latency=200000&transtype=live&timeout=600000000",
        "-progress",
        "pipe:1",
        "-map",
        "0:v:0",
        "-map",
        "0:a:0",
        "-map",
        "0:a:1",
        "-c:v",
        "copy",
        "-af",
        "aresample=async=1:first_pts=0",
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-ac",
        "2",
        "-ar",
        "48000",
        "-max_interleave_delta",
        "1000000",
        "-f",
        "mpegts",
        "srt://dest.example:9000?mode=caller",
      ]);

      service.jobs.shutdown();
      srtService.jobs.shutdown();
    });

    test("a shared output copies the rendition stream and nothing else", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();

      await service.start(2);

      assert.deepEqual(
        fleet.spawnsTo(YOUTUBE)[0].args,
        buildFfmpegArgs(RENDITION_URL, YOUTUBE, "copy", "copy"),
      );
      assert.equal(
        fleet.spawnsTo(YOUTUBE)[0].args[
          fleet.spawnsTo(YOUTUBE)[0].args.indexOf("-i") + 1
        ],
        RENDITION_URL,
      );
      service.jobs.shutdown();
    });

    test("a shared output to an SRT destination copies the rendition into mpegts", async (t) => {
      const fleet = await makeFleet(t);
      const srtDest = "srt://dest.example:9000?mode=caller";
      const db = makeFleetDb([
        {
          id: 2,
          name: "srt",
          url: srtDest,
          videoEncoding: "720p",
          audioEncoding: "1",
        },
        {
          id: 3,
          name: "other",
          url: YOUTUBE,
          videoEncoding: "720p",
          audioEncoding: "1",
        },
      ]);
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();

      await service.start(2);

      assert.deepEqual(
        fleet.spawnsTo(srtDest)[0].args,
        buildFfmpegArgs(RENDITION_URL, srtDest, "copy", "copy"),
      );
      service.jobs.shutdown();
    });

    test("the rendition itself takes the existing path: pull the input, encode, publish", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb();
      db.mainType = "srt";
      const service = fleet.createOutputService(db, makeReadyInputState());

      await service.jobs.start(ENCODE_JOB);

      const args = fleet.spawnsTo(RENDITION_URL)[0].args;
      assert.deepEqual(
        args,
        buildFfmpegArgs(
          "srt://127.0.0.1:10008?streamid=stream-key&latency=200000&transtype=live&timeout=600000000",
          RENDITION_URL,
          "1",
          "720p",
        ),
      );
      assert.ok(args.includes("-readrate"), "SRT origin to RTMP is paced");
      assert.ok(args.includes("aresample=async=1:first_pts=0"));
      service.jobs.shutdown();
    });
  });

  describe("readiness", () => {
    test("a shared output waits for its rendition and re-checks every second", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      t.mock.timers.enable({ apis: ["setTimeout"] });

      await service.start(2);
      assert.equal(
        fleet.spawned.length,
        0,
        "no rendition yet: nothing to pull",
      );
      t.mock.timers.tick(1000);
      await flush();
      assert.equal(fleet.spawned.length, 0);

      // Rendition process is up but has not written anything: still not ready.
      await service.jobs.start(ENCODE_JOB);
      assert.equal(fleet.spawned.length, 1);
      t.mock.timers.tick(1000);
      await flush();
      assert.equal(fleet.spawnsTo(YOUTUBE).length, 0);
      assert.equal(service.encodes.getStats(ENCODE).ready, false);

      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      assert.equal(service.encodes.getStats(ENCODE).ready, true);
      t.mock.timers.tick(999);
      await flush();
      assert.equal(
        fleet.spawnsTo(YOUTUBE).length,
        0,
        "next re-check is 1 s after the last",
      );
      t.mock.timers.tick(1);
      await flush();
      assert.equal(fleet.spawnsTo(YOUTUBE).length, 1);
      service.jobs.shutdown();
    });

    test("total_size=0 is not ready", async (t) => {
      const fleet = await makeFleet(t);
      const service = fleet.createOutputService(
        makeFleetDb(),
        makeReadyInputState(),
      );
      await service.jobs.start(ENCODE_JOB);

      fleet.procFor(RENDITION_URL).stdout.write("total_size=0\n");
      await flush();

      assert.equal(service.encodes.getStats(ENCODE).ready, false);
      service.jobs.shutdown();
    });

    test("a shared output does not start while the input is down, even with the rendition running", async (t) => {
      const fleet = await makeFleet(t);
      let ready = true;
      const inputState = { ...makeReadyInputState(), isReady: () => ready };
      const service = fleet.createOutputService(makeFleetDb(), inputState);
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      ready = false;

      await service.start(2);

      assert.equal(fleet.spawnsTo(YOUTUBE).length, 0);
      service.jobs.shutdown();
    });

    test("direct outputs still gate on the input, with the 5 s re-check", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb([{ id: 1, name: "plain", url: YOUTUBE }]);
      let ready = false;
      const service = fleet.createOutputService(db, {
        ...makeReadyInputState(),
        isReady: () => ready,
      });
      t.mock.timers.enable({ apis: ["setTimeout"] });

      await service.start(1);
      ready = true;
      t.mock.timers.tick(4999);
      await flush();
      assert.equal(fleet.spawned.length, 0);
      t.mock.timers.tick(1);
      await flush();
      assert.equal(fleet.spawned.length, 1);
      service.jobs.shutdown();
    });
  });

  describe("rendition failure", () => {
    async function runningFleet(t: TestContext, options?: LoadOptions) {
      const fleet = await makeFleet(t, options);
      const db = makeFleetDb([
        {
          id: 2,
          name: "YouTube",
          url: YOUTUBE,
          videoEncoding: "720p",
          audioEncoding: "1",
        },
        {
          id: 3,
          name: "Twitch",
          url: TWITCH,
          videoEncoding: "720p",
          audioEncoding: "1",
        },
        { id: 4, name: "Direct", url: "rtmp://direct.example/live/k" },
        {
          id: 5,
          name: "Other recipe",
          url: "rtmp://other.example/live/k",
          videoEncoding: "copy",
          audioEncoding: "0",
        },
        {
          id: 7,
          name: "Other recipe too",
          url: "rtmp://other2.example/live/k",
          videoEncoding: "copy",
          audioEncoding: "0",
        },
      ]);
      const diagnostics = makeDiagnosticsSpy();
      const service = fleet.createOutputService(
        db,
        makeReadyInputState(),
        diagnostics,
      );
      await service.jobs.start(ENCODE_JOB);
      await service.jobs.start(OTHER_ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      markReady(fleet.procFor("rtmp://127.0.0.1:1935/internal/r1_copy_a0"));
      await flush();
      for (const id of [2, 3, 4, 5, 7]) await service.start(id);
      assert.equal(service.getStats(2).status, "running");
      assert.equal(service.getStats(5).status, "running");
      return { fleet, db, diagnostics, service };
    }

    test("an unexpected exit restarts every running dependent, with one explanatory record each", async (t) => {
      const { fleet, db, diagnostics, service } = await runningFleet(t);
      const rendition = fleet.procFor(RENDITION_URL);

      rendition.stderr.write("Connection reset by peer\n");
      rendition.emit("exit", 1, null);
      rendition.emit("close", 1, null);
      await flush();
      await flush();

      for (const id of [2, 3]) {
        const proc = fleet.procFor(id === 2 ? YOUTUBE : TWITCH);
        assert.deepEqual(proc.killSignals, ["SIGTERM"], String(id));
        const records = crashRecords(db, id);
        assert.equal(
          records.length,
          1,
          `${id}: no second crash from its own kill`,
        );
        assert.match(
          records[0].message,
          /^Shared encode 720p · T2 160k failed: exit=1\nConnection reset by peer/,
        );
        assert.equal(service.getStats(id).status, "failed");
        assert.equal(service.getStats(id).failures, 1);
      }
      // The rendition's own record is the usual one; unrelated outputs are untouched.
      assert.equal(crashRecords(db, ENCODE_JOB).length, 1);
      assert.match(crashRecords(db, ENCODE_JOB)[0].message, /^exit=1/);
      for (const [id, dest] of [
        [4, "rtmp://direct.example/live/k"],
        [5, "rtmp://other.example/live/k"],
      ] as [number, string][]) {
        assert.deepEqual(fleet.procFor(dest).killSignals, [], String(id));
        assert.equal(service.getStats(id).status, "running", String(id));
      }
      assert.deepEqual(
        fleet.procFor("rtmp://127.0.0.1:1935/internal/r1_copy_a0").killSignals,
        [],
      );

      const event = diagnostics.events.find(
        (e) => e.event === "rendition-dependents-restarted",
      );
      assert.ok(event);
      assert.deepEqual(event.outputIds.sort(), [2, 3]);
      assert.equal(event.encodeId, ENCODE);
      assert.match(event.reason, /exit=1/);
      service.jobs.shutdown();
    });

    test("a dependent that was only waiting to start also gets the record", async (t) => {
      const { fleet, db, service } = await runningFleet(t);
      await service.stopAndWait(3);
      rowOf(db, 3).desiredState = "running"; // desired running, not running
      db.errorRecords.length = 0;
      const rendition = fleet.procFor(RENDITION_URL);

      rendition.emit("exit", 1, null);
      rendition.emit("close", 1, null);
      await flush();

      assert.equal(crashRecords(db, 3).length, 1);
      assert.equal(
        fleet.procFor(TWITCH).killSignals.length,
        1,
        "only the earlier stop signal",
      );
      service.jobs.shutdown();
    });

    test("a dependent whose desired state is stopped gets nothing", async (t) => {
      const { fleet, db, service } = await runningFleet(t);
      await service.stopAndWait(3);
      rowOf(db, 3).desiredState = "stopped";
      db.errorRecords.length = 0;

      const rendition = fleet.procFor(RENDITION_URL);
      rendition.emit("exit", 1, null);
      rendition.emit("close", 1, null);
      await flush();

      assert.equal(db.recordsFor(3).length, 0);
      service.jobs.shutdown();
    });

    test("a deliberate stop of the rendition leaves its dependents alone", async (t) => {
      const { fleet, db, service } = await runningFleet(t);
      db.errorRecords.length = 0;

      await service.stopAndWait(1);
      await flush();

      assert.deepEqual(fleet.procFor(YOUTUBE).killSignals, []);
      assert.deepEqual(fleet.procFor(TWITCH).killSignals, []);
      assert.equal(db.recordsFor(2).length, 0);
      assert.equal(db.recordsFor(3).length, 0);
      service.jobs.shutdown();
    });

    test("a watchdog-killed rendition explains the watchdog reason to its dependents", async (t) => {
      const fleet = await makeFleet(t, { progressStallMs: FLEET_STALL_MS });
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(2);
      fleet.procFor(YOUTUBE).stdout.write("total_size=10\n");
      // The rendition now stops making output progress; the dependent keeps going.
      const keepAlive = setInterval(
        () =>
          fleet.procFor(YOUTUBE)?.stdout.write(`total_size=${Date.now()}\n`),
        5,
      );
      t.after(() => clearInterval(keepAlive));

      await sleep(4 * FLEET_STALL_MS);

      assert.deepEqual(fleet.procFor(RENDITION_URL).killSignals, ["SIGTERM"]);
      const records = crashRecords(db, 2);
      assert.equal(records.length, 1);
      assert.match(
        records[0].message,
        /^Shared encode 720p · T2 160k failed: watchdog: output progress stalled/,
      );
      service.jobs.shutdown();
    });
  });

  describe("watchdog and limits", () => {
    test("the watchdog skips a shared output while its rendition is not ready", async (t) => {
      const fleet = await makeFleet(t, { progressStallMs: FLEET_STALL_MS });
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(2);
      fleet.procFor(YOUTUBE).stdout.write("total_size=10\n");
      // Rendition goes away deliberately: not ready from now on.
      await service.jobs.stopAndWait(ENCODE_JOB);

      await sleep(4 * FLEET_STALL_MS);

      assert.equal(service.encodes.getStats(ENCODE).ready, false);
      // The reader stays wanted, so the encode is started again and (with this
      // short stall limit) stalls itself; the reader is then restarted for the
      // encode's failure, never for a stall of its own.
      assert.deepEqual(
        db
          .recordsFor(2, "crash")
          .filter((r: { message: string }) =>
            /no ffmpeg output progress/.test(r.message),
          ),
        [],
        "not killed for stalling",
      );
      service.jobs.shutdown();
    });

    test("control: the same stall with a ready rendition does kill the shared output", async (t) => {
      const fleet = await makeFleet(t, { progressStallMs: FLEET_STALL_MS });
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      const keepAlive = setInterval(
        () =>
          fleet
            .procFor(RENDITION_URL)
            ?.stdout.write(`total_size=${Date.now()}\n`),
        5,
      );
      t.after(() => clearInterval(keepAlive));
      await flush();
      await service.start(2);
      fleet.procFor(YOUTUBE).stdout.write("total_size=10\n");

      await sleep(4 * FLEET_STALL_MS);

      assert.deepEqual(fleet.procFor(YOUTUBE).killSignals, ["SIGTERM"]);
      service.jobs.shutdown();
    });

    test("the watchdog still skips a shared output while the input is down", async (t) => {
      const fleet = await makeFleet(t, { progressStallMs: FLEET_STALL_MS });
      let ready = true;
      const service = fleet.createOutputService(makeFleetDb(), {
        ...makeReadyInputState(),
        isReady: () => ready,
      });
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      const keepAlive = setInterval(
        () =>
          fleet
            .procFor(RENDITION_URL)
            ?.stdout.write(`total_size=${Date.now()}\n`),
        5,
      );
      t.after(() => clearInterval(keepAlive));
      await flush();
      await service.start(2);
      fleet.procFor(YOUTUBE).stdout.write("total_size=10\n");
      ready = false;

      await sleep(4 * FLEET_STALL_MS);

      assert.deepEqual(fleet.procFor(YOUTUBE).killSignals, []);
      service.jobs.shutdown();
    });

    test("the memory limit of a shared output is the copy limit; the rendition keeps its preset limit", async (t) => {
      const fleet = await makeFleet(t, { memoryLimitMb: 200 });
      const db = makeFleetDb();
      const originalReadFileSync = fs.readFileSync;
      t.mock.method(
        fs,
        "readFileSync",
        (filePath: unknown, ...rest: unknown[]) => {
          if (/^\/proc\/\d+\/status$/.test(String(filePath)))
            return "VmRSS:  100000 kB\n";
          return passthrough(originalReadFileSync)(filePath, ...rest);
        },
      );
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(2);

      await sleep(60);

      assert.equal(service.getStats(2).memoryLimitBytes, 200 * 1024 * 1024);
      assert.ok(
        (service.encodes.getStats(ENCODE).memoryLimitBytes ?? 0) >
          200 * 1024 * 1024,
        "the 720p preset limit applies to the encode",
      );
      service.jobs.shutdown();
    });
  });

  describe("restart", () => {
    test("returns false for an output that is not running", async (t) => {
      const fleet = await makeFleet(t);
      const service = fleet.createOutputService(
        makeFleetDb(),
        makeReadyInputState(),
      );

      assert.equal(service.restart(2), false);
      assert.equal(service.restart(99), false);
      service.jobs.shutdown();
    });

    test('restarting an ordinary output stops it with a "Restarted by user" record and starts it again', async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb([{ id: 1, name: "plain", url: YOUTUBE }]);
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.start(1);
      t.mock.timers.enable({ apis: ["setTimeout"] });

      assert.equal(service.restart(1), true);
      await flush();

      assert.deepEqual(fleet.spawnsTo(YOUTUBE)[0].proc.killSignals, [
        "SIGTERM",
      ]);
      assert.equal(db.recordsFor(1, "crash").length, 0);
      const stopped = db.recordsFor(1, "stopped");
      assert.equal(stopped.length, 1);
      assert.match(stopped[0].message, /^Restarted by user/);
      assert.equal(service.getStats(1).failures, 0);

      t.mock.timers.tick(0);
      await flush();
      assert.equal(fleet.spawnsTo(YOUTUBE).length, 2, "respawned");
      assert.equal(service.getStats(1).status, "running");
      service.jobs.shutdown();
    });

    test("restarting a rendition restarts its dependents first, none of it counted as a failure", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(2);
      await service.start(3);
      const order: number[] = [];
      for (const [id, dest] of [
        [1, RENDITION_URL],
        [2, YOUTUBE],
        [3, TWITCH],
      ] as [number, string][]) {
        const proc = fleet.procFor(dest);
        const kill = proc.kill.bind(proc);
        proc.kill = (signal) => {
          order.push(id);
          return kill(signal);
        };
      }
      t.mock.timers.enable({ apis: ["setTimeout"] });

      assert.equal(service.encodes.restart(ENCODE), true);
      await flush();
      await flush();

      assert.deepEqual(order.slice(0, 2).sort(), [2, 3]);
      assert.equal(
        order[2],
        1,
        "the encode goes last so dependents see a stop, not EOF",
      );
      for (const id of [2, 3]) {
        assert.equal(db.recordsFor(id, "crash").length, 0, String(id));
        const stopped = db.recordsFor(id, "stopped");
        assert.equal(stopped.length, 1, String(id));
        assert.match(stopped[0].message, /^Shared encode restarted by user/);
        assert.equal(service.getStats(id).failures, 0, String(id));
      }
      const own = db.recordsFor(ENCODE_JOB, "stopped");
      assert.equal(own.length, 1);
      assert.match(own[0].message, /^Restarted by user/);
      assert.equal(service.encodes.getStats(ENCODE).failures, 0);

      // The rendition comes back first; dependents wait for it to be ready.
      t.mock.timers.tick(0);
      await flush();
      assert.equal(fleet.spawnsTo(RENDITION_URL).length, 2);
      t.mock.timers.tick(0);
      t.mock.timers.tick(1000);
      await flush();
      assert.equal(
        fleet.spawnsTo(YOUTUBE).length,
        1,
        "still waiting for the new encode",
      );
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      t.mock.timers.tick(1000);
      await flush();
      assert.equal(fleet.spawnsTo(YOUTUBE).length, 2);
      assert.equal(fleet.spawnsTo(TWITCH).length, 2);
      service.jobs.shutdown();
    });
  });

  describe("restartRunningOutputs", () => {
    const WHY = "input format changed from h264 1920x1080 to h264 1280x720";
    const OTHER = "rtmp://other.example/live/key";

    test("restarts the running outputs one stagger apart, recorded as a deliberate stop with the reason", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb([
        { id: 1, name: "a", url: YOUTUBE },
        { id: 2, name: "b", url: TWITCH },
        { id: 3, name: "c", url: OTHER, desiredState: "stopped" },
      ]);
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.start(1);
      await service.start(2);
      t.mock.timers.enable({ apis: ["setTimeout"] });

      assert.equal(
        service.restartRunningOutputs(1, WHY, Date.now() + 60_000),
        2,
      );
      t.mock.timers.tick(0);
      await flush();
      assert.deepEqual(fleet.procFor(YOUTUBE).killSignals, ["SIGTERM"]);
      assert.deepEqual(
        fleet.procFor(TWITCH).killSignals,
        [],
        "the second waits its turn",
      );
      t.mock.timers.tick(200);
      await flush();
      assert.deepEqual(fleet.procFor(TWITCH).killSignals, ["SIGTERM"]);

      for (const id of [1, 2]) {
        assert.equal(db.recordsFor(id, "crash").length, 0, String(id));
        const stopped = db.recordsFor(id, "stopped");
        assert.equal(stopped.length, 1, String(id));
        assert.equal(stopped[0].message.split("\n")[0], `Restarted: ${WHY}`);
      }
      assert.equal(db.recordsFor(3, "stopped").length, 0);
      service.jobs.shutdown();
    });

    test("leaves outputs that started after the new publisher connected", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb([{ id: 1, name: "a", url: YOUTUBE }]);
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.start(1);
      t.mock.timers.enable({ apis: ["setTimeout"] });

      assert.equal(service.restartRunningOutputs(1, WHY, 0), 0);
      t.mock.timers.tick(1000);
      await flush();
      assert.deepEqual(fleet.procFor(YOUTUBE).killSignals, []);
      service.jobs.shutdown();
    });

    test("restarts a shared encode once, with its readers, and not the readers separately", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(2);
      await service.start(3);
      t.mock.timers.enable({ apis: ["setTimeout"] });

      assert.equal(
        service.restartRunningOutputs(1, WHY, Date.now() + 60_000),
        1,
      );
      t.mock.timers.tick(0);
      await flush();
      await flush();
      for (const id of [ENCODE_JOB, 2, 3]) {
        assert.equal(db.recordsFor(id, "stopped").length, 1, String(id));
        assert.equal(db.recordsFor(id, "crash").length, 0, String(id));
      }
      assert.match(
        db.recordsFor(ENCODE_JOB, "stopped")[0].message,
        /^Restarted: input format/,
      );
      assert.match(
        db.recordsFor(2, "stopped")[0].message,
        /^Shared encode restarted: input format changed/,
      );
      service.jobs.shutdown();
    });
  });

  describe("stats and diagnostics", () => {
    test("getStats links shared outputs to their shared encode", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());

      assert.equal(service.getStats(2).renditionId, null);

      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(2);

      assert.equal(service.encodes.getStats(ENCODE).ready, true);
      assert.equal(service.getStats(2).renditionId, ENCODE);
      await service.stopAndWait(2);
      assert.equal(
        service.getStats(2).renditionId,
        null,
        "only while it pulls one",
      );
      service.jobs.shutdown();
    });

    test("an output reading a shared encode names it in its events; the encode has its own key", async (t) => {
      const fleet = await makeFleet(t, { progressStallMs: FLEET_STALL_MS });
      const db = makeFleetDb();
      const diagnostics = makeDiagnosticsSpy();
      const service = fleet.createOutputService(
        db,
        makeReadyInputState(),
        diagnostics,
      );
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(2);
      const keepAlive = setInterval(
        () =>
          fleet
            .procFor(RENDITION_URL)
            ?.stdout.write(`total_size=${Date.now()}\n`),
        5,
      );
      t.after(() => clearInterval(keepAlive));
      fleet.procFor(YOUTUBE).stdout.write("total_size=10\n");

      await sleep(4 * FLEET_STALL_MS);

      const started = diagnostics.events.filter(
        (e) => e.event === "ffmpeg-started",
      );
      assert.deepEqual(
        started
          .map((e) => [e.encodeId ?? e.outputId, e.renditionId])
          .filter(([id]) => id !== 3),
        [
          [ENCODE, undefined],
          [2, ENCODE],
        ],
      );
      const restart = diagnostics.events.find(
        (e) => e.event === "ffmpeg-restart",
      );
      assert.ok(restart);
      assert.equal(restart.outputId, 2);
      assert.equal(restart.renditionId, ENCODE);
      const exited = diagnostics.events.find(
        (e) => e.event === "ffmpeg-exited" && e.outputId === 2,
      );
      assert.ok(exited);
      assert.equal(exited.renditionId, ENCODE);
      service.jobs.shutdown();
    });
  });
  describe("when to share", () => {
    const SOLO = [
      {
        id: 2,
        name: "YouTube",
        url: YOUTUBE,
        videoEncoding: "720p",
        audioEncoding: "1",
      },
    ];

    test("a single output with a recipe pulls the input directly, with byte-identical arguments", async (t) => {
      const fleet = await makeFleet(t);
      const service = fleet.createOutputService(
        makeFleetDb(SOLO),
        makeReadyInputState(),
      );

      await service.start(2);

      assert.deepEqual(
        fleet.spawnsTo(YOUTUBE)[0].args,
        buildFfmpegArgs(
          "rtmp://127.0.0.1:1935/live/stream-key",
          YOUTUBE,
          "1",
          "720p",
        ),
      );
      assert.equal(service.getStats(2).renditionId, null);
      service.jobs.shutdown();
    });

    test("a single output does not wait for a rendition and uses the 5 s input re-check", async (t) => {
      const fleet = await makeFleet(t);
      let ready = false;
      const service = fleet.createOutputService(makeFleetDb(SOLO), {
        ...makeReadyInputState(),
        isReady: () => ready,
      });
      t.mock.timers.enable({ apis: ["setTimeout"] });

      await service.start(2);
      ready = true;
      t.mock.timers.tick(1000);
      await flush();
      assert.equal(fleet.spawned.length, 0);
      t.mock.timers.tick(4000);
      await flush();
      assert.equal(fleet.spawnsTo(YOUTUBE).length, 1);
      service.jobs.shutdown();
    });

    test("an output that started direct keeps running direct when a second one is configured; the new one shares", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb(SOLO);
      const service = fleet.createOutputService(db, makeReadyInputState());
      await service.start(2);
      const direct = fleet.procFor(YOUTUBE);

      // Second output with the same recipe, and the encode the reconciler adds.
      db.outputs.set(3, {
        ...rowOf(db, 2),
        id: 3,
        name: "Twitch",
        url: TWITCH,
        desiredState: "stopped",
      });
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      rowOf(db, 3).desiredState = "running";
      await service.start(3);

      assert.deepEqual(
        direct.killSignals,
        [],
        "the first output was not touched",
      );
      assert.equal(service.getStats(2).status, "running");
      assert.equal(service.getStats(2).renditionId, null);
      assert.equal(service.getStats(3).renditionId, ENCODE);
      assert.deepEqual(
        fleet.spawnsTo(TWITCH)[0].args,
        buildFfmpegArgs(RENDITION_URL, TWITCH, "copy", "copy"),
      );
      assert.equal(
        service.encodes.readersOf(ENCODE),
        1,
        "only the output that reads it counts",
      );
      service.jobs.shutdown();
    });

    test("an output waiting for the encode goes direct if it stops being shared", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      t.mock.timers.enable({ apis: ["setTimeout"] });
      await service.start(2); // waits: the encode is not running
      assert.equal(fleet.spawned.length, 0);

      db.outputs.delete(3); // its only partner goes away
      t.mock.timers.tick(1000);
      await flush();

      assert.equal(fleet.spawnsTo(YOUTUBE).length, 1);
      assert.deepEqual(
        fleet.spawnsTo(YOUTUBE)[0].args,
        buildFfmpegArgs(
          "rtmp://127.0.0.1:1935/live/stream-key",
          YOUTUBE,
          "1",
          "720p",
        ),
      );
      service.jobs.shutdown();
    });

    test("readersOf counts the running outputs reading a rendition and drops when they stop", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      assert.equal(service.encodes.readersOf(ENCODE), 0);
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(2);
      await service.start(3);
      assert.equal(service.encodes.readersOf(ENCODE), 2);

      await service.stopAndWait(2);
      assert.equal(service.encodes.readersOf(ENCODE), 1);
      await service.stopAndWait(3);
      assert.equal(service.encodes.readersOf(ENCODE), 0);
      assert.equal(service.encodes.readersOf("nope"), 0);
      service.jobs.shutdown();
    });

    test("a rendition failure restarts the output reading it, never one that runs direct", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb(); // output 1 encodes, 2 and 3 share it
      const twitch = rowOf(db, 3);
      const service = fleet.createOutputService(db, makeReadyInputState());
      // output 2 starts while it is the only output with the recipe, so it runs direct.
      db.outputs.delete(3);
      await service.start(2);
      db.outputs.set(3, twitch);
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(3); // now shared: reads the encode
      assert.equal(service.getStats(2).renditionId, null);
      assert.equal(service.getStats(3).renditionId, ENCODE);

      const rendition = fleet.procFor(RENDITION_URL);
      rendition.emit("exit", 1, null);
      rendition.emit("close", 1, null);
      await flush();
      await flush();

      assert.deepEqual(
        fleet.procFor(TWITCH).killSignals,
        ["SIGTERM"],
        "the reader restarts",
      );
      assert.equal(crashRecords(db, 3).length, 1);
      assert.deepEqual(
        fleet.procFor(YOUTUBE).killSignals,
        [],
        "the direct output is left alone",
      );
      assert.equal(crashRecords(db, 2).length, 0);
      assert.equal(service.getStats(2).status, "running");
      service.jobs.shutdown();
    });

    test("a reader that stopped being shared mid-run is still restarted with its rendition", async (t) => {
      const fleet = await makeFleet(t);
      const db = makeFleetDb();
      const service = fleet.createOutputService(db, makeReadyInputState());
      t.mock.timers.enable({ apis: ["setTimeout"] });
      await service.jobs.start(ENCODE_JOB);
      markReady(fleet.procFor(RENDITION_URL));
      await flush();
      await service.start(2); // reads the encode
      db.outputs.delete(3); // now alone: no longer "shared" by the rule

      assert.equal(service.encodes.restart(ENCODE), true);
      await flush();
      await flush();

      assert.deepEqual(fleet.procFor(YOUTUBE).killSignals, ["SIGTERM"]);
      const stopped = db.recordsFor(2, "stopped");
      assert.match(stopped[0].message, /^Shared encode restarted by user/);
      service.jobs.shutdown();
    });
  });
});

describe("manual start", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  test("a start by a person is recorded in the History and the diagnostics", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1, { byUser: true });

    assert.deepEqual(db.errorRecords, [
      {
        message: "Started manually",
        kind: "started",
        failedAttempts: undefined,
      },
    ]);
    const event = diagnostics.events.find((e) => e.event === "job-user-start");
    assert.ok(event);
    assert.deepEqual(
      {
        outputId: event.outputId,
        sourceReady: event.sourceReady,
      },
      { outputId: 1, sourceReady: true },
    );

    service.jobs.shutdown();
  });

  test("starts by the app itself leave no record", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);

    assert.deepEqual(db.errorRecords, []);
    assert.equal(
      diagnostics.events.some((e) => e.event === "job-user-start"),
      false,
    );

    service.jobs.shutdown();
  });

  test("pressing Start on a running output records nothing", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    await service.start(1, { byUser: true });

    assert.deepEqual(db.errorRecords, []);

    service.jobs.shutdown();
  });

  test("a start while the input is not live says the output is waiting", async (t) => {
    const proc = new FakeFfmpeg();
    const db = makeDb();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
    });
    const input = { ...makeReadyInputState(), isReady: () => false };
    const service = createOutputService(db, input);

    await service.start(1, { byUser: true });

    assert.equal(
      db.errorRecords[0].message,
      "Started manually; waiting for its source to be ready",
    );
    assert.equal(service.getStats(1).status, "stopped");

    service.jobs.shutdown();
  });
});

describe("failures before a long run that a restart ended", () => {
  beforeEach(() => process.chdir(tempDir));
  afterEach(() => process.chdir(originalCwd));

  test("are not counted against the run after it", async (t) => {
    const procs: FakeFfmpeg[] = [];
    const db = makeDb();
    const createOutputService = await loadOutputService(
      t,
      () => {
        const proc = new FakeFfmpeg(1000 + procs.length);
        procs.push(proc);
        return proc;
      },
      { progressStallMs: 1e9, socketWarmupMs: 1e9 },
    );
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const advance = async (ms: number) => {
      t.mock.timers.tick(ms);
      await settle();
    };
    const service = createOutputService(db, makeReadyInputState());
    await service.start(1);
    for (const delay of [1000, 2000, 4000, 8000, 16000]) {
      lastOf(procs).stderr.write("Connection refused\n");
      await settle();
      lastOf(procs).emit("close", 1, null);
      await advance(delay);
    }
    await advance(60 * 60_000);
    assert.equal(service.restart(1), true);
    await settle();
    await advance(1);
    const count = procs.length;
    await advance(5000);
    lastOf(procs).emit("close", 1, null);
    await advance(1000);
    assert.equal(procs.length, count + 1, "retried after 1 s, not 16 s");
    db.setOutputDesiredState(1, "stopped");
    service.stop(1);
    await settle();
    assert.equal(lastOf(db.errorRecords).message, "");
    service.jobs.shutdown();
  });
});

describe("recovery from a crash", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  // The current error is what the output row says (as the real db derives it).
  function crashedDb(crashedAtMs: number) {
    const db = Object.assign(makeDb(), { recovered: [] as string[] });
    const output = db.getOutput(1);
    assert.ok(output);
    output.lastError = `${crashedAtMs}\nboom`;
    db.markJobRecovered = (jobId: string) => {
      db.recovered.push(jobId.replace(/^output:/, ""));
      output.lastError = null;
      return 3;
    };
    return db;
  }

  function writeData(proc: FakeFfmpeg) {
    proc.stdout.write(
      "total_size=4096\nout_time_ms=1000000\nbitrate=3200.0kbits/s\n",
    );
  }

  test("an output that runs for a minute after a crash is marked recovered and its retry count starts over", async (t) => {
    const proc = new FakeFfmpeg();
    const db = crashedDb(Date.now() - 120_000);
    const diagnostics = makeDiagnosticsSpy();
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      ssError: new Error("no ss"),
    });
    const service = createOutputService(db, makeReadyInputState(), diagnostics);

    await service.start(1);
    proc.emit("close", 1, null);
    assert.equal(service.getStats(1).failures, 1);
    await sleep(1100); // the retry starts it again
    writeData(proc);
    await sleep(40);
    assert.deepEqual(
      db.recovered,
      [],
      "a run that just started has recovered from nothing",
    );

    const realNow = Date.now;
    let now = realNow();
    t.mock.method(Date, "now", () => now);
    now += 30_000;
    await sleep(40);
    assert.deepEqual(db.recovered, [], "not yet a minute");

    now += 31_000;
    for (let i = 0; i < 50 && db.recovered.length === 0; i++) await sleep(40);
    assert.deepEqual(db.recovered, ["1"]);
    assert.equal(service.getStats(1).failures, 0);
    const event = diagnostics.events.find((e) => e.event === "job-recovered");
    assert.ok(event);
    assert.deepEqual(
      { crashes: event.crashes, failures: event.failures },
      { crashes: 3, failures: 1 },
    );

    await sleep(40);
    assert.deepEqual(db.recovered, ["1"], "only once");

    service.jobs.shutdown();
  });

  test("a crash recorded during this run is not one it recovered from", async (t) => {
    const proc = new FakeFfmpeg();
    const db = crashedDb(Date.now() + 10_000);
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      ssError: new Error("no ss"),
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    writeData(proc);
    const realNow = Date.now;
    let now = realNow();
    t.mock.method(Date, "now", () => now);
    now += 120_000;
    await sleep(40);

    assert.deepEqual(db.recovered, []);

    service.jobs.shutdown();
  });

  test("an output that is not writing data has not recovered", async (t) => {
    const proc = new FakeFfmpeg();
    const db = crashedDb(Date.now() - 120_000);
    const createOutputService = await loadOutputService(t, proc, {
      progressStallMs: 1e9,
      ssError: new Error("no ss"),
    });
    const service = createOutputService(db, makeReadyInputState());

    await service.start(1);
    const realNow = Date.now;
    let now = realNow();
    t.mock.method(Date, "now", () => now);
    now += 120_000;
    await sleep(40);

    assert.deepEqual(db.recovered, []);

    service.jobs.shutdown();
  });
});
