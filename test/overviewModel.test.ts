import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  attentionItems,
  buildOverviewModel,
  type OutputRow,
  type OverviewModelInput,
  type OverviewTable,
  type ProcessRow,
} from "../public/ts/core/overview-model.ts";
import { pipelineSummary } from "../public/ts/core/pipeline-summary.ts";
import type {
  AudioTrackInfo,
  InputHealth,
  OutputView,
  PipelineView,
} from "../public/ts/types.ts";
import { withVerdicts } from "./helpers/verdicts.ts";

const NOW = 1_000_000;

const liveInput = (overrides: Partial<InputHealth> = {}): InputHealth => ({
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
  audioTracks: [{} as AudioTrackInfo],
  ignoredPublisher: null,
  ...overrides,
});
const offInput = () => liveInput({ connected: false, mediaOk: null });

// Only the fields the tables read; the other OutputView fields are left out, so it is cast here.
const output = (id: string, overrides: Partial<OutputView> = {}): OutputView =>
  ({
    id,
    pipelineId: "1",
    name: `Out ${id}`,
    url: `rtmp://live.example/app/${id}`,
    desiredState: "running",
    status: "running",
    pid: 1,
    bitrateKbps: 4000,
    cpuPercent: null,
    memoryUsageBytes: null,
    startedAtMs: 1,
    failures: 0,
    nextRetryAtMs: null,
    warningReason: null,
    warningSinceMs: null,
    lastError: null,
    hasErrorHistory: false,
    lastErrorAt: null,
    videoEncoding: "copy",
    audioEncoding: "copy",
    dependents: [],
    ...overrides,
  }) as OutputView;
const stopped = (id: string) =>
  output(id, { desiredState: "stopped", status: "stopped", pid: null });
const failed = (id: string) =>
  output(id, { status: "failed", bitrateKbps: null, lastError: "Refused" });
const warning = (id: string) =>
  output(id, { warningReason: "Timestamp discontinuities" });

const idleBonding = () => ({
  inputActive: false,
  lastInputPacketAt: null,
  input: {
    bonded: false,
    expectedLegs: 1,
    recvPacketsTotal: 0,
    recvUniquePacketsTotal: 0,
    recvLossTotal: 0,
    recvDropTotal: 0,
    retransTotal: 0,
    legs: [],
  },
});

// The fixtures give only the fields the tables read, so the pipeline is cast once, here.
const pipeline = (
  id: number,
  input: InputHealth,
  outs: OutputView[],
  extra: Record<string, unknown> = {},
): PipelineView =>
  withVerdicts({
    id: String(id),
    name: `Pipeline ${id}`,
    streamKey: `key0${id}_secret`,
    rtmpPublishUrl: `rtmp://srv.example/live/key0${id}_secret`,
    srtPublishUrl: `srt://srv.example:8890?streamid=publish:live/key0${id}_secret`,
    groupId: null,
    alerts: [],
    srtBonding: idleBonding(),
    input,
    mainType: input.isSrt ? "srt" : "rtmp",
    backup: false,
    outs,
    renditions: [],
    ...extra,
  } as unknown as PipelineView);

const leg = (over: Record<string, unknown> = {}) => ({
  ip: "203.0.113.10",
  state: "running",
  health: "ok",
  healthReason: null,
  recvRateMbps: null,
  ...over,
});

// A relay input whose packets arrive; `bonded` makes it a two-leg group.
const relayPipeline = (
  id: number,
  {
    bonded = false,
    bondingOver = {},
    legs,
  }: {
    bonded?: boolean;
    bondingOver?: Record<string, unknown>;
    legs?: unknown[];
  } = {},
) => {
  const base = idleBonding();
  return pipeline(id, liveInput({ publisherIp: "127.0.0.1" }), [], {
    srtBonding: {
      ...base,
      inputActive: true,
      lastInputPacketAt: NOW - 1000,
      input: {
        ...base.input,
        recvUniquePacketsTotal: 500,
        bonded,
        expectedLegs: bonded ? 2 : 1,
        legs: legs ?? (bonded ? [leg(), leg({ ip: "203.0.113.11" })] : [leg()]),
      },
      ...bondingOver,
    },
  });
};

const build = (
  pipelines: PipelineView[],
  over: Partial<OverviewModelInput> = {},
) =>
  buildOverviewModel({
    pipelines,
    metrics: {},
    relayProcessRunning: true,
    nowMs: NOW,
    filter: "all",
    inputSearch: "",
    outputSearch: "",
    ...over,
  });

const processIds = (table: OverviewTable<ProcessRow>) =>
  table.rows.map((r) => r.id);
const outputNames = (table: OverviewTable<OutputRow>) =>
  table.rows.map((r) => r.output.name);

describe("an output table under the All / Active / Issues filter", () => {
  const pipelines = () => [
    pipeline(1, liveInput(), [
      output("ok"),
      warning("warn"),
      failed("err"),
      stopped("off"),
    ]),
  ];

  test("All lists every output", () => {
    assert.deepEqual(outputNames(build(pipelines()).outputs), [
      "Out ok",
      "Out warn",
      "Out err",
      "Out off",
    ]);
  });

  test("Issues lists the warnings and errors only", () => {
    const { outputs } = build(pipelines(), { filter: "issues" });
    assert.deepEqual(outputNames(outputs), ["Out warn", "Out err"]);
  });

  test("Active leaves out the stopped ones", () => {
    const { outputs } = build(pipelines(), { filter: "active" });
    assert.deepEqual(outputNames(outputs), ["Out ok", "Out warn", "Out err"]);
  });

  test("the counts ignore the filter and the search", () => {
    const overs: Partial<OverviewModelInput>[] = [
      { filter: "all" },
      { filter: "issues" },
      { filter: "active", outputSearch: "warn" },
    ];
    for (const over of overs) {
      const { outputs } = build(pipelines(), over);
      assert.equal(outputs.total, 4);
      assert.equal(outputs.issues, 2);
      assert.equal(outputs.active, 3);
    }
  });

  test("each row carries its status", () => {
    const { outputs } = build(pipelines());
    assert.deepEqual(
      outputs.rows.map((r) => r.status),
      ["good", "warn", "error", "off"],
    );
  });
});

describe("Needs attention", () => {
  const lines = (pipelines: PipelineView[]) =>
    attentionItems(build(pipelines)).map(
      (i) => `${i.pipelineName}/${i.name}: ${i.status}`,
    );

  test("lists errors before warnings, and nothing that is well or stopped", () => {
    assert.deepEqual(
      lines([
        pipeline(1, liveInput(), [output("ok"), warning("a"), stopped("off")]),
        pipeline(2, liveInput(), [failed("b")]),
      ]),
      ["Pipeline 2/Out b: error", "Pipeline 1/Out a: warn"],
    );
  });

  test("a pipeline's outputs that say the same share one line", () => {
    assert.deepEqual(
      lines([
        pipeline(1, liveInput(), [warning("a"), warning("b")]),
        pipeline(2, liveInput(), [warning("c")]),
      ]),
      ["Pipeline 1/2 outputs: warn", "Pipeline 2/Out c: warn"],
    );
  });

  test("an offline input says how many outputs wait for it", () => {
    const input = attentionItems(
      build([pipeline(1, offInput(), [output("a"), output("b")])]),
    ).find((i) => i.name === "Input");
    assert.equal(input?.status, "warn");
    assert.match(input?.messages[0] ?? "", /2 outputs affected/);
  });

  test("the filter and the search do not change it", () => {
    const pipelines = [pipeline(1, liveInput(), [warning("a")])];
    assert.deepEqual(
      attentionItems(build(pipelines, { outputSearch: "zzz" })),
      attentionItems(build(pipelines)),
    );
  });
});

describe("the Outputs search box", () => {
  const pipelines = () => [
    pipeline(1, liveInput(), [
      output("yt", { name: "YouTube EN" }),
      output("tw"),
    ]),
    pipeline(2, liveInput(), [
      output("fb", { url: "rtmps://fb.example/rtmp/abcd-1234" }),
    ]),
  ];

  test("matches the pipeline name, the output name or the destination URL", () => {
    assert.deepEqual(
      outputNames(build(pipelines(), { outputSearch: "youtube" }).outputs),
      ["YouTube EN"],
    );
    assert.deepEqual(
      outputNames(build(pipelines(), { outputSearch: "pipeline 2" }).outputs),
      ["Out fb"],
    );
    assert.deepEqual(
      outputNames(build(pipelines(), { outputSearch: "abcd-1234" }).outputs),
      ["Out fb"],
    );
  });

  test("a search with no match says so, quoting the trimmed query as plain text", () => {
    const { outputs } = build(pipelines(), { outputSearch: "  <b>zzz</b> " });
    assert.deepEqual(outputs.rows, []);
    assert.equal(outputs.empty, "No outputs match “<b>zzz</b>”.");
  });

  test("the search message wins over the filter message", () => {
    const { outputs } = build(pipelines(), {
      filter: "issues",
      outputSearch: "zzz",
    });
    assert.equal(outputs.empty, "No outputs match “zzz”.");
  });

  test("a search that leaves rows has no empty message", () => {
    assert.equal(
      build(pipelines(), { outputSearch: "out" }).outputs.empty,
      null,
    );
  });
});

describe("the sentence an empty table shows", () => {
  const healthy = () => [pipeline(1, liveInput(), [output("a")])];
  const idle = () => [pipeline(1, offInput(), [stopped("a")])];

  test("says there is nothing to list when there are no pipelines or outputs at all", () => {
    const none = build([]);
    assert.equal(none.inputs.empty, "No pipelines yet.");
    assert.equal(none.outputs.empty, "No outputs yet.");
    // The relay and process tables are left out instead.
    assert.equal(none.relay.empty, null);
    assert.equal(none.processes.empty, null);
    // A filter does not change that.
    assert.equal(
      build([], { filter: "issues" }).inputs.empty,
      "No pipelines yet.",
    );
  });

  test("names what the Issues filter found nothing of", () => {
    const m = build(healthy(), { filter: "issues" });
    assert.equal(m.inputs.empty, "No input issues.");
    assert.equal(m.outputs.empty, "No output issues.");
  });

  test("names what the Active filter found nothing of", () => {
    const m = build(idle(), { filter: "active" });
    assert.equal(m.inputs.empty, "No active inputs.");
    assert.equal(m.outputs.empty, "No active outputs.");
  });

  test("has no sentence while the table has rows", () => {
    const m = build(healthy());
    assert.equal(m.inputs.empty, null);
    assert.equal(m.outputs.empty, null);
  });
});

describe("the Inputs table", () => {
  test("an offline input whose outputs should be running is an issue, and active", () => {
    const pipelines = [
      pipeline(1, offInput(), [output("a"), output("b"), stopped("c")]),
    ];
    const issues = build(pipelines, { filter: "issues" }).inputs;
    assert.equal(issues.rows.length, 1);
    assert.equal(issues.rows[0].status, "off");
    assert.equal(issues.rows[0].affectedOutputs, 2);
    assert.equal(issues.issues, 1);
    // Its outputs are set to run and wait for it, so Active keeps it.
    const active = build(pipelines, { filter: "active" }).inputs;
    assert.equal(active.rows.length, 1);
    assert.equal(active.active, 1);
    // So do those outputs; the one the operator stopped is left out.
    assert.deepEqual(
      outputNames(build(pipelines, { filter: "active" }).outputs),
      ["Out a", "Out b"],
    );
  });

  test("an offline input with only stopped outputs is neither", () => {
    const pipelines = [pipeline(1, offInput(), [stopped("a")])];
    const { inputs } = build(pipelines);
    assert.equal(inputs.rows[0].affectedOutputs, 0);
    assert.equal(inputs.issues, 0);
    assert.equal(inputs.active, 0);
  });

  test("an output with advice carries a notice: an issue, not a problem", () => {
    const url = "rtmp://192.0.2.10/live/same";
    const gaveUp = output("c", {
      desiredState: "stopped",
      status: "stopped",
      pid: null,
      lastError: "Stopped after 5 failed attempts. Last error: refused",
      lastErrorAt: 5,
    });
    const pipelines = [
      pipeline(1, liveInput(), [
        output("a", { url }),
        output("b", { url }),
        gaveUp,
      ]),
    ];
    const { outputs } = build(pipelines);
    assert.deepEqual(
      outputs.rows.map((r) => r.notices.length > 0),
      [true, true, true],
    );
    assert.equal(outputs.issues, 3, "the Issues filter keeps advice");
    assert.deepEqual(
      outputs.rows.map((r) => r.status),
      ["good", "good", "off"],
      "a notice changes no status",
    );
    // The one stopped after repeated failures stays active; advice alone would not.
    assert.equal(outputs.active, 3);
  });

  test("a live input with a media error is an issue by itself", () => {
    const pipelines = [
      pipeline(1, liveInput({ mediaOk: false, mediaError: "No video" }), [
        output("a"),
      ]),
    ];
    const { inputs } = build(pipelines, { filter: "issues" });
    assert.equal(inputs.rows[0].status, "error");
    assert.equal(inputs.rows[0].affectedOutputs, 0);
  });

  test("the search matches the name, the stream key and both publish URLs", () => {
    const pipelines = [
      pipeline(1, liveInput(), []),
      pipeline(2, liveInput(), [], { name: "Hall" }),
    ];
    const ids = (over: Partial<OverviewModelInput>) =>
      build(pipelines, over).inputs.rows.map((r) => r.pipeline.id);
    assert.deepEqual(ids({ inputSearch: "hall" }), ["2"]);
    assert.deepEqual(ids({ inputSearch: "KEY01_SECRET" }), ["1"]);
    assert.deepEqual(ids({ inputSearch: "srv.example/live/key02" }), ["2"]);
    assert.deepEqual(ids({ inputSearch: "streamid=publish:live/key01" }), [
      "1",
    ]);
    assert.equal(
      build(pipelines, { inputSearch: "nope" }).inputs.empty,
      "No inputs match “nope”.",
    );
  });

  test("the Outputs search does not touch the Inputs table", () => {
    const pipelines = [pipeline(1, liveInput(), [output("a")])];
    assert.equal(
      build(pipelines, { outputSearch: "zzz" }).inputs.rows.length,
      1,
    );
  });
});

describe("the SRT links table", () => {
  test("is left out when no pipeline has used the relay", () => {
    const { relay } = build([pipeline(1, liveInput(), [])]);
    assert.equal(relay.total, 0);
    assert.deepEqual(relay.rows, []);
    assert.equal(relay.empty, null);
    assert.equal(relay.legIpHeader, "Source IP");
  });

  test("lists a flowing relay input as healthy and active", () => {
    const { relay } = build([relayPipeline(1)]);
    assert.equal(relay.total, 1);
    assert.equal(relay.rows[0].relay.status, "good");
    assert.equal(relay.issues, 0);
    assert.equal(relay.active, 1);
  });

  test("takes the clock it is given: stale packets are a problem", () => {
    const stale = build([relayPipeline(1)], {
      nowMs: NOW + 20_000,
      filter: "issues",
    });
    assert.equal(stale.relay.rows.length, 1);
    assert.equal(stale.relay.issues, 1);
    const fresh = build([relayPipeline(1)], { filter: "issues" });
    assert.deepEqual(fresh.relay.rows, []);
    assert.equal(fresh.relay.empty, "No SRT link issues.");
  });

  test("Active drops a session that is idle", () => {
    // The relay saw packets once, but the input is not active now.
    const idle = relayPipeline(1, { bondingOver: { inputActive: false } });
    const { relay } = build([idle], { filter: "active" });
    assert.deepEqual(relay.rows, []);
    assert.equal(relay.empty, "No active SRT links.");
    assert.equal(relay.total, 1);
    assert.equal(relay.active, 0);
  });

  test("the leg column is named for what the inputs are", () => {
    assert.equal(build([relayPipeline(1)]).relay.legIpHeader, "Source IP");
    assert.equal(
      build([relayPipeline(1, { bonded: true })]).relay.legIpHeader,
      "Leg IP",
    );
    assert.equal(
      build([relayPipeline(1), relayPipeline(2, { bonded: true })]).relay
        .legIpHeader,
      "Leg / Source IP",
    );
  });

  test("a relay input that has not delivered a packet is not listed", () => {
    assert.equal(build([pipeline(1, offInput(), [])]).relay.total, 0);
  });
});

describe("the Shared encodes table", () => {
  const withEncodes = () => [
    pipeline(1, liveInput(), [output("a")], {
      renditions: [
        output("r1", { videoEncoding: "720p", audioEncoding: "1" }),
        output("r2", {
          audioEncoding: "0",
          status: "failed",
          lastError: "Boom",
        }),
      ],
    }),
  ];

  test("are kept out of the Outputs table and counts", () => {
    const m = build(withEncodes());
    assert.deepEqual(outputNames(m.outputs), ["Out a"]);
    assert.equal(m.outputs.total, 1);
    assert.equal(m.processes.total, 2);
  });

  test("are judged like outputs", () => {
    const m = build(withEncodes(), { filter: "issues" });
    assert.deepEqual(processIds(m.processes), ["r2"]);
    assert.equal(m.processes.issues, 1);
  });

  test("the Outputs search matches the pipeline or the encode label", () => {
    const names = (outputSearch: string) =>
      processIds(build(withEncodes(), { outputSearch }).processes);
    assert.deepEqual(names("720p"), ["r1"]);
    assert.deepEqual(names("t1"), ["r2"]);
    assert.deepEqual(names("pipeline 1"), ["r1", "r2"]);
    assert.equal(
      build(withEncodes(), { outputSearch: "zzz" }).processes.empty,
      "No processes match “zzz”.",
    );
  });

  test("name what a filter found none of", () => {
    const healthy = [
      pipeline(1, liveInput(), [output("a")], {
        renditions: [output("r1", { videoEncoding: "720p" })],
      }),
    ];
    assert.equal(
      build(healthy, { filter: "issues" }).processes.empty,
      "No process issues.",
    );
    const stoppedEncode = [
      pipeline(1, liveInput(), [output("a")], { renditions: [stopped("r1")] }),
    ];
    assert.equal(
      build(stoppedEncode, { filter: "active" }).processes.empty,
      "No active processes.",
    );
  });
});

describe("the recording in the Pipeline processes table", () => {
  const recording = (over: Record<string, unknown> = {}) => [
    pipeline(1, liveInput(), [output("a")], {
      recording: {
        state: "recording",
        startedAtMs: 1000,
        failures: 0,
        hasHistory: true,
        lastError: null,
        verdict: { status: "good", issues: [] },
        ...over,
      },
    }),
  ];

  test("is a row with its History, and not an output", () => {
    const m = build(recording());
    const [row] = m.processes.rows;
    assert.equal(row.kind, "recording");
    assert.equal(row.label, "Recording");
    assert.equal(row.figures.startedAtMs, 1000);
    assert.equal(m.outputs.total, 1);
  });

  test("a waiting one is not active; none with Record off", () => {
    const waiting = build(recording({ state: "waiting" }), {
      filter: "active",
    });
    assert.deepEqual(waiting.processes.rows, []);
    assert.equal(
      build([pipeline(1, liveInput(), [output("a")])]).processes.rows.length,
      0,
    );
  });
});

describe("the Switcher in the Pipeline processes table", () => {
  const switcherStatus = (over: Record<string, unknown> = {}) => ({
    state: "running",
    onAir: "backup",
    input: "backup",
    pid: 7,
    startedAtMs: 1000,
    starts: 1,
    failures: 0,
    nextRetryAtMs: null,
    lastError: null,
    bitrateKbps: 2500,
    cpuPercent: 3,
    memoryUsageBytes: 1000,
    memoryLimitBytes: null,
    warningReason: null,
    warningSinceMs: null,
    hasHistory: true,
    verdict: { status: "good", issues: [] },
    ...over,
  });
  const withSwitcher = (over: Record<string, unknown> = {}) => [
    pipeline(1, liveInput(), [output("a")], {
      backup: true,
      onAir: "backup",
      switcher: switcherStatus(over),
    }),
  ];

  test("is a row named for the input on air, with its own figures", () => {
    const m = build(withSwitcher());
    assert.equal(m.processes.rows.length, 1);
    const [row] = m.processes.rows;
    assert.equal(row.kind, "switcher");
    assert.equal(row.label, "Switcher (Backup)");
    assert.equal(row.figures.bitrateKbps, 2500);
    assert.equal(row.figures.startedAtMs, 1000);
    assert.equal(m.outputs.total, 1);
  });

  test("an idle Switcher is not active, and a failing one is an issue", () => {
    const idle = build(withSwitcher({ state: "idle" }), { filter: "active" });
    assert.deepEqual(idle.processes.rows, []);
    const bad = build(
      withSwitcher({
        state: "retrying",
        failures: 2,
        verdict: {
          status: "error",
          issues: [{ severity: "error", message: "Switcher failed" }],
        },
      }),
      { filter: "issues" },
    );
    assert.equal(bad.processes.rows.length, 1);
    assert.equal(bad.processes.issues, 1);
  });

  test("a pipeline without backup has no Switcher row", () => {
    const m = build([
      pipeline(1, liveInput(), [output("a")], { backup: false }),
    ]);
    assert.equal(m.processes.rows.length, 0);
  });
});

describe("the All / Active / Issues chip totals", () => {
  test("add the four tables, counting an offline input with affected outputs once as an issue", () => {
    const pipelines = [
      relayPipeline(1),
      pipeline(2, offInput(), [output("a"), stopped("b")], {
        renditions: [warning("r1")],
      }),
    ];
    const m = build(pipelines);
    // relay 1 + inputs 2 + outputs 2 + processes 1
    assert.equal(m.totals.all, 6);
    assert.equal(
      m.totals.active,
      m.relay.active + m.inputs.active + m.outputs.active + m.processes.active,
    );
    assert.equal(
      m.totals.issues,
      m.relay.issues + m.inputs.issues + m.outputs.issues + m.processes.issues,
    );
    // Input 2 is offline with a running output: an issue, and that output warns.
    assert.equal(m.inputs.issues, 1);
    assert.equal(m.outputs.issues, 1);
    assert.equal(m.processes.issues, 1);
    assert.equal(m.totals.issues, 3);
  });

  test("do not change with the filter", () => {
    const pipelines = [pipeline(1, liveInput(), [output("a"), failed("b")])];
    const all = build(pipelines).totals;
    assert.deepEqual(build(pipelines, { filter: "issues" }).totals, all);
    assert.deepEqual(build(pipelines, { filter: "active" }).totals, all);
  });
});

describe("the System usage figures", () => {
  const unreported = {
    node: null,
    srs: null,
    relay: null,
    outs: null,
    app: null,
    system: null,
  };

  test("are all unreported when nothing reports", () => {
    const { usage } = build([
      pipeline(1, liveInput({ recvBitrateKbps: null }), [
        output("a", { bitrateKbps: null }),
      ]),
    ]);
    assert.equal(usage.uptimeSeconds, null);
    for (const row of [
      "cpuPercent",
      "ramBytes",
      "downlinkKbps",
      "uplinkKbps",
    ] as const) {
      assert.deepEqual(usage[row], unreported, row);
    }
  });

  test("the App column sums only what reported, and stays unreported when nothing did", () => {
    const metrics = {
      node: { cpuPercent: 10, ramBytes: 100 },
      srs: { cpuPercent: null, ramBytes: null },
      relay: { cpuPercent: 5, ramBytes: 50 },
    };
    const pipelines = [
      pipeline(
        1,
        liveInput(),
        [output("a", { cpuPercent: 20, memoryUsageBytes: 1000 })],
        {
          renditions: [
            output("r", { cpuPercent: 100, memoryUsageBytes: 4000 }),
          ],
        },
      ),
      pipeline(2, liveInput(), [
        output("b", { cpuPercent: 0, memoryUsageBytes: null }),
      ]),
    ];
    const { usage } = build(pipelines, { metrics });
    assert.deepEqual(usage.cpuPercent, {
      node: 10,
      srs: null,
      relay: 5,
      // Outputs and shared encodes together.
      outs: 120,
      app: 135,
      system: null,
    });
    assert.deepEqual(usage.ramBytes, {
      node: 100,
      srs: null,
      relay: 50,
      outs: 5000,
      app: 5150,
      system: null,
    });
  });

  test("a zero is a figure, not a missing one", () => {
    const pipelines = [
      pipeline(1, liveInput(), [output("a", { cpuPercent: 0 })]),
    ];
    assert.equal(build(pipelines).usage.cpuPercent.outs, 0);
    assert.equal(build(pipelines).usage.cpuPercent.app, 0);
  });

  test("the System column scales the machine CPU to one core and converts bytes to bits", () => {
    const metrics = {
      cpu: { cores: 4, percent: 25 },
      ram: { usedBytes: 2048, totalBytes: 4096 },
      net: { rxBytesPerSec: 125_000, txBytesPerSec: 250_000 },
      uptimeSeconds: 90,
    };
    const { usage } = build([], { metrics });
    assert.equal(usage.cpuPercent.system, 100);
    assert.equal(usage.ramBytes.system, 2048);
    assert.equal(usage.downlinkKbps.system, 1000);
    assert.equal(usage.uplinkKbps.system, 2000);
    assert.equal(usage.uptimeSeconds, 90);
  });

  test("downlink leaves out publishers on loopback, which a restream feeds", () => {
    const pipelines = [
      pipeline(
        1,
        liveInput({ recvBitrateKbps: 3000, publisherIp: "198.51.100.7" }),
        [],
      ),
      pipeline(
        2,
        liveInput({ recvBitrateKbps: 5000, publisherIp: "127.0.0.1" }),
        [],
      ),
      pipeline(
        3,
        liveInput({ recvBitrateKbps: 7000, publisherIp: "localhost" }),
        [],
      ),
      pipeline(4, liveInput({ recvBitrateKbps: 100, publisherIp: null }), []),
    ];
    assert.equal(build(pipelines).usage.downlinkKbps.srs, 3100);
  });

  test("downlink adds what the relay pulls in across its legs, in kbps", () => {
    const relay = relayPipeline(1, {
      bonded: true,
      legs: [
        leg({ recvRateMbps: 2 }),
        leg({ ip: "203.0.113.11", recvRateMbps: 3 }),
      ],
    });
    Object.assign(relay.input, {
      isSrt: true,
      recvBitrateKbps: 4900,
      publisherIp: "203.0.113.10",
    });
    const direct = pipeline(2, liveInput({ recvBitrateKbps: 1000 }), []);
    const { downlinkKbps } = build([relay, direct]).usage;
    assert.equal(downlinkKbps.relay, 5000);
    // The SRT input counts once, by its legs.
    assert.equal(downlinkKbps.srs, 1000);
    assert.equal(downlinkKbps.app, 6000);
  });

  test("uplink counts the outputs that push out, not those chained to this server", () => {
    const pipelines = [
      pipeline(1, liveInput(), [
        output("out", {
          bitrateKbps: 4000,
          url: "rtmp://a.rtmp.youtube.com/live2/k",
        }),
        output("chain", {
          bitrateKbps: 4000,
          url: "rtmp://127.0.0.1:1935/live/key02_x",
        }),
        output("local", {
          bitrateKbps: 4000,
          url: "rtmp://localhost/live/key02_x",
        }),
        output("srt", { bitrateKbps: 1000, url: "srt://dest.example:9000" }),
        output("idle", { bitrateKbps: null, url: "rtmp://b.example/live/k" }),
      ]),
    ];
    const { uplinkKbps } = build(pipelines).usage;
    assert.equal(uplinkKbps.outs, 5000);
    assert.equal(uplinkKbps.app, 5000);
  });

  test("an unparseable destination still counts as uplink", () => {
    const pipelines = [
      pipeline(1, liveInput(), [
        output("odd", { bitrateKbps: 700, url: "not a url" }),
      ]),
    ];
    assert.equal(build(pipelines).usage.uplinkKbps.outs, 700);
  });

  test("are the whole system, so the filter and searches leave them alone", () => {
    const pipelines = [
      pipeline(1, liveInput(), [output("a", { cpuPercent: 30 }), stopped("b")]),
    ];
    const all = build(pipelines).usage;
    assert.deepEqual(
      build(pipelines, { filter: "issues", outputSearch: "zzz" }).usage,
      all,
    );
  });
});

describe("advice about how an output is configured", () => {
  const shared = "rtmp://live.example/app/shared";

  test("makes an output an issue without changing its status", () => {
    const pipelines = [
      pipeline(1, liveInput(), [
        output("a", { url: shared }),
        // Track 1 on an RTMP input only costs CPU, and the same destination twice is
        // an operator's choice (a backup pipeline).
        output("track1", { audioEncoding: "0" }),
      ]),
      pipeline(2, liveInput(), [output("b", { url: shared })]),
    ];
    const model = build(pipelines, { filter: "issues" });
    assert.deepEqual(outputNames(model.outputs), [
      "Out a",
      "Out track1",
      "Out b",
    ]);
    assert.equal(model.outputs.issues, 3);
    assert.equal(model.totals.issues, 3);
    assert.deepEqual(
      build(pipelines).outputs.rows.map((r) => r.status),
      ["good", "good", "good"],
    );
  });
});

describe("the line under a pipeline's name", () => {
  test("says how long the input is live, its type and readers, and leaves the format to the card below", () => {
    const live = liveInput({
      readers: 1,
      video: { width: 1920, height: 1080, fps: 50 } as InputHealth["video"],
    });
    assert.deepEqual(
      pipelineSummary(pipeline(1, live, [], { onAir: "main" })),
      ["Live · 2m 0s", "RTMP", "1 reader"],
    );
  });

  test("an offline input shows its type and no figures", () => {
    assert.deepEqual(
      pipelineSummary(pipeline(1, offInput(), [], { onAir: "main" })),
      ["Offline", "RTMP"],
    );
  });
});
