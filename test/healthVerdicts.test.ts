// The verdicts the server works out for /api/health (src/utils/healthVerdicts.ts): one for every
// saved input and output, from the saved rows and the last poll. The rules behind them are
// tested in outputStatus.test.ts and inputStatus.test.ts; this is how they are applied.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Output, Pipeline } from "../src/types.ts";
import {
  buildHealthVerdicts,
  type PipelineStatusHealth,
  switcherVerdict,
  UNKNOWN_VERDICT,
} from "../src/utils/healthVerdicts.ts";
import type { InputStatusEntry } from "../src/utils/inputStatus.ts";
import type {
  OutputHealthEntry,
  SharedEncodeHealthEntry,
} from "../src/utils/outputStatus.ts";
import type { PipelineAlert } from "../src/utils/srtLinkAlerts.ts";

const T = 1_700_000_000_000;

const pipelines: Pipeline[] = [
  {
    id: 1,
    name: "Hindi",
    streamKey: "k",
    groupId: null,
    backup: false,
    autoSwitch: false,
    onAir: "main",
    record: false,
    recordSplitMinutes: 0,
    mainType: "rtmp",
    backupType: "rtmp",
    video: null,
    videoMode: "loop",
    videoStartSec: 0,
  },
];

const row = (id: number, overrides: Partial<Output> = {}): Output => ({
  id,
  pipelineId: 1,
  name: `out ${id}`,
  desiredState: "running",
  videoEncoding: "copy",
  url: `rtmp://dest.example/live/${id}`,
  audioEncoding: "copy",
  watchUrl: "",
  lastError: null,
  hasErrorHistory: false,
  ...overrides,
});

// A poll's output entry as the status rules read it, with the fields a poll also carries.
type EntryFixture = OutputHealthEntry & { [field: string]: unknown };

const entry = (overrides: Partial<EntryFixture> = {}): EntryFixture => ({
  status: "running",
  pid: 1,
  bitrateKbps: 4000,
  startedAtMs: T,
  failures: 0,
  nextRetryAtMs: null,
  warningReason: null,
  warningSinceMs: null,
  lastError: null,
  hasErrorHistory: false,
  memoryUsageBytes: null,
  memoryLimitBytes: null,
  cpuPercent: null,
  speed: null,
  renditionId: null,
  ...overrides,
});

const alert = (
  code: string,
  severity: PipelineAlert["severity"],
): PipelineAlert => ({
  severity,
  code,
  message: `${code} happened`,
  sinceMs: T,
});

const inputEntry = (over: Partial<InputStatusEntry> = {}) => ({
  connected: true,
  isSrt: false,
  mediaOk: true,
  mediaProbeStartedAt: null,
  mediaCheckedAt: null,
  mediaFailingSince: null,
  mediaError: null,
  keyframes: null,
  recvBitrateKbps: 4000,
  sendBitrateKbps: null,
  readers: 0,
  uptimeMs: 120_000,
  publisherIp: null,
  publisherType: null,
  video: null,
  audio: null,
  audioTracks: [{}],
  ...over,
});

// The verdicts for one pipeline: `health` is its health entry, or undefined before a poll has
// seen it.
const verdictsFor = (rows: Output[], health?: PipelineStatusHealth) =>
  buildHealthVerdicts({
    pipelines,
    outputs: rows,
    health: health ? { 1: health } : {},
  });

describe("health verdicts", () => {
  test("an output has the verdict of its state", () => {
    const health = (over: Partial<EntryFixture>, live = true) => ({
      input: inputEntry({ connected: live }),
      outputs: { "1": entry(over) },
      alerts: [],
    });
    const verdict = (
      over: Partial<EntryFixture>,
      live?: boolean,
      desiredState: Output["desiredState"] = "running",
    ) =>
      verdictsFor([row(1, { desiredState })], health(over, live)).outputs["1"];

    assert.deepEqual(verdict({}), { status: "good", issues: [] });
    assert.deepEqual(verdict({ status: "failed" }, true, "stopped"), {
      status: "off",
      issues: [],
    });
    assert.equal(verdict({ status: "failed", failures: 2 }).status, "error");
    assert.equal(
      verdict({ warningReason: "Falling behind" }).issues[0].message,
      "Falling behind",
    );
    assert.match(verdict({}, false).issues[0].message, /input is not live/);
    assert.equal(
      verdict({}).withoutInput,
      undefined,
      "only a shared encode has one",
    );
  });

  test("an input has the verdict of its state, its alerts with their code and age", () => {
    const input = (
      over: Partial<InputStatusEntry>,
      alerts: PipelineAlert[] = [],
    ) =>
      verdictsFor([], { input: inputEntry(over), outputs: {}, alerts })
        .inputs[1];

    assert.deepEqual(input({}), { status: "good", issues: [] });
    assert.deepEqual(input({ connected: false }), {
      status: "off",
      issues: [],
    });
    assert.equal(input({ mediaError: "ffprobe failed" }).status, "error");
    assert.deepEqual(input({}, [alert("input-interlaced", "warning")]), {
      status: "warn",
      issues: [
        {
          severity: "warning",
          message: "input-interlaced happened",
          code: "input-interlaced",
          sinceMs: T,
        },
      ],
    });
    // An alert about the relay link is not part of the input's verdict.
    assert.equal(
      input({}, [alert("srt-packets-dropped", "error")]).status,
      "good",
    );
  });

  test("a shared encode also has its verdict without the input; its outputs wait for it", () => {
    const rows = () => [
      row(1, { videoEncoding: "720p" }),
      row(2, { videoEncoding: "720p" }),
    ];
    const health = (live: boolean, encode: Partial<EntryFixture>) => ({
      input: inputEntry({ connected: live }),
      outputs: {
        "1": entry({ status: "stopped", startedAtMs: null }),
        "2": entry({
          status: "running",
          startedAtMs: T,
          renditionId: "1:720p_acopy",
        }),
      },
      sharedEncodes: {
        "1:720p_acopy": entry({
          name: "Shared encode 720p",
          videoEncoding: "720p",
          audioEncoding: "copy",
          wanted: true,
          ready: true,
          ...encode,
        }) as unknown as SharedEncodeHealthEntry,
      },
      alerts: [],
    });

    // The input is down: the encode's verdict says so, its own state does not.
    const down = verdictsFor(rows(), health(false, {})).outputs;
    assert.equal(down["1:720p_acopy"].status, "warn");
    assert.match(down["1:720p_acopy"].issues[0].message, /input is not live/);
    assert.deepEqual(down["1:720p_acopy"].withoutInput, {
      status: "good",
      issues: [],
    });
    assert.equal(down["1"].withoutInput, undefined);

    // The encode is not ready yet: the output that will read it is waiting, not failed.
    const notReady = verdictsFor(
      rows(),
      health(true, { ready: false }),
    ).outputs;
    assert.equal(notReady["1"].status, "warn");
    assert.equal(
      notReady["1"].issues[0].message,
      "Waiting for Shared encode 720p",
    );
    // The one already reading it is fine.
    assert.equal(notReady["2"].status, "good");
  });

  test("before a poll has seen the pipeline, or an output", () => {
    const rows = [row(1), row(2, { desiredState: "stopped" })];
    const unseen = verdictsFor(rows, undefined);
    assert.deepEqual(unseen.inputs[1], { status: "off", issues: [] });
    assert.equal(unseen.outputs["1"].status, "warn");
    assert.match(
      unseen.outputs["1"].issues[0].message,
      /waiting to start or retry/,
    );
    assert.deepEqual(unseen.outputs["2"], { status: "off", issues: [] });

    // The pipeline is known, one output is not: the same for that output.
    const half = verdictsFor(rows, {
      input: inputEntry(),
      outputs: {},
      alerts: [],
    });
    assert.equal(half.inputs[1].status, "good");
    assert.equal(half.outputs["1"].status, "warn");
  });

  test("there is a verdict for every saved pipeline and output, and for nothing else", () => {
    const verdicts = buildHealthVerdicts({
      pipelines: [
        ...pipelines,
        {
          id: 2,
          name: "Tamil",
          streamKey: "k2",
          groupId: null,
          backup: false,
          autoSwitch: false,
          onAir: "main",
          record: false,
          recordSplitMinutes: 0,
          mainType: "rtmp",
          backupType: "rtmp",
          video: null,
          videoMode: "loop",
          videoStartSec: 0,
        },
      ],
      outputs: [row(1), row(2), row(3, { pipelineId: 2 })],
      // A pipeline that was deleted still has an entry in the last poll.
      health: {
        1: { input: inputEntry(), outputs: { "1": entry() }, alerts: [] },
        9: undefined,
      },
    });
    assert.deepEqual(Object.keys(verdicts.inputs).sort(), ["1", "2"]);
    assert.deepEqual(Object.keys(verdicts.outputs).sort(), ["1", "2", "3"]);
  });
});

describe("health verdicts: one that cannot be worked out", () => {
  test("is unknown and reported, and the rest are not affected", () => {
    const poisoned = entry();
    Object.defineProperty(poisoned, "status", {
      get() {
        throw new Error("bad data");
      },
    });
    const reported: unknown[][] = [];
    const verdicts = buildHealthVerdicts(
      {
        pipelines: [
          ...pipelines,
          {
            id: 2,
            name: "Tamil",
            streamKey: "k2",
            groupId: null,
            backup: false,
            autoSwitch: false,
            onAir: "main",
            record: false,
            recordSplitMinutes: 0,
            mainType: "rtmp",
            backupType: "rtmp",
            video: null,
            videoMode: "loop",
            videoStartSec: 0,
          },
        ],
        outputs: [row(1), row(2), row(3, { pipelineId: 2 })],
        health: {
          1: { input: inputEntry(), outputs: { "1": poisoned }, alerts: [] },
          2: {
            input: inputEntry(),
            outputs: { "3": entry() },
            alerts: [],
          },
        },
      },
      (what, id, err) => reported.push([what, id, (err as Error).message]),
    );

    // The pipeline's outputs cannot be read together, so each is unknown...
    assert.deepEqual(verdicts.outputs["1"], UNKNOWN_VERDICT);
    assert.deepEqual(verdicts.outputs["2"], UNKNOWN_VERDICT);
    assert.deepEqual(reported, [
      ["output", "1", "bad data"],
      ["output", "2", "bad data"],
    ]);
    // ...and that pipeline's input and the other pipeline are as usual.
    assert.equal(verdicts.inputs[1].status, "good");
    assert.equal(verdicts.outputs["3"].status, "good");
    assert.equal(verdicts.inputs[2].status, "good");
  });

  test("an input that cannot be read is unknown; its outputs are still worked out", () => {
    const reported: unknown[][] = [];
    const verdicts = buildHealthVerdicts(
      {
        pipelines,
        outputs: [row(1)],
        health: {
          1: {
            input: inputEntry(),
            outputs: { "1": entry() },
            alerts: [null as unknown as PipelineAlert], // a malformed alert the rules cannot read
          },
        },
      },
      (what, id) => reported.push([what, id]),
    );
    assert.deepEqual(verdicts.inputs[1], UNKNOWN_VERDICT);
    assert.deepEqual(reported, [["input", "1"]]);
    assert.equal(verdicts.outputs["1"].status, "good");
  });
});

describe("the verdicts of the two inputs of a backup pipeline", () => {
  const bothInputs = (
    main: Partial<InputStatusEntry>,
    backup: Partial<InputStatusEntry>,
  ) => ({
    main: { input: inputEntry(main) },
    backup: { input: inputEntry(backup) },
  });

  test("each input has its own verdict, and the standby one being off changes nothing of the pipeline's", () => {
    const verdicts = verdictsFor([], {
      input: inputEntry({}),
      outputs: {},
      alerts: [],
      inputs: bothInputs({}, { connected: false }),
    });
    assert.equal(verdicts.inputs[1].status, "good");
    assert.deepEqual(verdicts.backupInputs[1], {
      main: { status: "good", issues: [] },
      backup: { status: "off", issues: [] },
    });
  });

  test("a failing standby input is an error on its own entry only", () => {
    const verdicts = verdictsFor([], {
      input: inputEntry({}),
      outputs: {},
      alerts: [],
      inputs: bothInputs({}, { mediaOk: false, mediaError: "Invalid data" }),
    });
    assert.equal(verdicts.inputs[1].status, "good");
    assert.equal(verdicts.backupInputs[1].backup.status, "error");
    assert.equal(
      verdicts.backupInputs[1].backup.issues[0].message,
      "Invalid data",
    );
  });

  test("a backup pipeline the poll has not seen yet has both inputs off, not unknown", () => {
    const verdicts = buildHealthVerdicts({
      pipelines: pipelines.map((p) => ({ ...p, backup: true })),
      outputs: [],
      health: {},
    });
    assert.deepEqual(verdicts.backupInputs[1], {
      main: { status: "off", issues: [] },
      backup: { status: "off", issues: [] },
    });
  });

  test("a pipeline without backup has none", () => {
    const verdicts = verdictsFor([], {
      input: inputEntry({}),
      outputs: {},
      alerts: [],
    });
    assert.deepEqual(verdicts.backupInputs, {});
  });
});

describe("the verdict on a Switcher", () => {
  test("running is good, a swap is a warning, a failed one an error with its last error, idle is off", () => {
    const of = (
      state: "running" | "switching" | "retrying" | "idle",
      lastError: string | null = null,
    ) => switcherVerdict({ state, lastError });
    assert.deepEqual(of("running"), { status: "good", issues: [] });
    assert.deepEqual(of("switching"), { status: "warn", issues: [] });
    assert.deepEqual(of("retrying", "exit 1"), {
      status: "error",
      issues: [{ severity: "error", message: "Failed: exit 1" }],
    });
    assert.equal(
      of("retrying").issues[0].message,
      "Failed; trying again shortly",
    );
    assert.deepEqual(of("idle"), { status: "off", issues: [] });
  });

  test("a running Switcher the watchdog has a concern about is a warning", () => {
    assert.deepEqual(
      switcherVerdict({
        state: "running",
        lastError: null,
        warningReason: "Timestamp discontinuities",
      }),
      {
        status: "warn",
        issues: [{ severity: "warning", message: "Timestamp discontinuities" }],
      },
    );
  });
});
