import assert from "node:assert/strict";
import { describe, type TestContext, test } from "node:test";
import {
  AUTO_SWITCH_ALERT_MS,
  AUTO_SWITCH_DOWN_MS,
  AUTO_SWITCH_MIN_SPACING_MS,
  createAutoSwitch,
} from "../src/services/autoSwitch.ts";
import type { ProbeResult } from "../src/services/mediaProbe.ts";
import type { InputProtocol } from "../src/services/inputState.ts";
import type { ProbeStatus } from "../src/services/probeScheduler.ts";
import type { SwitchResult } from "../src/services/switcher.ts";
import type { Pipeline, PipelineInput } from "../src/types.ts";

const SEC = 1000;
const POLL_MS = 5 * SEC;

function probeOf(width = 1920, sampleRate = 48000): ProbeStatus {
  const result: ProbeResult = {
    video: {
      codec: "h264",
      profile: "High",
      level: "4.0",
      width,
      height: 1080,
    },
    audio: null,
    audioTracks: [
      {
        index: 0,
        codec: "aac",
        sampleRate,
        channels: 2,
        profile: "LC",
        language: null,
        title: null,
        pid: null,
      },
    ],
  };
  return {
    result,
    startedAt: 0,
    checkedAt: 0,
    ok: true,
    error: null,
    failedAttempts: 0,
    failingSince: null,
  };
}

interface InputFixture {
  live: boolean;
  protocol: InputProtocol | null;
  probe: ProbeStatus | null;
}

function setup(t: TestContext, over: Partial<Pipeline> = {}) {
  t.mock.method(console, "error", () => {});
  const clock = { now: 10_000_000 };
  const pipeline: Pipeline = {
    id: 1,
    name: "One",
    streamKey: "key01_0123456789abcdef0123456789abcdef",
    groupId: null,
    backup: true,
    autoSwitch: true,
    onAir: "main",
    ...over,
  };
  const inputs: Record<PipelineInput, InputFixture> = {
    main: { live: true, protocol: "rtmp", probe: probeOf() },
    backup: { live: true, protocol: "rtmp", probe: probeOf() },
  };
  const switches: { to: PipelineInput; reason: string }[] = [];
  const logs: { event: string; message: string }[] = [];
  const events: ({ event: string } & Record<string, unknown>)[] = [];
  let result: SwitchResult | "throw" | null = null;
  const autoSwitch = createAutoSwitch({
    db: {
      appendPipelineLog: (_id, event, message) => logs.push({ event, message }),
    },
    inputs: {
      status: (_pipeline, input) => inputs[input],
    },
    switcher: {
      requestAutoSwitch: (_id, to, reason) => {
        switches.push({ to, reason });
        if (result === "throw") throw new Error("db is locked");
        if (result) return result;
        const from = pipeline.onAir;
        pipeline.onAir = to;
        return { ok: true, switched: true, from, to, outputsRestart: false };
      },
    },
    now: () => clock.now,
    diagnostics: {
      event: (event, fields = {}) => events.push({ event, ...fields }),
      close: async () => {},
    },
  });
  return {
    autoSwitch,
    pipeline,
    inputs,
    switches,
    logs,
    events,
    clock,
    alerts: () => autoSwitch.alerts(1, clock.now),
    setResult: (value: SwitchResult | "throw" | null) => {
      result = value;
    },
    // One health poll: time passes, then the pipeline is looked at.
    poll(advanceMs = POLL_MS, srsReachable = true) {
      clock.now += advanceMs;
      autoSwitch.evaluate(pipeline, srsReachable);
    },
    // Polls until `ms` have passed, as the health poll would.
    pollFor(ms: number) {
      for (let spent = 0; spent < ms; spent += POLL_MS) this.poll();
    },
  };
}

describe("auto-switch: when the on-air input is down", () => {
  test("switches to the backup once the main input has been seen down on two polls", (t) => {
    const h = setup(t);
    h.poll();
    h.inputs.main.live = false;
    h.poll();
    assert.deepEqual(h.switches, [], "the first poll that sees it down waits");
    h.poll();
    assert.deepEqual(h.switches, [
      { to: "backup", reason: "Main stopped publishing" },
    ]);
    assert.equal(h.pipeline.onAir, "backup");
  });

  test("switches back to the main input when the backup is on air and drops", (t) => {
    const h = setup(t, { onAir: "backup" });
    h.inputs.backup.live = false;
    h.poll();
    h.poll();
    assert.deepEqual(h.switches, [
      { to: "main", reason: "Backup stopped publishing" },
    ]);
  });

  test("the wait is shorter than one poll interval, so it means two polls", () => {
    assert.ok(AUTO_SWITCH_DOWN_MS > 0 && AUTO_SWITCH_DOWN_MS < POLL_MS);
  });

  test("an input that comes back before the next poll is no reason to switch", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.poll();
    h.inputs.main.live = true;
    h.poll();
    h.inputs.main.live = false;
    h.poll();
    assert.deepEqual(h.switches, [], "the wait starts over");
    h.poll();
    assert.equal(h.switches.length, 1);
  });

  test("an SRS that cannot be reached restarts the wait", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.poll();
    h.poll(POLL_MS, false);
    h.poll();
    assert.deepEqual(h.switches, []);
    h.poll();
    assert.equal(h.switches.length, 1);
  });

  test("never switches only because the other input came back while the on-air one is fine", (t) => {
    const h = setup(t);
    h.inputs.backup.live = false;
    h.pollFor(60 * SEC);
    h.inputs.backup.live = true;
    h.pollFor(60 * SEC);
    assert.deepEqual(h.switches, []);
    assert.equal(h.pipeline.onAir, "main");
  });
});

describe("auto-switch: the other input is not usable", () => {
  test("not publishing: nothing, and nothing is reported (both down is the usual input-down alert)", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.inputs.backup.live = false;
    h.pollFor(60 * SEC);
    assert.deepEqual(h.switches, []);
    assert.deepEqual(h.logs, []);
    assert.deepEqual(h.alerts(), []);
  });

  test("still probing, or its probe fails: nothing, until the probe passes", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.inputs.backup.probe = null;
    h.pollFor(30 * SEC);
    h.inputs.backup.probe = { ...probeOf(), ok: false, result: null };
    h.pollFor(30 * SEC);
    assert.deepEqual(h.switches, []);
    h.inputs.backup.probe = probeOf();
    h.poll();
    assert.equal(h.switches.length, 1, "it has been down long enough already");
  });

  test("the other input going down in the meantime cancels it", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.poll();
    h.inputs.backup.live = false;
    h.pollFor(30 * SEC);
    assert.deepEqual(h.switches, []);
  });
});

describe("auto-switch: when it does not run", () => {
  test("autoSwitch off: never", (t) => {
    const h = setup(t, { autoSwitch: false });
    h.inputs.main.live = false;
    h.pollFor(60 * SEC);
    assert.deepEqual(h.switches, []);
    assert.deepEqual(h.logs, []);
  });

  test("backup off: never, even with the setting on", (t) => {
    const h = setup(t, { backup: false });
    h.inputs.main.live = false;
    h.pollFor(60 * SEC);
    assert.deepEqual(h.switches, []);
  });

  test("turning the setting on does not count the time it was off", (t) => {
    const h = setup(t, { autoSwitch: false });
    h.inputs.main.live = false;
    h.pollFor(60 * SEC);
    h.pipeline.autoSwitch = true;
    h.poll();
    assert.deepEqual(h.switches, []);
    h.poll();
    assert.equal(h.switches.length, 1);
  });
});

describe("auto-switch: at most one a minute", () => {
  test("a second switch waits until a minute after the first, while the on-air input stays down", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.poll();
    h.poll();
    assert.equal(h.switches.length, 1);
    // The backup, now on air, drops at once; the main input is back and usable.
    h.inputs.main.live = true;
    h.inputs.backup.live = false;
    h.pollFor(AUTO_SWITCH_MIN_SPACING_MS - 2 * POLL_MS);
    assert.equal(h.switches.length, 1, "held back inside the minute");
    h.pollFor(3 * POLL_MS);
    assert.deepEqual(h.switches.at(-1), {
      to: "main",
      reason: "Backup stopped publishing",
    });
    assert.equal(h.switches.length, 2);
  });

  test("being held back is reported once, not every poll", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.poll();
    h.poll();
    h.inputs.main.live = true;
    h.inputs.backup.live = false;
    h.pollFor(40 * SEC);
    const held = h.logs.filter((l) => l.event === "auto_switch_held");
    assert.equal(held.length, 1);
    assert.match(held[0].message, /at most one a minute/);
    assert.equal(
      h.events.filter((e) => e.event === "auto-switch-held").length,
      1,
    );
  });

  test("a manual switch is not counted, and the bound does not stop one", (t) => {
    const h = setup(t);
    // The operator moves to the backup by hand (the auto-switch is not involved).
    h.pipeline.onAir = "backup";
    h.poll();
    h.inputs.backup.live = false;
    h.poll();
    h.poll();
    assert.deepEqual(h.switches, [
      { to: "main", reason: "Backup stopped publishing" },
    ]);
  });

  test("a switch that was refused still counts, so it is not tried every poll", (t) => {
    const h = setup(t);
    h.setResult({
      ok: false,
      reason: "backup-off",
      error: "Backup input is off for this pipeline",
      outputsRestart: false,
    });
    h.inputs.main.live = false;
    h.pollFor(10 * POLL_MS);
    assert.equal(h.switches.length, 1);
    const failed = h.logs.filter((l) =>
      /failed: Backup input is off/.test(l.message),
    );
    assert.equal(failed.length, 1, "the refusal is reported once");
    h.pollFor(AUTO_SWITCH_MIN_SPACING_MS);
    assert.equal(h.switches.length, 2, "tried again after the minute");
  });

  test("a switch that throws is reported as a loop failure, not thrown, and not retried at once", (t) => {
    const h = setup(t);
    h.setResult("throw");
    h.inputs.main.live = false;
    h.poll();
    assert.doesNotThrow(() => h.poll());
    h.pollFor(5 * POLL_MS);
    assert.equal(h.switches.length, 1);
    assert.equal(
      h.events.filter((e) => e.event === "auto-switch-failed").length,
      1,
    );
  });
});

describe("auto-switch: inputs that differ", () => {
  function mainDownWith(h: ReturnType<typeof setup>) {
    h.pollFor(POLL_MS);
    h.inputs.main.live = false;
    h.pollFor(6 * POLL_MS);
  }

  test("a protocol that differs from the last on-air input's is not switched to, and says why", (t) => {
    const h = setup(t);
    h.inputs.backup.protocol = "srt";
    mainDownWith(h);
    assert.deepEqual(h.switches, []);
    const held = h.logs.filter((l) => l.event === "auto_switch_held");
    assert.equal(held.length, 1);
    assert.match(held[0].message, /protocol \(rtmp vs srt\)/);
    assert.match(held[0].message, /restarts the outputs/);
    assert.equal(
      h.events.find((e) => e.event === "auto-switch-held")?.reason,
      "mismatch",
    );
  });

  test("a format that differs is not switched to either", (t) => {
    const h = setup(t);
    h.inputs.backup.probe = probeOf(1280);
    mainDownWith(h);
    assert.deepEqual(h.switches, []);
    assert.match(
      h.logs.find((l) => l.event === "auto_switch_held")?.message ?? "",
      /format/,
    );
  });

  test("the same protocol and format switch", (t) => {
    const h = setup(t);
    mainDownWith(h);
    assert.equal(h.switches.length, 1);
  });

  test("with nothing known about the last on-air input (a fresh start), the switch is made", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.inputs.backup.protocol = "srt";
    h.inputs.backup.probe = probeOf(1280);
    h.poll();
    h.poll();
    assert.equal(h.switches.length, 1);
  });
});

describe("auto-switch: the alert", () => {
  test("a warning names both inputs, for five minutes after the switch, then is gone", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.poll();
    h.poll();
    assert.deepEqual(h.alerts(), [
      {
        severity: "warning",
        code: "input-auto-switched",
        message: "Switched to Backup automatically: Main stopped publishing",
      },
    ]);
    h.clock.now += AUTO_SWITCH_ALERT_MS - POLL_MS - 1;
    assert.equal(h.alerts().length, 1);
    h.clock.now += POLL_MS + 1;
    assert.deepEqual(h.alerts(), []);
  });

  test("a pipeline that was deleted is forgotten", (t) => {
    const h = setup(t);
    h.inputs.main.live = false;
    h.poll();
    h.poll();
    h.autoSwitch.keepOnly(new Set([2]));
    assert.deepEqual(h.alerts(), []);
  });
});
