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
import type {
  JobDecl,
  JobOwner,
  JobRunner,
  OwnExit,
} from "../src/services/jobs.ts";
import {
  buildFfmpegArgs,
  buildRecordingArgs,
  buildSwitcherArgs,
  buildSwitcherFileArgs,
} from "../src/utils/ffmpeg.ts";
import { fakeSrtRelay } from "./helpers/fakeSrtRelay.ts";
import { freshImport } from "./helpers/freshImport.ts";

// The Job module's ordering rules, through its own interface: an owner that
// declares Jobs, a fake ffmpeg whose exit the test controls, and reconcile().

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-jobs-"));
const originalCwd = process.cwd();
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
beforeEach(() => process.chdir(tempDir));
afterEach(() => process.chdir(originalCwd));

// kill() only records the signal; the test decides when the process exits.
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

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function decl(id: string, url: string, label = id): JobDecl {
  return {
    id,
    label,
    pipelineId: 1,
    spec: { url },
    wanted: true,
    currentErrorAtMs: null,
  };
}

async function setup(t: TestContext) {
  fs.writeFileSync(
    path.join(tempDir, "bunryu.json"),
    JSON.stringify({
      port: 8080,
      database_path: "./db.sqlite",
      srs_config_path: "./srs.conf",
      // Not a real binary: the orphan sweep at construction finds nothing.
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
  // Retries wait their shortest step (750 ms for the first).
  t.mock.method(Math, "random", () => 1);

  const decls = new Map<string, JobDecl>();
  // inputReady: the pipeline's input, switcherReady: its Switcher; direct: the owner's Jobs read their own stream.
  const flags = { inputReady: true, switcherReady: true, direct: false };
  // Jobs that read another Job (a shared output reading its encode): id -> upstream id.
  const upstreams = new Map<string, string>();
  const hooks: {
    onFailed: ((id: string, reason: string) => void) | null;
    onOwnExit: ((id: string, exit: OwnExit) => string | null) | null;
    planError: string | null;
    historyError: string | null;
  } = {
    onFailed: null,
    onOwnExit: null,
    planError: null,
    historyError: null,
  };
  const history: Array<{ id: string; kind: string; message: string }> = [];
  const recovered: string[] = [];
  const events: Array<{ event: string } & Record<string, unknown>> = [];
  const owner: JobOwner = {
    prefix: "test:",
    name: "test",
    eventKeys: { subject: "testId", label: "testName" },
    list: () => [...decls.values()].filter((d) => d.wanted),
    get: (id) => decls.get(id) ?? null,
    source: (d) => {
      const jobId = upstreams.get(d.id);
      if (jobId !== undefined) return { kind: "job", jobId };
      return flags.direct ? { kind: "direct", ready: true } : { kind: "input" };
    },
    plan: (d) => {
      if (hooks.planError) throw new Error(hooks.planError);
      return {
        args: ["-i", "rtmp://127.0.0.1/live/in", String(d.spec.url)],
        inputUrl: "rtmp://127.0.0.1/live/in",
        destination: String(d.spec.url),
        upstream: upstreams.get(d.id) ?? null,
        stream: null,
        memoryEncoding: "copy",
        logInputInfo: false,
      };
    },
    eventFields: () => ({}),
    onFailed: (id, reason) => hooks.onFailed?.(id, reason),
    onOwnExit: (id, exit) => hooks.onOwnExit?.(id, exit) ?? null,
  };
  const { createJobRunner } = await freshImport<
    typeof import("../src/services/jobs.ts")
  >("../src/services/jobs.ts", import.meta.url);
  const runner: JobRunner = createJobRunner({
    db: {
      addJobHistory(id, message, kind) {
        if (hooks.historyError) throw new Error(hooks.historyError);
        history.push({ id, kind, message });
      },
      markJobRecovered: (id) => {
        recovered.push(id);
        return 1;
      },
    },
    pipelineSource: {
      isReady: () => flags.inputReady && flags.switcherReady,
      isReadyForSharedEncode: () => flags.inputReady && flags.switcherReady,
      waitsForSwitcher: () => flags.inputReady && !flags.switcherReady,
      isHighRes: () => false,
    },
    diagnostics: {
      event: (event: string, fields: Record<string, unknown>) =>
        events.push({ event, ...fields }),
    } as never,
    fetchStreams: () => Promise.reject(new Error("no SRS")),
    fetchClients: () => Promise.reject(new Error("no SRS")),
    srtRelay: fakeSrtRelay(),
  });
  runner.register(owner);
  t.after(() => runner.shutdown());
  // Live processes publishing to `url`: never more than one.
  const liveOn = (url: string) =>
    procs.filter((p) => !p.exited && p.args.at(-1) === url).length;
  return {
    recovered,
    runner,
    decls,
    procs,
    history,
    events,
    liveOn,
    flags,
    upstreams,
    hooks,
  };
}

describe("a Job that reads its own stream", () => {
  test("starts while the pipeline's input is not ready", async (t) => {
    const { runner, decls, procs, flags } = await setup(t);
    flags.inputReady = false;
    flags.direct = true;
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");
    assert.equal(procs.length, 1, "that readiness does not gate it");
    assert.equal(runner.state("test:a"), "running");
  });

  test("a Job reading the pipeline input waits for it", async (t) => {
    const { runner, decls, procs, flags } = await setup(t);
    flags.inputReady = false;
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");
    assert.equal(procs.length, 0);
    assert.equal(runner.state("test:a"), "waiting");
  });
});

describe("Job ordering", () => {
  test("a spec change restarts the Job only after its old process has exited", async (t) => {
    const { runner, decls, procs, history } = await setup(t);
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");
    assert.equal(procs.length, 1);

    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/two"));
    runner.reconcile();
    assert.deepEqual(procs[0].killSignals, ["SIGTERM"]);
    assert.equal(runner.state("test:a"), "stopping");
    await sleep(20);
    assert.equal(procs.length, 1, "no new process while the old one runs");

    procs[0].exit();
    await sleep(20);
    assert.equal(procs.length, 2);
    assert.equal(procs[1].args.at(-1), "rtmp://dest.example/live/two");
    assert.equal(runner.state("test:a"), "running");
    assert.deepEqual(
      history.map((h) => [h.kind, h.message]),
      [["stopped", "Restarted: settings edited"]],
    );
  });

  test("repeated passes during a spec change's stop restart the Job exactly once", async (t) => {
    const { runner, decls, procs } = await setup(t);
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/two"));
    runner.reconcile();
    runner.reconcile();
    runner.reconcile();
    assert.deepEqual(procs[0].killSignals, ["SIGTERM"], "killed once");
    procs[0].exit();
    await sleep(20);
    runner.reconcile();
    await sleep(20);
    assert.equal(procs.length, 2, "one new process, never two");
    assert.equal(procs[0].exited, true);
    assert.equal(procs[1].exited, false);
  });

  test("a label change renames the Job without restarting it", async (t) => {
    const { runner, decls, procs } = await setup(t);
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one", "Old"));
    await runner.start("test:a");

    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one", "New"));
    runner.reconcile();
    await sleep(20);
    assert.deepEqual(procs[0].killSignals, []);
    assert.equal(procs.length, 1);
    assert.equal(runner.state("test:a"), "running");
  });

  test("two Jobs with the same destination never run at once", async (t) => {
    const { runner, decls, procs, liveOn } = await setup(t);
    const url = "rtmp://dest.example/live/shared-key";
    decls.set("test:a", decl("test:a", url));
    await runner.start("test:a");

    // A is being stopped but its process has not exited yet when B starts.
    decls.set("test:a", { ...decl("test:a", url), wanted: false });
    runner.stop("test:a");
    decls.set("test:b", decl("test:b", url));
    await runner.start("test:b");
    assert.equal(procs.length, 1, "B does not spawn while A still publishes");
    assert.equal(runner.state("test:b"), "waiting");
    assert.equal(liveOn(url), 1);

    procs[0].exit();
    await sleep(20);
    assert.equal(procs.length, 2);
    assert.equal(liveOn(url), 1);
    assert.equal(runner.state("test:b"), "running");
  });

  test("a deliberate stop is not a failure: no retry, no crash record", async (t) => {
    const { runner, decls, procs, history, events } = await setup(t);
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    decls.set("test:a", {
      ...decl("test:a", "rtmp://dest.example/live/one"),
      wanted: false,
    });
    runner.stop("test:a");
    procs[0].exit(255, null);
    await sleep(20);

    assert.equal(runner.stats("test:a").failures, 0);
    assert.equal(runner.state("test:a"), null);
    assert.deepEqual(
      history.map((h) => h.kind),
      ["stopped"],
    );
    assert.ok(!events.some((e) => e.event === "ffmpeg-retry-scheduled"));
  });

  test("an owner whose failure hook throws still gets its Job retried", async (t) => {
    const { runner, decls, procs, events, hooks } = await setup(t);
    hooks.onFailed = () => {
      throw new Error("owner bug");
    };
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    procs[0].exit(1, null);
    await flush();
    assert.equal(runner.state("test:a"), "retrying");
    const logged = events.find((e) => e.event === "job-owner-hook-failed");
    assert.equal(logged?.error, "owner bug");
    assert.equal(logged?.hook, "onFailed");
  });

  test("a History write that fails is logged and the Job is still retried", async (t) => {
    const { runner, decls, procs, events, hooks } = await setup(t);
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    hooks.historyError = "disk I/O error";
    procs[0].exit(1, null);
    await flush();
    assert.equal(runner.state("test:a"), "retrying");
    const logged = events.find((e) => e.event === "job-history-write-failed");
    assert.equal(logged?.testId, "a");
    assert.equal(logged?.kind, "crash");
    assert.equal(logged?.error, "disk I/O error");
  });

  test("a Job removed while it waits to retry is stopped and not retried", async (t) => {
    const { runner, decls, procs } = await setup(t);
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    procs[0].exit(1, null);
    await flush();
    assert.equal(runner.state("test:a"), "retrying");

    decls.delete("test:a");
    runner.reconcile();
    assert.equal(runner.state("test:a"), null);
    await sleep(900);
    assert.equal(procs.length, 1, "no retry after the Job was removed");
  });
});

describe("a Job whose own exit is the end of its work", () => {
  test("is no crash: a 'stopped' record, no failure hook, no retry, and the next spec starts at once", async (t) => {
    const { runner, decls, procs, history, events, hooks } = await setup(t);
    const failed: string[] = [];
    hooks.onFailed = (id) => failed.push(id);
    const order: string[] = [];
    hooks.onOwnExit = (id) => {
      // The owner changes what it wants here: the runner reads it only after.
      order.push(`hook sees ${runner.state(id) ?? "no state"}`);
      decls.set(id, decl(id, "rtmp://dest.example/live/next"));
      return "Video played to its end";
    };
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    procs[0].exit(0, null);
    await sleep(20);

    assert.deepEqual(order, ["hook sees running"]);
    assert.deepEqual(
      history.map((h) => [h.kind, h.message]),
      [["stopped", "Video played to its end"]],
    );
    assert.deepEqual(failed, []);
    assert.equal(runner.stats("test:a").failures, 0);
    assert.ok(!events.some((e) => e.event === "ffmpeg-retry-scheduled"));
    const exited = events.find((e) => e.event === "ffmpeg-exited");
    assert.equal(exited?.status, "stopped");
    assert.equal(exited?.finished, true);
    assert.equal(
      procs.length,
      2,
      "the spec the hook left starts without a back-off",
    );
    assert.equal(procs[1].args.at(-1), "rtmp://dest.example/live/next");
  });

  test("one that keeps finishing at once and is still wanted waits out the back-off, not a failure", async (t) => {
    const { runner, decls, procs, history, events, hooks } = await setup(t);
    const order: string[] = [];
    hooks.onOwnExit = () => {
      order.push(`hook after ${procs.length} starts`);
      return "done";
    };
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    procs[0].exit(0, null);
    await sleep(20);
    assert.equal(procs.length, 2, "the first finish starts the next at once");

    procs[1].exit(0, null);
    await sleep(20);
    assert.equal(procs.length, 2, "a second quick finish waits");
    const delayed = events.find(
      (e) => e.event === "job-finished-restart-delayed",
    );
    assert.equal(delayed?.finishes, 2);
    assert.ok(Number(delayed?.delayMs) > 0);
    await sleep(1100);
    assert.equal(procs.length, 3, "then starts after the first back-off step");
    assert.deepEqual(order, ["hook after 1 starts", "hook after 2 starts"]);
    assert.equal(runner.stats("test:a").failures, 0);
    assert.deepEqual(
      history.map((h) => h.kind),
      ["stopped", "stopped"],
    );
  });

  test("not wanted any more after the hook: nothing starts", async (t) => {
    const { runner, decls, procs, hooks } = await setup(t);
    hooks.onOwnExit = (id) => {
      decls.set(id, {
        ...decl(id, "rtmp://dest.example/live/one"),
        wanted: false,
      });
      return "done";
    };
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");
    procs[0].exit(0, null);
    await sleep(20);
    assert.equal(procs.length, 1);
    assert.equal(runner.state("test:a"), null);
  });

  test("a null note or a hook that throws is a crash; the hook hears of each exit", async (t) => {
    const { runner, decls, procs, history, events, hooks } = await setup(t);
    const seen: OwnExit[] = [];
    hooks.onOwnExit = (_id, exit) => {
      seen.push(exit);
      return null;
    };
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    procs[0].exit(0, null);
    await flush();
    assert.equal(runner.state("test:a"), "retrying", "the owner said null");

    await sleep(800);
    procs[1].exit(1, null);
    await flush();
    assert.deepEqual(seen, [
      { clean: true, stable: false },
      { clean: false, stable: false },
    ]);
    assert.equal(runner.state("test:a"), "retrying");

    hooks.onOwnExit = () => {
      throw new Error("owner bug");
    };
    await sleep(1600);
    procs[2].exit(0, null);
    await flush();
    assert.equal(runner.state("test:a"), "retrying");
    assert.equal(
      events.find((e) => e.event === "job-owner-hook-failed")?.hook,
      "onOwnExit",
    );
    assert.deepEqual(
      history.map((h) => h.kind),
      ["crash", "crash", "crash"],
    );
  });

  test("a failing one the owner ends keeps its stderr in the note, and the next work starts at once with no failures", async (t) => {
    const { runner, decls, procs, history, hooks } = await setup(t);
    hooks.onOwnExit = () => (procs.length < 2 ? null : "gave up");
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");
    procs[0].exit(1, null);
    await sleep(800);
    assert.equal(runner.stats("test:a").failures, 1);
    procs[1].stderr.write("Invalid data\n");
    await flush();
    procs[1].exit(1, null);
    await sleep(20);
    assert.equal(procs.length, 3, "no back-off");
    assert.equal(runner.stats("test:a").failures, 0);
    assert.deepEqual(
      history.map((h) => [h.kind, h.message]),
      [
        ["crash", "exit=1"],
        ["stopped", "gave up\nInvalid data"],
      ],
    );
  });
});

describe("Job exit", () => {
  // Node emits a process's 'exit' first and its 'close' (stdio drained) later; the
  // Job forgets its process only on 'close'.
  test("a stop between a process's exit and its close still completes", async (t) => {
    const { runner, decls, procs } = await setup(t);
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    procs[0].emit("exit", 0, null);
    decls.set("test:a", {
      ...decl("test:a", "rtmp://dest.example/live/one"),
      wanted: false,
    });
    const stopped = runner.stopAndWait("test:a").then(() => "stopped");
    await flush();
    procs[0].emit("close", 0, null);
    const result = await Promise.race([stopped, sleep(200).then(() => "hung")]);
    assert.equal(result, "stopped");
  });

  test("retire drops the restart that the stopped process's close scheduled", async (t) => {
    const { runner, decls, procs } = await setup(t);
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    await runner.start("test:a");

    // Still declared wanted when the process closes: retire must still win.
    const retired = runner.retire("test:a");
    procs[0].emit("exit", null, "SIGTERM");
    await flush();
    procs[0].emit("close", null, "SIGTERM");
    await retired;
    await sleep(20);
    assert.equal(procs.length, 1, "no new process after retire");
    assert.equal(runner.state("test:a"), null);
  });
});

describe("a Job that reads another Job", () => {
  test("a reader restarted with its upstream starts again at once, without waiting for the new upstream", async (t) => {
    const { runner, decls, procs, upstreams } = await setup(t);
    decls.set("test:enc", decl("test:enc", "rtmp://127.0.0.1/rendition/e"));
    decls.set("test:r", decl("test:r", "rtmp://dest.example/live/r"));
    upstreams.set("test:r", "test:enc");
    await runner.start("test:enc");
    procs[0].stdout.write("total_size=1000\n");
    await flush();
    await runner.start("test:r");
    assert.equal(procs.length, 2);

    // As SharedEncodes.restart: the reader first, then its upstream. SRS keeps
    // the new reader connected to the rendition through the new encode's
    // publish; waiting for the new encode's data kept the readers off air for
    // seconds after a switch to an input of another protocol.
    runner.restart("test:r", "Restarted with its encode", "encode restart");
    runner.restart("test:enc", "Restarted", "restart");
    procs[1].exit();
    await sleep(50);
    assert.equal(procs.length, 3, "the reader starts again at once");
    assert.equal(procs[2].args.at(-1), "rtmp://dest.example/live/r");

    procs[0].exit();
    await sleep(50);
    assert.equal(procs.length, 4, "the upstream starts again");
    assert.equal(procs[3].args.at(-1), "rtmp://127.0.0.1/rendition/e");
    assert.equal(runner.state("test:r"), "running", "one reader process");
  });
});

describe("reconcile", () => {
  test("a Job wanted since the first pass but idle is started by the next pass", async (t) => {
    const { runner, decls, procs, flags } = await setup(t);
    flags.direct = true;
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    runner.reconcile();
    await sleep(20);
    assert.equal(
      procs.length,
      0,
      "the first pass only learns the declarations",
    );

    runner.reconcile();
    await sleep(20);
    assert.equal(procs.length, 1);
    runner.reconcile();
    await sleep(20);
    assert.equal(procs.length, 1, "never a second process");
  });

  test("a Job whose start failed is left to the backstop, not retried on every pass", async (t) => {
    const { runner, decls, events, hooks } = await setup(t);
    hooks.planError = "bad destination";
    decls.set("test:a", decl("test:a", "rtmp://dest.example/live/one"));
    runner.reconcile();
    runner.reconcile();
    await sleep(20);
    runner.reconcile();
    await sleep(20);
    runner.reconcile();
    await sleep(20);
    const failed = events.filter((e) => e.event === "job-start-failed");
    assert.equal(failed.length, 1);
  });
});

describe("recovery of a Job that reports no total_size", () => {
  test("a segment-writing Job that runs steadily recovers by its media time", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const { decls, procs, recovered, runner, flags } = await setup(t);
    flags.direct = true;
    const d = decl("test:a", "file:/media/a.ts");
    d.currentErrorAtMs = 500_000;
    decls.set("test:a", d);
    await runner.start("test:a");
    procs[0].stdout.write("total_size=N/A\nout_time_ms=N/A\n");
    // Under the stall limit, then past the stable run.
    t.mock.timers.tick(40_000);
    await sleep(40);
    procs[0].stdout.write("total_size=N/A\nout_time_ms=1000000\n");
    await sleep(40);
    assert.deepEqual(recovered, [], "not yet a stable run");
    t.mock.timers.tick(30_000);
    await sleep(40);
    assert.deepEqual(recovered.slice(0, 1), ["test:a"]);
  });
});

describe("output position warning", () => {
  test("warns while data is written but the position stands still, until it moves", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const { decls, procs, history, events, runner, flags } = await setup(t);
    flags.direct = true;
    decls.set("test:a", decl("test:a", "x"));
    await runner.start("test:a");
    const report = async (size: number, outTimeUs: number) => {
      procs[0].stdout.write(`total_size=${size}\nout_time_ms=${outTimeUs}\n`);
      await sleep(40);
    };
    const reason = () => runner.stats("test:a").warningReason;
    await report(1000, 1_000_000);

    // Nothing written at all: that is a stall, which the stall watchdog owns.
    t.mock.timers.tick(31_000);
    await sleep(40);
    assert.equal(reason(), null);
    assert.equal(runner.takeInputFault(1), false);

    // A trickle of data with the position where it was.
    await report(1100, 1_000_000);
    assert.match(String(reason()), /Stopped moving forward/);
    assert.equal(runner.stats("test:a").warningSinceMs, 1_000_000);
    assert.equal(procs.length, 1, "a warning only, no restart");
    assert.equal(runner.takeInputFault(1), true, "the input is probed again");

    await report(2000, 2_000_000);
    assert.equal(reason(), null);
    const kinds = events
      .filter((e) => e.event.startsWith("ffmpeg-warning-"))
      .map((e) => `${e.event} ${String(e.kind)}`);
    assert.deepEqual(kinds, [
      "ffmpeg-warning-started position",
      "ffmpeg-warning-ended position",
    ]);
    assert.match(String(history.at(-1)?.message), /Stopped moving forward/);
  });
});

describe("FFmpegs a previous instance left running", () => {
  test("each of ours is asked to end once, no other process is, and a failure is recorded", async (t) => {
    const FFMPEG = "/nonexistent/bunryu-test-ffmpeg";
    const pull = "rtmp://127.0.0.1/live/in";
    const push = "rtmp://127.0.0.1/live/out";
    const running: Record<string, string[]> = {
      "101": [FFMPEG, ...buildFfmpegArgs(pull, push, "copy")],
      "102": [FFMPEG, ...buildSwitcherArgs(pull, push, 0)],
      "103": [
        FFMPEG,
        ...buildSwitcherFileArgs(
          { file: "/media/slate.mp4", loop: true, startSec: 0 },
          push,
          0,
        ),
      ],
      "104": [FFMPEG, ...buildRecordingArgs(pull, "/media/rec.ts", 0)],
      // Not ours: someone's own FFmpeg on the same binary, and another binary.
      "105": [FFMPEG, "-i", pull, "-progress", "pipe:1", "-f", "null", "-"],
      "106": ["/usr/bin/other", ...buildFfmpegArgs(pull, push, "copy")],
      // Ours, but gone before the signal, and one that may not be signalled.
      "107": [FFMPEG, ...buildFfmpegArgs(pull, push, "copy")],
      "108": [FFMPEG, ...buildRecordingArgs(pull, "/media/rec2.ts", 0)],
    };
    const { readdirSync, readFileSync } = fs;
    t.mock.method(fs, "readdirSync", ((dir: string, ...rest: []) =>
      dir === "/proc"
        ? [...Object.keys(running), "self"]
        : readdirSync(dir, ...rest)) as typeof fs.readdirSync);
    t.mock.method(fs, "readFileSync", ((file: string, ...rest: []) => {
      const pid = /^\/proc\/(\d+)\/cmdline$/.exec(String(file))?.[1];
      return pid ? `${running[pid].join("\0")}\0` : readFileSync(file, ...rest);
    }) as typeof fs.readFileSync);
    const signals: string[] = [];
    t.mock.method(process, "kill", (pid: number, signal: string) => {
      signals.push(`${pid} ${signal}`);
      const code = { 107: "ESRCH", 108: "EPERM" }[pid];
      if (code) throw Object.assign(new Error(`kill ${code}`), { code });
      return true;
    });

    const { events } = await setup(t);

    assert.deepEqual(signals.sort(), [
      "101 SIGTERM",
      "102 SIGTERM",
      "103 SIGTERM",
      "104 SIGTERM",
      "107 SIGTERM",
      "108 SIGTERM",
    ]);
    assert.deepEqual(events, [
      {
        event: "ffmpeg-orphan-killed",
        pid: 101,
        kind: "output or shared encode",
      },
      { event: "ffmpeg-orphan-killed", pid: 102, kind: "Switcher" },
      { event: "ffmpeg-orphan-killed", pid: 103, kind: "Switcher" },
      { event: "ffmpeg-orphan-killed", pid: 104, kind: "recording" },
      {
        event: "ffmpeg-orphan-signal-failed",
        pid: 108,
        kind: "recording",
        error: "kill EPERM",
      },
    ]);
  });
});
