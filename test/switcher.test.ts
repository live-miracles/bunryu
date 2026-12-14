import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, type TestContext, test } from "node:test";
import type { InputProtocol } from "../src/services/inputState.ts";
import {
  createSwitcher,
  type SwitcherProcess,
} from "../src/services/switcher.ts";
import type { Output, Pipeline, PipelineInput } from "../src/types.ts";

const SEC = 1000;
const KEY = "key01_0123456789abcdef0123456789abcdef";

const flush = () => new Promise((resolve) => setImmediate(resolve));

// A Switcher FFmpeg the test ends itself, like the ManualExitFfmpeg of the output tests.
class FakeProcess extends EventEmitter {
  readonly pid: number;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: string[] = [];
  closed = false;
  // When set, a SIGTERM ends the process by itself, as FFmpeg does.
  exitOnTerm = false;
  readonly args: string[];
  constructor(args: string[], pid: number) {
    super();
    this.args = args;
    this.pid = pid;
  }
  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (signal === "SIGKILL" || this.exitOnTerm)
      this.exit(null, signal === "SIGKILL" ? "SIGKILL" : "SIGTERM");
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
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

function setup(
  t: TestContext,
  { backup = true, onAir = "main" as PipelineInput, exitOnTerm = true } = {},
) {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
  const clock = { now: 1_000_000 };
  const pipeline: Pipeline = {
    id: 1,
    name: "One",
    streamKey: KEY,
    groupId: null,
    backup,
    autoSwitch: false,
    onAir,
  };
  const outputs: Pick<Output, "desiredState">[] = [];
  const logs: { event: string; message: string }[] = [];
  const events: ({ event: string } & Record<string, unknown>)[] = [];
  const procs: FakeProcess[] = [];
  let present = true;
  let spawnThrows: Error | null = null;
  let mismatch: string | null = null;
  // How often the health poll has looked at SRS (PipelineInputs.observations).
  let polls = 0;
  const live = new Map<PipelineInput, InputProtocol>([
    ["main", "rtmp"],
    ["backup", "rtmp"],
  ]);
  const switcher = createSwitcher({
    db: {
      getPipeline: (id) =>
        present && id === pipeline.id ? pipeline : undefined,
      listPipelines: () => (present ? [pipeline] : []),
      setPipelineOnAir: (id, to) => {
        pipeline.onAir = to;
        return id === pipeline.id ? pipeline : null;
      },
      listOutputsForPipeline: () => outputs as Output[],
      appendPipelineLog: (_id, event, message) => logs.push({ event, message }),
    },
    inputs: {
      isLive: (_id, input) => live.has(input),
      getProtocol: (_id, input) => live.get(input) ?? null,
      mismatch: () => mismatch,
      observations: () => polls,
    },
    urls: {
      pull: (name, protocol) => `${protocol}://pull/${name}`,
      publish: (name, protocol) => `${protocol}://publish/${name}`,
    },
    spawn: (args): SwitcherProcess => {
      if (spawnThrows) throw spawnThrows;
      const proc = new FakeProcess(args, 100 + procs.length);
      proc.exitOnTerm = exitOnTerm;
      procs.push(proc);
      return proc;
    },
    now: () => clock.now,
    diagnostics: {
      event: (event, fields = {}) => events.push({ event, ...fields }),
      close: async () => {},
    },
  });
  return {
    switcher,
    pipeline,
    outputs,
    logs,
    events,
    procs,
    live,
    clock,
    setMismatch: (value: string | null) => {
      mismatch = value;
    },
    deletePipeline: () => {
      present = false;
    },
    failSpawn: (error: Error | null) => {
      spawnThrows = error;
    },
    // The health poll looks at SRS (`live` is what it sees), then a pass runs.
    async poll() {
      polls++;
      await this.settle();
    },
    // Processes that have not ended.
    alive: () => procs.filter((p) => !p.closed),
    // Reconcile and let the stop and start steps that awaited an exit finish.
    async settle() {
      await switcher.reconcile();
      await flush();
      await switcher.reconcile();
      await flush();
    },
    warnings,
  };
}

describe("Switcher: what runs", () => {
  test("starts one Switcher on the on-air input, reading its name and publishing the plain key", async (t) => {
    const { settle, procs } = setup(t);
    await settle();
    assert.equal(procs.length, 1);
    assert.equal(procs[0].inputUrl, `rtmp://pull/${KEY}_main`);
    assert.equal(procs[0].publishUrl, `rtmp://publish/${KEY}`);
    assert.equal(procs[0].offset, 0);
    await settle();
    assert.equal(procs.length, 1, "a second pass starts nothing more");
  });

  test("tells the protocol it publishes the plain key with, from its last process, until backup is off", async (t) => {
    const h = setup(t, { onAir: "backup" });
    assert.equal(h.switcher.publishProtocol(1), null, "nothing started yet");
    h.live.set("backup", "srt");
    await h.settle();
    assert.equal(h.switcher.publishProtocol(1), "srt");
    h.live.delete("backup");
    await h.settle();
    assert.equal(h.switcher.publishProtocol(1), "srt", "kept while idle");
    h.pipeline.backup = false;
    await h.settle();
    assert.equal(h.switcher.publishProtocol(1), null);
  });

  test("starts on the backup input when that is on air, over its protocol", async (t) => {
    const { settle, procs, live } = setup(t, { onAir: "backup" });
    live.set("backup", "srt");
    await settle();
    assert.equal(procs[0].inputUrl, `srt://pull/${KEY}_backup`);
    assert.equal(procs[0].publishUrl, `srt://publish/${KEY}`);
  });

  test("runs nothing while backup is off or the on-air input is not publishing", async (t) => {
    const off = setup(t, { backup: false });
    await off.settle();
    assert.equal(off.procs.length, 0);

    const down = setup(t);
    down.live.delete("main");
    await down.settle();
    assert.equal(down.procs.length, 0);
    down.live.set("main", "rtmp");
    await down.settle();
    assert.equal(down.procs.length, 1, "starts when the input appears");
  });

  test("the input going away, or backup turned off, stops it without a failure", async (t) => {
    const h = setup(t);
    await h.settle();
    h.live.delete("main");
    await h.settle();
    assert.deepEqual(h.procs[0].signals, ["SIGTERM"]);
    assert.equal(h.switcher.status(h.pipeline)?.failures, 0);
    assert.equal(h.switcher.status(h.pipeline)?.state, "idle");
    assert.equal(
      h.logs.some((l) => l.event === "switcher_failed"),
      false,
    );

    h.live.set("main", "rtmp");
    await h.settle();
    assert.equal(h.alive().length, 1);
    h.pipeline.backup = false;
    await h.settle();
    assert.equal(h.alive().length, 0);
    assert.equal(h.switcher.status(h.pipeline), null);
  });
});

describe("Switcher: switching", () => {
  test("the old process is gone before the new one starts", async (t) => {
    const h = setup(t, { exitOnTerm: false });
    await h.settle();
    const result = h.switcher.requestSwitch(1, "backup", false);
    assert.equal(result.ok, true);
    assert.equal(h.pipeline.onAir, "backup");

    await h.settle();
    assert.deepEqual(h.procs[0].signals, ["SIGTERM"]);
    assert.equal(h.procs.length, 1, "nothing starts while the old one runs");
    assert.equal(h.switcher.status(h.pipeline)?.state, "switching");

    h.clock.now += 2 * SEC;
    h.procs[0].exit(0);
    await h.settle();
    assert.equal(h.procs.length, 2);
    assert.equal(h.procs[1].inputUrl, `rtmp://pull/${KEY}_backup`);
    assert.equal(h.procs[1].offset, 2, "seconds since the pipeline's epoch");
    assert.equal(h.alive().length, 1);
  });

  test("an old process that ignores SIGTERM is killed after five seconds, and the new one waits for that", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = setup(t, { exitOnTerm: false });
    await h.settle();
    h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    assert.equal(h.procs.length, 1);
    t.mock.timers.tick(5 * SEC);
    assert.deepEqual(h.procs[0].signals, ["SIGTERM", "SIGKILL"]);
    await h.settle();
    assert.equal(h.procs.length, 2);
  });

  test("a switch asked for while another is in progress: the last one wins and two never run at once", async (t) => {
    const h = setup(t, { exitOnTerm: false });
    await h.settle();
    h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    // Back to main before the first swap has finished.
    h.switcher.requestSwitch(1, "main", false);
    await h.settle();
    assert.equal(h.procs.length, 1);
    h.procs[0].exit(0);
    await h.settle();
    assert.equal(h.procs.length, 2);
    assert.equal(h.procs[1].inputUrl, `rtmp://pull/${KEY}_main`);
    assert.equal(h.alive().length, 1);
    assert.equal(h.pipeline.onAir, "main");

    // And on again, while the new one is starting.
    h.switcher.requestSwitch(1, "backup", false);
    h.switcher.requestSwitch(1, "main", false);
    h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    h.procs[1].exit(0);
    await h.settle();
    assert.equal(h.alive().length, 1);
    assert.equal(h.procs.at(-1)?.inputUrl, `rtmp://pull/${KEY}_backup`);
  });

  test("the process dying on its own as the switch is asked for does not block the swap", async (t) => {
    const h = setup(t, { exitOnTerm: false });
    await h.settle();
    h.procs[0].exit(1);
    h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    assert.equal(
      h.procs.length,
      2,
      "no wait for the back-off of the old input",
    );
    assert.equal(h.procs[1].inputUrl, `rtmp://pull/${KEY}_backup`);
    assert.equal(h.alive().length, 1);
  });

  test("the new Switcher dying right after a switch is restarted with back-off, never in parallel", async (t) => {
    const h = setup(t);
    await h.settle();
    h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    assert.equal(h.procs.length, 2);
    h.procs[1].exit(1);
    await h.poll();
    assert.equal(h.procs.length, 2, "waits out the back-off");
    assert.equal(h.switcher.status(h.pipeline)?.state, "retrying");
    h.clock.now += 1 * SEC;
    await h.settle();
    assert.equal(h.procs.length, 3);
    assert.equal(h.procs[2].inputUrl, `rtmp://pull/${KEY}_backup`);
    assert.equal(h.alive().length, 1);
  });

  test("shutdown during a switch kills the process and starts nothing after it", async (t) => {
    const h = setup(t, { exitOnTerm: false });
    await h.settle();
    h.switcher.requestSwitch(1, "backup", false);
    await h.settle();
    h.switcher.shutdown();
    assert.deepEqual(h.procs[0].signals, ["SIGTERM", "SIGKILL"]);
    await h.settle();
    assert.equal(h.procs.length, 1);
    assert.equal(h.switcher.requestSwitch(1, "main", false).ok, true);
    await h.settle();
    assert.equal(h.procs.length, 1, "even for a switch asked for later");
  });

  test("a switch records the pipeline log, diagnostics and History, and marks the swap", async (t) => {
    const h = setup(t);
    await h.settle();
    h.clock.now += 5 * SEC;
    assert.equal(h.switcher.swapAgeMs(1), null);
    h.switcher.requestSwitch(1, "backup", false);
    assert.equal(h.switcher.swapAgeMs(1), 0);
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
    const kinds = h.switcher.history(1).map((e) => e.kind);
    assert.deepEqual(kinds, ["started", "switched", "stopped", "started"]);
    assert.ok(
      JSON.stringify(h.switcher.history(1)).includes(KEY) === false,
      "no stream key in History",
    );
  });

  test("the epoch restarts after a minute with no Switcher", async (t) => {
    const h = setup(t);
    await h.settle();
    h.clock.now += 100 * SEC;
    h.live.delete("main");
    await h.settle();
    h.clock.now += 61 * SEC;
    h.live.set("main", "rtmp");
    await h.settle();
    assert.equal(h.procs[1].offset, 0);
  });
});

describe("Switcher: the switch request", () => {
  test("refuses with backup off, an unknown pipeline and an input that is not publishing", (t) => {
    const off = setup(t, { backup: false });
    assert.deepEqual(off.switcher.requestSwitch(1, "backup", false), {
      ok: false,
      reason: "backup-off",
      error: "Backup input is off for this pipeline",
      outputsRestart: false,
    });
    assert.deepEqual(off.switcher.requestSwitch(9, "backup", false), {
      ok: false,
      reason: "not-found",
      error: "Pipeline not found",
      outputsRestart: false,
    });

    const down = setup(t);
    down.live.delete("backup");
    assert.deepEqual(down.switcher.requestSwitch(1, "backup", false), {
      ok: false,
      reason: "not-publishing",
      error: "The backup input is not publishing",
      outputsRestart: false,
    });
    assert.equal(down.pipeline.onAir, "main");
  });

  test("asking for the input already on air changes nothing", async (t) => {
    const h = setup(t);
    await h.settle();
    const result = h.switcher.requestSwitch(1, "main", false);
    assert.deepEqual(result, {
      ok: true,
      switched: false,
      from: "main",
      to: "main",
      outputsRestart: false,
    });
    assert.equal(h.switcher.swapAgeMs(1), null);
    assert.equal(h.logs.length, 0);
  });

  test("inputs that differ restart running outputs once confirmed, and the answer says so", async (t) => {
    const h = setup(t);
    h.outputs.push({ desiredState: "running" });
    h.setMismatch("Main and Backup differ");
    await h.settle();

    const refused = h.switcher.requestSwitch(1, "backup", false);
    assert.deepEqual(refused, {
      ok: false,
      reason: "needs-confirmation",
      error:
        "Main and Backup differ. Switching restarts the running outputs: confirm to switch",
      outputsRestart: true,
    });
    assert.equal(h.pipeline.onAir, "main", "nothing changed");
    assert.equal(h.switcher.swapAgeMs(1), null);

    const done = h.switcher.requestSwitch(1, "backup", true);
    assert.equal(done.ok && done.outputsRestart, true);
    assert.equal(h.pipeline.onAir, "backup");
    assert.match(h.logs.at(-1)?.message ?? "", /restart/);
  });

  test("no running output, or inputs that match, need no confirmation", async (t) => {
    const h = setup(t);
    h.outputs.push({ desiredState: "stopped" });
    h.setMismatch("Main and Backup differ");
    const stopped = h.switcher.requestSwitch(1, "backup", false);
    assert.equal(stopped.ok && stopped.outputsRestart, false);

    const same = setup(t);
    same.outputs.push({ desiredState: "running" });
    const result = same.switcher.requestSwitch(1, "backup", false);
    assert.equal(result.ok && result.outputsRestart, false);
  });
});

describe("Switcher: automatic switches", () => {
  test("an automatic switch is marked as one, with its reason, in the History, the log and the diagnostics", async (t) => {
    const h = setup(t);
    await h.settle();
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
    assert.equal(h.pipeline.onAir, "backup");
    assert.equal(h.switcher.swapAgeMs(1), 0);
    assert.equal(
      h.switcher.history(1).find((e) => e.kind === "switched")?.message,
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

  test("an operator's switch is not marked automatic", async (t) => {
    const h = setup(t);
    await h.settle();
    h.switcher.requestSwitch(1, "backup", false);
    assert.equal(h.logs.at(-1)?.event, "switched");
    assert.equal(
      h.events.find((e) => e.event === "switcher-switched")?.automatic,
      false,
    );
  });

  test("an automatic switch never confirms a restart of the outputs on its own", async (t) => {
    const h = setup(t);
    h.outputs.push({ desiredState: "running" });
    h.setMismatch("Main and Backup differ");
    const result = h.switcher.requestAutoSwitch(
      1,
      "backup",
      "Main stopped publishing",
    );
    assert.equal(result.ok, false);
    assert.equal(h.pipeline.onAir, "main");
  });
});

describe("Switcher: failures and restarts", () => {
  test("a crash is restarted after a back-off that grows to 16 s, and each one is recorded", async (t) => {
    const h = setup(t);
    await h.settle();
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const proc = h.alive()[0];
      proc.stderr.write(`boom ${i}\n`);
      await flush();
      proc.exit(1);
      await h.poll();
      const retryAt = h.switcher.status(h.pipeline)?.nextRetryAtMs ?? 0;
      delays.push(retryAt - h.clock.now);
      h.clock.now = retryAt - 1;
      await h.settle();
      assert.equal(h.alive().length, 0, "not before the delay");
      h.clock.now = retryAt;
      await h.settle();
      assert.equal(h.alive().length, 1);
    }
    assert.deepEqual(
      delays,
      [1, 2, 4, 8, 16, 16].map((s) => s * SEC),
    );
    const history = h.switcher.history(1);
    assert.equal(history.filter((e) => e.kind === "exited").length, 6);
    assert.match(
      history.find((e) => e.kind === "exited")?.message ?? "",
      /code 1.*boom 0/s,
    );
    assert.equal(h.switcher.status(h.pipeline)?.failures, 6);
    // One pipeline log line for the whole streak.
    assert.equal(h.logs.filter((l) => l.event === "switcher_failed").length, 1);
    assert.equal(
      h.events.filter((e) => e.event === "switcher-exited").length,
      6,
    );
  });

  test("the on-air input dropping ends the process without a failure, a log line, a swap mark or a back-off", async (t) => {
    const h = setup(t);
    await h.settle();
    // The encoder is gone: FFmpeg reads the end of its input and exits, before the poll
    // has looked at SRS again.
    h.live.delete("main");
    h.procs[0].exit(0);
    await h.poll();
    const status = h.switcher.status(h.pipeline);
    assert.equal(status?.failures, 0);
    assert.equal(status?.state, "idle");
    assert.equal(h.logs.filter((l) => l.event === "switcher_failed").length, 0);
    assert.equal(
      h.events.filter((e) => e.event === "switcher-exited").length,
      0,
    );
    assert.equal(h.warnings.length, 0, "no error line for an input that left");
    assert.equal(
      h.switcher.swapAgeMs(1),
      null,
      "the input's drop is not hidden",
    );
    assert.equal(h.switcher.history(1).at(-1)?.kind, "stopped");

    h.live.set("main", "rtmp");
    await h.settle();
    assert.equal(h.alive().length, 1, "starts as soon as the input publishes");
  });

  test("an exit is told from an input drop by the next look at SRS, and only then restarted or left idle", async (t) => {
    const h = setup(t);
    await h.settle();
    h.procs[0].exit(0);
    await h.settle();
    // SRS has not been looked at since: the input still seems to publish.
    assert.equal(h.alive().length, 0, "nothing restarts on a stale reading");
    assert.equal(h.switcher.status(h.pipeline)?.failures, 0, "not yet judged");
    assert.equal(
      h.switcher.swapAgeMs(1),
      0,
      "the plain key's gap is held while the input still publishes",
    );

    h.live.delete("main");
    assert.equal(
      h.switcher.swapAgeMs(1),
      null,
      "the poll that sees the input gone ends the hold at once",
    );
    await h.poll();
    assert.equal(h.switcher.status(h.pipeline)?.failures, 0);
    assert.equal(h.switcher.status(h.pipeline)?.state, "idle");
  });

  test("a run of a minute ends the streak and says it recovered", async (t) => {
    const h = setup(t);
    await h.settle();
    h.alive()[0].exit(1);
    await h.poll();
    h.clock.now += 1 * SEC;
    await h.settle();
    h.clock.now += 59 * SEC;
    await h.settle();
    assert.equal(h.switcher.status(h.pipeline)?.failures, 1);
    h.clock.now += 1 * SEC;
    await h.settle();
    assert.equal(h.switcher.status(h.pipeline)?.failures, 0);
    assert.equal(h.logs.at(-1)?.event, "switcher_recovered");

    // The next crash is a new streak with its own line and the first delay.
    h.alive()[0].exit(1);
    await h.poll();
    assert.equal(h.logs.at(-1)?.event, "switcher_failed");
    assert.equal(
      (h.switcher.status(h.pipeline)?.nextRetryAtMs ?? 0) - h.clock.now,
      1 * SEC,
    );
  });

  test("a crash marks a swap, so the plain key's gap is held like a switch", async (t) => {
    const h = setup(t);
    await h.settle();
    h.clock.now += 30 * SEC;
    h.alive()[0].exit(1);
    await h.poll();
    assert.equal(h.switcher.swapAgeMs(1), 0);
  });

  test("spawn throwing is a failure with back-off, not a crash of the service", async (t) => {
    const h = setup(t);
    h.failSpawn(new Error("spawn ENOENT"));
    await h.settle();
    assert.equal(h.procs.length, 0);
    const status = h.switcher.status(h.pipeline);
    assert.equal(status?.state, "retrying");
    assert.equal(status?.failures, 1);
    assert.match(status?.lastError ?? "", /ENOENT/);
    assert.equal(h.switcher.history(1).at(-1)?.kind, "start-failed");

    h.failSpawn(null);
    h.clock.now += 1 * SEC;
    await h.settle();
    assert.equal(h.alive().length, 1);
  });

  test("the stream key and passphrase never reach History or diagnostics", async (t) => {
    const h = setup(t);
    await h.settle();
    const proc = h.alive()[0];
    proc.stderr.write(
      `Error opening rtmp://127.0.0.1/live/${KEY}_main?x passphrase=sekrit&pbkeylen=16\n`,
    );
    await flush();
    proc.exit(1);
    await h.poll();
    const text = JSON.stringify([h.switcher.history(1), h.events, h.logs]);
    assert.ok(!text.includes(KEY.slice(6)));
    assert.ok(!text.includes("sekrit"));
    assert.match(text, /key01_<redacted>/);
  });

  test("restart replaces the process on the same input, marks a swap and restarts nothing else", async (t) => {
    const h = setup(t);
    await h.settle();
    h.clock.now += 3 * SEC;
    assert.equal(h.switcher.restart(1, "restarted by the operator"), true);
    await h.settle();
    assert.equal(h.procs.length, 2);
    assert.deepEqual(h.procs[0].signals, ["SIGTERM"]);
    assert.equal(h.procs[1].inputUrl, `rtmp://pull/${KEY}_main`);
    assert.equal(h.alive().length, 1);
    assert.equal(h.switcher.swapAgeMs(1), 0);
    assert.equal(h.switcher.status(h.pipeline)?.failures, 0);
    assert.equal(h.switcher.status(h.pipeline)?.starts, 2);
    assert.equal(h.logs.at(-1)?.event, "switcher_restarted");
    assert.equal(h.switcher.restart(9, "x"), false);
  });

  test("restart while waiting out a back-off starts at once", async (t) => {
    const h = setup(t);
    await h.settle();
    h.alive()[0].exit(1);
    await h.poll();
    assert.equal(h.alive().length, 0);
    h.switcher.restart(1, "restarted by the operator");
    await h.settle();
    assert.equal(h.alive().length, 1);
  });

  test("History keeps the latest 20 entries", async (t) => {
    const h = setup(t);
    await h.settle();
    for (let i = 0; i < 15; i++) {
      h.switcher.requestSwitch(1, i % 2 === 0 ? "backup" : "main", false);
      await h.settle();
    }
    assert.equal(h.switcher.history(1).length, 20);
  });

  test("a deleted pipeline's process is stopped and forgotten", async (t) => {
    const h = setup(t);
    await h.settle();
    h.deletePipeline();
    await h.settle();
    assert.equal(h.alive().length, 0);
    assert.deepEqual(h.switcher.history(1), []);
  });
});
