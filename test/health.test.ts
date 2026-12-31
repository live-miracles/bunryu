import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  after,
  afterEach,
  beforeEach,
  describe,
  type TestContext,
  test,
} from "node:test";
import express from "express";
import type { HealthSwitcher } from "../src/services/health.ts";
import {
  type HealthService,
  type HealthServiceDeps,
  type HealthSnapshot,
  isProbeUsable,
} from "../src/services/health.ts";
import type { InputState } from "../src/services/inputState.ts";
import { createInputState } from "../src/services/inputState.ts";
import type { ProbeResult } from "../src/services/mediaProbe.ts";
import type { OutputService } from "../src/services/outputs.ts";
import { createPipelineInputs } from "../src/services/pipelineInputs.ts";
import { createPipelineSource } from "../src/services/pipelineSource.ts";
import { createProbeScheduler } from "../src/services/probeScheduler.ts";
import type { RecordingStatus } from "../src/services/recordings.ts";
import type {
  SrtRelayInputStatus,
  SrtRelayLegStatus,
  SrtRelayService,
  SrtRelayStats,
  SrtRelayStreamStatus,
} from "../src/services/srtRelay.ts";
import type {
  SwitcherStatus,
  SwitcherStream,
} from "../src/services/switcher.ts";
import type { Db, Output, Pipeline, PipelineInput } from "../src/types.ts";
import type { DiagnosticsLogger } from "../src/utils/diagnostics.ts";
import type { HealthVerdicts } from "../src/utils/healthVerdicts.ts";
import {
  NO_SIGNAL_MESSAGE,
  reportedInputState,
} from "../src/utils/inputStatus.ts";
import type { SrsApi } from "../src/utils/srs.ts";
import { freshImport } from "./helpers/freshImport.ts";
import { dispatch } from "./helpers/http.ts";

describe("health media probe validation", () => {
  test("accepts video with codec and dimensions", () => {
    assert.equal(
      isProbeUsable({
        video: {
          codec: "h264",
          width: 1920,
          height: 1080,
          fps: 50,
          profile: "Main",
          level: "4.2",
          fieldOrder: "progressive",
        },
        audio: null,
        audioTracks: [],
      }),
      true,
    );
  });

  test("rejects missing or dimensionless video", () => {
    assert.equal(isProbeUsable(null), false);
    assert.equal(
      isProbeUsable({ video: null, audio: null, audioTracks: [] }),
      false,
    );
    assert.equal(
      isProbeUsable({
        video: {
          codec: "h264",
          width: 0,
          height: 0,
          fps: null,
          profile: "",
          level: "",
          fieldOrder: null,
        },
        audio: null,
        audioTracks: [],
      }),
      false,
    );
  });
});

// ── createHealthService poll orchestration ─────────────

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-health-"));
const originalCwd = process.cwd();

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// Lets a poll and the unstaggered ffprobe it starts finish. With these fakes a poll needs only
// microtasks, so it is over when the first wait ends; the second begins after it, so its timer
// is due after the probe's 0 ms one. With one wait, a poll slowed by a busy machine started its
// probe too late for the next poll.
async function settlePoll() {
  await sleep(20);
  await sleep(5);
}

// What GET /api/health serves: the snapshot plus the verdicts of every input and output.
type HealthResponse = HealthSnapshot & { verdicts: HealthVerdicts };

function getSnapshot(app: object): Promise<HealthResponse> {
  return dispatch(app, "GET", "/api/health").then((res) => res.body);
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

// SRS as the health poll sees it: the streams and clients it has, or an Error to make that
// call fail. A function is asked again at every poll, so SRS can change between polls.
function fakeSrs({
  streams = [],
  clients = [],
}: {
  streams?: unknown;
  clients?: unknown;
} = {}) {
  const answer = (value: unknown) => async () => {
    const current = typeof value === "function" ? value() : value;
    if (current instanceof Error) throw current;
    return current;
  };
  return {
    streams: answer(streams),
    clients: answer(clients),
  } as unknown as SrsApi;
}

// A diagnostics event has whatever fields the code under test logged, and the tests read
// them by name.
// oxlint-disable-next-line typescript/no-explicit-any
type DiagEvent = { event: string; [field: string]: any };

interface FakeLogRow {
  id: number;
  pipelineId: number;
  event: string;
  message: string;
}

// The pipelines and outputs are partial rows: a test gives only the fields its scenario reads.
// An input is RTMP unless the test says SRT.
function makeFakeDb(
  pipelines: Array<Partial<Pipeline>>,
  outputs: Array<Partial<Output>> = [],
) {
  for (const p of pipelines) {
    p.onAir ??= "main";
    p.mainType ??= "rtmp";
    p.backupType ??= p.mainType;
    p.video ??= null;
    p.videoMode ??= "loop";
    p.videoStartSec ??= 0;
  }
  const logs: FakeLogRow[] = [];
  const db = {
    logs,
    appendLogThrows: false,
    getConfigRev: () => 1,
    listPipelines: () => pipelines,
    getPipeline: (id: number) => pipelines.find((p) => p.id === id),
    listOutputs: () => outputs,
    appendPipelineLog(pipelineId: number, event: string, message: string) {
      if (this.appendLogThrows) throw new Error("db busy");
      logs.push({ id: logs.length + 1, pipelineId, event, message });
      return logs.length;
    },
    updatePipelineLog(pipelineId: number, id: number, message: string) {
      const row = logs.find((l) => l.id === id && l.pipelineId === pipelineId);
      if (row) row.message = message;
      return !!row;
    },
  };
  return db as unknown as Db & { logs: FakeLogRow[]; appendLogThrows: boolean };
}

type FakeDb = ReturnType<typeof makeFakeDb>;

function makeFakeOutputService() {
  const restarts: Array<{
    pipelineId: number;
    staggerBase: number | undefined;
  }> = [];
  const formatRestarts: Array<{
    pipelineId: number;
    why: string;
    startedBeforeMs: number;
  }> = [];
  return {
    restarts,
    getStats: () => ({
      status: "stopped",
      pid: null,
      bitrateKbps: null,
      startedAtMs: null,
      failures: 0,
      warningReason: null,
      memoryUsageBytes: null,
      memoryLimitBytes: null,
      cpuPercent: null,
    }),
    restartPipelineOutputs(pipelineId: number, staggerBase?: number) {
      restarts.push({ pipelineId, staggerBase });
      return 0;
    },
    formatRestarts,
    restartRunningOutputs(
      pipelineId: number,
      why: string,
      startedBeforeMs: number,
    ) {
      formatRestarts.push({ pipelineId, why, startedBeforeMs });
      return 3;
    },
    takeInputFault: () => false,
  } as unknown as OutputService & {
    restarts: typeof restarts;
    formatRestarts: typeof formatRestarts;
  };
}

// Goryu, readable, with what `statusOf` says about each stream and nothing published by default.
function makeFakeSrtRelay(
  statusOf: (name: string) => SrtRelayStreamStatus = () =>
    makeBondingStatus({ inputActive: false }),
  recvKbps: () => number | null = () => null,
): SrtRelayService {
  return {
    refresh: async () => {},
    getStats: () => ({ status: "running", lastError: null }),
    getStreamStatus: statusOf,
    getPublisher: (name: string) =>
      statusOf(name).inputActive
        ? { id: `srt-${name}`, recvKbps: recvKbps() }
        : null,
    getReaders: () => [],
  } as unknown as SrtRelayService;
}

// The SRS/relay rows of the Server events table, without any host resource rows a
// real /proc reading on the machine running the tests could add.
function srsServiceEvents(service: HealthService) {
  return service.getSrsEvents().filter((e) => e.source !== "host");
}

function makeDiagnosticsSpy() {
  const events: DiagEvent[] = [];
  return {
    events,
    event(event: string, fields: Record<string, unknown> = {}) {
      events.push({ event, ...fields });
    },
    close() {},
  } as unknown as DiagnosticsLogger & { events: typeof events };
}

// Fills in the full SrtRelayStreamStatus shape (see src/services/srtRelay.ts)
// so tests only need to specify the fields a given scenario cares about.
type BondingOverrides = Partial<Omit<SrtRelayStreamStatus, "input">> & {
  input?: Partial<SrtRelayInputStatus>;
};

function makeBondingStatus(
  overrides: BondingOverrides = {},
): SrtRelayStreamStatus {
  const { input: inputOverrides, ...rest } = overrides;
  return {
    inputActive: true,
    lastInputPacketAt: null,
    lastErrorAt: null,
    lastError: null,
    ...rest,
    input: {
      bonded: true,
      peer: null,
      recvPacketsTotal: 0,
      recvUniquePacketsTotal: 0,
      recvLossTotal: 0,
      recvDropTotal: 0,
      retransTotal: 0,
      rttMs: null,
      latencyMs: 100,
      bandwidthMbps: null,
      recvRateMbps: null,
      belatedTotal: 0,
      belatedAvgMs: null,
      undecryptTotal: null,
      reorderDistance: null,
      rcvBufMs: null,
      legs: [],
      ...inputOverrides,
    },
  };
}

function makeLeg(
  overrides: Partial<SrtRelayLegStatus> = {},
): SrtRelayLegStatus {
  return {
    ip: "203.0.113.10",
    port: 10081,
    state: "running",
    rttMs: 5,
    latencyMs: 100,
    recvPacketsTotal: 0,
    recvUniquePacketsTotal: 0,
    recvLossTotal: 0,
    recvDropTotal: 0,
    retransTotal: 0,
    bandwidthMbps: 10,
    recvRateMbps: 1,
    belatedTotal: 0,
    belatedAvgMs: 0,
    undecryptTotal: 0,
    reorderDistance: 0,
    rcvBufMs: 100,
    ...overrides,
  };
}

// A relay double whose getStreamStatus() result the test can swap out between
// polls to simulate the bonded relay's stats changing over time.
function makeFakeSrtRelayMutable(initialStatus: SrtRelayStreamStatus) {
  let status = initialStatus;
  let kbps: number | null = null;
  return Object.assign(
    makeFakeSrtRelay(
      () => status,
      () => kbps,
    ),
    {
      setStatus(next: SrtRelayStreamStatus, recvKbps: number | null = null) {
        status = next;
        kbps = recvKbps;
      },
    },
  );
}

async function tickPoll(t: TestContext, ms = 5000) {
  t.mock.timers.tick(ms);
  await settlePoll();
}

function makeFakeInputState() {
  const live = new Map<number, boolean>();
  const inputState = {
    setReadable() {},
    isReadable: () => true,
    setPipelineState(id: number, isLive: boolean) {
      live.set(id, isLive);
    },
    setInputResolution() {},
    clearPipeline(id: number) {
      live.delete(id);
    },
    keepOnly(ids: Set<number>) {
      for (const id of [...live.keys()]) {
        if (!ids.has(id)) this.clearPipeline(id);
      }
    },
    isLive: (id: number) => live.get(id) ?? false,
  };
  return inputState as unknown as InputState;
}

type ExecFileCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

// loadHealthService() has replaced execFile with a mock; a test re-scripts it here.
function mockExecFile(
  implementation: (
    command: string,
    args: string[],
    options: unknown,
    callback: ExecFileCallback,
  ) => unknown,
) {
  (
    childProcess.execFile as unknown as {
      mock: { mockImplementation(fn: typeof implementation): void };
    }
  ).mock.mockImplementation(implementation);
}

// A health service for pipelines none of which has backup on.
const NO_SWITCHER: HealthSwitcher = {
  stream: () => null,
  status: () => null,
  restart: () => false,
  leaveMissingVideo: () => false,
  alerts: () => [],
  requestAutoSwitch: () => ({
    ok: false,
    reason: "backup-off",
    error: "Backup input is off for this pipeline",
    outputsRestart: false,
  }),
};

// The fake shared encodes of a test that has none.
const NO_SHARED_ENCODES: HealthServiceDeps["sharedEncodes"] = {
  list: () => [],
  getStats: () => {
    throw new Error("no shared encodes");
  },
};

// The media folder of a test with no video input.
const NO_MEDIA: HealthServiceDeps["media"] = {
  peek: () => ({ exists: false, probe: null }),
};

const NO_RECORDINGS: HealthServiceDeps["recordings"] = {
  status: () => null,
  checkDisk: () => {},
  restartIfOlder: () => {},
};

// A test names the dependencies it cares about; the rest are fakes that do nothing.
function healthDeps(
  given: Pick<HealthServiceDeps, "db"> & Partial<HealthServiceDeps>,
): HealthServiceDeps {
  const probes =
    given.probes ??
    createProbeScheduler({ db: given.db, diagnostics: given.diagnostics });
  return {
    probes,
    outputService: makeFakeOutputService(),
    srtRelayService: makeFakeSrtRelay(),
    inputState: makeFakeInputState(),
    pipelineInputs: createPipelineInputs({ probes }),
    switcher: NO_SWITCHER,
    sharedEncodes: NO_SHARED_ENCODES,
    recordings: NO_RECORDINGS,
    media: NO_MEDIA,
    ...given,
  };
}

async function loadHealthService(t: TestContext) {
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
    "listen 1935;\nhttp_api {\n    listen 1985;\n}\n",
    "utf8",
  );
  fs.writeFileSync(path.join(tempDir, "goryu.json"), "{}");
  // No pipeline in these tests reaches the ffprobe-scheduling branch with a
  // real url unless explicitly connected+protocol'd; guard it anyway so a
  // real ffprobe binary is never shelled out to during this suite.
  t.mock.method(
    childProcess,
    "execFile",
    (
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb: (...args: unknown[]) => void,
    ) => {
      queueMicrotask(() => cb(new Error("ffprobe disabled in test"), "", ""));
    },
  );
  return (
    await freshImport<typeof import("../src/services/health.ts")>(
      "../src/services/health.ts",
      import.meta.url,
    )
  ).createHealthService;
}

describe("createHealthService poll orchestration", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  test("marks srsReachable false and logs a down event when the streams fetch rejects", async (t) => {
    const down = new Error("ECONNREFUSED");
    const createHealthService = await loadHealthService(t);
    const db = makeFakeDb([]);
    const service = createHealthService(
      healthDeps({ db, srs: fakeSrs({ streams: down, clients: down }) }),
    );
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();

    const snapshot = await getSnapshot(app);
    assert.equal(snapshot.srsReachable, false);
    const events = srsServiceEvents(service);
    assert.equal(events.length, 1);
    assert.equal(events[0].source, "srs");
    assert.equal(events[0].type, "problem");
    assert.match(events[0].message, /ECONNREFUSED/);

    service.shutdown();
  });

  test("/api/health carries a verdict for every saved input and output, worked out when asked", async (t) => {
    t.mock.method(console, "error", () => {});
    const createHealthService = await loadHealthService(t);
    const outputs: Array<Partial<Output>> = [
      {
        id: 1,
        pipelineId: 1,
        name: "YouTube",
        desiredState: "stopped",
        videoEncoding: "copy",
        url: "rtmp://a.example/live/key",
        audioEncoding: "copy",
        lastError: null,
        hasErrorHistory: false,
      },
    ];
    const db = makeFakeDb(
      [
        {
          id: 1,
          name: "Hindi",
          streamKey: "key01_a",
          groupId: null,
        },
      ],
      outputs,
    );
    const diagnostics = makeDiagnosticsSpy();
    const service = createHealthService(
      healthDeps({ db, diagnostics, srs: fakeSrs() }),
    );
    const app = express();
    service.registerRoutes(app);
    service.start();
    await settlePoll();

    let { verdicts } = await getSnapshot(app);
    assert.deepEqual(verdicts.inputs[1], { status: "off", issues: [] });
    assert.deepEqual(verdicts.outputs["1"], { status: "off", issues: [] });

    // The operator starts the output: its verdict follows at once, not at the next poll.
    outputs[0].desiredState = "running";
    ({ verdicts } = await getSnapshot(app));
    assert.equal(verdicts.outputs["1"].status, "warn");
    assert.match(verdicts.outputs["1"].issues[0].message, /waiting to start/);

    // A database that cannot be read leaves the response without verdicts, not failed.
    db.listOutputs = () => {
      throw new Error("database is locked");
    };
    const snapshot = await getSnapshot(app);
    assert.deepEqual(snapshot.verdicts, {
      inputs: {},
      outputs: {},
      backupInputs: {},
    });
    assert.equal(typeof snapshot.srsReachable, "boolean");
    const failed = diagnostics.events.find(
      (e) => e.event === "status-verdict-failed",
    );
    assert.ok(failed);
    assert.match(failed.error, /database is locked/);

    service.shutdown();
  });

  test("a poll that throws is recorded and does not reject unhandled", async (t) => {
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("ECONNREFUSED");
    });
    const createHealthService = await loadHealthService(t);
    const db = makeFakeDb([]);
    db.listPipelines = () => {
      throw new Error("database is locked");
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));
    const events: DiagEvent[] = [];
    const service = createHealthService(
      healthDeps({
        db,
        diagnostics: {
          event: (event, fields) => events.push({ event, ...fields }),
          close: async () => {},
        },
      }),
    );

    service.start();
    await settlePoll();
    service.shutdown();

    assert.deepEqual(unhandled, []);
    const failed = events.find((e) => e.event === "health-poll-failed");
    assert.ok(failed, "expected a health-poll-failed diagnostics event");
    assert.match(failed.error, /database is locked/);
  });

  test("hands each snapshot to its listeners, and a listener that throws does not stop the poll", async (t) => {
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("ECONNREFUSED");
    });
    const createHealthService = await loadHealthService(t);
    const events: DiagEvent[] = [];
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([]),
        diagnostics: {
          event: (event, fields) => events.push({ event, ...fields }),
          close: async () => {},
        },
      }),
    );
    const seen: HealthSnapshot[] = [];
    service.onSnapshot((snapshot) => seen.push(snapshot));
    service.onSnapshot(() => {
      throw new Error("listener bug");
    });
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();
    service.shutdown();

    assert.equal(seen.length, 1);
    assert.equal(seen[0], service.getSnapshot());
    // The response is the snapshot plus the verdicts worked out when it is asked for.
    const { verdicts, ...served } = await getSnapshot(app);
    assert.deepEqual(served, JSON.parse(JSON.stringify(seen[0])));
    assert.deepEqual(verdicts, { inputs: {}, outputs: {}, backupInputs: {} });
    const failed = events.filter(
      (e) => e.event === "health-snapshot-listener-failed",
    );
    assert.equal(failed.length, 1);
    assert.match(failed[0].error, /listener bug/);
  });

  test("does not log a second down event on consecutive unreachable polls", async (t) => {
    const down = new Error("down");
    const createHealthService = await loadHealthService(t);
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([]),
        srs: fakeSrs({ streams: down, clients: down }),
      }),
    );
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();
    const snap1 = await getSnapshot(app);
    assert.equal(snap1.srsReachable, false);
    assert.equal(srsServiceEvents(service).length, 1);

    service.shutdown();
  });

  test("a malformed (non-JSON) streams response is treated as unreachable, not a crash", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/")) {
        return {
          ok: true,
          status: 200,
          json: async () => JSON.parse("not json"),
        };
      }
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const service = createHealthService(healthDeps({ db: makeFakeDb([]) }));
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();

    const snapshot = await getSnapshot(app);
    assert.equal(snapshot.srsReachable, false);

    service.shutdown();
  });

  test("a clients-endpoint failure alone does not flip srsReachable false (streams endpoint is load-bearing)", async (t) => {
    const createHealthService = await loadHealthService(t);
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([]),
        srs: fakeSrs({
          streams: [],
          clients: new Error("clients endpoint down"),
        }),
      }),
    );
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();

    const snapshot = await getSnapshot(app);
    assert.equal(snapshot.srsReachable, true);

    service.shutdown();
  });

  // POLL_INTERVAL_MS (5s) is not configurable, so these two tests fake only
  // 'setInterval' to fire the second poll deterministically without a real
  // 5s wait, while leaving setTimeout/setImmediate real so the async fetch
  // chain and ffprobe scheduling underneath each poll still resolve normally.
  test("logs an up event once SRS becomes reachable again after an outage", async (t) => {
    let failing = true;
    const down = new Error("down");
    const createHealthService = await loadHealthService(t);
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([]),
        srs: fakeSrs({
          streams: () => (failing ? down : []),
          clients: () => (failing ? down : []),
        }),
      }),
    );
    const app = express();
    service.registerRoutes(app);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    assert.equal((await getSnapshot(app)).srsReachable, false);
    assert.equal(srsServiceEvents(service).length, 1);

    failing = false;
    t.mock.timers.tick(5000);
    await settlePoll();

    assert.equal((await getSnapshot(app)).srsReachable, true);
    const events = srsServiceEvents(service);
    assert.equal(events.length, 2);
    assert.equal(events[1].type, "recovered");

    service.shutdown();
  });

  test("hides a pipeline as offline during an SRS outage even though it was live moments before", async (t) => {
    let reachable = true;
    const pipeline = { id: 1, name: "P1", streamKey: "key01" };
    const down = new Error("down");
    const liveStream = {
      id: "s1",
      name: "key01",
      vhost: "__defaultVhost__",
      app: "live",
      tcUrl: "rtmp://x/live",
      live_ms: 0,
      publish: { active: true, cid: "cid-1" },
      kbps: { recv_30s: 100, send_30s: 100 },
      clients: 1,
      video_frames: 0,
      recv_bytes: 0,
      send_bytes: 0,
    };
    const createHealthService = await loadHealthService(t);
    const db = makeFakeDb([pipeline]);
    const service = createHealthService(
      healthDeps({
        db,
        srs: fakeSrs({
          streams: () => (reachable ? [liveStream] : down),
          clients: () => (reachable ? [] : down),
        }),
      }),
    );
    const app = express();
    service.registerRoutes(app);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    const liveSnap = await getSnapshot(app);
    assert.equal(liveSnap.pipelines["1"].input.connected, true);
    assert.equal(liveSnap.pipelines["1"].input.connected, true);
    assert.ok(db.logs.some((l) => l.event === "online"));

    reachable = false;
    t.mock.timers.tick(5000);
    await settlePoll();

    const outageSnap = await getSnapshot(app);
    assert.equal(outageSnap.srsReachable, false);
    // Displayed state must not show a stale "green" input while SRS
    // itself is unreachable, even though the pipeline was live seconds
    // ago and no offline log entry has fired (no false transition).
    assert.equal(outageSnap.pipelines["1"].input.connected, false);
    assert.equal(outageSnap.pipelines["1"].input.connected, false);
    assert.equal(
      db.logs.filter((l) => l.event === "offline").length,
      0,
      "an SRS outage must not itself log a pipeline offline transition",
    );

    service.shutdown();
  });

  test("the inputs of a pipeline with backup on are observed each for itself, and the pipeline's own input is the one on air", async (t) => {
    const createHealthService = await loadHealthService(t);
    const stream = (name: string) => ({
      id: `id-${name}`,
      name,
      vhost: "__defaultVhost__",
      app: "live",
      tcUrl: "rtmp://x/live",
      live_ms: 0,
      publish: { active: true, cid: `cid-${name}` },
      kbps: { recv_30s: 0, send_30s: 0 },
      clients: 0,
      video_frames: 0,
      recv_bytes: 0,
      send_bytes: 0,
    });
    const db = makeFakeDb([
      {
        id: 1,
        name: "On",
        streamKey: "key01_a",
        backup: true,
        onAir: "backup",
      },
      { id: 2, name: "Off", streamKey: "key02_b", backup: false },
    ]);
    const probes = createProbeScheduler({ db });
    const pipelineInputs = createPipelineInputs({ probes });
    const service = createHealthService(
      healthDeps({
        db,
        probes,
        pipelineInputs,
        srs: fakeSrs({
          streams: [
            stream("key01_a"),
            stream("swch_key01_a"),
            stream("key02_b"),
          ],
        }),
      }),
    );
    const app = express();
    service.registerRoutes(app);
    service.start();
    await settlePoll();

    const snapshot = await getSnapshot(app);
    assert.equal(pipelineInputs.isLive(1, "main"), true);
    assert.equal(pipelineInputs.isLive(1, "backup"), false);
    assert.equal(
      pipelineInputs.isLive(2, "main"),
      false,
      "a pipeline with backup off has no inputs of its own",
    );
    assert.equal(
      snapshot.pipelines["1"].input.connected,
      false,
      "nothing publishes the input on air, whatever the others do",
    );
    assert.equal(snapshot.pipelines["2"].input.connected, true);

    service.shutdown();
  });

  test("does not crash the poll loop when appendPipelineLog throws", async (t) => {
    const pipeline = { id: 1, name: "P1", streamKey: "key01" };
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/")) {
        return jsonResponse({
          code: 0,
          streams: [
            {
              id: "s1",
              name: "key01",
              vhost: "__defaultVhost__",
              app: "live",
              tcUrl: "rtmp://x/live",
              live_ms: 0,
              publish: { active: true, cid: "cid-1" },
              kbps: { recv_30s: 0, send_30s: 0 },
              clients: 1,
              video_frames: 0,
              recv_bytes: 0,
              send_bytes: 0,
            },
          ],
        });
      }
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const db = makeFakeDb([pipeline]);
    db.appendLogThrows = true;
    const outputService = makeFakeOutputService();
    const service = createHealthService(healthDeps({ db, outputService }));
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();

    const snapshot = await getSnapshot(app);
    assert.equal(snapshot.pipelines["1"].input.connected, true);
    // The pipeline just went live: restartPipelineOutputs must still have
    // been invoked even though appendPipelineLog threw.
    assert.equal(outputService.restarts.length, 1);
    assert.equal(outputService.restarts[0].pipelineId, 1);

    service.shutdown();
  });

  test("restartPipelineOutputs is invoked exactly once on the offline-to-online transition", async (t) => {
    const pipeline = { id: 1, name: "P1", streamKey: "key01" };
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/")) {
        return jsonResponse({
          code: 0,
          streams: [
            {
              id: "s1",
              name: "key01",
              vhost: "__defaultVhost__",
              app: "live",
              tcUrl: "rtmp://x/live",
              live_ms: 0,
              publish: { active: true, cid: "cid-1" },
              kbps: { recv_30s: 0, send_30s: 0 },
              clients: 1,
              video_frames: 0,
              recv_bytes: 0,
              send_bytes: 0,
            },
          ],
        });
      }
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const outputService = makeFakeOutputService();
    const service = createHealthService(
      healthDeps({ db: makeFakeDb([pipeline]), outputService }),
    );
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();
    assert.equal(outputService.restarts.length, 1);

    service.shutdown();
  });

  test("shutdown stops the poll interval", async (t) => {
    let fetches = 0;
    t.mock.timers.enable({ apis: ["setInterval"] });
    t.mock.method(globalThis, "fetch", async () => {
      fetches++;
      return jsonResponse({ code: 0, streams: [], clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const service = createHealthService(healthDeps({ db: makeFakeDb([]) }));

    service.start();
    await settlePoll();
    service.shutdown();
    const before = fetches;
    await tickPoll(t);
    await tickPoll(t);

    assert.equal(fetches, before, "no poll runs after shutdown");
  });

  test("a deleted pipeline is forgotten by the input state, so its live flag cannot linger", async (t) => {
    const pipeline = { id: 1, name: "P1", streamKey: "key01" };
    const pipelines = [pipeline];
    t.mock.timers.enable({ apis: ["setInterval"] });
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/")) {
        return jsonResponse({
          code: 0,
          streams: [
            {
              id: "s1",
              name: "key01",
              vhost: "__defaultVhost__",
              app: "live",
              tcUrl: "rtmp://x/live",
              live_ms: 0,
              publish: { active: true, cid: "cid-1" },
              kbps: { recv_30s: 0, send_30s: 0 },
              clients: 1,
              video_frames: 0,
              recv_bytes: 0,
              send_bytes: 0,
            },
          ],
        });
      }
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const inputState = makeFakeInputState();
    const service = createHealthService(
      healthDeps({ db: makeFakeDb(pipelines), inputState }),
    );
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();
    assert.equal(inputState.isLive(1), true);

    pipelines.length = 0;
    await tickPoll(t);

    assert.equal(inputState.isLive(1), false);
    service.shutdown();
  });

  test("a deleted pipeline leaves no per-pipeline state, so its id reused is not a publisher change", async (t) => {
    const pipeline = { id: 1, name: "P1", streamKey: "key01" };
    const pipelines = [pipeline];
    let cid = "cid-1";
    t.mock.timers.enable({ apis: ["setInterval"] });
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/")) {
        return jsonResponse({
          code: 0,
          streams: [
            {
              id: "s1",
              name: "key01",
              vhost: "__defaultVhost__",
              app: "live",
              tcUrl: "rtmp://x/live",
              live_ms: 0,
              publish: { active: true, cid },
              kbps: { recv_30s: 0, send_30s: 0 },
              clients: 1,
              video_frames: 0,
              recv_bytes: 0,
              send_bytes: 0,
            },
          ],
        });
      }
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const db = makeFakeDb(pipelines);
    const diagnostics = makeDiagnosticsSpy();
    const service = createHealthService(healthDeps({ db, diagnostics }));
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();
    assert.equal(db.logs.filter((l) => l.event === "online").length, 1);

    // Deleted while its input is live, then a pipeline with the same id is added
    // and another encoder is live on it: the new publisher is not compared with
    // the one the deleted pipeline had.
    pipelines.length = 0;
    await tickPoll(t);
    pipelines.push(pipeline);
    cid = "cid-2";
    await tickPoll(t);
    assert.equal(db.logs.filter((l) => l.event === "online").length, 2);
    assert.deepEqual(
      diagnostics.events.filter(
        (e) => e.event === "input-publisher-transition",
      ),
      [],
    );

    service.shutdown();
  });

  test("an unassigned/deleted pipeline never appears in the snapshot", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const service = createHealthService(healthDeps({ db: makeFakeDb([]) }));
    const app = express();
    service.registerRoutes(app);

    service.start();
    await settlePoll();

    const snapshot = await getSnapshot(app);
    assert.deepEqual(snapshot.pipelines, {});

    service.shutdown();
  });
});

describe("createHealthService diagnostics and bonded-leg alerts", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  function streamFixture(overrides = {}) {
    return {
      id: "s1",
      name: "key01",
      vhost: "__defaultVhost__",
      app: "live",
      tcUrl: "rtmp://x/live",
      live_ms: 0,
      publish: { active: true, cid: "cid-1" },
      kbps: { recv_30s: 1000, send_30s: 0 },
      clients: 1,
      video_frames: 0,
      recv_bytes: 0,
      send_bytes: 0,
      ...overrides,
    };
  }

  test("surfaces packet-drop, retransmission, belated and latency alerts once a relay baseline exists", async (t) => {
    const createHealthService = await loadHealthService(t);
    const before = makeBondingStatus({
      input: {
        recvUniquePacketsTotal: 1000,
        recvDropTotal: 0,
        retransTotal: 0,
        belatedTotal: 0,
        latencyMs: 100,
      },
    });
    const relay = makeFakeSrtRelayMutable(before);
    relay.setStatus(before, 1000);
    const diagnostics = makeDiagnosticsSpy();
    const pipeline = {
      id: 1,
      name: "P1",
      streamKey: "key01",
      mainType: "srt" as const,
    };
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([pipeline]),
        srtRelayService: relay,
        diagnostics,
        srs: fakeSrs(),
      }),
    );
    const app = express();
    service.registerRoutes(app);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    // Baseline poll: no previous sample yet, so no alerts should fire.
    assert.deepEqual((await getSnapshot(app)).pipelines["1"].alerts, []);

    relay.setStatus(
      makeBondingStatus({
        input: {
          recvUniquePacketsTotal: 1600,
          recvDropTotal: 50,
          retransTotal: 40,
          belatedTotal: 150,
          latencyMs: 5000,
        },
      }),
      300,
    );
    await tickPoll(t);

    const alerts = (await getSnapshot(app)).pipelines["1"].alerts;
    assert.deepEqual(
      alerts.map((a) => a.code),
      [
        "srt-packets-dropped",
        "srt-retransmissions",
        "srt-belated-packets",
        "srt-high-latency",
      ],
    );

    service.shutdown();
  });

  test("one pipeline whose poll throws is marked, the others go on, and it recovers", async (t) => {
    const createHealthService = await loadHealthService(t);
    const relay = makeFakeSrtRelayMutable(makeBondingStatus());
    const getStreamStatus = relay.getStreamStatus;
    let broken = false;
    relay.getStreamStatus = (name) => {
      if (broken && name === "key01") throw new Error("bad data");
      return getStreamStatus(name);
    };
    const diagnostics = makeDiagnosticsSpy();
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([
          { id: 1, name: "P1", streamKey: "key01", mainType: "srt" },
          { id: 2, name: "P2", streamKey: "key02", mainType: "srt" },
        ]),
        srtRelayService: relay,
        diagnostics,
        srs: fakeSrs(),
      }),
    );
    const app = express();
    service.registerRoutes(app);
    const codes = async (id: string) =>
      (await getSnapshot(app)).pipelines[id].alerts.map((a) => a.code);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    assert.deepEqual(await codes("1"), []);
    const before = (await getSnapshot(app)).generatedAt;

    broken = true;
    await tickPoll(t);
    await tickPoll(t);
    assert.deepEqual(await codes("1"), ["pipeline-unchecked"]);
    assert.deepEqual(await codes("2"), []);
    assert.notEqual((await getSnapshot(app)).generatedAt, before);
    const failed = diagnostics.events.filter(
      (e) => e.event === "pipeline-poll-failed",
    );
    assert.deepEqual(
      failed.map((e) => e.pipelineId),
      [1],
    );

    broken = false;
    await tickPoll(t);
    assert.deepEqual(await codes("1"), []);
    assert.ok(
      diagnostics.events.some((e) => e.event === "pipeline-poll-recovered"),
    );
    service.shutdown();
  });

  describe("input frame rate", () => {
    // Polls an RTMP input whose ffprobe reports 50 fps; `framesPerPoll(i)`
    // is how many frames SRS counts between poll i-1 and poll i (5 s).
    // The measurement window is 2 minutes, i.e. 24 polls.
    async function pollFrameRate(
      t: TestContext,
      framesPerPoll: (poll: number) => number,
      {
        polls = 27,
        changeCidAt = null,
      }: { polls?: number; changeCidAt?: number | null } = {},
    ) {
      let frames = 1024;
      let audioFrames = 1024;
      let cid = "cid-1";
      t.mock.method(globalThis, "fetch", async (url: unknown) => {
        if (String(url).includes("/streams/"))
          return jsonResponse({
            code: 0,
            streams: [
              // As SRS 7 reports it: `frames` adds the audio frames to the video ones.
              streamFixture({
                video_frames: frames,
                audio_frames: audioFrames,
                frames: frames + audioFrames,
                publish: { active: true, cid },
              }),
            ],
          });
        return jsonResponse({ code: 0, clients: [] });
      });
      const createHealthService = await loadHealthService(t);
      mockExecFile((_cmd, _args, _opts, cb) => {
        queueMicrotask(() =>
          cb(
            null,
            JSON.stringify({
              streams: [
                {
                  codec_type: "video",
                  codec_name: "h264",
                  width: 1920,
                  height: 1080,
                  r_frame_rate: "50/1",
                },
              ],
            }),
            "",
          ),
        );
        return { kill() {} };
      });
      const service = createHealthService(
        healthDeps({
          db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        }),
      );
      const app = express();
      service.registerRoutes(app);
      t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
      service.start();
      await sleep(300);
      const history = [];
      for (let i = 1; i <= polls; i++) {
        frames += framesPerPoll(i);
        audioFrames += 235; // 48 kHz AAC
        if (i === changeCidAt) cid = "cid-2";
        await tickPoll(t);
        history.push(
          (await getSnapshot(app)).pipelines["1"].alerts.map((a) => a.code),
        );
      }
      service.shutdown();
      return history;
    }

    test("warns when the counted frame rate is below 90% of the probed rate", async (t) => {
      // 200 frames per 5 s poll is 40 fps against a 50 fps encoder.
      const history = await pollFrameRate(t, () => 200);
      assert.deepEqual(history[22], []);
      assert.ok(
        history.at(-1)?.includes("input-low-framerate"),
        `expected input-low-framerate, got ${JSON.stringify(history.at(-1))}`,
      );
    });

    test("warns when the counted frame rate is above 110% of the probed rate", async (t) => {
      const history = await pollFrameRate(t, () => 280);
      assert.ok(
        history.at(-1)?.includes("input-high-framerate"),
        `expected input-high-framerate, got ${JSON.stringify(history.at(-1))}`,
      );
    });

    test("stays quiet at the probed rate, even with counter steps every other poll", async (t) => {
      // SRS adds frames in batches; 500 then 0 is the worst alignment.
      const history = await pollFrameRate(t, (i) => (i % 2 ? 500 : 0));
      assert.deepEqual(history.flat(), []);
    });

    test("restarts the measurement when the publisher changes", async (t) => {
      // 40 fps would be flagged once a full window has passed; the new
      // cid at poll 20 restarts it, so nothing is flagged by poll 27.
      const history = await pollFrameRate(t, () => 200, { changeCidAt: 20 });
      assert.ok(
        history.flat().includes("publisher-reconnected"),
        `expected the cid change to be seen, got ${JSON.stringify(history)}`,
      );
      assert.ok(
        !history.flat().includes("input-low-framerate"),
        JSON.stringify(history),
      );
    });
  });

  describe("keyframe interval check", () => {
    // ffprobe packet lines for 12 s at 25 fps, a keyframe every `gop` seconds.
    const packets = (gop: number) =>
      Array.from({ length: 300 }, (_, i) => {
        const t = i / 25;
        return `${(t + 0.08).toFixed(6)},${t.toFixed(6)},${i % (gop * 25) === 0 ? "K__" : "___"}`;
      }).join("\n");

    // One pipeline; the probe answers the stream JSON, the keyframe call `keyframeAnswer`.
    async function keyframes(
      t: TestContext,
      {
        gop,
        keyframeError = null,
        hangKeyframe = null,
        settleFirst = true,
        fieldOrder = null,
      }: {
        gop: number;
        keyframeError?: Error | null;
        hangKeyframe?: ((signal: string) => unknown) | null;
        settleFirst?: boolean;
        fieldOrder?: string | null;
      },
    ) {
      let cid = "cid-1";
      t.mock.method(globalThis, "fetch", async (url: unknown) => {
        if (String(url).includes("/streams/"))
          return jsonResponse({
            code: 0,
            streams: [streamFixture({ publish: { active: true, cid } })],
          });
        return jsonResponse({ code: 0, clients: [] });
      });
      const createHealthService = await loadHealthService(t);
      const calls: string[][] = [];
      mockExecFile((_cmd, args, _opts, cb) => {
        calls.push(args);
        queueMicrotask(() => {
          if (args.includes("-read_intervals")) {
            if (hangKeyframe) return; // still reading its 12 s window
            if (keyframeError) return cb(keyframeError, "", "boom");
            return cb(null, packets(gop), "");
          }
          cb(
            null,
            JSON.stringify({
              streams: [
                {
                  codec_type: "video",
                  codec_name: "h264",
                  width: 1920,
                  height: 1080,
                  r_frame_rate: "50/1",
                  ...(fieldOrder ? { field_order: fieldOrder } : {}),
                },
              ],
            }),
            "",
          );
        });
        if (hangKeyframe && args.includes("-read_intervals")) {
          return { exitCode: null, signalCode: null, kill: hangKeyframe };
        }
        return { kill() {} };
      });
      const diagnostics = makeDiagnosticsSpy();
      const db = makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]);
      const app = express();
      const service = createHealthService(healthDeps({ db, diagnostics }));
      service.registerRoutes(app);
      t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
      service.start();
      await sleep(300);
      // The check starts 60 s after the first successful probe, from a poll.
      const settle = async () => {
        for (let i = 0; i < 13; i++) await tickPoll(t);
        await sleep(100);
      };
      if (settleFirst) await settle();
      return {
        calls,
        diagnostics,
        db,
        settle,
        snapshot: async () => {
          await tickPoll(t); // the next poll carries the probe results
          return (await getSnapshot(app)).pipelines["1"];
        },
        reconnect: async (nextCid: string) => {
          cid = nextCid;
          await tickPoll(t);
          await sleep(300);
        },
        shutdown: () => service.shutdown(),
      };
    }

    test("a 6 s GOP raises input-keyframe-interval, with the measurement shown", async (t) => {
      const ctx = await keyframes(t, { gop: 6 });
      const pipeline = await ctx.snapshot();
      assert.equal(pipeline.input.keyframes?.keyframes, 2);
      assert.equal(pipeline.input.keyframes?.maxGapSec, 6);
      const alert = pipeline.alerts.find(
        (a) => a.code === "input-keyframe-interval",
      );
      assert.ok(alert, JSON.stringify(pipeline.alerts));
      assert.equal(alert.severity, "warning");
      assert.match(alert.message, /6\.0 s/);
      const event = ctx.diagnostics.events.find(
        (e) => e.event === "keyframe-interval",
      );
      assert.ok(event);
      assert.equal(event.tooLong, true);
      assert.equal(event.maxGapSec, 6);
      assert.equal(
        ctx.db.logs.filter((l) => l.event === "keyframe_interval").length,
        1,
      );
      ctx.shutdown();
    });

    test("an interlaced probe raises input-interlaced", async (t) => {
      const ctx = await keyframes(t, { gop: 2, fieldOrder: "tt" });
      const alert = (await ctx.snapshot()).alerts.find(
        (a) => a.code === "input-interlaced",
      );
      assert.ok(alert);
      assert.equal(alert.severity, "warning");
      assert.match(alert.message, /1080i50tff/);
      ctx.shutdown();
    });

    test("a progressive probe does not", async (t) => {
      const ctx = await keyframes(t, { gop: 2, fieldOrder: "progressive" });
      const alerts = (await ctx.snapshot()).alerts;
      assert.ok(!alerts.some((a) => a.code === "input-interlaced"));
      ctx.shutdown();
    });

    test("a 2 s GOP raises nothing but is still reported", async (t) => {
      const ctx = await keyframes(t, { gop: 2 });
      const pipeline = await ctx.snapshot();
      assert.equal(pipeline.input.keyframes?.meanGapSec, 2);
      assert.ok(
        !pipeline.alerts.some((a) => a.code === "input-keyframe-interval"),
      );
      assert.equal(
        ctx.diagnostics.events.find((e) => e.event === "keyframe-interval")
          ?.tooLong,
        false,
      );
      assert.equal(
        ctx.db.logs.filter((l) => l.event === "keyframe_interval").length,
        0,
      );
      ctx.shutdown();
    });

    test("runs once per publisher, not on every poll, and again for a new publisher", async (t) => {
      const ctx = await keyframes(t, { gop: 2 });
      const count = () =>
        ctx.calls.filter((a) => a.includes("-read_intervals")).length;
      assert.equal(count(), 1);
      await tickPoll(t);
      await tickPoll(t);
      await sleep(300);
      assert.equal(count(), 1);
      await ctx.reconnect("cid-2");
      await ctx.settle();
      assert.equal(count(), 2);
      ctx.shutdown();
    });

    test("waits 60 s after the first successful probe before measuring", async (t) => {
      const ctx = await keyframes(t, { gop: 2, settleFirst: false });
      const count = () =>
        ctx.calls.filter((a) => a.includes("-read_intervals")).length;
      for (let i = 0; i < 11; i++) await tickPoll(t); // 55 s
      await sleep(100);
      assert.equal(count(), 0);
      assert.equal((await ctx.snapshot()).input.keyframes, null);
      await ctx.settle();
      assert.equal(count(), 1);
      assert.equal((await ctx.snapshot()).input.keyframes?.maxGapSec, 2);
      ctx.shutdown();
    });

    test("a publisher that changes during the wait is measured on its own clock", async (t) => {
      const ctx = await keyframes(t, { gop: 2, settleFirst: false });
      const count = () =>
        ctx.calls.filter((a) => a.includes("-read_intervals")).length;
      for (let i = 0; i < 9; i++) await tickPoll(t); // 45 s
      await ctx.reconnect("cid-2"); // new publisher: its probe restarts the 60 s
      for (let i = 0; i < 9; i++) await tickPoll(t); // 45 s later, 95 s after the first probe
      await sleep(100);
      assert.equal(count(), 0, "the first publisher never got a check");
      await ctx.settle();
      assert.equal(count(), 1);
      ctx.shutdown();
    });

    test("shutdown kills a check still in flight", async (t) => {
      const kills: string[] = [];
      const ctx = await keyframes(t, {
        gop: 2,
        hangKeyframe: (sig: string) => kills.push(sig),
      });
      assert.equal(
        ctx.calls.filter((a) => a.includes("-read_intervals")).length,
        1,
      );
      ctx.shutdown();
      assert.deepEqual(kills, ["SIGKILL"]);
    });

    test("after a mass reconnect only a few checks run at once, the rest queue", async (t) => {
      const keys = ["key01", "key02", "key03", "key04", "key05", "key06"];
      t.mock.method(globalThis, "fetch", async (url: unknown) => {
        if (String(url).includes("/streams/"))
          return jsonResponse({
            code: 0,
            streams: keys.map((name, i) =>
              streamFixture({
                id: `s${i}`,
                name,
                publish: { active: true, cid: `c${i}` },
              }),
            ),
          });
        return jsonResponse({ code: 0, clients: [] });
      });
      const createHealthService = await loadHealthService(t);
      const started = [];
      const waiting: ExecFileCallback[] = [];
      mockExecFile((_cmd, args, _opts, cb) => {
        if (args.includes("-read_intervals")) {
          started.push(args.at(-1));
          waiting.push(cb); // each check reads its 12 s window until released
        } else {
          queueMicrotask(() =>
            cb(
              null,
              JSON.stringify({
                streams: [
                  {
                    codec_type: "video",
                    codec_name: "h264",
                    width: 1920,
                    height: 1080,
                    r_frame_rate: "50/1",
                  },
                ],
              }),
              "",
            ),
          );
        }
        return { exitCode: null, signalCode: null, kill() {} };
      });
      const db = makeFakeDb(
        keys.map((streamKey, i) => ({
          id: i + 1,
          name: `P${i + 1}`,
          streamKey,
        })),
      );
      const service = createHealthService(healthDeps({ db }));
      t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
      service.start();
      await sleep(2000); // every pipeline's probe, 200 ms apart
      for (let i = 0; i < 13; i++) await tickPoll(t); // 60 s after the probes
      await sleep(100);
      assert.equal(started.length, 4, "four checks run, two wait");
      waiting.shift()?.(null, packets(2), "");
      await sleep(50);
      assert.equal(started.length, 5, "a finished check starts the next one");
      service.shutdown();
    });

    test("a failed check is a diagnostics event, raises no alert and is not retried", async (t) => {
      const ctx = await keyframes(t, {
        gop: 2,
        keyframeError: Object.assign(new Error("exit 1"), { code: 1 }),
      });
      t.mock.method(console, "warn", () => {});
      await tickPoll(t);
      await tickPoll(t);
      await sleep(300);
      const pipeline = await ctx.snapshot();
      assert.equal(pipeline.input.keyframes, null);
      assert.equal(pipeline.input.mediaOk, true);
      assert.ok(
        !pipeline.alerts.some((a) => a.code === "input-keyframe-interval"),
      );
      const failed = ctx.diagnostics.events.filter(
        (e) => e.event === "keyframe-probe-failed",
      );
      assert.equal(failed.length, 1);
      assert.equal(failed[0].reason, "exit");
      assert.equal(
        ctx.calls.filter((a) => a.includes("-read_intervals")).length,
        1,
      );
      ctx.shutdown();
    });
  });

  describe("input format change on a new publisher", () => {
    // One pipeline whose publisher cid and ffprobe answer the test controls.
    interface FormatProbe {
      codec: string;
      width: number;
      height: number;
      audio: number;
    }

    async function format(t: TestContext) {
      let cid = "cid-1";
      let probe: FormatProbe | null = {
        codec: "h264",
        width: 1920,
        height: 1080,
        audio: 1,
      };
      t.mock.method(globalThis, "fetch", async (url: unknown) => {
        if (String(url).includes("/streams/"))
          return jsonResponse({
            code: 0,
            streams: [streamFixture({ publish: { active: true, cid } })],
          });
        return jsonResponse({ code: 0, clients: [] });
      });
      const createHealthService = await loadHealthService(t);
      mockExecFile((_cmd, _args, _opts, cb) => {
        queueMicrotask(() => {
          if (!probe) return cb(new Error("no media"), "", "");
          const streams = [
            {
              codec_type: "video",
              codec_name: probe.codec,
              width: probe.width,
              height: probe.height,
              r_frame_rate: "50/1",
            },
            ...Array.from({ length: probe.audio }, () => ({
              codec_type: "audio",
              codec_name: "aac",
              sample_rate: "48000",
              channels: 2,
            })),
          ];
          cb(null, JSON.stringify({ streams }), "");
        });
        return { kill() {} };
      });
      const outputs = makeFakeOutputService();
      const diagnostics = makeDiagnosticsSpy();
      const db = makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]);
      const service = createHealthService(
        healthDeps({ db, outputService: outputs, diagnostics }),
      );
      t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
      service.start();
      await sleep(300); // first poll and its probe
      return {
        outputs,
        diagnostics,
        db,
        // A new publisher: another cid, probed on the next poll.
        async reconnect(
          nextProbe: FormatProbe | null,
          nextCid: string,
          ms = 5000,
        ) {
          probe = nextProbe;
          cid = nextCid;
          await tickPoll(t, ms);
          await sleep(300);
        },
        shutdown: () => service.shutdown(),
      };
    }

    test("restarts the running outputs when the next publisher has another resolution", async (t) => {
      const ctx = await format(t);
      assert.equal(
        ctx.outputs.formatRestarts.length,
        0,
        "the first probe only records",
      );
      await ctx.reconnect(
        { codec: "h264", width: 1280, height: 720, audio: 1 },
        "cid-2",
      );
      assert.equal(ctx.outputs.formatRestarts.length, 1);
      const [call] = ctx.outputs.formatRestarts;
      assert.equal(call.pipelineId, 1);
      assert.match(
        call.why,
        /h264 1920x1080, 1 audio track \(aac 48000 Hz 2ch\) to h264 1280x720, 1 audio track \(aac 48000 Hz 2ch\)/,
      );
      assert.ok(call.startedBeforeMs > 0);
      const event = ctx.diagnostics.events.find(
        (e) => e.event === "input-format-changed",
      );
      assert.ok(event);
      assert.equal(event.outputsRestarted, 3);
      assert.equal(event.suppressed, false);
      assert.ok(ctx.db.logs.some((l) => l.event === "format_changed"));
      ctx.shutdown();
    });

    test("restarts on a changed codec or audio track count too", async (t) => {
      const ctx = await format(t);
      await ctx.reconnect(
        { codec: "hevc", width: 1920, height: 1080, audio: 1 },
        "cid-2",
      );
      assert.match(
        String(ctx.outputs.formatRestarts.at(-1)?.why),
        /to hevc 1920x1080/,
      );
      await ctx.reconnect(
        { codec: "hevc", width: 1920, height: 1080, audio: 2 },
        "cid-3",
        65_000,
      );
      assert.match(
        String(ctx.outputs.formatRestarts.at(-1)?.why),
        /1 audio track \(aac 48000 Hz 2ch\) to hevc 1920x1080, 2 audio tracks \(aac 48000 Hz 2ch\)/,
      );
      ctx.shutdown();
    });

    test("leaves the outputs alone when the next publisher has the same format", async (t) => {
      const ctx = await format(t);
      await ctx.reconnect(
        { codec: "h264", width: 1920, height: 1080, audio: 1 },
        "cid-2",
      );
      assert.equal(ctx.outputs.formatRestarts.length, 0);
      assert.ok(
        !ctx.diagnostics.events.some((e) => e.event === "input-format-changed"),
      );
      ctx.shutdown();
    });

    test("a failed probe restarts nothing and does not forget the last good format", async (t) => {
      const ctx = await format(t);
      await ctx.reconnect(null, "cid-2");
      assert.equal(ctx.outputs.formatRestarts.length, 0);
      // The encoder comes back as it was: still no change from the last good probe.
      await ctx.reconnect(
        { codec: "h264", width: 1920, height: 1080, audio: 1 },
        "cid-3",
        65_000,
      );
      assert.equal(ctx.outputs.formatRestarts.length, 0);
      ctx.shutdown();
    });

    test("a second change within a minute is reported but does not restart again", async (t) => {
      const ctx = await format(t);
      await ctx.reconnect(
        { codec: "h264", width: 1280, height: 720, audio: 1 },
        "cid-2",
      );
      await ctx.reconnect(
        { codec: "h264", width: 1920, height: 1080, audio: 1 },
        "cid-3",
      );
      assert.equal(ctx.outputs.formatRestarts.length, 1);
      const events = ctx.diagnostics.events.filter(
        (e) => e.event === "input-format-changed",
      );
      assert.deepEqual(
        events.map((e) => [e.suppressed, e.outputsRestarted]),
        [
          [false, 3],
          [true, 0],
        ],
      );
      ctx.shutdown();
    });
  });

  describe("POST /api/pipelines/:id/reprobe", () => {
    function post(app: object, url: string) {
      return dispatch(app, "POST", url);
    }

    // One live RTMP pipeline whose ffprobe calls are counted, and a second one that is idle.
    async function reprobeSetup(t: TestContext) {
      t.mock.method(globalThis, "fetch", async (url: unknown) => {
        if (String(url).includes("/streams/"))
          return jsonResponse({
            code: 0,
            streams: [
              streamFixture({ publish: { active: true, cid: "cid-1" } }),
            ],
          });
        return jsonResponse({ code: 0, clients: [] });
      });
      const createHealthService = await loadHealthService(t);
      const probeCalls: Array<string | undefined> = [];
      mockExecFile((_cmd, args, _opts, cb) => {
        probeCalls.push(args.at(-1));
        queueMicrotask(() =>
          cb(
            null,
            JSON.stringify({
              streams: [
                {
                  codec_type: "video",
                  codec_name: "h264",
                  width: 1920,
                  height: 1080,
                  r_frame_rate: "50/1",
                },
              ],
            }),
            "",
          ),
        );
        return { kill() {} };
      });
      const db = makeFakeDb([
        { id: 1, name: "P1", streamKey: "key01" },
        { id: 2, name: "P2", streamKey: "key02" },
      ]);
      const service = createHealthService(healthDeps({ db }));
      const app = express();
      service.registerRoutes(app);
      t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
      service.start();
      await sleep(300); // first poll and its probe
      return { app, probeCalls, shutdown: () => service.shutdown() };
    }

    test("probes the connected input again and answers ok", async (t) => {
      const ctx = await reprobeSetup(t);
      assert.equal(ctx.probeCalls.length, 1, "the poll probed pipeline 1 once");
      const answer = await post(ctx.app, "/api/pipelines/1/reprobe");
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body, { ok: true });
      await sleep(100);
      assert.equal(ctx.probeCalls.length, 2);
      assert.equal(
        ctx.probeCalls[1],
        ctx.probeCalls[0],
        "the same stream is read",
      );
      ctx.shutdown();
    });

    test("refuses an unknown pipeline and one whose input is not connected", async (t) => {
      const ctx = await reprobeSetup(t);
      const unknown = await post(ctx.app, "/api/pipelines/99/reprobe");
      assert.equal(unknown.status, 404);
      const idle = await post(ctx.app, "/api/pipelines/2/reprobe");
      assert.equal(idle.status, 409);
      assert.match(idle.body.error, /not connected/);
      for (const id of ["abc", "1.5", "-1"]) {
        const junk = await post(ctx.app, `/api/pipelines/${id}/reprobe`);
        assert.equal(junk.status, 400, id);
      }
      assert.equal(ctx.probeCalls.length, 1, "none of them started an ffprobe");
      ctx.shutdown();
    });

    test("refuses a second request while the first probe is still running", async (t) => {
      const ctx = await reprobeSetup(t);
      // Held open: the fake ffprobe of the reprobe never answers.
      mockExecFile(() => ({ kill() {} }));
      const first = await post(ctx.app, "/api/pipelines/1/reprobe");
      assert.equal(first.status, 200);
      await sleep(50);
      const second = await post(ctx.app, "/api/pipelines/1/reprobe");
      assert.equal(second.status, 409);
      assert.match(second.body.error, /already running/);
      ctx.shutdown();
    });
  });

  test("records one started and one ended event per alert episode", async (t) => {
    const stream = streamFixture();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [stream] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    let received = 1000;
    let dropped = 0;
    const status = () =>
      makeBondingStatus({
        input: { recvUniquePacketsTotal: received, recvDropTotal: dropped },
      });
    const relay = makeFakeSrtRelayMutable(status());
    const diagnostics = makeDiagnosticsSpy();
    const pipeline = {
      id: 1,
      name: "P1",
      streamKey: "key01",
      mainType: "srt" as const,
    };
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([pipeline]),
        srtRelayService: relay,
        diagnostics,
      }),
    );
    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    // Drops on two polls with one clean poll between: one episode.
    // The interval alert is held in the payload for 30 s (six polls) after the last drop,
    // and the episode ends after six more polls without it.
    for (const drops of [
      5, 0, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]) {
      received += 900;
      dropped += drops;
      relay.setStatus(status());
      await tickPoll(t);
    }

    const episodes = diagnostics.events.filter((e) =>
      e.event.startsWith("pipeline-alert-"),
    );
    assert.deepEqual(
      episodes.map((e) => [e.event, e.code]),
      [
        ["pipeline-alert-started", "srt-packets-dropped"],
        ["pipeline-alert-ended", "srt-packets-dropped"],
      ],
    );
    assert.equal(episodes[0].pipelineId, 1);
    assert.match(episodes[0].message, /drops are 0\.6% \(5 packets\)/);
    assert.equal(
      episodes[1].activePolls,
      9,
      "two raised polls and the 30 s hold",
    );

    service.shutdown();
  });

  test("forgets a bonded leg that has sent no sample for an hour", async (t) => {
    const stream = streamFixture();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [stream] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const relay = makeFakeSrtRelayMutable(
      makeBondingStatus({ input: { legs: [makeLeg({ ip: "203.0.113.10" })] } }),
    );
    const pipeline = {
      id: 1,
      name: "P1",
      streamKey: "key01",
      mainType: "srt" as const,
    };
    const service = createHealthService(
      healthDeps({ db: makeFakeDb([pipeline]), srtRelayService: relay }),
    );
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    service.start();
    await settlePoll();

    // The cellular leg comes back on a new IP; the old one never returns.
    relay.setStatus(
      makeBondingStatus({
        input: { legs: [makeLeg({ ip: "198.51.100.20" })] },
      }),
    );
    t.mock.timers.tick((24 * 60 + 1) * 60 * 1000 - 5000);
    await settlePoll();
    await tickPoll(t);

    const history = (
      await dispatch(app, "GET", "/api/health/pipelines/1/legs/history")
    ).body;
    assert.deepEqual(
      history.legs.map((leg: { ip: string }) => leg.ip),
      ["198.51.100.20"],
    );
    const junk = await dispatch(
      app,
      "GET",
      "/api/health/pipelines/abc/legs/history",
    );
    assert.equal(junk.status, 400);
    const unknown = await dispatch(
      app,
      "GET",
      "/api/health/pipelines/9/legs/history",
    );
    assert.equal(unknown.status, 404);

    service.shutdown();
  });

  test("an alert keeps the time its episode started instead of moving to each poll", async (t) => {
    const stream = streamFixture();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [stream] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    let received = 1000;
    let dropped = 0;
    const status = () =>
      makeBondingStatus({
        input: { recvUniquePacketsTotal: received, recvDropTotal: dropped },
      });
    const relay = makeFakeSrtRelayMutable(status());
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        srtRelayService: relay,
      }),
    );
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    service.start();
    await settlePoll();

    const sinceByPoll: Array<number | undefined> = [];
    for (const drops of [5, 5, 5]) {
      received += 900;
      dropped += drops;
      relay.setStatus(status());
      await tickPoll(t);
      const alert = (await getSnapshot(app)).pipelines["1"].alerts.find(
        (a) => a.code === "srt-packets-dropped",
      );
      sinceByPoll.push(alert?.sinceMs);
    }

    assert.equal(
      sinceByPoll[1],
      sinceByPoll[0],
      "sinceMs must not move with each poll",
    );
    assert.equal(sinceByPoll[2], sinceByPoll[0]);
    service.shutdown();
  });

  test("the output health passes the warning start time through", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [streamFixture()] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb(
          [{ id: 1, name: "P1", streamKey: "key01" }],
          [
            {
              id: 1,
              pipelineId: 1,
              name: "out",
              desiredState: "running",
              videoEncoding: "copy",
              url: "rtmp://dest.example/live/k",
              audioEncoding: "copy",
              lastError: null,
              hasErrorHistory: false,
            },
          ],
        ),
        outputService: {
          ...makeFakeOutputService(),
          getStats: () => ({
            ...makeFakeOutputService().getStats(0),
            status: "running",
            warningReason: "falling behind",
            warningSinceMs: 1234,
          }),
        },
      }),
    );
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    const out = (await getSnapshot(app)).pipelines["1"].outputs["1"];
    assert.equal(out.warningSinceMs, 1234);
    service.shutdown();
  });

  test("reports pure packet loss (no drops) instead of the drop alert", async (t) => {
    const stream = streamFixture();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [stream] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const relay = makeFakeSrtRelayMutable(
      makeBondingStatus({
        input: {
          recvUniquePacketsTotal: 1000,
          recvLossTotal: 0,
          recvDropTotal: 0,
        },
      }),
    );
    const pipeline = {
      id: 1,
      name: "P1",
      streamKey: "key01",
      mainType: "srt" as const,
    };
    const service = createHealthService(
      healthDeps({ db: makeFakeDb([pipeline]), srtRelayService: relay }),
    );
    const app = express();
    service.registerRoutes(app);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    relay.setStatus(
      makeBondingStatus({
        input: {
          recvUniquePacketsTotal: 1900,
          recvLossTotal: 20,
          recvDropTotal: 0,
        },
      }),
    );
    await tickPoll(t);

    const alerts = (await getSnapshot(app)).pipelines["1"].alerts;
    assert.deepEqual(
      alerts.map((a) => a.code),
      ["srt-packet-loss"],
    );

    service.shutdown();
  });

  test("logs a bonded-leg-transition event and a bonded-leg-quality alert when a leg comes up with bad packet quality", async (t) => {
    const stream = streamFixture();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [stream] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const relay = makeFakeSrtRelayMutable(
      makeBondingStatus({
        input: {
          legs: [
            makeLeg({
              state: "pending",
              recvUniquePacketsTotal: 500,
              recvDropTotal: 0,
            }),
          ],
        },
      }),
    );
    const diagnostics = makeDiagnosticsSpy();
    const pipeline = {
      id: 1,
      name: "P1",
      streamKey: "key01",
      mainType: "srt" as const,
    };
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([pipeline]),
        srtRelayService: relay,
        diagnostics,
      }),
    );
    const app = express();
    service.registerRoutes(app);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    relay.setStatus(
      makeBondingStatus({
        input: {
          legs: [
            makeLeg({
              state: "running",
              recvUniquePacketsTotal: 1100,
              recvDropTotal: 50,
            }),
          ],
        },
      }),
    );
    await tickPoll(t);

    const transition = diagnostics.events.find(
      (e) => e.event === "bonded-leg-transition",
    );
    assert.ok(transition, "expected a bonded-leg-transition event");
    assert.equal(transition.from, "pending");
    assert.equal(transition.to, "running");
    assert.equal(transition.pipelineId, 1);

    const snapshot = await getSnapshot(app);
    const qualityAlert = snapshot.pipelines["1"].alerts.find(
      (a) => a.code === "bonded-leg-quality",
    );
    assert.ok(qualityAlert, "expected a bonded-leg-quality alert");
    assert.equal(qualityAlert.severity, "error");
    assert.match(
      qualityAlert.message,
      /^Bonded leg 203\.0\.113\.10:10081: Leg packet drops/,
    );
    assert.equal(transition.bonded, true);
    assert.equal(
      snapshot.pipelines["1"].srtBonding.input.legs[0].health,
      "error",
    );

    service.shutdown();
  });

  test("flags a bonded leg that drops out of the group, also while Goryu cannot be read, and clears it when the leg returns", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const leg = (ip: string) => makeLeg({ ip });
    const withLegs = (...ips: string[]) =>
      makeBondingStatus({ input: { legs: ips.map(leg) } });
    const gone = makeBondingStatus({ inputActive: false, input: { legs: [] } });
    const relay = makeFakeSrtRelayMutable(
      withLegs("203.0.113.10", "203.0.113.11"),
    );
    let server: Pick<SrtRelayStats, "status" | "startedAtMs"> = {
      status: "running",
      startedAtMs: 1000,
    };
    relay.getStats = () => ({ ...server, pid: 1, lastError: null, port: 1 });
    const pipeline = {
      id: 1,
      name: "P1",
      streamKey: "key01",
      mainType: "srt" as const,
    };
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([pipeline]),
        srtRelayService: relay,
        diagnostics: makeDiagnosticsSpy(),
      }),
    );
    const app = express();
    service.registerRoutes(app);
    const legDownAlert = async () => {
      const snapshot = await getSnapshot(app);
      const { alerts, srtBonding } = snapshot.pipelines["1"];
      return {
        alert: alerts.find((a) => a.code === "bonded-leg-down"),
        legs: srtBonding.input.legs.length,
        expectedLegs: srtBonding.input.expectedLegs,
      };
    };

    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    service.start();
    await settlePoll();
    assert.deepEqual(await legDownAlert(), {
      alert: undefined,
      legs: 2,
      expectedLegs: 2,
    });
    // The group's size is trusted once it has held for 15 s.
    await tickPoll(t);
    await tickPoll(t);
    await tickPoll(t);

    // The relay lists a failed leg as absent, never as broken.
    relay.setStatus(withLegs("203.0.113.10"));
    await tickPoll(t);
    const lost = await legDownAlert();
    assert.equal(lost.legs, 1);
    assert.equal(lost.expectedLegs, 2);
    assert.equal(lost.alert?.severity, "warning");
    assert.equal(lost.alert?.message, "1 of 2 bonded legs is down.");

    // A status that cannot be read says nothing about the group.
    server = { status: "failed", startedAtMs: null };
    relay.setStatus(gone);
    await tickPoll(t);
    const unread = await legDownAlert();
    assert.equal(unread.expectedLegs, 2);
    assert.equal(unread.alert?.sinceMs, lost.alert?.sinceMs);
    server = { status: "running", startedAtMs: 1000 };
    relay.setStatus(withLegs("203.0.113.10"));
    await tickPoll(t);
    assert.equal((await legDownAlert()).alert?.sinceMs, lost.alert?.sinceMs);

    relay.setStatus(withLegs("203.0.113.10", "203.0.113.12"));
    await tickPoll(t);
    assert.deepEqual(await legDownAlert(), {
      alert: undefined,
      legs: 2,
      expectedLegs: 2,
    });

    // The encoder connected anew: its group has none of the old one's legs.
    relay.getPublisher = () => ({ id: "another", recvKbps: null });
    relay.setStatus(withLegs("203.0.113.10"));
    await tickPoll(t);
    assert.deepEqual(await legDownAlert(), {
      alert: undefined,
      legs: 1,
      expectedLegs: 1,
    });

    service.shutdown();
  });

  test("forgets how many legs a bonded input had once the input goes away", async (t) => {
    const stream = streamFixture();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [stream] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const relay = makeFakeSrtRelayMutable(
      makeBondingStatus({
        input: {
          legs: [
            makeLeg({ ip: "203.0.113.10" }),
            makeLeg({ ip: "203.0.113.11" }),
          ],
        },
      }),
    );
    const pipeline = {
      id: 1,
      name: "P1",
      streamKey: "key01",
      mainType: "srt" as const,
    };
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([pipeline]),
        srtRelayService: relay,
        diagnostics: makeDiagnosticsSpy(),
      }),
    );
    const app = express();
    service.registerRoutes(app);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    relay.setStatus(
      makeBondingStatus({ inputActive: false, input: { legs: [] } }),
    );
    await tickPoll(t);
    // A new session that starts with a single leg has not lost anything.
    relay.setStatus(
      makeBondingStatus({ input: { legs: [makeLeg({ ip: "203.0.113.10" })] } }),
    );
    await tickPoll(t);

    const { alerts, srtBonding } = (await getSnapshot(app)).pipelines["1"];
    assert.equal(
      alerts.some((a) => a.code === "bonded-leg-down"),
      false,
    );
    assert.equal(srtBonding.input.expectedLegs, 1);

    service.shutdown();
  });

  test("SRS's clients list that cannot be read is logged once, and the inputs stay live", async (t) => {
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([
          { id: 1, name: "P1", streamKey: "key01" },
          { id: 2, name: "P2", streamKey: "key02", mainType: "srt" },
        ]),
        srtRelayService: makeFakeSrtRelay((name) =>
          makeBondingStatus({ inputActive: name === "key02" }),
        ),
        diagnostics,
        srs: fakeSrs({
          streams: [streamFixture()],
          clients: new Error("timed out"),
        }),
      }),
    );
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    await tickPoll(t);
    const { pipelines } = await getSnapshot(app);
    service.shutdown();
    for (const id of ["1", "2"]) {
      assert.equal(pipelines[id].input.connected, true);
    }
    const failed = diagnostics.events.filter(
      (e) => e.event === "srs-clients-unavailable",
    );
    assert.equal(failed.length, 1);
    assert.match(failed[0].message, /timed out/);
  });

  describe("a main/backup group", () => {
    // In a backup group the standby leg is idle by design while the main leg runs.
    const legsWith = (...states: SrtRelayLegStatus["state"][]) =>
      makeBondingStatus({
        input: {
          legs: states.map((state, i) =>
            makeLeg({
              ip: `203.0.113.${10 + i}`,
              state,
              recvUniquePacketsTotal: 500,
            }),
          ),
        },
      });

    async function legHealths(t: TestContext, status: SrtRelayStreamStatus) {
      const stream = streamFixture();
      t.mock.method(globalThis, "fetch", async (url: unknown) => {
        if (String(url).includes("/streams/"))
          return jsonResponse({ code: 0, streams: [stream] });
        return jsonResponse({ code: 0, clients: [] });
      });
      const createHealthService = await loadHealthService(t);
      const service = createHealthService(
        healthDeps({
          db: makeFakeDb([
            { id: 1, name: "P1", streamKey: "key01", mainType: "srt" as const },
          ]),
          srtRelayService: makeFakeSrtRelayMutable(status),
          diagnostics: makeDiagnosticsSpy(),
        }),
      );
      const app = express();
      service.registerRoutes(app);
      t.mock.timers.enable({ apis: ["setInterval"] });
      service.start();
      await settlePoll();
      const snapshot = await getSnapshot(app);
      service.shutdown();
      return snapshot.pipelines["1"].srtBonding.input.legs.map(
        (leg) => leg.health,
      );
    }

    test("does not warn about a standby leg while another leg carries the stream", async (t) => {
      assert.deepEqual(await legHealths(t, legsWith("running", "idle")), [
        "ok",
        "ok",
      ]);
    });

    test("still warns about an idle leg when nothing is running", async (t) => {
      assert.deepEqual(await legHealths(t, legsWith("idle", "idle")), [
        "warn",
        "warn",
      ]);
    });

    test("still warns about a leg that is pending", async (t) => {
      assert.deepEqual(await legHealths(t, legsWith("running", "pending")), [
        "ok",
        "warn",
      ]);
    });
  });

  describe("bonded leg history", () => {
    // The relay drops a failed leg from legs[] instead of reporting it broken, so the pipeline
    // log and the diagnostics are where an operator can see which link went and when.
    const legsOf = (...ips: string[]) =>
      makeBondingStatus({ input: { legs: ips.map((ip) => makeLeg({ ip })) } });
    const legLines = (db: FakeDb) =>
      db.logs.filter((l) => l.event === "legs").map((l) => l.message);

    async function startService(
      t: TestContext,
      status: SrtRelayStreamStatus,
      {
        db = null,
        withDate = false,
        now,
      }: { db?: FakeDb | null; withDate?: boolean; now?: number } = {},
    ) {
      const stream = streamFixture();
      t.mock.method(globalThis, "fetch", async (url: unknown) => {
        if (String(url).includes("/streams/"))
          return jsonResponse({ code: 0, streams: [stream] });
        return jsonResponse({ code: 0, clients: [] });
      });
      const createHealthService = await loadHealthService(t);
      const relay = makeFakeSrtRelayMutable(status);
      const diagnostics = makeDiagnosticsSpy();
      const pipeline = {
        id: 1,
        name: "P1",
        streamKey: "key01",
        mainType: "srt" as const,
      };
      const fakeDb = db ?? makeFakeDb([pipeline]);
      const service = createHealthService(
        healthDeps({ db: fakeDb, srtRelayService: relay, diagnostics }),
      );
      t.mock.timers.enable({
        apis: withDate ? ["setInterval", "Date"] : ["setInterval"],
        ...(now === undefined ? {} : { now }),
      });
      service.start();
      await settlePoll();
      return { relay, diagnostics, db: fakeDb, service };
    }

    test("logs the starting legs, then each leg that is lost or joins, with addresses", async (t) => {
      const { relay, diagnostics, db, service } = await startService(
        t,
        legsOf("203.0.113.10", "203.0.113.11"),
      );
      assert.deepEqual(legLines(db), [
        "Bonded input connected with 2 legs: 203.0.113.10:10081, 203.0.113.11:10081",
      ]);

      await tickPoll(t); // nothing changed: nothing logged
      assert.equal(legLines(db).length, 1);

      relay.setStatus(legsOf("203.0.113.10"));
      await tickPoll(t);
      relay.setStatus(legsOf("203.0.113.10", "203.0.113.12"));
      await tickPoll(t);

      assert.deepEqual(legLines(db).slice(1), [
        "Bonded legs went from 2 to 1: lost 203.0.113.11:10081 (now: 203.0.113.10:10081)",
        "Bonded legs went from 1 to 2: joined 203.0.113.12:10081 (now: 203.0.113.10:10081, 203.0.113.12:10081)",
      ]);
      const events = diagnostics.events.filter(
        (e) => e.event === "bonded-legs-changed",
      );
      assert.equal(events.length, 3);
      assert.deepEqual(
        events.map((e) => [e.pipelineId, e.from, e.to, e.joined, e.left]),
        [
          [1, 0, 2, ["203.0.113.10:10081", "203.0.113.11:10081"], []],
          [1, 2, 1, [], ["203.0.113.11:10081"]],
          [1, 1, 2, ["203.0.113.12:10081"], []],
        ],
      );
      service.shutdown();
    });

    test("reports the last minutes of loss, retransmits and drops per leg and group", async (t) => {
      const at = (lost: number, dropped: number) =>
        makeBondingStatus({
          input: {
            recvDropTotal: dropped,
            legs: [makeLeg({ recvLossTotal: lost, retransTotal: lost })],
          },
        });
      const { relay, service } = await startService(t, at(100, 40), {
        withDate: true,
      });
      relay.setStatus(at(107, 41));
      await tickPoll(t);
      relay.setStatus(at(109, 42));
      await tickPoll(t);

      const app = express();
      service.registerRoutes(app);
      const { srtBonding } = (await getSnapshot(app)).pipelines["1"];
      assert.equal(srtBonding.input.recent?.spanMs, 10_000);
      assert.equal(srtBonding.input.recent?.drop, 2);
      assert.equal(srtBonding.input.legs[0].recent?.loss, 9);
      assert.equal(srtBonding.input.legs[0].recent?.retrans, 9);
      assert.equal(
        srtBonding.input.recvDropTotal,
        42,
        "the totals are still reported",
      );
      service.shutdown();
    });

    describe("relay errors", () => {
      const CLOCK = 1_800_000_000_000;
      const inputError = (port: number) =>
        `Input error from peer 203.0.113.9:${port} streamid=key01: Connection was broken`;
      const withError = (message: string | null, at: number | null) =>
        makeBondingStatus({
          inputActive: true,
          lastError: message,
          lastErrorAt: at,
          input: { legs: [makeLeg()] },
        });
      const errorLines = (db: FakeDb) =>
        db.logs.filter((l) => l.event === "relay_error");

      test("writes the relay error to the pipeline log once and merges its repeats", async (t) => {
        const { relay, diagnostics, db, service } = await startService(
          t,
          withError(null, null),
          { withDate: true, now: CLOCK },
        );
        const at = Date.now();
        relay.setStatus(withError(inputError(4001), at));
        await tickPoll(t);
        relay.setStatus(withError(inputError(4002), at + 3000));
        await tickPoll(t);
        relay.setStatus(withError(inputError(4003), at + 8000));
        await tickPoll(t);
        relay.setStatus(withError(inputError(4003), at + 8000));
        await tickPoll(t); // the same error seen again is not a repeat

        const lines = errorLines(db);
        assert.equal(lines.length, 1, "one line however often it repeats");
        assert.equal(
          lines[0].message,
          "SRT input error: Input error from peer 203.0.113.9:4003: Connection was broken (seen 3 times over 8 s)",
        );
        assert.doesNotMatch(lines[0].message, /key01/);
        const events = diagnostics.events.filter(
          (e) => e.event === "relay-stream-error",
        );
        assert.equal(events.length, 1, "diagnostics are bounded too");
        assert.equal(events[0].pipelineId, 1);
        assert.equal(events[0].repeat, false);
        service.shutdown();
      });

      test("does not log an error the relay was already holding when the dashboard started", async (t) => {
        const stale = CLOCK - 10 * 60 * 1000;
        const { db, service } = await startService(
          t,
          withError(inputError(4001), stale),
          { withDate: true, now: CLOCK },
        );
        await tickPoll(t);
        assert.equal(errorLines(db).length, 0);
        service.shutdown();
      });

      test("a log write that fails does not stop the poll", async (t) => {
        const { relay, db, service } = await startService(
          t,
          withError(null, null),
          {
            withDate: true,
            now: CLOCK,
          },
        );
        db.appendLogThrows = true;
        relay.setStatus(withError(inputError(4001), Date.now()));
        await tickPoll(t);
        assert.equal(errorLines(db).length, 0);
        db.appendLogThrows = false;
        relay.setStatus(
          withError(
            "Input error from peer 203.0.113.9:4000: timed out",
            Date.now(),
          ),
        );
        await tickPoll(t);
        assert.equal(errorLines(db).length, 1, "the next error is recorded");
        service.shutdown();
      });
    });

    test("a leg that returns from a new port is logged as lost and joined", async (t) => {
      const withPort = (port: number) =>
        makeBondingStatus({
          input: {
            legs: [
              makeLeg({ ip: "203.0.113.10", port: 10081 }),
              makeLeg({ ip: "198.51.100.7", port }),
            ],
          },
        });
      const { relay, db, service } = await startService(t, withPort(49152));
      relay.setStatus(withPort(50001));
      await tickPoll(t);
      assert.equal(
        legLines(db)[1],
        "Bonded legs changed (still 2): lost 198.51.100.7:49152; joined 198.51.100.7:50001 (now: 203.0.113.10:10081, 198.51.100.7:50001)",
      );
      service.shutdown();
    });

    test("does not call the legs lost when the whole input goes away and comes back", async (t) => {
      const { relay, diagnostics, db, service } = await startService(
        t,
        legsOf("203.0.113.10", "203.0.113.11"),
      );
      relay.setStatus(
        makeBondingStatus({ inputActive: false, input: { legs: [] } }),
      );
      await tickPoll(t);
      assert.equal(
        legLines(db).length,
        1,
        "an input going away is logged as offline, not as lost legs",
      );

      relay.setStatus(legsOf("203.0.113.10"));
      await tickPoll(t);
      assert.deepEqual(legLines(db).slice(1), [
        "Bonded input connected with 1 leg: 203.0.113.10:10081",
      ]);
      assert.equal(
        diagnostics.events.filter((e) => e.event === "bonded-legs-changed")
          .length,
        2,
      );
      service.shutdown();
    });

    test("logs nothing for a plain SRT input", async (t) => {
      const plain = (ip: string) =>
        makeBondingStatus({
          input: { bonded: false, legs: [makeLeg({ ip, port: 49152 })] },
        });
      const { relay, diagnostics, db, service } = await startService(
        t,
        plain("198.51.100.7"),
      );
      relay.setStatus(plain("198.51.100.8"));
      await tickPoll(t);
      assert.deepEqual(legLines(db), []);
      assert.equal(
        diagnostics.events.some((e) => e.event === "bonded-legs-changed"),
        false,
      );
      service.shutdown();
    });

    test("keeps a flapping leg out of the pipeline log but every change in the diagnostics", async (t) => {
      const { relay, diagnostics, db, service } = await startService(
        t,
        legsOf("203.0.113.10", "203.0.113.11"),
        { withDate: true },
      );
      // 8 changes, one per poll: the leg goes down, comes back, and so on.
      for (let i = 0; i < 8; i++) {
        relay.setStatus(
          i % 2 === 0
            ? legsOf("203.0.113.10")
            : legsOf("203.0.113.10", "203.0.113.11"),
        );
        await tickPoll(t);
      }
      const changes = diagnostics.events.filter(
        (e) => e.event === "bonded-legs-changed",
      );
      assert.equal(changes.length, 9, "the starting legs plus all 8 changes");
      assert.equal(
        legLines(db).length,
        4,
        "only 4 lines fit in a minute, the start included",
      );

      // The burst ends; once its minute is over the hidden changes are counted once.
      for (let i = 0; i < 13; i++) await tickPoll(t);
      const lines = legLines(db);
      assert.equal(lines.length, 5);
      assert.equal(
        lines[4],
        "5 more bonded leg changes in the last minute not shown here (all are in the diagnostics log)",
      );
      for (let i = 0; i < 13; i++) await tickPoll(t);
      assert.equal(legLines(db).length, 5, "the summary is written once");
      service.shutdown();
    });

    test("keeps recording to the diagnostics when the pipeline log cannot be written", async (t) => {
      const db = makeFakeDb([
        { id: 1, name: "P1", streamKey: "key01", mainType: "srt" as const },
      ]);
      const { relay, diagnostics, service } = await startService(
        t,
        legsOf("203.0.113.10", "203.0.113.11"),
        { db },
      );
      db.appendLogThrows = true;
      relay.setStatus(legsOf("203.0.113.10"));
      await tickPoll(t);
      const events = diagnostics.events.filter(
        (e) => e.event === "bonded-legs-changed",
      );
      assert.equal(events.length, 2);
      assert.deepEqual(events[1].left, ["203.0.113.11:10081"]);
      service.shutdown();
    });
  });

  test("describes a plain relay input as an SRT input, not a bonded leg", async (t) => {
    const stream = streamFixture();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [stream] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const plainLink = (overrides: Partial<SrtRelayLegStatus>) =>
      makeLeg({
        ip: "198.51.100.7",
        port: 49152,
        state: "running",
        ...overrides,
      });
    const plainStatus = (linkOverrides: Partial<SrtRelayLegStatus>) =>
      makeBondingStatus({
        input: {
          bonded: false,
          peer: { ip: "198.51.100.7", port: 49152 },
          legs: [plainLink(linkOverrides)],
        },
      });
    const relay = makeFakeSrtRelayMutable(
      plainStatus({ recvUniquePacketsTotal: 500, recvDropTotal: 0 }),
    );
    const diagnostics = makeDiagnosticsSpy();
    const pipeline = {
      id: 1,
      name: "P1",
      streamKey: "key01",
      mainType: "srt" as const,
    };
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([pipeline]),
        srtRelayService: relay,
        diagnostics,
      }),
    );
    const app = express();
    service.registerRoutes(app);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    relay.setStatus(
      plainStatus({ recvUniquePacketsTotal: 1100, recvDropTotal: 50 }),
    );
    await tickPoll(t);

    const snapshot = await getSnapshot(app);
    const input = snapshot.pipelines["1"].srtBonding.input;
    assert.equal(input.bonded, false);
    assert.deepEqual(input.peer, { ip: "198.51.100.7", port: 49152 });
    assert.equal(input.legs[0].health, "error");

    const qualityAlert = snapshot.pipelines["1"].alerts.find(
      (a) => a.code === "bonded-leg-quality",
    );
    assert.ok(qualityAlert, "expected a quality alert for the plain input");
    assert.match(
      qualityAlert.message,
      /^SRT input from 198\.51\.100\.7:49152: Connection packet drops/,
    );
    assert.doesNotMatch(qualityAlert.message, /leg/i);
    assert.equal(
      input.legs[0].healthReason?.startsWith("Connection packet drops"),
      true,
    );

    service.shutdown();
  });

  test("logs input-publisher-transition and surfaces a transient publisher-reconnected alert on a CID change", async (t) => {
    let stream = streamFixture();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [stream] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const pipeline = { id: 1, name: "P1", streamKey: "key01" };
    const service = createHealthService(
      healthDeps({ db: makeFakeDb([pipeline]), diagnostics }),
    );
    const app = express();
    service.registerRoutes(app);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    stream = streamFixture({ publish: { active: true, cid: "cid-2" } });
    await tickPoll(t);

    const transition = diagnostics.events.find(
      (e) => e.event === "input-publisher-transition",
    );
    assert.deepEqual(transition, {
      event: "input-publisher-transition",
      pipelineId: 1,
      fromCid: "cid-1",
      toCid: "cid-2",
      protocol: "rtmp",
    });

    const snapshot = await getSnapshot(app);
    assert.ok(
      snapshot.pipelines["1"].alerts.some(
        (a) => a.code === "publisher-reconnected",
      ),
      "expected a transient publisher-reconnected alert right after the CID change",
    );

    service.shutdown();
  });

  describe("input-flapping alert", () => {
    async function pollWithConnectionPattern(
      t: TestContext,
      pattern: boolean[],
    ) {
      let present = pattern[0];
      const stream = streamFixture();
      t.mock.method(globalThis, "fetch", async (url: unknown) => {
        if (String(url).includes("/streams/"))
          return jsonResponse({ code: 0, streams: present ? [stream] : [] });
        return jsonResponse({ code: 0, clients: [] });
      });
      const createHealthService = await loadHealthService(t);
      const diagnostics = makeDiagnosticsSpy();
      const service = createHealthService(
        healthDeps({
          db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
          diagnostics,
        }),
      );
      const app = express();
      service.registerRoutes(app);
      t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
      service.start();
      await settlePoll();
      for (const next of pattern.slice(1)) {
        present = next;
        await tickPoll(t);
      }
      const snapshot = await getSnapshot(app);
      service.shutdown();
      return { alerts: snapshot.pipelines["1"].alerts, diagnostics, tickPoll };
    }

    test("three disconnects within five minutes raise a warning", async (t) => {
      const { alerts, diagnostics } = await pollWithConnectionPattern(t, [
        true,
        false,
        true,
        false,
        true,
        false,
        true,
      ]);
      const flap = alerts.find((a) => a.code === "input-flapping");
      assert.ok(flap, "expected an input-flapping alert");
      assert.equal(flap.severity, "warning");
      assert.match(flap.message, /disconnected 3 times in the last 5 minutes/);
      assert.ok(
        diagnostics.events.some(
          (e) =>
            e.event === "pipeline-alert-started" && e.code === "input-flapping",
        ),
      );
    });

    test("two disconnects (an encoder restart or two) do not", async (t) => {
      const { alerts } = await pollWithConnectionPattern(t, [
        true,
        false,
        true,
        false,
        true,
      ]);
      assert.ok(!alerts.some((a) => a.code === "input-flapping"));
    });

    test("disconnects older than five minutes no longer count", async (t) => {
      let present = true;
      const stream = streamFixture();
      t.mock.method(globalThis, "fetch", async (url: unknown) => {
        if (String(url).includes("/streams/"))
          return jsonResponse({ code: 0, streams: present ? [stream] : [] });
        return jsonResponse({ code: 0, clients: [] });
      });
      const createHealthService = await loadHealthService(t);
      const service = createHealthService(
        healthDeps({
          db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        }),
      );
      const app = express();
      service.registerRoutes(app);
      t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
      service.start();
      await settlePoll();
      for (const next of [false, true, false, true, false, true]) {
        present = next;
        await tickPoll(t);
      }
      assert.ok(
        (await getSnapshot(app)).pipelines["1"].alerts.some(
          (a) => a.code === "input-flapping",
        ),
      );
      // Stay connected for six minutes (72 polls): the three drops age out.
      for (let i = 0; i < 72; i++) await tickPoll(t);
      assert.ok(
        !(await getSnapshot(app)).pipelines["1"].alerts.some(
          (a) => a.code === "input-flapping",
        ),
      );
      service.shutdown();
    });
  });

  test("logs srs-transition and input-transition diagnostics events across an outage and recovery", async (t) => {
    let reachable = true;
    const stream = streamFixture();
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (!reachable) throw new Error("down");
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [stream] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const pipeline = { id: 1, name: "P1", streamKey: "key01" };
    const service = createHealthService(
      healthDeps({ db: makeFakeDb([pipeline]), diagnostics }),
    );
    const app = express();
    service.registerRoutes(app);

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    const inputTransition = diagnostics.events.find(
      (e) => e.event === "input-transition",
    );
    assert.deepEqual(inputTransition, {
      event: "input-transition",
      pipelineId: 1,
      from: "offline",
      to: "live",
      protocol: "rtmp",
    });

    reachable = false;
    await tickPoll(t);
    assert.deepEqual(
      diagnostics.events.filter((e) => e.event === "srs-transition"),
      [
        {
          event: "srs-transition",
          from: "up",
          to: "down",
          message: "Unreachable: down",
        },
      ],
    );

    reachable = true;
    await tickPoll(t);
    assert.deepEqual(
      diagnostics.events.filter((e) => e.event === "srs-transition"),
      [
        {
          event: "srs-transition",
          from: "up",
          to: "down",
          message: "Unreachable: down",
        },
        { event: "srs-transition", from: "down", to: "up" },
      ],
    );

    service.shutdown();
  });
  // The unmocked fs functions take many overloads; the pass-through only forwards its arguments.
  const passthrough = (fn: unknown) => fn as (...args: unknown[]) => unknown;

  // Serves a fake /proc/meminfo (and process list) and lets every other read
  // through, so the rest of the health service still sees the real fs.
  interface HostState {
    availableKb: number;
    cpuSome10?: number;
    diskFreeRatio?: number;
    dataDevice?: number;
    rcvbufErrors?: number;
  }

  function mockHostMemory(t: TestContext, state: HostState) {
    const realReadFileSync = fs.readFileSync;
    const realReaddirSync = fs.readdirSync;
    t.mock.method(fs, "readFileSync", (file: string, ...rest: unknown[]) => {
      if (file === "/proc/meminfo") {
        return `MemTotal: 1024000 kB\nMemAvailable: ${state.availableKb} kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n`;
      }
      if (file === "/proc/77/status")
        return "Name:\tffmpeg\nVmRSS:\t 99000 kB\n";
      if (file === "/proc/pressure/cpu") {
        return `some avg10=${state.cpuSome10 ?? 0.88} avg60=0.38 avg300=0.22 total=123\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;
      }
      if (file === "/proc/net/snmp") {
        return (
          "Tcp: ActiveOpens\nTcp: 1\n" +
          "Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors\n" +
          `Udp: 100 0 ${state.rcvbufErrors ?? 5} 50 ${state.rcvbufErrors ?? 5} 0\n`
        );
      }
      // 0x2761 is 10081, the SRT port; 0x1388 (5000) is not an ingest port.
      if (file === "/proc/net/udp") {
        return (
          "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n" +
          "  12: 00000000:2761 00000000:0000 07 00000000:0000A000 00:00000000 00000000  1000 0 1 2 0000000000000000 7\n" +
          "  13: 00000000:1388 00000000:0000 07 00000000:00000000 00:00000000 00000000  1000 0 2 2 0000000000000000 9\n"
        );
      }
      if (file === "/proc/net/udp6") return "  sl  local_address\n";
      return passthrough(realReadFileSync)(file, ...rest);
    });
    t.mock.method(fs, "readdirSync", (dir: string, ...rest: unknown[]) =>
      dir === "/proc" ? ["77"] : passthrough(realReaddirSync)(dir, ...rest),
    );
    // Disk: state.diskFreeRatio of a 1000-block filesystem, for both the data
    // directory (tempDir here) and '/', which share a device unless state.dataDevice
    // is set.
    const realStatSync = fs.statSync;
    t.mock.method(fs, "statfsSync", () => ({
      bsize: 1024 * 1024,
      blocks: 1000,
      bavail: Math.round((state.diskFreeRatio ?? 0.5) * 1000),
    }));
    t.mock.method(fs, "statSync", (file: string, ...rest: unknown[]) =>
      file === "/" || file === tempDir
        ? { dev: file === tempDir ? (state.dataDevice ?? 1) : 1 }
        : passthrough(realStatSync)(file, ...rest),
    );
  }

  test("logs host-memory transitions with top processes, with hysteresis", async (t) => {
    const state: HostState = { availableKb: 400_000 }; // 39% of 1000MB: healthy
    mockHostMemory(t, state);
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [streamFixture()] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        diagnostics,
      }),
    );
    const app = express();
    service.registerRoutes(app);
    const memoryEvents = () =>
      diagnostics.events.filter((e) => e.event.startsWith("host-memory-"));

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    assert.deepEqual(memoryEvents(), [], "no event while memory is healthy");

    state.availableKb = 100_000; // ~90% used: an error
    await tickPoll(t);
    assert.equal(
      memoryEvents().length,
      1,
      "one event although the warning level opened too",
    );
    assert.equal(memoryEvents()[0].event, "host-memory-critical");
    assert.equal(memoryEvents()[0].availableMb, 98);
    assert.equal(memoryEvents()[0].totalMb, 1000);
    assert.equal(
      memoryEvents()[0].message,
      "Memory critical: 90% used (98MB of 1000MB available); top: ffmpeg(77)=97MB",
    );
    assert.deepEqual(memoryEvents()[0].topProcesses, [
      { pid: 77, name: "ffmpeg", rssMb: 97 },
    ]);

    state.availableKb = 150_000; // ~85.4% used: under the error line, over its end line
    await tickPoll(t);
    assert.equal(
      memoryEvents().length,
      1,
      "no repeat events while still above the end line",
    );

    state.availableKb = 190_000; // ~81% used: the error ends, the warning stays open
    await tickPoll(t);
    assert.equal(memoryEvents().length, 2);

    state.availableKb = 400_000; // ~61% used: under 65%
    await tickPoll(t);
    assert.deepEqual(
      memoryEvents().map((e) => [e.event, e.severity]),
      [
        ["host-memory-critical", "error"],
        ["host-memory-recovered", "error"],
        ["host-memory-recovered", "warning"],
      ],
    );

    service.shutdown();
  });

  test("logs host-cpu-saturated/recovered with hysteresis and shows both in the Server events table", async (t) => {
    const state: HostState = { availableKb: 400_000, cpuSome10: 20 };
    mockHostMemory(t, state);
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [streamFixture()] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        diagnostics,
        getProcessUsage: () => ({
          node: { cpuPercent: 4, ramBytes: 1 },
          srs: { cpuPercent: 31.5, ramBytes: 1 },
          relay: { cpuPercent: null, ramBytes: null },
          hostCpuPercent: null,
          hostRxBytesPerSec: null,
          hostTxBytesPerSec: null,
        }),
      }),
    );
    const cpuEvents = () =>
      diagnostics.events.filter((e) => e.event.startsWith("host-cpu-"));
    const hostRows = () =>
      service.getSrsEvents().filter((e) => e.source === "host");

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    assert.deepEqual(cpuEvents(), []);

    // Five polls at 60 is 25 s of the 30 s needed (the first poll above was healthy).
    state.cpuSome10 = 60;
    for (let i = 0; i < 5; i++) await tickPoll(t);
    assert.deepEqual(cpuEvents(), [], "not sustained long enough yet");
    await tickPoll(t);
    assert.equal(cpuEvents().length, 1);
    assert.equal(cpuEvents()[0].event, "host-cpu-saturated");
    assert.equal(cpuEvents()[0].pressure10, 60);
    assert.equal(cpuEvents()[0].thresholdPercent, 50);
    assert.deepEqual(cpuEvents()[0].topConsumers, [
      { name: "srs", cpuPercent: 31.5 },
      { name: "node", cpuPercent: 4 },
    ]);
    assert.equal(hostRows().length, 1);
    assert.equal(hostRows()[0].type, "problem");
    assert.match(hostRows()[0].message, /^CPU saturated: pressure 60%/);

    // Between the 30 and 50 lines: still open, however long it stays there.
    state.cpuSome10 = 40;
    for (let i = 0; i < 15; i++) await tickPoll(t);
    assert.equal(cpuEvents().length, 1);

    state.cpuSome10 = 10;
    for (let i = 0; i < 11; i++) await tickPoll(t);
    assert.equal(cpuEvents().length, 1, "recovery needs 60 s below 30");
    await tickPoll(t);
    assert.deepEqual(
      cpuEvents().map((e) => e.event),
      ["host-cpu-saturated", "host-cpu-pressure-recovered"],
    );
    assert.equal(cpuEvents()[1].peakPressure10, 60);
    assert.equal(hostRows().length, 2);
    assert.equal(hostRows()[1].type, "recovered");

    service.shutdown();
  });

  test("logs host-disk transitions per filesystem, once for a shared device", async (t) => {
    const state: HostState = { availableKb: 400_000, diskFreeRatio: 0.5 };
    mockHostMemory(t, state);
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [streamFixture()] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        diagnostics,
      }),
    );
    const app = express();
    service.registerRoutes(app);
    const diskEvents = () =>
      diagnostics.events.filter((e) => e.event.startsWith("host-disk-"));

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    assert.deepEqual(diskEvents(), []);

    const hostAlerts = async () =>
      (await getSnapshot(app)).hostAlerts.map((a) => `${a.kind}:${a.severity}`);
    assert.deepEqual(await hostAlerts(), []);

    state.diskFreeRatio = 0.08; // 92% used: an error
    await tickPoll(t);
    assert.deepEqual(
      await hostAlerts(),
      ["disk:error"],
      "the snapshot lists the open alert",
    );
    assert.equal(
      diskEvents().length,
      1,
      "data dir and / are one device: one event",
    );
    assert.equal(diskEvents()[0].event, "host-disk-critical");
    assert.equal(diskEvents()[0].path, tempDir);
    assert.equal(diskEvents()[0].availableMb, 80);
    assert.equal(diskEvents()[0].totalMb, 1000);

    state.diskFreeRatio = 0.12; // 88% used: under the error line, over its end line
    await tickPoll(t);
    assert.equal(diskEvents().length, 1, "no flapping inside the band");
    assert.deepEqual(
      await hostAlerts(),
      ["disk:error"],
      "still open inside the band",
    );

    state.diskFreeRatio = 0.3; // 70% used: the error ends, the warning stays
    await tickPoll(t);
    assert.deepEqual(await hostAlerts(), ["disk:warning"]);

    state.diskFreeRatio = 0.5;
    await tickPoll(t);
    assert.deepEqual(await hostAlerts(), []);
    assert.deepEqual(
      diskEvents().map((e) => e.event),
      ["host-disk-critical", "host-disk-recovered", "host-disk-recovered"],
    );
    const rows = service.getSrsEvents().filter((e) => e.source === "host");
    assert.deepEqual(
      rows.map((e) => e.type),
      ["problem", "recovered", "recovered"],
    );

    // A separate data device is checked on its own, alongside '/'.
    state.dataDevice = 2;
    state.diskFreeRatio = 0.05;
    await tickPoll(t);
    assert.deepEqual(
      diskEvents()
        .slice(3)
        .map((e) => e.path),
      [tempDir, "/"],
    );

    service.shutdown();
  });

  test("health-snapshot records node/srs/relay CPU and RSS, host memory and each output memory limit", async (t) => {
    mockHostMemory(t, { availableKb: 400_000 });
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [streamFixture()] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const MB = 1024 * 1024;
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        diagnostics,
        getProcessUsage: () => ({
          node: { cpuPercent: 7, ramBytes: 1 }, // node RSS is read fresh, not from here
          srs: { cpuPercent: 12, ramBytes: 48 * MB },
          relay: { cpuPercent: null, ramBytes: 10 * MB },
          hostCpuPercent: 64,
          hostRxBytesPerSec: 1000,
          hostTxBytesPerSec: 9000,
        }),
      }),
    );

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    const snapshot = diagnostics.events.find(
      (e) => e.event === "health-snapshot",
    );
    assert.ok(snapshot, "expected a health-snapshot event on the first poll");
    const { node, srs, relay } = snapshot.processes;
    assert.equal(node.cpuPercent, 7);
    assert.ok(node.rssBytes > 1, "node RSS must be read from the live process");
    assert.ok(node.heapUsedBytes > 0);
    assert.ok(node.heapTotalBytes >= node.heapUsedBytes);
    assert.deepEqual(srs, { cpuPercent: 12, rssBytes: 48 * MB });
    assert.deepEqual(relay, { cpuPercent: null, rssBytes: 10 * MB });
    assert.deepEqual(snapshot.host, {
      totalBytes: 1024000 * 1024,
      availableBytes: 400_000 * 1024,
      swapUsedBytes: 0,
      dataDisk: {
        path: tempDir,
        totalBytes: 1000 * MB,
        availableBytes: 500 * MB,
      },
      cpuPercent: 64,
      rxBytesPerSec: 1000,
      txBytesPerSec: 9000,
      cpuPressure: { some10: 0.88, some60: 0.38 },
      udp: {
        rcvbufErrors: 5,
        sockets: [{ port: 10081, rxQueueBytes: 40960, drops: 7 }],
        rcvbufErrorsDelta: null,
      },
    });

    service.shutdown();
  });

  test("health-snapshot reports how many datagrams the kernel dropped since the previous snapshot", async (t) => {
    const state: HostState = { availableKb: 400_000, rcvbufErrors: 5 };
    mockHostMemory(t, state);
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [streamFixture()] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        diagnostics,
      }),
    );
    const deltas = () =>
      diagnostics.events
        .filter((e) => e.event === "health-snapshot")
        .map((e) => e.host.udp.rcvbufErrorsDelta);

    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    service.start();
    await settlePoll();
    state.rcvbufErrors = 12;
    for (let i = 0; i < 12; i++) await tickPoll(t); // one minute: the next snapshot
    state.rcvbufErrors = 3; // a counter that went backwards (reset) is not a negative drop
    for (let i = 0; i < 12; i++) await tickPoll(t);

    assert.deepEqual(deltas(), [null, 7, 0]);

    service.shutdown();
  });

  test("health-snapshot still records node and host memory when no process-usage source is wired", async (t) => {
    mockHostMemory(t, { availableKb: 400_000 });
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [streamFixture()] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        diagnostics,
      }),
    );

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    const snapshot = diagnostics.events.find(
      (e) => e.event === "health-snapshot",
    );
    assert.ok(snapshot);
    assert.ok(snapshot.processes.node.rssBytes > 0);
    assert.equal(snapshot.processes.node.cpuPercent, null);
    assert.deepEqual(snapshot.processes.srs, {
      cpuPercent: null,
      rssBytes: null,
    });
    assert.equal(snapshot.host.availableBytes, 400_000 * 1024);

    service.shutdown();
  });

  test("records a failed ffprobe in diagnostics and the pipeline log, once per publisher in the log", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [streamFixture()] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    const db = makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]);
    const service = createHealthService(healthDeps({ db, diagnostics }));

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await sleep(50);

    const failed = diagnostics.events.filter(
      (e) => e.event === "media-probe-failed",
    );
    assert.equal(failed.length, 1);
    assert.equal(failed[0].pipelineId, 1);
    assert.equal(failed[0].reason, "exit");
    assert.equal(failed[0].attempt, 1);
    assert.match(
      failed[0].error,
      /ffprobe did not detect a readable media stream/,
    );
    const probeLogs = db.logs.filter((l) => l.event === "probe_failed");
    assert.equal(probeLogs.length, 1);
    assert.equal(probeLogs[0].pipelineId, 1);

    service.shutdown();
  });

  test("a throw while recording a probe result is logged, not an unhandled rejection", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams: [streamFixture()] });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const diagnostics = makeDiagnosticsSpy();
    diagnostics.event = (event) => {
      if (event === "media-probe-failed")
        throw new Error("diagnostics write failed");
    };
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    t.after(() => process.off("unhandledRejection", onRejection));
    const errors: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) =>
      errors.push(args.join(" ")),
    );
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([{ id: 1, name: "P1", streamKey: "key01" }]),
        diagnostics,
      }),
    );

    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await sleep(50);

    assert.deepEqual(rejections, []);
    assert.ok(
      errors.some((e) => /pipeline 1.*diagnostics write failed/.test(e)),
      `expected a logged probe error, got: ${JSON.stringify(errors)}`,
    );

    service.shutdown();
  });
});

describe("shared encodes in the health snapshot", () => {
  const ENCODE = "1:720p_a0";
  const pipeline = { id: 1, name: "P1", streamKey: "key01" };
  const stream = (overrides = {}) => ({
    id: "s1",
    name: "key01",
    vhost: "__defaultVhost__",
    app: "live",
    tcUrl: "rtmp://x/live",
    live_ms: 0,
    publish: { active: true, cid: "cid-1" },
    kbps: { recv_30s: 1000, send_30s: 0 },
    clients: 1,
    video_frames: 0,
    recv_bytes: 0,
    send_bytes: 0,
    ...overrides,
  });
  const outputRow = (overrides: Partial<Output>): Partial<Output> => ({
    id: 1,
    pipelineId: 1,
    name: "out",
    desiredState: "running",
    videoEncoding: "copy",
    url: "rtmp://dest.example/live/k",
    audioEncoding: "copy",
    lastError: null,
    hasErrorHistory: false,
    ...overrides,
  });
  // The one shared encode the pipeline has: its Job's stats are a running ffmpeg's.
  const encodeInfo = {
    id: ENCODE,
    pipelineId: 1,
    name: "Shared encode 720p",
    videoEncoding: "720p",
    audioEncoding: "0",
    streamName: "r1_720p_a0",
    wanted: true,
  };
  const statsFor = (extra = {}) => ({
    status: "running",
    pid: 1,
    bitrateKbps: null,
    startedAtMs: null,
    failures: 0,
    warningReason: null,
    memoryUsageBytes: null,
    memoryLimitBytes: null,
    cpuPercent: null,
    renditionId: null,
    ...extra,
  });

  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  async function pollOnce(
    t: TestContext,
    {
      streams,
      outputs,
      outputStats = {},
      diagnostics,
      outputService,
      encodes = [],
      encodeStats = {},
    }: {
      streams: unknown[];
      outputs: Array<Partial<Output>>;
      outputStats?: Record<string, unknown>;
      diagnostics?: DiagnosticsLogger;
      outputService?: OutputService;
      encodes?: Array<typeof encodeInfo>;
      encodeStats?: Record<string, unknown>;
    },
  ) {
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("/streams/"))
        return jsonResponse({ code: 0, streams });
      return jsonResponse({ code: 0, clients: [] });
    });
    const createHealthService = await loadHealthService(t);
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([pipeline], outputs),
        outputService:
          outputService ??
          ({
            ...makeFakeOutputService(),
            getStats: (id: string) => outputStats[id],
          } as unknown as OutputService),
        diagnostics,
        sharedEncodes: {
          list: () => encodes,
          getStats: (id: string) =>
            encodeStats[id] ?? statsFor({ ready: true }),
        } as never,
      }),
    );
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.reset(); // pollOnce may run twice in one test
    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    const snapshot = await getSnapshot(app);
    service.shutdown();
    return snapshot;
  }

  const internalStream = (overrides = {}) =>
    stream({
      id: "s2",
      name: "r1_720p_a0",
      app: "internal",
      clients: 3,
      publish: { active: true, cid: "cid-2" },
      ...overrides,
    });

  test("a shared encode reports its readers: clients minus the publisher of internal/<name>", async (t) => {
    const snapshot = await pollOnce(t, {
      streams: [stream(), internalStream()],
      outputs: [],
      encodes: [encodeInfo],
    });

    const encode = snapshot.pipelines["1"].sharedEncodes[ENCODE];
    assert.equal(encode.readers, 2);
    assert.equal(encode.ready, true);
    assert.equal(encode.name, "Shared encode 720p");
    assert.deepEqual(snapshot.pipelines["1"].outputs, {});
  });

  test("an encode with no live internal stream has 0 readers; an output names the encode it reads", async (t) => {
    const snapshot = await pollOnce(t, {
      streams: [stream()],
      outputs: [outputRow({ id: 2 })],
      outputStats: { "2": statsFor({ renditionId: ENCODE }) },
      encodes: [encodeInfo],
      encodeStats: { [ENCODE]: statsFor({ ready: false }) },
    });

    const { outputs, sharedEncodes } = snapshot.pipelines["1"];
    assert.equal(sharedEncodes[ENCODE].readers, 0);
    assert.equal(sharedEncodes[ENCODE].ready, false);
    assert.equal(outputs["2"].renditionId, ENCODE);
  });

  test("an internal stream that is not publishing does not count", async (t) => {
    const snapshot = await pollOnce(t, {
      streams: [
        stream(),
        internalStream({ clients: 4, publish: { active: false } }),
      ],
      outputs: [],
      encodes: [encodeInfo],
    });

    assert.equal(snapshot.pipelines["1"].sharedEncodes[ENCODE].readers, 0);
  });

  test("internal streams never change the pipeline input, its readers, or restart outputs", async (t) => {
    const withInternal = [
      stream({ clients: 2 }),
      // Even one named exactly like the pipeline key, in the internal app.
      stream({ id: "s2", name: "key01", app: "internal", clients: 9 }),
      stream({ id: "s3", name: "r1_720p_a0", app: "internal", clients: 5 }),
    ];
    const without = [stream({ clients: 2 })];
    const run = async (streams: ReturnType<typeof stream>[]) => {
      const outputService = {
        ...makeFakeOutputService(),
        getStats: () => statsFor(),
      } as unknown as ReturnType<typeof makeFakeOutputService>;
      const snapshot = await pollOnce(t, {
        streams,
        outputs: [],
        encodes: [encodeInfo],
        outputService,
      });
      return {
        input: snapshot.pipelines["1"].input,
        restarts: outputService.restarts,
      };
    };

    const a = await run(without);
    const b = await run(withInternal);

    assert.equal(b.input.connected, true);
    assert.equal(b.input.readers, 1);
    // uptimeMs is wall-clock dependent; everything else must be identical.
    const stable = ({ uptimeMs: _uptimeMs, ...rest }: { uptimeMs?: unknown }) =>
      rest;
    assert.deepEqual(stable(b.input), stable(a.input));
    assert.equal(b.restarts.length, a.restarts.length);
  });

  test("an internal stream alone does not make a pipeline live", async (t) => {
    const snapshot = await pollOnce(t, {
      streams: [
        stream({ id: "s2", name: "key01", app: "internal", clients: 3 }),
      ],
      outputs: [],
      outputStats: {},
    });

    assert.equal(snapshot.pipelines["1"].input.connected, false);
    assert.equal(snapshot.pipelines["1"].input.connected, false);
  });

  test("the diagnostics snapshot leaves out stopped outputs", async (t) => {
    const diagnostics = makeDiagnosticsSpy();
    await pollOnce(t, {
      streams: [stream()],
      outputs: [outputRow({ id: 1 }), outputRow({ id: 2 })],
      outputStats: {
        "1": statsFor({}),
        "2": statsFor({ status: "stopped", pid: null }),
      },
      diagnostics,
    });

    const snapshot = diagnostics.events.find(
      (e) => e.event === "health-snapshot",
    );
    assert.ok(snapshot);
    assert.deepEqual(Object.keys(snapshot.pipelines["1"].outputs), ["1"]);
  });

  test("the diagnostics snapshot carries renditionId per output and the running shared encodes", async (t) => {
    const diagnostics = makeDiagnosticsSpy();
    await pollOnce(t, {
      streams: [stream(), internalStream()],
      outputs: [outputRow({ id: 2 })],
      outputStats: { "2": statsFor({ renditionId: ENCODE }) },
      encodes: [encodeInfo],
      diagnostics,
    });

    const snapshot = diagnostics.events.find(
      (e) => e.event === "health-snapshot",
    );
    assert.ok(snapshot);
    assert.equal(snapshot.pipelines["1"].outputs["2"].renditionId, ENCODE);
    const encode = snapshot.pipelines["1"].sharedEncodes[ENCODE];
    assert.equal(encode.ready, true);
    assert.equal(encode.readers, 2);
  });
});

describe("pipelines with a backup input: the Switcher stream carries the on-air input", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  const pipeline = {
    id: 1,
    name: "Track 5",
    streamKey: "key11",
    backup: true,
    onAir: "main" as const,
  };
  const plainStream = (over: Record<string, unknown> = {}) => ({
    id: "s11",
    name: "key11",
    vhost: "__defaultVhost__",
    app: "live",
    tcUrl: "rtmp://x/live",
    live_ms: 0,
    publish: { active: true, cid: "pub-11" },
    kbps: { recv_30s: 8100, send_30s: 0 },
    clients: 3,
    video_frames: 0,
    recv_bytes: 0,
    send_bytes: 0,
    ...over,
  });
  const publisherClient = (over: Record<string, unknown> = {}) => ({
    id: "pub-11",
    stream: "s11",
    ip: "127.0.0.1",
    publish: true,
    type: "fmle-publish",
    alive: 600,
    send_bytes: 0,
    ...over,
  });
  function fakeSwitcher() {
    const restarts: Array<{ id: number; why: string }> = [];
    const autoSwitches: Array<{ id: number; to: string; reason: string }> = [];
    const report: SwitcherStatus = {
      state: "running",
      onAir: "main",
      input: "main",
      pid: 7,
      startedAtMs: 1,
      starts: 1,
      failures: 0,
      nextRetryAtMs: null,
      lastError: null,
      bitrateKbps: null,
      cpuPercent: null,
      memoryUsageBytes: null,
      memoryLimitBytes: null,
      warningReason: null,
      warningSinceMs: null,
      hasHistory: false,
    };
    const carried: SwitcherStream = {
      input: "main",
      protocol: "rtmp",
      startedAtMs: 1,
      ready: true,
    };
    return {
      restarts,
      autoSwitches,
      report,
      requestAutoSwitch(id: number, to: PipelineInput, reason: string) {
        autoSwitches.push({ id, to, reason });
        return {
          ok: true as const,
          switched: true,
          from: "main" as const,
          to,
          outputsRestart: false,
        };
      },
      carried,
      stream: () => carried,
      status: () => report,
      restart(id: number, why: string) {
        restarts.push({ id, why });
        return true;
      },
      // The Switcher's own warnings, set by the test.
      warnings: [] as ReturnType<HealthSwitcher["alerts"]>,
      alerts() {
        return this.warnings;
      },
      leftVideo: [] as number[],
      // Set by the test: puts a live input on air, as the real one does.
      leaveMissingVideo(id: number) {
        this.leftVideo.push(id);
        return false;
      },
    };
  }

  async function run(
    t: TestContext,
    srs: ReturnType<typeof fakeSrs>,
    pipelines: Array<Partial<Pipeline>>,
    media: HealthServiceDeps["media"] = NO_MEDIA,
    execFile?: Parameters<typeof mockExecFile>[0],
  ) {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "log", () => {});
    const createHealthService = await loadHealthService(t);
    if (execFile) mockExecFile(execFile);
    const db = makeFakeDb(pipelines);
    const diagnostics = makeDiagnosticsSpy();
    const switcher = fakeSwitcher();
    const service = createHealthService(
      healthDeps({ db, diagnostics, srs, switcher, media }),
    );
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    return { service, app, db, diagnostics, switcher };
  }

  describe("the video input", () => {
    const onVideo = {
      ...pipeline,
      onAir: "video" as const,
      video: "slate.mp4",
    };
    const slate = {
      peek: () => ({
        exists: true,
        probe: {
          probe: {
            video: {
              codec: "h264",
              profile: "High",
              level: "4.0",
              width: 1280,
              height: 720,
              fps: 25,
              fieldOrder: "progressive",
            },
            audio: null,
            audioTracks: [],
          } as unknown as ProbeResult,
          durationSec: 60,
          probeError: null,
        },
      }),
    };
    const switcherStream = () =>
      plainStream({
        id: "s12",
        name: "swch_key11",
        publish: { active: true, cid: "sw" },
      });

    test("on air, its block is the Switcher stream's with the video's probe, and the live inputs are standby", async (t) => {
      const srs = fakeSrs({ streams: [switcherStream()], clients: [] });
      const { service, app, switcher } = await run(t, srs, [onVideo], slate);
      switcher.carried.input = "video";
      await tickPoll(t);
      const health = (await getSnapshot(app)).pipelines["1"];
      assert.equal(health.input.connected, true);
      assert.equal(health.input.mediaOk, true);
      assert.equal(health.input.video?.fps, 25);
      assert.equal(health.inputs?.main.input.connected, false);
      assert.equal(health.inputs?.backup.input.connected, false);
      assert.equal(health.videoMissing, false);
      assert.equal(health.videoProbe?.durationSec, 60);
      assert.equal(health.switchHint, null);
      assert.deepEqual(
        health.alerts.filter((a) => a.severity === "error"),
        [],
        "no live input publishing is no fault while the video plays",
      );
      const reprobe = await dispatch(app, "POST", "/api/pipelines/1/reprobe");
      assert.equal(reprobe.status, 409);
      assert.deepEqual(switcher.leftVideo, []);
      service.shutdown();
    });

    test("a chosen video that is not in the media folder is shown, and one on air is left", async (t) => {
      const srs = fakeSrs({
        streams: [plainStream()],
        clients: [publisherClient()],
      });
      const gone = { peek: () => ({ exists: false, probe: null }) };
      const chosen = { ...pipeline, video: "slate.mp4" };
      const off = await run(t, srs, [chosen], gone);
      await tickPoll(t);
      assert.equal(
        (await getSnapshot(off.app)).pipelines["1"].videoMissing,
        true,
      );
      assert.deepEqual(
        off.switcher.leftVideo,
        [],
        "not on air: nothing to leave",
      );
      off.service.shutdown();
    });

    test("a video on air that is gone from the media folder is left at the next poll", async (t) => {
      const srs = fakeSrs({
        streams: [plainStream()],
        clients: [publisherClient()],
      });
      const gone = { peek: () => ({ exists: false, probe: null }) };
      const { service, switcher } = await run(t, srs, [onVideo], gone);
      await tickPoll(t);
      assert.ok(switcher.leftVideo.length > 0);
      assert.deepEqual(new Set(switcher.leftVideo), new Set([1]));
      service.shutdown();
    });
  });

  test("a failing Switcher is an error of the pipeline, whose input stays live", async (t) => {
    const srs = fakeSrs({
      streams: [plainStream()],
      clients: [publisherClient()],
    });
    const { service, app, switcher } = await run(t, srs, [pipeline]);
    const failing = async () => {
      await tickPoll(t);
      const { input, alerts } = (await getSnapshot(app)).pipelines["1"];
      assert.equal(input.connected, true);
      return alerts.find((a) => a.code === "switcher-failing");
    };
    assert.equal(await failing(), undefined);

    Object.assign(switcher.report, {
      state: "retrying",
      failures: 1,
      lastError: "exit=1 refused",
    });
    const alert = await failing();
    assert.equal(alert?.severity, "error");
    assert.match(alert?.message ?? "", /exit=1 refused/);

    switcher.report.state = "running";
    assert.equal(await failing(), undefined, "one crash, over");
    switcher.report.failures = 3;
    assert.ok(await failing(), "crashing again between polls");

    Object.assign(switcher.report, { failures: 0, lastError: null });
    switcher.carried.ready = false;
    assert.match((await failing())?.message ?? "", /passes on no data/);
    switcher.report.startedAtMs = Date.now();
    assert.equal(await failing(), undefined, "one that has just started");
    service.shutdown();
  });

  test("a recording that fails or is stopped for the disk raises a pipeline alert", async (t) => {
    const srs = fakeSrs({
      streams: [plainStream()],
      clients: [publisherClient()],
    });
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "log", () => {});
    const createHealthService = await loadHealthService(t);
    const report: RecordingStatus = {
      state: "recording",
      startedAtMs: 1,
      failures: 0,
      nextRetryAtMs: null,
      lastError: null,
      pid: 1,
      cpuPercent: null,
      memoryUsageBytes: null,
      memoryLimitBytes: null,
      warningReason: null,
      warningSinceMs: null,
      hasHistory: false,
    };
    const service = createHealthService(
      healthDeps({
        db: makeFakeDb([pipeline]),
        srs,
        recordings: { ...NO_RECORDINGS, status: () => report },
      }),
    );
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();
    const read = async () => {
      await tickPoll(t);
      const { alerts, recording } = (await getSnapshot(app)).pipelines["1"];
      return {
        codes: alerts
          .map((a) => a.code)
          .filter((c) => c.startsWith("recording-")),
        verdict: recording?.verdict.status,
      };
    };
    assert.deepEqual(await read(), { codes: [], verdict: "good" });
    Object.assign(report, { state: "retrying", lastError: "exit=1" });
    assert.deepEqual(await read(), {
      codes: ["recording-failing"],
      verdict: "error",
    });
    Object.assign(report, { state: "disk-full", lastError: null });
    assert.deepEqual(await read(), {
      codes: ["recording-disk-full"],
      verdict: "error",
    });
    service.shutdown();
  });

  test("with auto-switch on, a main input that stays down is switched from to a backup with a passing probe, and the snapshot warns", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "log", () => {});
    const createHealthService = await loadHealthService(t);
    mockExecFile((_cmd, _args, _opts, cb) => {
      queueMicrotask(() =>
        cb(
          null,
          JSON.stringify({
            streams: [
              {
                codec_type: "video",
                codec_name: "h264",
                width: 1920,
                height: 1080,
                r_frame_rate: "50/1",
              },
              {
                codec_type: "audio",
                codec_name: "aac",
                sample_rate: "48000",
                channels: 2,
              },
            ],
          }),
          "",
        ),
      );
    });
    const db = makeFakeDb([{ ...pipeline, autoSwitch: true }]);
    const switcher = fakeSwitcher();
    const srs = fakeSrs({
      streams: [plainStream({ name: "back_key11" })],
      clients: [],
    });
    const service = createHealthService(healthDeps({ db, srs, switcher }));
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
    service.start();
    await settlePoll();
    assert.deepEqual(switcher.autoSwitches, [], "the first poll only sees it");
    await tickPoll(t);
    assert.deepEqual(switcher.autoSwitches, [
      { id: 1, to: "backup", reason: "Main stopped publishing" },
    ]);
    // The fake Switcher leaves the pipeline on Main; only the warnings are under test.
    switcher.warnings.push({
      severity: "warning",
      code: "video-failed",
      message: "Video a.mp4 kept failing",
    });
    await tickPoll(t);
    const snap = await getSnapshot(app);
    assert.deepEqual(
      snap.pipelines["1"].alerts.map((a) => [a.code, a.severity, a.message]),
      [
        [
          "input-auto-switched",
          "warning",
          "Switched to Backup automatically: Main stopped publishing",
        ],
        ["video-failed", "warning", "Video a.mp4 kept failing"],
      ],
    );
    service.shutdown();
  });

  // Main on air and Backup publishing, each probed as what `media` says it carries (its height;
  // null: nothing decodable).
  async function probedRun(t: TestContext) {
    const media: Record<PipelineInput, number | null> = {
      main: 1080,
      backup: 1080,
    };
    const srs = fakeSrs({
      streams: [
        plainStream(),
        plainStream({
          id: "s11b",
          name: "back_key11",
          publish: { active: true, cid: "pub-11b" },
        }),
      ],
      clients: [],
    });
    const execFile: Parameters<typeof mockExecFile>[0] = (
      _cmd,
      args,
      _opts,
      cb,
    ) => {
      const height =
        media[args.at(-1)?.includes("back_key11") ? "backup" : "main"];
      const video = {
        codec_type: "video",
        codec_name: "h264",
        width: 1920,
        height,
        r_frame_rate: "50/1",
      };
      const streams = height === null ? [] : [video];
      queueMicrotask(() => cb(null, JSON.stringify({ streams }), ""));
      return { kill() {} };
    };
    const h = await run(t, srs, [{ ...pipeline }], NO_MEDIA, execFile);
    // The second probe of a poll starts 200 ms after the first.
    await sleep(500);
    await tickPoll(t);
    const listed = h.db.listPipelines()[0];
    return {
      ...h,
      media,
      async reprobe() {
        const answer = await dispatch(
          h.app,
          "POST",
          "/api/pipelines/1/reprobe",
        );
        assert.equal(answer.status, 200);
        await sleep(50);
        await tickPoll(t);
      },
      // The operator's switch, seen by the next poll.
      async switchTo(input: PipelineInput) {
        listed.onAir = input;
        h.switcher.carried.input = input;
        await tickPoll(t);
        await sleep(500);
        await tickPoll(t);
      },
      health: async () => (await getSnapshot(h.app)).pipelines["1"],
    };
  }

  test("an input found dead on air stays dead after a switch away from it", async (t) => {
    const h = await probedRun(t);
    h.media.main = null;
    await h.reprobe();
    assert.equal((await h.health()).input.mediaOk, false);

    await h.switchTo("backup");
    const health = await h.health();
    assert.equal(health.input.mediaOk, true, "backup is on air");
    assert.equal(health.inputs?.main.input.mediaOk, false);
    assert.deepEqual(
      health.alerts.map((a) => a.code),
      ["standby-input-failing"],
    );
    assert.ok(
      h.db.logs.some(
        (l) =>
          l.event === "probe_failed" && l.message.startsWith("Main input: "),
      ),
      "the log names the input",
    );
    h.service.shutdown();
  });

  test("a format change found by a repeated probe is a mismatch of the two inputs", async (t) => {
    const h = await probedRun(t);
    assert.equal((await h.health()).inputMismatch, null);
    h.media.main = 720;
    await h.reprobe();
    assert.match(
      (await h.health()).inputMismatch ?? "",
      /1920x720.* vs .*1920x1080/,
    );
    h.service.shutdown();
  });

  test("with auto-switch off, the same state switches nothing", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "log", () => {});
    const createHealthService = await loadHealthService(t);
    const db = makeFakeDb([pipeline]);
    const switcher = fakeSwitcher();
    const service = createHealthService(
      healthDeps({
        db,
        srs: fakeSrs({
          streams: [plainStream({ name: "back_key11" })],
          clients: [],
        }),
        switcher,
      }),
    );
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
    service.start();
    await settlePoll();
    await tickPoll(t);
    await tickPoll(t);
    assert.deepEqual(switcher.autoSwitches, []);
    service.shutdown();
  });

  test("the pipeline's relay status, leg health and relay errors follow the on-air input's stream", async (t) => {
    const statusByStream = new Map<string, SrtRelayStreamStatus>();
    const asked: string[] = [];
    const relay = makeFakeSrtRelay((id) => {
      asked.push(id);
      return (
        statusByStream.get(id) ?? makeBondingStatus({ inputActive: false })
      );
    });
    const idOf = (name: string) => name;
    statusByStream.set(
      idOf("key11"),
      makeBondingStatus({
        lastError: "main leg refused",
        lastErrorAt: Date.now(),
        input: {
          legs: [
            makeLeg({ ip: "203.0.113.10" }),
            makeLeg({ ip: "203.0.113.11", state: "pending" }),
          ],
        },
      }),
    );
    statusByStream.set(
      idOf("back_key11"),
      makeBondingStatus({
        input: { legs: [makeLeg({ ip: "203.0.113.20" })] },
      }),
    );
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "log", () => {});
    const createHealthService = await loadHealthService(t);
    const db = makeFakeDb([
      { ...pipeline, mainType: "srt", backupType: "srt" },
    ]);
    const onAirPipeline = db.listPipelines()[0];
    const service = createHealthService(
      healthDeps({
        db,
        srtRelayService: relay,
        diagnostics: makeDiagnosticsSpy(),
        srs: fakeSrs(),
        switcher: fakeSwitcher(),
      }),
    );
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.enable({ apis: ["setInterval"] });
    service.start();
    await settlePoll();

    const first = (await getSnapshot(app)).pipelines["1"];
    let bonding = first.srtBonding;
    assert.equal(bonding.input.expectedLegs, 2, "the main stream's status");
    assert.deepEqual(
      bonding.input.legs.map((leg) => leg.health),
      ["ok", "warn"],
    );
    assert.deepEqual(
      first.inputs?.main.srtBonding,
      bonding,
      "the on-air tab has the same link, leg health included",
    );
    assert.ok(
      db.logs.some(
        (l) => l.event === "relay_error" && /main leg refused/.test(l.message),
      ),
      "the on-air stream's relay error is logged",
    );
    assert.ok(
      !asked.includes(idOf("swch_key11")),
      "the relay does not carry the Switcher stream",
    );

    onAirPipeline.onAir = "backup";
    await tickPoll(t);
    bonding = (await getSnapshot(app)).pipelines["1"].srtBonding;
    assert.equal(bonding.input.expectedLegs, 1, "the backup stream's status");
    service.shutdown();
  });

  test("a leg the standby input lost is a warning of the pipeline, and is still lost after a switch to it", async (t) => {
    const legs = new Map([
      ["key11", ["203.0.113.10", "203.0.113.11"]],
      ["back_key11", ["203.0.113.20", "203.0.113.21"]],
    ]);
    const relay = makeFakeSrtRelay((name) =>
      makeBondingStatus({
        inputActive: legs.has(name),
        input: { legs: (legs.get(name) ?? []).map((ip) => makeLeg({ ip })) },
      }),
    );
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "log", () => {});
    const createHealthService = await loadHealthService(t);
    const db = makeFakeDb([
      { ...pipeline, mainType: "srt", backupType: "srt" },
    ]);
    const service = createHealthService(
      healthDeps({
        db,
        srtRelayService: relay,
        diagnostics: makeDiagnosticsSpy(),
        srs: fakeSrs(),
        switcher: fakeSwitcher(),
      }),
    );
    const app = express();
    service.registerRoutes(app);
    const seen = async () => {
      const { alerts, srtBonding } = (await getSnapshot(app)).pipelines["1"];
      return {
        expectedLegs: srtBonding.input.expectedLegs,
        alerts: alerts
          .filter((a) => /bonded legs/.test(a.message))
          .map((a) => [a.code, a.severity]),
      };
    };
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
    service.start();
    await settlePoll();
    // The size of a group is trusted once it has held for 15 s.
    for (let i = 0; i < 3; i++) await tickPoll(t);
    assert.deepEqual(await seen(), { expectedLegs: 2, alerts: [] });

    legs.set("back_key11", ["203.0.113.20"]);
    await tickPoll(t);
    assert.deepEqual(await seen(), {
      expectedLegs: 2,
      alerts: [["standby-input-failing", "warning"]],
    });

    db.listPipelines()[0].onAir = "backup";
    await tickPoll(t);
    assert.deepEqual(await seen(), {
      expectedLegs: 2,
      alerts: [["bonded-leg-down", "warning"]],
    });
    service.shutdown();
  });

  test("the snapshot carries the Switcher's status and the inputs' mismatch, only with backup on", async (t) => {
    const srs = fakeSrs({ streams: [plainStream()], clients: [] });
    const { service, app, switcher } = await run(t, srs, [
      pipeline,
      { id: 2, name: "Plain", streamKey: "key12" },
    ]);
    const snap = await getSnapshot(app);
    assert.deepEqual(snap.pipelines["1"].switcher, {
      ...switcher.report,
      verdict: { status: "good", issues: [] },
    });
    assert.equal(snap.pipelines["1"].inputMismatch, null);
    assert.equal(snap.pipelines["2"].inputMismatch, null);
    service.shutdown();
  });

  test("each input of a backup pipeline has its own input block, and a hint when only the other one is live", async (t) => {
    const backupStream = plainStream({
      id: "s11b",
      name: "back_key11",
      publish: { active: true, cid: "pub-11b" },
      tcUrl: "rtmp://x/live",
    });
    const srs = fakeSrs({
      streams: [backupStream],
      clients: [
        publisherClient({
          id: "pub-11b",
          stream: "s11b",
          ip: "203.0.113.9",
        }),
      ],
    });
    const { service, app } = await run(t, srs, [
      pipeline,
      { id: 2, name: "Plain", streamKey: "key12" },
    ]);
    const snap = await getSnapshot(app);
    const inputs = snap.pipelines["1"].inputs;
    assert.ok(inputs);
    assert.equal(inputs.main.input.connected, false);
    assert.equal(inputs.backup.input.connected, true);
    assert.equal(inputs.backup.input.publisherIp, "203.0.113.9");
    assert.equal(inputs.backup.input.isSrt, false);
    assert.equal(
      snap.pipelines["1"].switchHint,
      "Backup is live: switch in the Backup tab",
    );
    assert.equal(snap.pipelines["2"].inputs, null);
    assert.equal(snap.pipelines["2"].switchHint, null);
    service.shutdown();
  });
});

// Each input is judged by the server that carries it: SRS for RTMP, Goryu for SRT. The input
// state and what the outputs' source gate asks (PipelineSource) are the real ones.
describe("SRS and Goryu are read each for itself", () => {
  beforeEach(() => {
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  const RTMP = 1;
  const SRT = 2;
  const rtmpStream = (name: string, cid = `cid-${name}`) => ({
    id: `id-${name}`,
    name,
    vhost: "__defaultVhost__",
    app: "live",
    tcUrl: "rtmp://x/live",
    live_ms: 0,
    publish: { active: true, cid },
    kbps: { recv_30s: 5000, send_30s: 0 },
    clients: 1,
    video_frames: 0,
    recv_bytes: 0,
    send_bytes: 0,
  });

  // The two servers as the test sets them: what each has, and whether its status answers.
  // `hang` is an API that accepts the request and never answers.
  type Server = { state: "up" | "down" | "hang"; streams: Set<string> };

  async function start(
    t: TestContext,
    {
      pipelines = [
        { id: RTMP, name: "R", streamKey: "rkey" },
        { id: SRT, name: "S", streamKey: "skey", mainType: "srt" },
      ],
      srs = { state: "up", streams: new Set(["rkey"]) },
      goryu = { state: "up", streams: new Set(["skey"]) },
    }: {
      pipelines?: Array<Partial<Pipeline>>;
      srs?: Server;
      goryu?: Server;
    } = {},
  ) {
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "log", () => {});
    const createHealthService = await loadHealthService(t);
    // Every probe passes, with the same media.
    mockExecFile((_cmd, _args, _opts, cb) => {
      const video = {
        codec_type: "video",
        codec_name: "h264",
        width: 1920,
        height: 1080,
        r_frame_rate: "50/1",
      };
      queueMicrotask(() => cb(null, JSON.stringify({ streams: [video] }), ""));
    });
    // The publisher of each SRT stream: a test changes it for an encoder that reconnected.
    const srtPublishers = new Map<string, string>();
    const never = new Promise<never>(() => {});
    let goryuRead: "running" | "failed" | "stopped" = "stopped";
    let goryuStreams = new Set<string>();
    const relay = {
      async refresh() {
        if (goryu.state === "hang") return never;
        if (goryu.state === "down") {
          goryuRead = goryuRead === "stopped" ? "stopped" : "failed";
          goryuStreams = new Set();
          return;
        }
        goryuRead = "running";
        goryuStreams = new Set(goryu.streams);
      },
      getStats: () => ({ status: goryuRead, lastError: null }),
      getStreamStatus: (name: string) =>
        makeBondingStatus({
          inputActive: goryuStreams.has(name),
          input: { bonded: false, peer: { ip: "203.0.113.7", port: 9000 } },
        }),
      getPublisher: (name: string) =>
        goryuStreams.has(name)
          ? { id: srtPublishers.get(name) ?? `srt-${name}`, recvKbps: 6000 }
          : null,
      getReaders: () => [],
    } as unknown as SrtRelayService;
    const answer = async () => {
      if (srs.state === "hang") return never;
      if (srs.state === "down") throw new Error("ECONNREFUSED");
      return [...srs.streams].map((name) => rtmpStream(name));
    };
    const db = makeFakeDb(pipelines);
    const outputService = makeFakeOutputService();
    const inputState = createInputState();
    const source = createPipelineSource(inputState, () => null);
    const diagnostics = makeDiagnosticsSpy();
    const autoSwitches: string[] = [];
    const service = createHealthService(
      healthDeps({
        db,
        outputService,
        srtRelayService: relay,
        inputState,
        diagnostics,
        srs: { streams: answer, clients: async () => [] },
        switcher: {
          ...NO_SWITCHER,
          requestAutoSwitch: (id, to) => {
            autoSwitches.push(to);
            const row = db.getPipeline(id);
            assert.ok(row);
            const from = row.onAir;
            row.onAir = to;
            return {
              ok: true,
              switched: true,
              from,
              to,
              outputsRestart: false,
            };
          },
        },
      }),
    );
    t.after(() => service.shutdown());
    const app = express();
    service.registerRoutes(app);
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
    service.start();
    await settlePoll();
    return {
      db,
      service,
      srs,
      goryu,
      srtPublishers,
      inputState,
      source,
      diagnostics,
      autoSwitches,
      // What was logged and which outputs were started or restarted, since the last call.
      took: () => {
        const seen = {
          lines: db.logs.splice(0).map((l) => `${l.pipelineId} ${l.event}`),
          started: outputService.restarts.splice(0).map((r) => r.pipelineId),
          restarted: outputService.formatRestarts
            .splice(0)
            .map((r) => r.pipelineId),
        };
        return {
          ...seen,
          lines: seen.lines.filter((l) => /(on|off)line|format/.test(l)),
        };
      },
      input: async (id: number) =>
        (await getSnapshot(app)).pipelines[String(id)].input,
      snapshot: () => getSnapshot(app),
    };
  }
  const NOTHING = { lines: [], started: [], restarted: [] };
  const ready = (h: Awaited<ReturnType<typeof start>>) => ({
    rtmp: h.source.isReady(RTMP),
    srt: h.source.isReady(SRT),
    srtSharedEncode: h.source.isReadyForSharedEncode(SRT),
  });

  test("both up: each input is live from its own server, with that server's details", async (t) => {
    const h = await start(t);
    await tickPoll(t);
    assert.deepEqual(
      h.db.logs.filter((l) => l.event === "publisher").map((l) => l.message),
      ["Publisher: srt from 203.0.113.7:9000"],
      "once per publisher; SRS's clients list names none here",
    );
    assert.deepEqual(h.took(), {
      lines: ["1 online", "2 online"],
      started: [RTMP, SRT],
      restarted: [],
    });
    assert.deepEqual(ready(h), {
      rtmp: true,
      srt: true,
      srtSharedEncode: true,
    });
    const srt = await h.input(SRT);
    assert.deepEqual(
      [srt.connected, srt.isSrt, srt.recvBitrateKbps],
      [true, true, 6000],
    );
    const rtmp = await h.input(RTMP);
    assert.deepEqual(
      [rtmp.connected, rtmp.isSrt, rtmp.recvBitrateKbps],
      [true, false, 5000],
    );
  });

  test("Goryu down: RTMP is unaffected; the SRT input keeps its state and nothing starts or restarts", async (t) => {
    const h = await start(t);
    h.took();
    h.goryu.state = "down";
    await tickPoll(t);
    await tickPoll(t);
    assert.deepEqual(h.took(), NOTHING);
    assert.equal(h.inputState.isLive(SRT), true);
    assert.deepEqual(ready(h), {
      rtmp: true,
      srt: false,
      srtSharedEncode: false,
    });
    assert.equal((await h.input(RTMP)).connected, true);
    assert.equal((await h.input(SRT)).connected, false, "no stale green input");

    // An RTMP input still comes and goes.
    h.srs.streams.clear();
    await tickPoll(t);
    assert.deepEqual(h.took().lines, ["1 offline"]);
    h.srs.streams.add("rkey");
    await tickPoll(t);
    assert.deepEqual(h.took(), {
      lines: ["1 online"],
      started: [RTMP],
      restarted: [],
    });

    // Only its status was unreadable: the SRT input was live all along.
    h.goryu.state = "up";
    await tickPoll(t);
    assert.deepEqual(h.took(), NOTHING);
    assert.equal(ready(h).srt, true);
  });

  test("SRS down: the SRT input stays live and ready, only its shared encodes wait", async (t) => {
    const h = await start(t);
    h.took();
    h.srs.state = "down";
    await tickPoll(t);
    assert.deepEqual(h.took(), NOTHING);
    assert.deepEqual(ready(h), {
      rtmp: false,
      srt: true,
      srtSharedEncode: false,
    });
    assert.equal((await h.input(SRT)).connected, true);
    assert.equal(h.inputState.isLive(RTMP), true);

    // An SRT input that goes live meanwhile starts its outputs.
    h.goryu.streams.clear();
    await tickPoll(t);
    assert.deepEqual(h.took().lines, ["2 offline"]);
    h.goryu.streams.add("skey");
    await tickPoll(t);
    assert.deepEqual(h.took().started, [SRT]);

    h.srs.state = "up";
    await tickPoll(t);
    assert.deepEqual(h.took(), NOTHING);
    assert.equal(ready(h).srtSharedEncode, true);
  });

  test("both down: everything keeps its last state, and each server's inputs return with it", async (t) => {
    const h = await start(t);
    h.took();
    h.srs.state = "down";
    h.goryu.state = "down";
    await tickPoll(t);
    assert.deepEqual(h.took(), NOTHING);
    assert.deepEqual(ready(h), {
      rtmp: false,
      srt: false,
      srtSharedEncode: false,
    });
    h.goryu.state = "up";
    await tickPoll(t);
    assert.deepEqual(ready(h), {
      rtmp: false,
      srt: true,
      srtSharedEncode: false,
    });
    h.srs.state = "up";
    await tickPoll(t);
    assert.deepEqual(h.took(), NOTHING);
    assert.equal(ready(h).rtmp, true);
  });

  for (const [name, id, other] of [
    ["goryu", SRT, RTMP],
    ["srs", RTMP, SRT],
  ] as const) {
    test(`a restart of ${name}: empty while the encoders reconnect, then one start per input`, async (t) => {
      const h = await start(t);
      h.took();
      const streams = [...h[name].streams];
      h[name].state = "down";
      await tickPoll(t);
      h[name].state = "up";
      h[name].streams.clear();
      await tickPoll(t);
      assert.deepEqual(h.took(), {
        lines: [`${id} offline`],
        started: [],
        restarted: [],
      });
      await tickPoll(t);
      assert.deepEqual(h.took(), NOTHING);
      for (const s of streams) h[name].streams.add(s);
      await tickPoll(t);
      assert.deepEqual(h.took(), {
        lines: [`${id} online`],
        started: [id],
        restarted: [],
      });
      assert.equal(h.source.isReady(other), true);
      await tickPoll(t);
      assert.deepEqual(h.took(), NOTHING);
    });
  }

  test("a Goryu restart between two polls is a new publisher: probed again, no output touched", async (t) => {
    const h = await start(t);
    await settlePoll();
    h.took();
    h.srtPublishers.set("skey", "srt-new");
    await tickPoll(t);
    const change = h.diagnostics.events.find(
      (e) => e.event === "input-publisher-transition",
    );
    assert.deepEqual(
      [change?.pipelineId, change?.toCid, change?.protocol],
      [SRT, "srt-new", "srt"],
    );
    assert.deepEqual(h.took(), NOTHING);
  });

  test("the app starts while one server is not readable yet: its inputs go live once it is", async (t) => {
    for (const late of ["goryu", "srs"] as const) {
      await t.test(late, async (t) => {
        const up = { state: "up", streams: new Set<string>() } as Server;
        const h = await start(t, {
          srs: { ...up, streams: new Set(["rkey"]) },
          goryu: { ...up, streams: new Set(["skey"]) },
          [late]: {
            state: "down",
            streams: new Set([late === "goryu" ? "skey" : "rkey"]),
          },
        });
        const [first, second] = late === "goryu" ? [RTMP, SRT] : [SRT, RTMP];
        assert.deepEqual(h.took(), {
          lines: [`${first} online`],
          started: [first],
          restarted: [],
        });
        assert.equal(h.source.isReady(second), false);
        h[late].state = "up";
        await tickPoll(t);
        assert.deepEqual(h.took(), {
          lines: [`${second} online`],
          started: [second],
          restarted: [],
        });
      });
    }
  });

  test("a server that does not answer neither delays nor blanks the other one", async (t) => {
    for (const hung of ["goryu", "srs"] as const) {
      await t.test(hung, async (t) => {
        const h = await start(t);
        h.took();
        const [ours, name] =
          hung === "goryu" ? [RTMP, "srs" as const] : [SRT, "goryu" as const];
        h[hung].state = "hang";
        h[name].streams.clear();
        t.mock.timers.tick(5000);
        await sleep(1600);
        assert.deepEqual(h.took().lines, [`${ours} offline`]);
        // The hung read is still open: the next poll does not wait for it to end.
        h[name].streams.add(name === "srs" ? "rkey" : "skey");
        t.mock.timers.tick(5000);
        await sleep(1600);
        assert.deepEqual(h.took().started, [ours]);
      });
    }
  });

  // An encoder on the input's other protocol, on each side of the type.
  for (const [own, other, id, key, type, ignored] of [
    ["goryu", "srs", SRT, "skey", "srt", "rtmp"],
    ["srs", "goryu", RTMP, "rkey", "rtmp", "srt"],
  ] as const) {
    describe(`an ignored ${ignored} publisher on an input set to ${type}`, () => {
      const events = (h: Awaited<ReturnType<typeof start>>) => {
        const seen = h.diagnostics.events
          .filter((e) => e.event.startsWith("ignored-publisher"))
          .map((e) => `${e.pipelineId} ${e.event}`);
        const lines = h.db.logs
          .filter((l) => l.event?.startsWith("ignored_publisher"))
          .map((l) => `${l.pipelineId} ${l.event}`);
        return { seen, lines };
      };
      const issue = async (h: Awaited<ReturnType<typeof start>>) => {
        const { verdicts } = await h.snapshot();
        const found = verdicts.inputs[id].issues.find(
          (i) => i.code === "ignored-publisher",
        );
        return found?.severity ?? null;
      };

      test("connects, leaves and returns: a warning, one record of each, and the input is untouched", async (t) => {
        const h = await start(t);
        h.took();
        h[other].streams.add(key);
        await tickPoll(t);
        assert.equal(await issue(h), "warning");
        await tickPoll(t);
        assert.deepEqual(events(h), {
          seen: [`${id} ignored-publisher-started`],
          lines: [`${id} ignored_publisher`],
        });
        const input = await h.input(id);
        assert.equal(input.connected, true);
        assert.equal(input.isSrt, type === "srt");
        assert.equal(input.ignoredPublisher?.protocol, ignored);

        h[other].streams.delete(key);
        await tickPoll(t);
        assert.equal(await issue(h), null);
        h[other].streams.add(key);
        await tickPoll(t);
        assert.deepEqual(events(h).seen, [
          `${id} ignored-publisher-started`,
          `${id} ignored-publisher-ended`,
          `${id} ignored-publisher-started`,
        ]);
        assert.equal(events(h).lines.length, 3);
        assert.deepEqual(h.took(), NOTHING);
      });

      test("alone, it is an error and the input stays not live, although it connected first", async (t) => {
        const h = await start(t, {
          [own]: { state: "up", streams: new Set() },
          [other]: { state: "up", streams: new Set([key]) },
        });
        assert.equal((await h.input(id)).connected, false);
        assert.equal(await issue(h), "error");
        assert.equal(h.source.isReady(id), false);
        assert.deepEqual(h.took(), NOTHING);

        h[own].streams.add(key);
        await tickPoll(t);
        assert.deepEqual(h.took().started, [id]);
        assert.equal(await issue(h), "warning");
      });

      test("the input's own server restarts meanwhile: the input returns with its own encoder only", async (t) => {
        const h = await start(t);
        h.took();
        h[other].streams.add(key);
        h[own].state = "down";
        for (let i = 0; i < 6; i++) await tickPoll(t);
        assert.equal(h.inputState.isLive(id), true, "the last known state");
        assert.deepEqual(h.took(), NOTHING);

        h[own].state = "up";
        h[own].streams.clear();
        await tickPoll(t);
        assert.deepEqual(h.took().lines, [`${id} offline`]);
        h[own].streams.add(key);
        await tickPoll(t);
        assert.deepEqual(h.took(), {
          lines: [`${id} online`],
          started: [id],
          restarted: [],
        });
      });

      test("its own server cannot be read: the warning of a live input stands, and never becomes the error", async (t) => {
        const h = await start(t);
        h[other].streams.add(key);
        await tickPoll(t);
        h[own].state = "down";
        await tickPoll(t);
        assert.equal((await h.input(id)).connected, false);
        assert.equal(await issue(h), "warning");
        // The Key Vault says what it says of any input it cannot see.
        const sent = reportedInputState(await h.input(id), [], true);
        assert.equal(sent.message, NO_SIGNAL_MESSAGE);
      });

      test("its own server cannot be read and the input was not live: nothing is said until it can", async (t) => {
        const h = await start(t, {
          [own]: { state: "up", streams: new Set() },
          [other]: { state: "up", streams: new Set([key]) },
        });
        assert.equal(await issue(h), "error");
        h[own].state = "down";
        await tickPoll(t);
        assert.equal(await issue(h), null);
        h[own].state = "up";
        await tickPoll(t);
        assert.equal(await issue(h), "error");
      });

      test("the app starts while its own server cannot be read: nothing is said", async (t) => {
        const h = await start(t, {
          [own]: { state: "down", streams: new Set([key]) },
          [other]: { state: "up", streams: new Set([key]) },
        });
        assert.equal(await issue(h), null);
        const sent = reportedInputState(await h.input(id), [], false);
        assert.deepEqual(sent, { status: "stopped", message: "" });
        h[own].state = "up";
        await tickPoll(t);
        assert.equal(await issue(h), "warning");
      });

      test("the other server cannot be read: nothing is shown, and one episode is recorded", async (t) => {
        const h = await start(t);
        h.took();
        h[other].streams.add(key);
        await tickPoll(t);
        h[other].state = "down";
        await tickPoll(t);
        assert.equal(await issue(h), null);
        h[other].state = "up";
        await tickPoll(t);
        assert.equal(await issue(h), "warning");
        assert.deepEqual(events(h).seen, [`${id} ignored-publisher-started`]);
        assert.deepEqual(h.took(), NOTHING);
      });
    });
  }

  test("changing an input's type drops what was read before and reads the other server", async (t) => {
    const h = await start(t);
    h.took();
    h.srs.streams.add("skey");
    await tickPoll(t);
    const row = h.db.getPipeline(SRT);
    assert.ok(row);
    const before = { ...row };
    row.mainType = "rtmp";
    row.backupType = "rtmp";
    h.service.inputsChanged(before, row);
    await tickPoll(t);
    const input = await h.input(SRT);
    assert.equal(input.connected, true);
    assert.equal(input.isSrt, false);
    assert.equal(input.ignoredPublisher?.protocol, "srt");
    assert.deepEqual(h.took().restarted, []);
  });

  test("a standby input that stops makes the pipeline an error, and none before it ever published", async (t) => {
    const h = await start(t, {
      pipelines: [
        {
          id: 1,
          name: "B",
          streamKey: "key",
          backup: true,
          onAir: "main",
          mainType: "srt",
          backupType: "srt",
        },
      ],
      srs: { state: "up", streams: new Set() },
      goryu: { state: "up", streams: new Set(["key"]) },
    });
    const dropped = async () =>
      (await h.snapshot()).verdicts.inputs[1].issues
        .filter((i) => i.code === "standby-input-dropped")
        .map((i) => i.severity);
    // Until the on-air input is probed its verdict says only that.
    for (let i = 0; i < 20 && (await h.input(1)).mediaOk === null; i++) {
      await settlePoll();
      await tickPoll(t);
    }
    assert.deepEqual(await dropped(), []);
    h.goryu.streams.add("back_key");
    await tickPoll(t);
    assert.deepEqual(await dropped(), []);
    h.took();
    h.goryu.streams.delete("back_key");
    await tickPoll(t);
    assert.deepEqual(await dropped(), ["error"]);
    assert.equal((await h.snapshot()).verdicts.inputs[1].status, "error");
    assert.deepEqual(h.took(), NOTHING, "the outputs are left alone");
    // With the on-air input gone too, its own state is what counts.
    h.goryu.streams.delete("key");
    await tickPoll(t);
    assert.deepEqual((await h.snapshot()).pipelines[1].alerts, []);
  });

  test("a backup on standby has its ignored publisher in its own block, as a warning of the pipeline", async (t) => {
    const h = await start(t, {
      pipelines: [
        {
          id: 1,
          name: "B",
          streamKey: "key",
          backup: true,
          onAir: "main",
          mainType: "rtmp",
          backupType: "srt",
        },
      ],
      srs: { state: "up", streams: new Set(["key", "back_key"]) },
      goryu: { state: "up", streams: new Set() },
    });
    const { pipelines, verdicts } = await h.snapshot();
    const { inputs } = pipelines[1];
    assert.ok(inputs);
    assert.ok(
      !verdicts.inputs[1].issues.some((i) => i.code === "ignored-publisher"),
    );
    assert.deepEqual(
      pipelines[1].alerts
        .filter((a) => a.code === "standby-input-failing")
        .map((a) => a.severity),
      ["warning"],
    );
    assert.deepEqual(
      verdicts.backupInputs[1].backup.issues.map((i) => [i.code, i.severity]),
      [["ignored-publisher", "error"]],
    );
    assert.equal(inputs.backup.input.connected, false);
    assert.equal(pipelines[1].switchHint, null);

    const standbyIssues = async () =>
      (await h.snapshot()).verdicts.backupInputs[1].backup.issues.map((i) => [
        i.code,
        i.severity,
      ]);
    h.goryu.state = "down";
    await tickPoll(t);
    assert.deepEqual(await standbyIssues(), [], "its server cannot be read");
    h.goryu.state = "up";
    h.goryu.streams.add("back_key");
    await tickPoll(t);
    h.goryu.state = "down";
    await tickPoll(t);
    assert.deepEqual(
      await standbyIssues(),
      [["ignored-publisher", "warning"]],
      "it was live when last read",
    );
  });

  test("the backup's ignored publisher ends as the backup's when backup is turned off", async (t) => {
    const h = await start(t, {
      pipelines: [
        {
          id: 1,
          name: "B",
          streamKey: "key",
          backup: true,
          onAir: "main",
          mainType: "rtmp",
          backupType: "srt",
        },
      ],
      srs: { state: "up", streams: new Set(["key", "back_key"]) },
      goryu: { state: "up", streams: new Set() },
    });
    const row = h.db.getPipeline(1);
    assert.ok(row);
    row.backup = false;
    await tickPoll(t);
    assert.deepEqual(
      h.db.logs
        .filter((l) => l.event === "ignored_publisher_gone")
        .map((l) => l.message),
      ["No ignored RTMP encoder on the Backup input any more"],
    );
  });

  describe("auto-switch", () => {
    const backup = (over: Partial<Pipeline> = {}): Partial<Pipeline>[] => [
      {
        id: 1,
        name: "B",
        streamKey: "key",
        backup: true,
        autoSwitch: true,
        onAir: "main",
        ...over,
      },
    ];
    // The inputs' probes launch 200 ms apart, and a switch needs a passing one.
    const startProbed = async (...args: Parameters<typeof start>) => {
      const h = await start(...args);
      await sleep(500);
      return h;
    };
    const polls = async (t: TestContext, n: number) => {
      for (let i = 0; i < n; i++) await tickPoll(t);
    };

    test("an SRT main input whose server cannot be read is not down", async (t) => {
      for (const seen of [true, false]) {
        await t.test(seen ? "live before" : "never seen", async (t) => {
          const h = await startProbed(t, {
            pipelines: backup({ mainType: "srt", backupType: "rtmp" }),
            srs: { state: "up", streams: new Set(["back_key"]) },
            goryu: {
              state: seen ? "up" : "down",
              streams: new Set(["key"]),
            },
          });
          h.goryu.state = "down";
          await polls(t, 4);
          assert.deepEqual(h.autoSwitches, []);
        });
      }
    });

    test("an RTMP main input that drops is switched from although Goryu is down", async (t) => {
      const h = await startProbed(t, {
        pipelines: backup(),
        srs: { state: "up", streams: new Set(["key", "back_key"]) },
      });
      h.goryu.state = "down";
      await polls(t, 1);
      h.srs.streams.delete("key");
      await polls(t, 2);
      assert.deepEqual(h.autoSwitches, ["backup"]);
    });

    test("SRT inputs are switched while SRS is down", async (t) => {
      const h = await startProbed(t, {
        pipelines: backup({ mainType: "srt" }),
        goryu: { state: "up", streams: new Set(["key", "back_key"]) },
      });
      h.srs.state = "down";
      await polls(t, 1);
      h.goryu.streams.delete("key");
      await polls(t, 2);
      assert.deepEqual(h.autoSwitches, ["backup"]);
    });

    test("never to an input whose server cannot be read", async (t) => {
      const h = await startProbed(t, {
        pipelines: backup({ backupType: "srt" }),
        srs: { state: "up", streams: new Set(["key"]) },
        goryu: { state: "up", streams: new Set(["back_key"]) },
      });
      h.goryu.state = "down";
      await polls(t, 1);
      h.srs.streams.delete("key");
      await polls(t, 3);
      assert.deepEqual(h.autoSwitches, []);
      assert.equal(
        (await h.snapshot()).pipelines[1].switchHint,
        null,
        "and it is not suggested either",
      );
      const held = () =>
        h.db.logs.filter((l) => l.event === "auto_switch_held").length;
      assert.equal(held(), 0);
      // Readable again: switched to, although it has another protocol.
      h.goryu.state = "up";
      await polls(t, 1);
      assert.deepEqual(h.autoSwitches, ["backup"]);
      assert.equal(held(), 0);
    });

    test("the pipeline follows an operator's switch away from an input whose server is down", async (t) => {
      const h = await startProbed(t, {
        pipelines: backup({
          mainType: "srt",
          backupType: "rtmp",
          autoSwitch: false,
        }),
        srs: { state: "up", streams: new Set(["back_key"]) },
        goryu: { state: "up", streams: new Set(["key"]) },
      });
      h.goryu.state = "down";
      await polls(t, 1);
      const row = h.db.getPipeline(1);
      assert.ok(row);
      row.onAir = "backup";
      await polls(t, 1);
      assert.equal(h.inputState.isReady(1), true);
      assert.equal((await h.input(1)).connected, true);
    });
  });
});
