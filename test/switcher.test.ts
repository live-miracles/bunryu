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
import { MediaError, type VideoProbe } from "../src/services/media.ts";
import type { ProbeResult } from "../src/services/mediaProbe.ts";
import { createPipelineSource } from "../src/services/pipelineSource.ts";
import type { Switcher } from "../src/services/switcher.ts";
import type { InputSettings, PipelineInput, VideoMode } from "../src/types.ts";
import { fakeSrtRelay } from "./helpers/fakeSrtRelay.ts";
import { freshImport } from "./helpers/freshImport.ts";

// The Switcher as a Job (ADR 0010): which Switcher process exists for a pipeline, what a
// switch does to it, and what its failures and restarts leave behind. The real Job runner
// drives a fake ffmpeg whose exit the test controls, and time is the test's.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-switcher-"));
const originalCwd = process.cwd();
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
beforeEach(() => process.chdir(tempDir));
afterEach(() => process.chdir(originalCwd));

const SEC = 1000;
const STALL_MS = 5 * SEC;

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: Array<NodeJS.Signals | undefined> = [];
  exited = false;
  // Gets no data, so reports no progress.
  starved = false;
  // When set, a SIGTERM ends the process by itself, as FFmpeg does.
  exitOnTerm = true;
  readonly pid: number;
  readonly args: string[];
  constructor(pid: number, args: string[]) {
    super();
    this.pid = pid;
    this.args = args;
  }
  kill(signal?: NodeJS.Signals) {
    this.signals.push(signal);
    // A real process ends a moment after the signal, never inside the kill call.
    if (signal === "SIGKILL") setImmediate(() => this.exit(null, "SIGKILL"));
    else if (this.exitOnTerm) setImmediate(() => this.exit(null, "SIGTERM"));
    return true;
  }
  exit(code: number | null = null, signal: NodeJS.Signals | null = null) {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
  get inputUrl(): string {
    return this.args[this.args.indexOf("-i") + 1];
  }
  get publishUrl(): string {
    return this.args.at(-1) ?? "";
  }
  get offset(): number {
    return Number(this.args[this.args.indexOf("-output_ts_offset") + 1]);
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

async function setup(
  t: TestContext,
  {
    backup = true,
    onAir = "main" as PipelineInput,
    exitOnTerm = true,
    // A healthy FFmpeg reports progress every second; the stall test turns that off.
    progress = true,
  } = {},
) {
  fs.writeFileSync(
    path.join(tempDir, "bunryu.json"),
    JSON.stringify({
      port: 8080,
      database_path: "./db.sqlite",
      srs_config_path: "./srs.conf",
      ffmpeg_path: "/nonexistent/bunryu-test-ffmpeg",
      ffprobe_path: "ffprobe",
      output_watchdog: {
        warmup_ms: 1000,
        stall_ms: STALL_MS,
        interval_ms: 1000,
        socket_warmup_ms: 600_000,
        socket_grace_ms: 600_000,
      },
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
  let spawnThrows: Error | null = null;
  t.mock.method(childProcess, "spawn", (_cmd: string, args: string[]) => {
    if (spawnThrows) throw spawnThrows;
    const proc = new FakeProc(900_000 + procs.length, args);
    proc.exitOnTerm = exitOnTerm;
    procs.push(proc);
    if (progress) {
      let bytes = 0;
      const timer = setInterval(() => {
        if (proc.exited) return clearInterval(timer);
        if (proc.starved) return;
        bytes += 1000;
        proc.stdout.write(`total_size=${bytes}\nout_time_ms=${bytes * 1000}\n`);
      }, SEC);
    }
    return proc;
  });
  t.mock.method(
    childProcess,
    "execFile",
    (_c: string, _a: string[], _o: unknown, cb: (err: Error) => void) =>
      queueMicrotask(() => cb(new Error("no ss in tests"))),
  );
  t.mock.method(Math, "random", () => 1);
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
  t.mock.method(console, "log", () => {});

  const db = createDb(":memory:");
  const pipeline = db.createPipeline();
  // The input settings as stored, RTMP for both inputs unless a test says.
  const setInputs = (over: Partial<InputSettings>) =>
    db.setPipelineInputs(pipeline.id, {
      backup: true,
      autoSwitch: false,
      mainType: "rtmp",
      backupType: "rtmp",
      ...over,
    });
  setInputs({ backup });
  if (onAir === "backup") db.setPipelineOnAir(pipeline.id, "backup");
  const key = pipeline.streamKey;
  const logs: { event: string; message: string }[] = [];
  const events: ({ event: string } & Record<string, unknown>)[] = [];
  const diagnostics = {
    event: (event: string, fields: Record<string, unknown> = {}) =>
      events.push({ event, ...fields }),
    close: async () => {},
  } as never;
  let mismatch: string | null = null;
  // The media folder: the videos in it by name, with their probes.
  const videos = new Map<string, VideoProbe>();
  // Errors a probe of a name throws, and what runs as each probe starts.
  const probeErrors = new Map<string, Error>();
  let onProbe: ((name: string) => void) | null = null;
  // What the health poll's probe of each live input found.
  const liveProbes: Record<PipelineInput, ProbeResult | null> = {
    main: null,
    backup: null,
  };
  const live = new Set<PipelineInput>(["main", "backup"]);
  // Inputs whose current publisher was not probed yet.
  const unprobed = new Set<PipelineInput>();
  // Inputs whose server cannot be read: `live` is then their last known state.
  const unreadable = new Set<PipelineInput>();
  const { createJobRunner } = await freshImport<
    typeof import("../src/services/jobs.ts")
  >("../src/services/jobs.ts", import.meta.url);
  const { createSwitcher } = await freshImport<
    typeof import("../src/services/switcher.ts")
  >("../src/services/switcher.ts", import.meta.url);
  const { createOutputService } = await freshImport<
    typeof import("../src/services/outputs.ts")
  >("../src/services/outputs.ts", import.meta.url);
  // What the outputs read, for the tests that run some. The health poll's part is the test's:
  // until it sets the input live nothing but the Switcher runs.
  const inputState = createInputState();
  inputState.setReadable("rtmp", true);
  const pipelineSource = createPipelineSource(inputState, (id) =>
    switcher.stream(id),
  );
  const jobs: JobRunner = createJobRunner({
    db,
    pipelineSource,
    diagnostics,
    fetchStreams: () => Promise.reject(new Error("no SRS")),
    fetchClients: () => Promise.reject(new Error("no SRS")),
    srtRelay: fakeSrtRelay(),
  });
  const switcher: Switcher = createSwitcher({
    db: {
      ...db,
      appendPipelineLog: (_id, event, message) => logs.push({ event, message }),
    },
    inputs: {
      isLive: (_id, input) => live.has(input),
      isReady: (_id, input) => live.has(input) && !unreadable.has(input),
      isProbed: (_id, input) => !unprobed.has(input),
      mismatch: () => mismatch,
      probeOf: (_id, input) => liveProbes[input],
    },
    media: {
      pathOf: (name) => {
        if (!videos.has(name))
          throw new MediaError("not-found", "There is no such file");
        return `/media/${name}`;
      },
      probe: async (name) => {
        onProbe?.(name);
        const error = probeErrors.get(name);
        if (error) throw error;
        return videos.get(name) ?? null;
      },
      peek: (name) => ({
        exists: videos.has(name),
        probe: videos.get(name) ?? null,
      }),
    },
    urls: {
      pull: (name, protocol) => `${protocol}://pull/${name}`,
      publish: (name, protocol) => `${protocol}://publish/${name}`,
    },
    jobs,
    diagnostics,
  });
  const outputs = createOutputService(
    db,
    pipelineSource,
    jobs,
    { list: () => [], restart: () => false },
    diagnostics,
  );
  // Whatever the kill sets going ends while this test's timers are still the global ones: a
  // clearTimeout of a later test's runner would hit the next test's timers by id.
  t.after(async () => {
    jobs.shutdown();
    await flush();
  });
  // The runner's first pass only learns what is wanted; a Switcher is started once its
  // input appears after that, as in production, where SRS publishes come later.
  const published = [...live];
  live.clear();
  jobs.reconcile();
  for (const input of published) live.add(input);

  // Time passes in steps, and what a step starts (an exit, a timer set by one) happens
  // before the next.
  const advance = async (ms: number) => {
    await flush();
    for (let left = ms; left > 0; ) {
      const step = Math.min(left, 250);
      t.mock.timers.tick(step);
      left -= step;
      await flush();
    }
    t.mock.timers.tick(1);
    await flush();
  };
  const h = {
    db,
    setInputs,
    jobs,
    switcher,
    pipeline,
    key,
    logs,
    events,
    procs,
    live,
    unreadable,
    unprobed,
    warnings,
    advance,
    outputs,
    inputState,
    videos,
    probeErrors,
    onProbe: (hook: ((name: string) => void) | null) => {
      onProbe = hook;
    },
    liveProbes,
    // Chooses the video input as the update route saves it.
    setVideo: (
      video: string | null,
      videoMode: VideoMode = "loop",
      videoStartSec = 0,
    ) => db.setPipelineVideo(pipeline.id, { video, videoMode, videoStartSec }),
    setMismatch: (value: string | null) => {
      mismatch = value;
    },
    failSpawn: (error: Error | null) => {
      spawnThrows = error;
    },
    // The health poll looks at SRS (`live` is what it sees), then the runner's tick runs.
    async poll() {
      await advance(SEC);
    },
    // Lets the runner react to the database and the health poll.
    async settle() {
      jobs.reconcile();
      await advance(10);
    },
    // The Switcher has started and is writing data.
    async running() {
      jobs.reconcile();
      await advance(2 * SEC);
    },
    // Processes that have not ended.
    alive: () => procs.filter((p) => !p.exited),
    status: () => switcher.status(h.stored()),
    // The pipeline as stored now.
    stored: () => db.getPipeline(pipeline.id) ?? pipeline,
    onAir: () => db.getPipeline(pipeline.id)?.onAir,
    history: () => db.getJobHistory(`switcher:${pipeline.id}`),
  };
  return h;
}

describe("Switcher: what runs", () => {
  test("starts one Switcher on the on-air input, reading its name and publishing the Switcher stream", async (t) => {
    const h = await setup(t);
    await h.settle();
    assert.equal(h.procs.length, 1);
    assert.equal(h.procs[0].inputUrl, `rtmp://pull/${h.key}`);
    assert.equal(h.procs[0].publishUrl, `rtmp://publish/swch_${h.key}`);
    assert.equal(h.procs[0].offset, 0);
    await h.settle();
    await h.advance(3 * SEC);
    assert.equal(h.procs.length, 1, "later passes start nothing more");
    assert.equal(h.status()?.state, "running");
  });

  test("its stream is ready once the process on the on-air input has published data, and tells its protocol", async (t) => {
    const h = await setup(t, { onAir: "backup" });
    h.setInputs({ backupType: "srt" });
    assert.equal(h.switcher.stream(1)?.ready, false, "nothing started yet");
    await h.settle();
    const started = h.switcher.stream(1);
    assert.equal(started?.protocol, "srt");
    assert.equal(started?.ready, false, "no data yet");
    await h.running();
    assert.deepEqual(h.switcher.stream(1), {
      input: "backup",
      protocol: "srt",
      startedAtMs: 1_000_010,
      ready: true,
    });

    await h.switcher.requestSwitch(1, "main", false);
    assert.equal(
      h.switcher.stream(1)?.ready,
      false,
      "the old process is ending",
    );
    await h.running();
    assert.equal(h.switcher.stream(1)?.ready, true);
    assert.equal(h.switcher.stream(1)?.protocol, "rtmp");

    h.alive()[0].exit(1);
    await flush();
    assert.equal(h.switcher.stream(1)?.ready, false, "it crashed");

    h.setInputs({ backup: false });
    assert.equal(h.switcher.stream(1), null);
  });

  test("starts on the backup input when that is on air, over its protocol", async (t) => {
    const h = await setup(t, { onAir: "backup" });
    h.setInputs({ backupType: "srt" });
    await h.settle();
    assert.equal(h.procs[0].inputUrl, `srt://pull/back_${h.key}`);
    assert.equal(h.procs[0].publishUrl, `srt://publish/swch_${h.key}`);
  });

  test("runs nothing while backup is off or the on-air input is not publishing", async (t) => {
    const down = await setup(t);
    down.live.delete("main");
    await down.settle();
    assert.equal(down.procs.length, 0);
    assert.equal(down.status()?.state, "idle");
    down.live.add("main");
    await down.settle();
    assert.equal(down.procs.length, 1, "starts when the input appears");
  });

  test("waits while the server of its input cannot be read, and runs on through that once started", async (t) => {
    const h = await setup(t);
    h.unreadable.add("main");
    await h.settle();
    assert.equal(h.procs.length, 0);
    h.unreadable.clear();
    await h.advance(5 * SEC);
    assert.equal(h.procs.length, 1);
    h.unreadable.add("main");
    await h.settle();
    h.unreadable.clear();
    await h.settle();
    assert.equal(h.procs.length, 1);
    assert.deepEqual(h.procs[0].signals, []);
  });

  test("runs nothing, and has no status, while backup is off", async (t) => {
    const off = await setup(t, { backup: false });
    await off.settle();
    assert.equal(off.procs.length, 0);
    assert.equal(off.status(), null);
  });

  test("the input going away, or backup turned off, stops it without a failure", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.live.delete("main");
    await h.settle();
    assert.deepEqual(h.procs[0].signals, ["SIGTERM"]);
    assert.equal(h.status()?.failures, 0);
    assert.equal(h.status()?.state, "idle");
    assert.equal(h.status()?.lastError, null);
    assert.equal(h.history().at(-1)?.kind, "stopped");
    assert.equal(
      h.logs.some((l) => l.event === "switcher_failed"),
      false,
    );

    h.live.add("main");
    await h.settle();
    assert.equal(h.alive().length, 1);
    h.setInputs({ backup: false });
    await h.settle();
    assert.equal(h.alive().length, 0);
    assert.equal(h.status(), null);
  });

  test("is watched like any Job: a stalled Switcher is restarted by the stall watchdog", async (t) => {
    const h = await setup(t, { progress: false });
    await h.settle();
    // Data flows for a while, then the process stays up but writes nothing.
    h.procs[0].stdout.write("total_size=1000\nout_time_ms=1000000\n");
    await h.advance(SEC);
    assert.equal(h.jobs.isReady("switcher:1"), true);
    await h.advance(2 * SEC);
    assert.equal(h.jobs.isReady("switcher:1"), false, "quiet, not yet stalled");
    await h.advance(STALL_MS - SEC);

    assert.equal(h.procs[0].signals[0], "SIGTERM", "the watchdog killed it");
    assert.equal(h.history().at(-1)?.kind, "crash");
    assert.match(h.history().at(-1)?.message ?? "", /stalled/i);
    await h.advance(2 * SEC);
    assert.equal(h.procs.length, 2, "and it came back");
    assert.equal(h.alive().length, 1);
  });

  test("reports the Job's stats and warning in its status", async (t) => {
    const h = await setup(t);
    await h.settle();
    const status = h.status();
    assert.equal(status?.pid, h.procs[0].pid);
    assert.equal(status?.hasHistory, false);
    assert.equal(status?.warningReason, null);
  });
});

describe("Switcher: switching", () => {
  test("the old process is gone before the new one starts", async (t) => {
    const h = await setup(t, { exitOnTerm: false });
    await h.settle();
    const result = await h.switcher.requestSwitch(1, "backup", false);
    assert.equal(result.ok, true);
    assert.equal(h.onAir(), "backup");

    await h.settle();
    assert.deepEqual(h.procs[0].signals, ["SIGTERM"]);
    assert.equal(h.procs.length, 1, "nothing starts while the old one runs");
    assert.equal(h.status()?.state, "switching");

    await h.advance(2 * SEC);
    h.procs[0].exit(0);
    await h.settle();
    assert.equal(h.procs.length, 2);
    assert.equal(h.procs[1].inputUrl, `rtmp://pull/back_${h.key}`);
    assert.equal(h.procs[1].offset > 0, true, "continues the epoch");
    assert.equal(h.alive().length, 1);
    assert.equal(h.status()?.state, "running");
  });

  test("an old process that ignores SIGTERM is killed after five seconds, and the new one waits for that", async (t) => {
    const h = await setup(t, { exitOnTerm: false });
    await h.settle();
    await h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    assert.equal(h.procs.length, 1);
    await h.advance(5 * SEC);
    assert.deepEqual(h.procs[0].signals, ["SIGTERM", "SIGKILL"]);
    await h.settle();
    assert.equal(h.procs.length, 2);
    assert.equal(h.alive().length, 1);
  });

  test("a switch asked for while another is in progress: the last one wins and two never run at once", async (t) => {
    const h = await setup(t, { exitOnTerm: false });
    await h.settle();
    await h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    // Back to main before the first swap has finished.
    await h.switcher.requestSwitch(1, "main", false);
    await h.settle();
    assert.equal(h.procs.length, 1);
    h.procs[0].exit(0);
    await h.settle();
    assert.equal(h.procs.length, 2);
    assert.equal(h.procs[1].inputUrl, `rtmp://pull/${h.key}`);
    assert.equal(h.alive().length, 1);
    assert.equal(h.onAir(), "main");

    // And on again, while the new one is starting.
    await h.switcher.requestSwitch(1, "backup", false);
    await h.switcher.requestSwitch(1, "main", false);
    await h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    h.procs[1].exit(0);
    await h.settle();
    assert.equal(h.alive().length, 1);
    assert.equal(h.procs.at(-1)?.inputUrl, `rtmp://pull/back_${h.key}`);
  });

  test("the process dying on its own as the switch is asked for does not make it wait for a back-off", async (t) => {
    const h = await setup(t, { exitOnTerm: false });
    await h.settle();
    h.procs[0].exit(1);
    await h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    assert.equal(h.procs.length, 2);
    assert.equal(h.procs[1].inputUrl, `rtmp://pull/back_${h.key}`);
    assert.equal(h.alive().length, 1);
  });

  test("a switch away from an input whose server is down starts at once, and only one process", async (t) => {
    const h = await setup(t);
    await h.running();
    // The server of the main input goes down and takes the Switcher's process along; its
    // retry then waits for the source.
    h.unreadable.add("main");
    h.procs[0].exit(1);
    await h.advance(2 * SEC);
    assert.equal(h.alive().length, 0);
    assert.equal(h.jobs.state("switcher:1"), "waiting");

    await h.switcher.requestSwitch(1, "backup", false);
    await h.advance(10);
    assert.equal(h.alive().length, 1);
    assert.equal(h.alive()[0].inputUrl, `rtmp://pull/back_${h.key}`);
    // Neither the re-check it did not wait for nor another nudge starts a second one.
    await h.switcher.requestSwitch(1, "backup", false);
    await h.advance(10 * SEC);
    assert.equal(h.procs.length, 2);
    assert.deepEqual(h.procs[1].signals, []);
  });

  test("the new Switcher dying right after a switch is restarted with back-off, never in parallel", async (t) => {
    const h = await setup(t);
    await h.settle();
    await h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    assert.equal(h.procs.length, 2);
    h.procs[1].exit(1);
    await h.advance(100);
    assert.equal(h.procs.length, 2, "waits out the back-off");
    assert.equal(h.status()?.state, "retrying");
    await h.advance(2 * SEC);
    assert.equal(h.procs.length, 3);
    assert.equal(h.procs[2].inputUrl, `rtmp://pull/back_${h.key}`);
    assert.equal(h.alive().length, 1);
  });

  test("shutdown during a switch kills the process and starts nothing after it", async (t) => {
    const h = await setup(t, { exitOnTerm: false });
    await h.settle();
    await h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    h.jobs.shutdown();
    assert.equal(h.procs[0].signals.includes("SIGKILL"), true);
    await h.settle();
    assert.equal(h.procs.length, 1);
    assert.equal((await h.switcher.requestSwitch(1, "main", false)).ok, true);
    await h.settle();
    assert.equal(h.procs.length, 1, "even for a switch asked for later");
  });

  test("a switch records the pipeline log, diagnostics and a stored History record", async (t) => {
    const h = await setup(t);
    await h.settle();
    await h.advance(5 * SEC);
    await h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    assert.deepEqual(
      h.logs.map((l) => l.event),
      ["switched"],
    );
    assert.match(h.logs[0].message, /from main to backup/);
    assert.equal(
      h.events.find((e) => e.event === "switcher-switched")?.to,
      "backup",
    );
    assert.deepEqual(
      h.history().map((e) => [e.kind, e.message]),
      [["stopped", "Switched from main to backup"]],
    );
    assert.equal(h.status()?.hasHistory, true);
    assert.equal(
      JSON.stringify(h.history()).includes(h.key),
      false,
      "no stream key in History",
    );
  });

  test("timestamps that ran ahead of the clock are continued from their end, not from the clock", async (t) => {
    const h = await setup(t);
    await h.running();
    // An encoder whose clock runs fast: FFmpeg has written more media time than has passed.
    h.procs[0].stdout.write("out_time_ms=30000000\n");
    await h.advance(10);
    await h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    const second = h.procs[1].offset;
    assert.equal(second >= 30 && second < 31, true, `offset ${second}`);

    // The next one counts from that offset, and the time since the last report passes too: a
    // process that died without a final report does not give its time back.
    await h.advance(SEC);
    h.procs[1].stdout.write("out_time_ms=20000000\n");
    h.procs[1].starved = true;
    await h.advance(2 * SEC);
    await h.switcher.requestSwitch(1, "main", false);
    await h.settle();
    const third = h.procs[2].offset;
    assert.equal(
      third >= second + 22 && third < second + 23,
      true,
      `offset ${third}`,
    );
  });

  test("timestamps far ahead of the clock are a fault of the input: the next process returns to the clock", async (t) => {
    const h = await setup(t);
    await h.running();
    h.procs[0].stdout.write("out_time_ms=90000000000\n");
    await h.advance(10);
    await h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    assert.equal(h.procs[1].offset < 5, true, `offset ${h.procs[1].offset}`);
    const reset = h.events.filter((e) => e.event === "switcher-timeline-reset");
    assert.equal(reset.length, 1);
    assert.equal(reset[0].pipelineId, 1);
  });

  test("the epoch restarts after a minute with no Switcher", async (t) => {
    const h = await setup(t);
    await h.settle();
    await h.advance(100 * SEC);
    h.live.delete("main");
    await h.settle();
    await h.advance(61 * SEC);
    h.live.add("main");
    await h.settle();
    assert.equal(h.procs[1].offset, 0);
  });
});

describe("Switcher: the switch request", () => {
  test("refuses with backup off and for an unknown pipeline", async (t) => {
    const off = await setup(t, { backup: false });
    assert.deepEqual(await off.switcher.requestSwitch(1, "backup", false), {
      ok: false,
      reason: "backup-off",
      error: "Backup input is off for this pipeline",
      outputsRestart: false,
    });
    assert.deepEqual(await off.switcher.requestSwitch(9, "backup", false), {
      ok: false,
      reason: "not-found",
      error: "Pipeline not found",
      outputsRestart: false,
    });
  });

  test("refuses an input that is not publishing", async (t) => {
    const down = await setup(t);
    down.live.delete("backup");
    assert.deepEqual(await down.switcher.requestSwitch(1, "backup", false), {
      ok: false,
      reason: "not-publishing",
      error: "The backup input is not publishing",
      outputsRestart: false,
    });
    assert.equal(down.onAir(), "main");
  });

  test("refuses an input whose server cannot be read, so the working one stays on air", async (t) => {
    const h = await setup(t);
    h.unreadable.add("backup");
    const result = await h.switcher.requestSwitch(1, "backup", false);
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.reason, "not-publishing");
    assert.equal(h.onAir(), "main");
  });

  test("asking for the input already on air changes nothing", async (t) => {
    const h = await setup(t);
    await h.settle();
    const result = await h.switcher.requestSwitch(1, "main", false);
    assert.deepEqual(result, {
      ok: true,
      switched: false,
      from: "main",
      to: "main",
      outputsRestart: false,
    });
    assert.equal(h.logs.length, 0);
  });

  test("inputs that differ restart running outputs once confirmed, and the answer says so", async (t) => {
    const h = await setup(t);
    const o = h.db.createOutput({ pipelineId: 1, name: "O", url: "rtmp://x" });
    h.db.setOutputDesiredState(o.id, "running");
    h.setMismatch("Main and Backup differ");
    await h.settle();

    const refused = await h.switcher.requestSwitch(1, "backup", false);
    assert.deepEqual(refused, {
      ok: false,
      reason: "needs-confirmation",
      error:
        "Main and Backup differ. Switching restarts the running outputs: confirm to switch",
      outputsRestart: true,
    });
    assert.equal(h.onAir(), "main", "nothing changed");

    const done = await h.switcher.requestSwitch(1, "backup", true);
    assert.equal(done.ok && done.outputsRestart, true);
    assert.equal(h.onAir(), "backup");
    assert.match(h.logs.at(-1)?.message ?? "", /restart/);
  });

  test("no running output needs no confirmation", async (t) => {
    const h = await setup(t);
    h.db.createOutput({ pipelineId: 1, name: "O", url: "rtmp://x" });
    h.setMismatch("Main and Backup differ");
    const stopped = await h.switcher.requestSwitch(1, "backup", false);
    assert.equal(stopped.ok && stopped.outputsRestart, false);
  });

  test("inputs that match need no confirmation", async (t) => {
    const same = await setup(t);
    const o = same.db.createOutput({
      pipelineId: 1,
      name: "O",
      url: "rtmp://x",
    });
    same.db.setOutputDesiredState(o.id, "running");
    const result = await same.switcher.requestSwitch(1, "backup", false);
    assert.equal(result.ok && result.outputsRestart, false);
  });

  test("an input whose format is not known yet needs confirmation with running outputs", async (t) => {
    const h = await setup(t);
    const o = h.db.createOutput({ pipelineId: 1, name: "O", url: "rtmp://x" });
    h.unprobed.add("backup");
    h.db.setOutputDesiredState(o.id, "running");
    assert.deepEqual(await h.switcher.requestSwitch(1, "backup", false), {
      ok: false,
      reason: "needs-confirmation",
      error:
        "The format of Backup is not known yet. Switching may restart the running outputs: confirm to switch",
      outputsRestart: true,
    });
    assert.equal(h.onAir(), "main", "nothing changed");
    assert.equal((await h.switcher.requestSwitch(1, "backup", true)).ok, true);
    assert.match(h.logs.at(-1)?.message ?? "", /outputs may restart/);
    // Nothing running: nothing to confirm.
    h.db.setOutputDesiredState(o.id, "stopped");
    h.unprobed.add("main");
    assert.equal((await h.switcher.requestSwitch(1, "main", false)).ok, true);
  });
});

describe("Switcher: automatic switches", () => {
  test("an automatic switch is marked as one, with its reason, in the History, the log and the diagnostics", async (t) => {
    const h = await setup(t);
    await h.settle();
    await h.running();
    const result = h.switcher.requestAutoSwitch(
      1,
      "backup",
      "Main stopped publishing",
    );
    assert.deepEqual(result, {
      ok: true,
      switched: true,
      from: "main",
      to: "backup",
      outputsRestart: false,
    });
    assert.equal(h.onAir(), "backup");
    await h.settle();
    assert.equal(
      h.history().at(-1)?.message,
      "Switched from main to backup automatically: Main stopped publishing",
    );
    assert.deepEqual(h.logs.at(-1), {
      event: "switched_auto",
      message:
        "Switched from main to backup automatically: Main stopped publishing",
    });
    assert.deepEqual(
      h.events.find((e) => e.event === "switcher-switched"),
      {
        event: "switcher-switched",
        pipelineId: 1,
        from: "main",
        to: "backup",
        outputsRestart: false,
        automatic: true,
        reason: "Main stopped publishing",
      },
    );
  });

  test("an automatic switch to an input whose format is not known yet is made without asking", async (t) => {
    const h = await setup(t);
    const o = h.db.createOutput({ pipelineId: 1, name: "O", url: "rtmp://x" });
    h.db.setOutputDesiredState(o.id, "running");
    h.unprobed.add("backup");
    await h.settle();
    const result = h.switcher.requestAutoSwitch(1, "backup", "Main stopped");
    assert.equal(result.ok, true);
    assert.equal(h.onAir(), "backup");
  });

  test("an operator's switch is not marked automatic", async (t) => {
    const h = await setup(t);
    await h.settle();
    await h.switcher.requestSwitch(1, "backup", false);
    assert.equal(h.logs.at(-1)?.event, "switched");
    assert.equal(
      h.events.find((e) => e.event === "switcher-switched")?.automatic,
      false,
    );
  });

  test("an automatic switch between inputs that differ is made, and says that the outputs restart and why", async (t) => {
    const h = await setup(t);
    const o = h.db.createOutput({ pipelineId: 1, name: "O", url: "rtmp://x" });
    h.db.setOutputDesiredState(o.id, "running");
    h.setMismatch("Main and Backup differ in format");
    await h.settle();
    await h.running();
    const result = h.switcher.requestAutoSwitch(
      1,
      "backup",
      "Main stopped publishing",
    );
    assert.equal(result.ok && result.outputsRestart, true);
    assert.equal(h.onAir(), "backup");
    await h.settle();
    const text =
      "Switched from main to backup automatically: Main stopped publishing; the running outputs restart. Main and Backup differ in format";
    assert.equal(h.history().at(-1)?.message, text);
    assert.deepEqual(h.logs.at(-1), { event: "switched_auto", message: text });
    const event = h.events.find((e) => e.event === "switcher-switched");
    assert.equal(event?.outputsRestart, true);
    assert.equal(event?.differences, "Main and Backup differ in format");
  });
});

describe("Switcher: failures and restarts", () => {
  test("a crash is restarted after a growing back-off, each one is recorded, and the streak has one log line", async (t) => {
    const h = await setup(t);
    await h.settle();
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const proc = h.alive()[0];
      proc.stderr.write(`boom ${i}\n`);
      await flush();
      proc.exit(1);
      await flush();
      const retryAt = h.status()?.nextRetryAtMs ?? 0;
      delays.push(retryAt - Date.now());
      await h.advance(retryAt - Date.now() - 2);
      assert.equal(h.alive().length, 0, "not before the delay");
      await h.advance(1);
      assert.equal(h.alive().length, 1);
    }
    for (let i = 1; i < delays.length; i++) {
      assert.ok(
        delays[i] >= delays[i - 1],
        `the back-off never shrinks: ${delays}`,
      );
    }
    assert.ok(delays[4] > delays[0] * 8, `it grows: ${delays}`);
    assert.equal(delays[5], delays[4], "and stops growing");
    assert.equal(h.status()?.failures, 6);
    assert.match(h.status()?.lastError ?? "", /boom/);
    assert.equal(h.logs.filter((l) => l.event === "switcher_failed").length, 1);
    assert.equal(
      h.history().filter((e) => e.kind === "crash").length > 0,
      true,
    );
  });

  test("the on-air input dropping: a crash until the poll sees it gone, then idle with no failure", async (t) => {
    const h = await setup(t);
    await h.settle();
    // The encoder is gone: FFmpeg reads the end of its input and exits, before the poll
    // has looked at SRS again. The input still seems to publish, so it is a crash.
    h.procs[0].exit(0);
    await flush();
    assert.equal(h.status()?.state, "retrying");

    h.live.delete("main");
    await h.poll();
    const status = h.status();
    assert.equal(status?.state, "idle");
    assert.equal(status?.lastError, null, "the stop supersedes the crash");
    assert.equal(h.alive().length, 0);

    h.live.add("main");
    await h.settle();
    assert.equal(h.alive().length, 1, "starts as soon as the input publishes");
  });

  test("a run of a minute ends the streak and says it recovered", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.alive()[0].exit(1);
    await h.advance(2 * SEC);
    assert.equal(h.alive().length, 1);
    await h.advance(58 * SEC);
    assert.equal(h.status()?.failures, 1);
    await h.advance(3 * SEC);
    assert.equal(h.status()?.failures, 0);
    assert.equal(h.logs.at(-1)?.event, "switcher_recovered");

    // The next crash is a new streak with its own line and the first delay.
    h.alive()[0].exit(1);
    await flush();
    assert.equal(h.logs.at(-1)?.event, "switcher_failed");
    assert.ok(
      (h.status()?.nextRetryAtMs ?? 0) - Date.now() <= 1 * SEC,
      "the first step again",
    );
  });

  test("spawn throwing does not crash the service, and its retry starts it once spawn works", async (t) => {
    const h = await setup(t);
    h.failSpawn(new Error("spawn ENOENT"));
    await h.settle();
    assert.equal(h.procs.length, 0);
    assert.equal(h.status()?.state, "retrying");
    assert.equal(h.warnings.length > 0, true, "the failure is logged");

    h.failSpawn(null);
    await h.advance(SEC);
    assert.equal(h.alive().length, 1);
  });

  test("restart replaces the process on the same input and restarts nothing else", async (t) => {
    const h = await setup(t);
    await h.settle();
    await h.advance(3 * SEC);
    assert.equal(h.switcher.restart(1, "restarted by the operator"), true);
    await h.settle();
    assert.equal(h.procs.length, 2);
    assert.deepEqual(h.procs[0].signals, ["SIGTERM"]);
    assert.equal(h.procs[1].inputUrl, `rtmp://pull/${h.key}`);
    assert.equal(h.alive().length, 1);
    assert.equal(h.status()?.failures, 0);
    assert.equal(h.status()?.starts, 2);
    assert.equal(h.logs.at(-1)?.event, "switcher_restarted");
    assert.equal(
      h.history().at(-1)?.message,
      "Restarted: restarted by the operator",
    );
    assert.equal(h.switcher.restart(9, "x"), false);
  });

  test("restart while waiting out a back-off starts at once", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.alive()[0].exit(1);
    await flush();
    assert.equal(h.alive().length, 0);
    h.switcher.restart(1, "restarted by the operator");
    await h.advance(10);
    assert.equal(h.alive().length, 1);
  });

  test("the History is the Job's stored one, capped", async (t) => {
    const h = await setup(t);
    await h.settle();
    for (let i = 0; i < 15; i++) {
      await h.switcher.requestSwitch(1, i % 2 === 0 ? "backup" : "main", false);
      await h.settle();
    }
    assert.equal(h.switcher.history(1).length, 10);
  });

  test("retire stops the Switcher and keeps it stopped, and a deleted pipeline leaves no History behind", async (t) => {
    const h = await setup(t);
    await h.settle();
    await h.switcher.retire(1);
    assert.equal(h.alive().length, 0);
    await h.advance(3 * SEC);
    assert.equal(h.alive().length, 0, "not started again");
    h.db.deletePipeline(1);
    await h.advance(3 * SEC);
    assert.deepEqual(h.switcher.history(1), []);
    assert.equal(h.alive().length, 0);
  });

  test("resume lets a retired Switcher run again", async (t) => {
    const h = await setup(t);
    await h.settle();
    await h.switcher.retire(1);
    h.switcher.resume(1);
    await h.advance(3 * SEC);
    assert.equal(h.alive().length, 1);
  });
});

describe("Switcher: the outputs that read it", () => {
  // Two copy outputs wanted running, with the on-air input live as the health poll sees it.
  async function withOutputs(t: TestContext) {
    const h = await setup(t);
    const ids = ["one", "two"].map((name) => {
      const url = `rtmp://dest.example/live/${name}`;
      const { id } = h.db.createOutput({ pipelineId: 1, name, url });
      h.db.setOutputDesiredState(id, "running");
      return id;
    });
    h.inputState.setPipelineState(1, true, "rtmp");
    const readers = () =>
      h.alive().filter((p) => p.publishUrl.includes("dest.example"));
    return {
      ...h,
      ids,
      readers,
      switcherProc: () =>
        h.alive().find((p) => p.publishUrl.includes("swch_")) as FakeProc,
      crashes: () =>
        ids.flatMap((id) =>
          h.db
            .getJobHistory(`output:${id}`)
            .filter((entry) => entry.kind === "crash"),
        ),
    };
  }

  test("start only once the Switcher carries the on-air input, and read its stream", async (t) => {
    const h = await withOutputs(t);
    h.live.delete("main");
    await h.running();
    await h.advance(20 * SEC);
    assert.equal(h.procs.length, 0, "no Switcher, so no output either");

    h.live.add("main");
    await h.advance(1100);
    assert.equal(h.readers().length, 0, "the Switcher has no data yet");
    await h.advance(4 * SEC);
    assert.deepEqual(
      h.readers().map((p) => p.inputUrl.split("/").at(-1)),
      [`swch_${h.key}`, `swch_${h.key}`],
    );
  });

  test("keep their FFmpeg through a switch and through a Switcher that is away longer than the stall time", async (t) => {
    const h = await withOutputs(t);
    await h.advance(6 * SEC);
    const before = h.readers();
    assert.equal(before.length, 2);

    await h.switcher.requestSwitch(1, "backup", false);
    await h.advance(3 * SEC);
    assert.deepEqual(h.readers(), before);

    // The Switcher crashes and cannot start again for a while: its readers get nothing.
    for (const p of before) p.starved = true;
    h.failSpawn(new Error("spawn ENOMEM"));
    h.switcherProc().exit(1);
    await h.advance(3 * STALL_MS);
    assert.deepEqual(h.readers(), before, "waiting is not a stall");

    h.failSpawn(null);
    for (let i = 0; i < 60 && !h.switcher.stream(1)?.ready; i++)
      await h.advance(SEC);
    assert.equal(h.switcher.stream(1)?.ready, true, "its retry started it");
    for (const p of before) p.starved = false;
    await h.advance(2 * STALL_MS);
    assert.deepEqual(h.readers(), before);
    assert.deepEqual(h.crashes(), []);
  });

  test("get data at once from a switch after the Switcher's start failed", async (t) => {
    const h = await withOutputs(t);
    await h.advance(6 * SEC);
    h.failSpawn(new Error("spawn ENOMEM"));
    h.switcherProc().exit(1);
    await h.advance(4 * SEC);
    assert.equal(h.switcherProc(), undefined);

    h.failSpawn(null);
    await h.switcher.requestSwitch(1, "backup", false);
    await h.advance(100);
    assert.ok(h.switcherProc(), "the switch does not wait for the retry");
  });

  test("are not killed with a Switcher that hangs: only it is, by its own watchdog", async (t) => {
    const h = await withOutputs(t);
    await h.advance(20 * SEC);
    const before = h.readers();
    const hung = h.switcherProc();
    for (const p of [hung, ...before]) p.starved = true;
    for (let i = 0; i < 60 && !hung.exited; i++) await h.advance(SEC);
    assert.equal(hung.exited, true);
    for (let i = 0; i < 60 && !h.switcher.stream(1)?.ready; i++)
      await h.advance(SEC);
    for (const p of before) p.starved = false;
    await h.advance(3 * STALL_MS);
    assert.deepEqual(h.readers(), before);
    assert.deepEqual(h.crashes(), []);
  });

  test("two changes noticed one after the other restart each output once", async (t) => {
    const h = await withOutputs(t);
    await h.advance(6 * SEC);
    const before = h.readers();
    const since = Date.now();
    // The second comes while the first one's staggered restarts are still pending.
    h.outputs.restartRunningOutputs(1, "protocol", since);
    h.outputs.restartRunningOutputs(1, "format", since);
    await h.advance(10 * SEC);
    assert.equal(h.readers().length, 2);
    const started = h.procs.filter((p) =>
      p.publishUrl.includes("dest.example"),
    );
    assert.equal(started.length, before.length * 2);
  });
});

// A probe of the format the tests' inputs have, with `over` on its video.
function probeOf(
  over: Partial<NonNullable<ProbeResult["video"]>> = {},
): ProbeResult {
  return {
    video: {
      codec: "h264",
      profile: "High",
      level: "4.0",
      width: 1280,
      height: 720,
      fps: 25,
      fieldOrder: "progressive",
      ...over,
    },
    audio: null,
    audioTracks: [
      {
        index: 0,
        codec: "aac",
        sampleRate: 48000,
        channels: 2,
        profile: "LC",
        language: null,
        title: null,
        pid: null,
      },
    ],
  } as ProbeResult;
}

const readable = (
  probe: ProbeResult = probeOf(),
  durationSec = 60,
): VideoProbe => ({
  probe,
  durationSec,
  probeError: null,
});

describe("Switcher: the video input", () => {
  test("refuses a switch to the video with none chosen, its file missing or unreadable, or backup off", async (t) => {
    const h = await setup(t);
    await h.settle();
    const none = await h.switcher.requestSwitch(1, "video", false);
    assert.equal(!none.ok && none.reason, "no-video");
    h.setVideo("slate.mp4");
    const missing = await h.switcher.requestSwitch(1, "video", false);
    assert.equal(!missing.ok && missing.reason, "video-missing");
    assert.equal(
      !missing.ok && missing.error,
      "The video slate.mp4 is not in the media folder",
    );
    h.videos.set("slate.mp4", {
      probe: null,
      durationSec: null,
      probeError: "Invalid data found",
    });
    const unreadable = await h.switcher.requestSwitch(1, "video", false);
    assert.equal(!unreadable.ok && unreadable.reason, "video-unreadable");
    assert.equal(h.onAir(), "main");
  });

  test("refuses a switch to the video with backup off", async (t) => {
    const off = await setup(t, { backup: false });
    const result = await off.switcher.requestSwitch(1, "video", false);
    assert.equal(!result.ok && result.reason, "backup-off");
  });

  test("a looping video plays its file in real time over the protocol of the stream, with no live input publishing", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable());
    const result = await h.switcher.requestSwitch(1, "video", false);
    assert.equal(result.ok && result.switched, true);
    h.live.clear();
    await h.settle();
    const proc = h.alive()[0];
    assert.equal(proc.inputUrl, "file:/media/slate.mp4");
    assert.equal(proc.publishUrl, `rtmp://publish/swch_${h.key}`);
    assert.ok(proc.args.includes("-re"));
    assert.equal(proc.args[proc.args.indexOf("-stream_loop") + 1], "-1");
    assert.equal(h.status()?.onAir, "video");
    assert.match(h.logs.at(-1)?.message ?? "", /to the video slate\.mp4/);
    await h.advance(3 * SEC);
    assert.equal(h.switcher.stream(1)?.ready, true);
    assert.equal(h.switcher.stream(1)?.input, "video");
  });

  test("the end of a video played once is no failure: the main input goes back on air", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.setVideo("slate.mp4", "once", 30);
    h.videos.set("slate.mp4", readable(probeOf(), 35));
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    const proc = h.alive()[0];
    assert.equal(proc.args[proc.args.indexOf("-ss") + 1], "30");
    assert.ok(proc.args.indexOf("-ss") < proc.args.indexOf("-i"));
    assert.equal(proc.args.includes("-stream_loop"), false);
    await h.advance(3 * SEC);
    proc.exit(0);
    await h.settle();
    assert.equal(h.onAir(), "main");
    assert.equal(h.status()?.failures, 0);
    assert.equal(h.status()?.nextRetryAtMs, null);
    assert.equal(h.alive()[0]?.inputUrl, `rtmp://pull/${h.key}`);
    assert.deepEqual(
      h.history().map((e) => e.kind),
      ["stopped", "stopped"],
      "the switch to it and its end, no crash",
    );
    assert.equal(
      h.history().at(-1)?.message,
      "Video slate.mp4 played to its end; switched to main",
    );
    assert.equal(h.logs.at(-1)?.event, "video_ended");
    assert.equal(
      h.events.some((e) => e.event === "switcher-failing"),
      false,
    );
    assert.equal(
      h.events.find((e) => e.event === "switcher-video-left")?.to,
      "main",
    );
  });

  test("at the end of a video played once, the backup goes on air when only it publishes", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.setVideo("slate.mp4", "once");
    h.videos.set("slate.mp4", readable());
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    h.live.delete("main");
    h.alive()[0].exit(0);
    await h.settle();
    assert.equal(h.onAir(), "backup");
  });

  test("at the end of a video played once with no live input, main goes back on air", async (t) => {
    const none = await setup(t);
    await none.settle();
    none.setVideo("slate.mp4", "once");
    none.videos.set("slate.mp4", readable());
    await none.switcher.requestSwitch(1, "video", false);
    await none.settle();
    none.live.clear();
    none.alive()[0].exit(0);
    await none.settle();
    assert.equal(none.onAir(), "main");
    assert.equal(none.status()?.failures, 0);
  });

  test("a looping video with a start time plays its first pass from there, then loops from the beginning", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.setVideo("slate.mp4", "loop", 30);
    h.videos.set("slate.mp4", readable());
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    const first = h.alive()[0];
    assert.equal(first.args[first.args.indexOf("-ss") + 1], "30");
    assert.equal(first.args.includes("-stream_loop"), false);
    await h.advance(3 * SEC);
    first.exit(0);
    await h.settle();
    assert.equal(h.onAir(), "video");
    assert.equal(h.status()?.failures, 0);
    const looping = h.alive()[0];
    assert.notEqual(looping, first);
    assert.equal(looping.args.includes("-ss"), false);
    assert.equal(looping.args[looping.args.indexOf("-stream_loop") + 1], "-1");
    assert.equal(
      h.history().at(-1)?.message,
      "Video slate.mp4 played from 00:00:30 to its end; looping it from the beginning",
    );

    // Leaving the video and coming back starts at the start time again.
    await h.switcher.requestSwitch(1, "main", false);
    await h.settle();
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    const again = h.alive()[0];
    assert.equal(again.args[again.args.indexOf("-ss") + 1], "30");
  });

  test("a looping video that exits has crashed: it is restarted after a back-off", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable());
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    h.alive()[0].exit(0);
    await flush();
    assert.equal(h.onAir(), "video");
    assert.equal(h.status()?.failures, 1);
    assert.equal(h.history().at(-1)?.kind, "crash");
  });

  // A video on air with its process running, reporting one second of media each second.
  async function withVideo(
    t: TestContext,
    mode: VideoMode,
    startSec = 0,
    durationSec = 60,
  ) {
    const h = await setup(t);
    await h.settle();
    h.setVideo("slate.mp4", mode, startSec);
    h.videos.set("slate.mp4", readable(probeOf(), durationSec));
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    const seekOf = (p: FakeProc) =>
      p.args.includes("-ss") ? Number(p.args[p.args.indexOf("-ss") + 1]) : 0;
    return {
      ...h,
      seekOf,
      // Runs the process for `sec` reports, ends it and waits for the next one.
      async crashAfter(sec: number, code = 1) {
        const proc = h.alive()[0];
        await h.advance(sec * SEC);
        proc.exit(code);
        for (let i = 0; i < 20 && h.alive().length === 0; i++)
          await h.advance(SEC);
        return h.alive()[0];
      },
    };
  }

  for (const mode of ["once", "loop"] as const) {
    test(`a crashed video (${mode}) resumes where it stopped`, async (t) => {
      const h = await withVideo(t, mode, 30);
      const resumed = await h.crashAfter(4);
      assert.equal(h.onAir(), "video");
      assert.equal(h.seekOf(resumed), 34);
      assert.equal(resumed.args.includes("-stream_loop"), false);
      assert.equal(h.status()?.failures, 1);
      // Where the second one stopped counts from where it started.
      assert.equal(h.seekOf(await h.crashAfter(0)) >= 34, true);
    });

    test(`a video (${mode}) that keeps failing gives way to a live input, with a warning`, async (t) => {
      const h = await withVideo(t, mode);
      h.live.delete("main");
      await h.crashAfter(4);
      const since = Date.now();
      await h.crashAfter(0);
      // The third is too soon after the first: no poll has looked at the inputs since.
      await h.crashAfter(0);
      assert.equal(h.onAir(), "video");
      const next = await h.crashAfter(0);
      assert.ok(Date.now() - since < 15 * SEC);
      assert.equal(h.onAir(), "backup");
      assert.equal(next.inputUrl, `rtmp://pull/back_${h.key}`);
      assert.equal(h.status()?.failures, 0);
      assert.equal(h.status()?.lastError, null);
      const text =
        /^Video slate\.mp4 kept failing at 00:00:\d\d; switched to backup$/;
      assert.match(h.history().at(-1)?.message ?? "", text);
      const log = h.logs.find((l) => l.event === "video_failed");
      assert.match(log?.message ?? "", text);
      const now = Date.now();
      const [alert] = h.switcher.alerts(1, now);
      assert.equal(alert.code, "video-failed");
      assert.match(alert.message, text);
      assert.deepEqual(h.switcher.alerts(1, now + 5 * 60 * SEC), []);
      assert.equal(h.db.getPipeline(1)?.video, "slate.mp4", "still chosen");
    });
  }

  test("a looping video that crashes after some passes resumes at its place in the file, then loops from the beginning", async (t) => {
    const h = await withVideo(t, "loop", 0, 10);
    const resumed = await h.crashAfter(23);
    assert.equal(h.seekOf(resumed), 3);
    const looping = await h.crashAfter(7, 0);
    assert.equal(looping.args.includes("-stream_loop"), true);
    assert.equal(h.status()?.failures, 0);
    assert.equal(h.onAir(), "video");
  });

  test("with no live input that can be read, a video that keeps failing plays again from its start time, and gives way once one is", async (t) => {
    const h = await withVideo(t, "once", 30);
    // SRS dies: the inputs still look ready until the next poll finds it unreadable.
    await h.crashAfter(4);
    await h.crashAfter(0);
    await h.crashAfter(0);
    assert.equal(h.onAir(), "video");
    h.unreadable.add("main").add("backup");
    for (let i = 0; i < 2; i++) {
      assert.equal(h.seekOf(await h.crashAfter(0)), 30);
      assert.equal(h.onAir(), "video");
    }
    // Main is still listed as live, but only Backup's server can be read.
    h.unreadable.delete("backup");
    await h.crashAfter(0);
    assert.equal(h.onAir(), "backup");
  });

  test("failures of a live input, of another video or from before a restart do not count against a video", async (t) => {
    const h = await withVideo(t, "once", 0, 600);
    const failTwice = async () => {
      await h.crashAfter(4);
      await h.crashAfter(4);
    };
    await failTwice();
    h.switcher.restart(1, "restarted from the dashboard");
    await h.settle();
    await h.crashAfter(10);
    assert.equal(h.onAir(), "video");

    // The second in a row.
    await h.crashAfter(4);
    h.videos.set("other.mp4", readable(probeOf(), 600));
    h.setVideo("other.mp4", "once");
    await h.settle();
    assert.equal(h.seekOf(await h.crashAfter(10)) >= 10, true);
    assert.equal(h.onAir(), "video");

    await h.switcher.requestSwitch(1, "main", false);
    await h.settle();
    await failTwice();
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    await h.crashAfter(10);
    assert.equal(h.onAir(), "video");
  });

  test("a video killed by the stall watchdog resumes where it stopped", async (t) => {
    const h = await withVideo(t, "once", 30);
    await h.advance(4 * SEC);
    const proc = h.alive()[0];
    proc.starved = true;
    for (let i = 0; i < 20 && h.alive()[0] === proc; i++) await h.advance(SEC);
    for (let i = 0; i < 20 && h.alive().length === 0; i++) await h.advance(SEC);
    assert.equal(h.seekOf(h.alive()[0]), 34);
    assert.equal(h.onAir(), "video");
  });

  test("a crash after a stable run starts a new streak", async (t) => {
    const h = await withVideo(t, "once", 0, 600);
    await h.crashAfter(4);
    await h.crashAfter(4);
    const resumed = await h.crashAfter(70);
    assert.equal(h.onAir(), "video");
    assert.equal(h.seekOf(resumed) >= 78, true);
  });

  test("the place of a crash is forgotten by a restart, a changed setting and a new switch to the video", async (t) => {
    const h = await withVideo(t, "once", 30);
    assert.equal(h.seekOf(await h.crashAfter(4)), 34);
    h.switcher.restart(1, "restarted from the dashboard");
    await h.settle();
    assert.equal(h.seekOf(h.alive()[0]), 30);

    await h.crashAfter(4);
    h.setVideo("slate.mp4", "loop", 30);
    await h.settle();
    assert.equal(h.seekOf(h.alive()[0]), 30);

    await h.crashAfter(4);
    await h.switcher.requestSwitch(1, "main", false);
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    assert.equal(h.seekOf(h.alive()[0]), 30);
  });

  test("a video played once whose file ends before its length says so", async (t) => {
    const h = await withVideo(t, "once", 30);
    await h.crashAfter(4, 0);
    assert.equal(h.onAir(), "main");
    assert.equal(h.status()?.failures, 0);
    assert.equal(
      h.history().at(-1)?.message,
      "Video slate.mp4 ended early, at 00:00:34 of 00:01:00; switched to main",
    );
    assert.deepEqual(h.switcher.alerts(1, Date.now()), []);
  });

  test("a video that differs from the input on air needs confirmation with running outputs, both ways", async (t) => {
    const h = await setup(t);
    const o = h.db.createOutput({ pipelineId: 1, name: "O", url: "rtmp://x" });
    h.db.setOutputDesiredState(o.id, "running");
    h.liveProbes.main = probeOf({ fps: 50 });
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable(probeOf({ fps: 25 })));
    await h.settle();
    assert.equal(
      h.switcher.videoMismatch(h.stored(), readable(probeOf({ fps: 25 }))),
      "The video differs from Main in frame rate (50 vs 25 fps): switching between them restarts the running outputs",
    );

    const refused = await h.switcher.requestSwitch(1, "video", false);
    assert.deepEqual(refused, {
      ok: false,
      reason: "needs-confirmation",
      error:
        "The video differs from Main in frame rate (50 vs 25 fps). Switching restarts the running outputs: confirm to switch",
      outputsRestart: true,
    });
    const done = await h.switcher.requestSwitch(1, "video", true);
    assert.equal(done.ok && done.outputsRestart, true);
    await h.settle();

    const back = await h.switcher.requestSwitch(1, "main", false);
    assert.equal(!back.ok && back.reason, "needs-confirmation");
    assert.match(
      !back.ok ? back.error : "",
      /^Main differs from the video in frame rate \(25 vs 50 fps\)/,
    );
    assert.equal((await h.switcher.requestSwitch(1, "main", true)).ok, true);
  });

  test("the video on air differs beforehand from a live input of another type than the stream carries", async (t) => {
    const h = await setup(t);
    h.setInputs({ backupType: "srt" });
    h.liveProbes.main = probeOf();
    h.liveProbes.backup = probeOf();
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable());
    await h.settle();
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    const mismatch = () => h.switcher.videoMismatch(h.stored(), readable());
    assert.equal(mismatch(), null, "it would go back to Main");

    h.live.delete("main");
    assert.match(mismatch() ?? "", /^Backup differs .* in protocol/);
  });

  test("a video changed while it was probed is probed again, so the switch is checked against the new file", async (t) => {
    const h = await setup(t);
    const o = h.db.createOutput({ pipelineId: 1, name: "O", url: "rtmp://x" });
    h.db.setOutputDesiredState(o.id, "running");
    h.liveProbes.main = probeOf();
    h.videos.set("slate.mp4", readable());
    h.videos.set("big.mp4", readable(probeOf({ fps: 50 })));
    h.setVideo("slate.mp4");
    await h.settle();
    const probed: string[] = [];
    h.onProbe((name) => {
      probed.push(name);
      if (probed.length === 1) h.setVideo("big.mp4");
    });
    const result = await h.switcher.requestSwitch(1, "video", false);
    assert.deepEqual(probed, ["slate.mp4", "big.mp4"]);
    assert.equal(!result.ok && result.reason, "needs-confirmation");
    assert.match(!result.ok ? result.error : "", /frame rate \(25 vs 50 fps\)/);
    assert.equal(h.onAir(), "main");
  });

  test("a video that keeps changing while it is probed is refused", async (t) => {
    const h = await setup(t);
    h.liveProbes.main = probeOf();
    h.videos.set("a.mp4", readable());
    h.videos.set("b.mp4", readable());
    h.setVideo("a.mp4");
    await h.settle();
    let probes = 0;
    h.onProbe((name) => {
      probes++;
      h.setVideo(name === "a.mp4" ? "b.mp4" : "a.mp4");
    });
    const result = await h.switcher.requestSwitch(1, "video", false);
    assert.equal(!result.ok && result.reason, "video-changed");
    assert.equal(probes, 3, "bounded");
    assert.equal(h.onAir(), "main");
  });

  test("a video whose file cannot be looked at is unreadable, not missing, and the error is logged", async (t) => {
    const h = await setup(t);
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable());
    h.probeErrors.set(
      "slate.mp4",
      new Error("EACCES: permission denied, lstat '/media/slate.mp4'"),
    );
    await h.settle();
    const result = await h.switcher.requestSwitch(1, "video", false);
    assert.equal(!result.ok && result.reason, "video-unreadable");
    assert.match(!result.ok ? result.error : "", /EACCES/);
    assert.equal(
      h.events.find((e) => e.event === "video-check-failed")?.video,
      "slate.mp4",
    );
  });

  test("a video that differs only in level, or cannot be read any more while on air, needs confirmation too", async (t) => {
    const h = await setup(t);
    const o = h.db.createOutput({ pipelineId: 1, name: "O", url: "rtmp://x" });
    h.db.setOutputDesiredState(o.id, "running");
    h.liveProbes.main = probeOf();
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable(probeOf({ level: "4.2" })));
    await h.settle();
    const to = await h.switcher.requestSwitch(1, "video", false);
    assert.equal(!to.ok && to.reason, "needs-confirmation");
    assert.match(!to.ok ? to.error : "", /level \(4\.0 vs 4\.2\)/);
    await h.switcher.requestSwitch(1, "video", true);
    await h.settle();
    h.videos.set("slate.mp4", {
      probe: null,
      durationSec: null,
      probeError: "Invalid data found",
    });
    const back = await h.switcher.requestSwitch(1, "main", false);
    assert.equal(!back.ok && back.reason, "needs-confirmation");
    assert.match(!back.ok ? back.error : "", /video on air is not known/);
  });

  test("a video of the same format needs no confirmation", async (t) => {
    const h = await setup(t);
    const o = h.db.createOutput({ pipelineId: 1, name: "O", url: "rtmp://x" });
    h.db.setOutputDesiredState(o.id, "running");
    h.liveProbes.main = probeOf();
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable());
    const result = await h.switcher.requestSwitch(1, "video", false);
    assert.equal(result.ok && result.outputsRestart, false);
  });

  test("a video gone from the media folder while on air puts a live input back, with a log line and an event", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable());
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    h.videos.delete("slate.mp4");
    assert.equal(h.switcher.leaveMissingVideo(1), true);
    await h.settle();
    assert.equal(h.onAir(), "main");
    assert.equal(h.logs.at(-1)?.event, "video_missing");
    assert.equal(
      h.events.find((e) => e.event === "switcher-video-left")?.why,
      "missing",
    );
    assert.equal(h.alive()[0]?.inputUrl, `rtmp://pull/${h.key}`);
    assert.equal(h.switcher.leaveMissingVideo(1), false, "once only");
  });

  test("a video file gone when its process is about to start: nothing starts on it, and main goes back on air", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable());
    await h.switcher.requestSwitch(1, "video", false);
    h.videos.delete("slate.mp4");
    await h.settle();
    await h.settle();
    await h.advance(SEC);
    assert.equal(h.onAir(), "main");
    assert.equal(
      h.procs.some((p) => p.inputUrl.startsWith("file:")),
      false,
    );
    assert.equal(h.alive()[0]?.inputUrl, `rtmp://pull/${h.key}`);
  });

  test("changed video settings while it is on air start a new process on them", async (t) => {
    const h = await setup(t);
    await h.settle();
    h.setVideo("slate.mp4");
    h.videos.set("slate.mp4", readable());
    h.videos.set("other.mp4", readable());
    await h.switcher.requestSwitch(1, "video", false);
    await h.settle();
    const first = h.alive()[0];
    h.setVideo("other.mp4");
    await h.settle();
    await h.settle();
    assert.equal(first.exited, true);
    assert.equal(h.alive().length, 1);
    assert.equal(h.alive()[0].inputUrl, "file:/media/other.mp4");
  });
});
