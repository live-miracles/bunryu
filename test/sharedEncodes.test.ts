import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  parsePipelines,
  pipelineBusyHint,
} from "../public/ts/core/pipeline.ts";
import { sharedEncodeLabel } from "../public/ts/core/renditions.ts";
import { state } from "../public/ts/core/state.ts";
import type { StatusIssue } from "../public/ts/core/status.ts";
import { RESTART_LOCKOUT_MS } from "../public/ts/features/restart-lock.ts";
import {
  renderSharedEncodeRows,
  type SharedEncodeCardDeps,
  type SharedEncodeSide,
  type SharedEncodeStatus,
  sharedEncodeIndicator,
  sharedEncodeUsage,
} from "../public/ts/features/shared-encodes.ts";
import type {
  LayoutOrderEntry,
  Output,
  OutputStatus,
  OutputView,
  Pipeline,
  PipelineHealth,
  PipelineView,
  SharedEncodeHealth,
} from "../public/ts/types.ts";
import type { Pipeline as ServerPipeline } from "../src/types.ts";
import { buildHealthVerdicts } from "../src/utils/healthVerdicts.ts";
import { sharedEncodeIssue } from "../src/utils/outputStatus.ts";
import { sharedEncodeIds } from "../src/utils/renditions.ts";
import { noInputUrls } from "./helpers/inputUrls.ts";

// A shared encode is the server's own process, not a stored output: it is only in the
// health snapshot, under "<pipeline>:<recipe key>".
const ENC = "1:720p_a1";

const outputRow = (id: string, overrides: Partial<Output> = {}): Output => ({
  id,
  pipelineId: "1",
  name: `out ${id}`,
  desiredState: "running",
  videoEncoding: "copy",
  url: `rtmp://dest.example/live/${id}`,
  audioEncoding: "copy",
  watchUrl: "",
  lastError: null,
  hasErrorHistory: false,
  sharedEncodeId: null,
  ...overrides,
});
// An output's health as the server sends it: the dashboard's OutputStatus with the
// encode it reads always present, which the server's verdict rules require.
type OutputHealthRow = OutputStatus & { renditionId: string | null };

const outputHealth = (
  overrides: Partial<OutputStatus> = {},
): OutputHealthRow => ({
  status: "running",
  pid: 1,
  bitrateKbps: 3000,
  startedAtMs: Date.now() - 65_000,
  failures: 0,
  nextRetryAtMs: null,
  warningReason: null,
  warningSinceMs: null,
  speed: null,
  lastError: null,
  hasErrorHistory: false,
  memoryUsageBytes: null,
  memoryLimitBytes: null,
  cpuPercent: null,
  renditionId: null,
  ...overrides,
});

// A shared encode's health entry (the 720p encode of audio track 2 by default).
const encodeHealth = (
  overrides: Partial<SharedEncodeHealth> = {},
): SharedEncodeHealth => ({
  ...outputHealth(),
  name: "Shared encode 720p · track 2",
  videoEncoding: "720p",
  audioEncoding: "1",
  wanted: true,
  ready: true,
  readers: 2,
  ...overrides,
});
const ENCODES = (overrides: Partial<SharedEncodeHealth> = {}) => ({
  [ENC]: encodeHealth(overrides),
});

// A live input with good media: the right half of a shared encode's dot is green.
const GOOD_INPUT = {
  connected: true,
  mediaOk: true,
  mediaError: null,
  recvBitrateKbps: 4000,
  uptimeMs: 120_000,
  audioTracks: [{}],
  audio: null,
};

// The slice of a pipeline's health these tests need; the SRT bonding block is left out.
function pipelineHealthOf(
  outputs: Record<string, OutputHealthRow>,
  sharedEncodes: Record<string, SharedEncodeHealth>,
): PipelineHealth & { outputs: Record<string, OutputHealthRow> } {
  return {
    input: GOOD_INPUT,
    outputs,
    sharedEncodes,
    alerts: [],
  } as unknown as PipelineHealth & {
    outputs: Record<string, OutputHealthRow>;
  };
}

function parse({
  outputs,
  health = {},
  encodes = ENCODES(),
  layoutOrder = [],
}: {
  outputs: Output[];
  health?: Record<string, OutputHealthRow>;
  encodes?: Record<string, SharedEncodeHealth>;
  layoutOrder?: LayoutOrderEntry[];
}): PipelineView {
  // The server and the dashboard type a pipeline differently (a number id, no URLs).
  const serverPipelines: ServerPipeline[] = [
    {
      id: 1,
      name: "P1",
      streamKey: "key01",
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
  const pipelines: Pipeline[] = [
    {
      id: "1",
      name: "P1",
      streamKey: "key01",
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
      rtmpPublishUrl: "",
      srtPublishUrl: "",
      rtmpPublishUrlLocal: "",
      srtPublishUrlLocal: "",
      inputs: noInputUrls,
    },
  ];
  const pipelineHealth = pipelineHealthOf(health, encodes);
  const serverOutputs = outputs.map((o) => ({
    ...o,
    id: Number(o.id),
    pipelineId: 1,
  }));
  const encodeIds = sharedEncodeIds(serverOutputs);
  return parsePipelines(
    {
      pipelines,
      // As /api/config sends them.
      outputs: outputs.map((o) => ({
        ...o,
        sharedEncodeId: encodeIds.get(Number(o.id)) ?? null,
      })),
      layoutOrder,
    },
    {
      pipelines: { 1: pipelineHealth },
      // What the server sends: its verdicts on the same outputs and health.
      verdicts: buildHealthVerdicts({
        pipelines: serverPipelines,
        outputs: serverOutputs,
        health: { 1: pipelineHealth },
      }),
    },
  )[0];
}

// An output of the parsed pipeline; the test fails here if it is not there.
function outOf(p: PipelineView, id: string): OutputView {
  const out = p.outs.find((o) => o.id === id);
  assert.ok(out, `output ${id}`);
  return out;
}

// The first match of `re` in `html`; the test fails here when there is none.
function firstMatch(html: string, re: RegExp): RegExpMatchArray {
  const m = html.match(re);
  assert.ok(m, `${re} in the html`);
  return m;
}

const FLEET = () => [
  outputRow("1", { name: "Plain", url: "rtmp://plain.example/live/k" }),
  outputRow("3", {
    name: "YouTube",
    videoEncoding: "720p",
    audioEncoding: "1",
  }),
  outputRow("4", {
    name: "Twitch",
    videoEncoding: "720p",
    audioEncoding: "1",
  }),
  outputRow("5", {
    name: "Multi",
    audioEncoding: "0,1",
    url: "srt://dest.example:9000?mode=caller",
  }),
  outputRow("7", {
    name: "No encode yet",
    videoEncoding: "1080p",
    audioEncoding: "copy",
  }),
];

describe("parsePipelines: shared encodes", () => {
  test("a shared encode comes from health, not from the outputs; outs keeps only the user outputs, in order", () => {
    const p = parse({ outputs: FLEET() });

    assert.deepEqual(
      p.outs.map((o) => o.id),
      ["1", "3", "4", "5", "7"],
    );
    assert.deepEqual(
      p.renditions.map((o) => o.id),
      [ENC],
    );
  });

  test("two stopped outputs with one recipe show an idle encode: grey, linked, not in use", () => {
    const pair = ["1", "2"].map((id) =>
      outputRow(id, { audioEncoding: "0", desiredState: "stopped" }),
    );
    const stopped = outputHealth({ status: "stopped", startedAtMs: null });
    const p = parse({
      outputs: pair,
      health: { "1": stopped, "2": stopped },
      encodes: {},
    });

    const [idle] = p.renditions;
    assert.equal(idle.id, "1:copy_a0");
    assert.equal(idle.name, "Shared encode T1 160k");
    assert.equal(idle.verdict.status, "off");
    assert.equal(idle.dependents.length, 2);
    assert.equal(outOf(p, "1").sharedEncode?.id, idle.id);
    assert.equal(pipelineBusyHint(p, "Stop all outputs"), null);
    const html = renderSharedEncodeRows(p, { restartLocked: () => false });
    assert.match(html, /2 outs · 0 reads/);
    assert.match(html, /data-action="restart-shared"[^>]*disabled/);

    const single = parse({ outputs: pair.slice(0, 1), encodes: {} });
    assert.deepEqual(single.renditions, []);
  });

  test("a shared encode wanted running keeps delete disabled after the outputs stop", () => {
    const stop = "Stop all outputs before deleting";
    const user = (desiredState: "running" | "stopped") =>
      outputRow("1", { desiredState });
    const hint = (
      desiredState: "running" | "stopped",
      encodes: Record<string, SharedEncodeHealth>,
    ) =>
      pipelineBusyHint(parse({ outputs: [user(desiredState)], encodes }), stop);

    assert.equal(hint("running", ENCODES()), stop);
    assert.match(
      hint("stopped", ENCODES()) ?? "",
      /shared encode is still stopping/,
    );
    assert.equal(
      hint(
        "stopped",
        ENCODES({ wanted: false, status: "stopped", ready: false }),
      ),
      null,
    );
  });

  test("a pipeline with no shared encodes has an empty renditions list", () => {
    const p = parse({ outputs: [outputRow("1")], encodes: {} });
    assert.deepEqual(p.renditions, []);
    assert.equal(p.outs.length, 1);
  });

  test("outputs with a shared recipe point at their rendition; the rest do not", () => {
    const p = parse({ outputs: FLEET() });
    const byId = Object.fromEntries(p.outs.map((o) => [o.id, o]));

    assert.equal(byId["3"].sharedEncode?.id, ENC);
    assert.equal(byId["4"].sharedEncode?.id, ENC);
    assert.equal(byId["1"].sharedEncode, null, "plain copy");
    assert.equal(byId["5"].sharedEncode, null, "multi-track");
    assert.equal(byId["7"].sharedEncode, null, "encode not created yet");
  });

  test("a rendition lists its dependents", () => {
    const p = parse({ outputs: FLEET() });
    assert.deepEqual(
      p.renditions[0].dependents.map((d) => d.name),
      ["YouTube", "Twitch"],
    );
  });

  test("health fills ready, readers and status on the rendition", () => {
    const p = parse({
      outputs: FLEET(),
      encodes: ENCODES({ ready: true, readers: 2 }),
    });

    assert.equal(p.renditions[0].ready, true);
    assert.equal(p.renditions[0].readers, 2);
    assert.equal(p.renditions[0].status, "running");
  });

  test("a stale layout order that mentions a rendition id changes nothing for outs", () => {
    const p = parse({
      outputs: FLEET(),
      layoutOrder: [{ id: 1, outs: [4, 2, 3] }],
    });

    assert.deepEqual(
      p.outs.map((o) => o.id),
      ["4", "3", "1", "5", "7"],
    );
    assert.deepEqual(
      p.renditions.map((o) => o.id),
      [ENC],
    );
  });
});

describe("parsePipelines: outputs that started direct", () => {
  test("a running output that is not reading the encode is not linked to it, and is not its dependent", () => {
    const p = parse({
      outputs: FLEET(),
      encodes: ENCODES({ ready: true, readers: 1 }),
      health: {
        // started while it was alone with its recipe: running, reading the input
        "3": outputHealth({ renditionId: null }),
        // started later: reads the encode
        "4": outputHealth({ renditionId: ENC }),
      },
    });
    const byId = Object.fromEntries(p.outs.map((o) => [o.id, o]));

    assert.equal(byId["3"].sharedEncode, null);
    assert.equal(byId["4"].sharedEncode?.id, ENC);
    assert.deepEqual(
      p.renditions[0].dependents.map((d) => d.id),
      ["4"],
    );
  });

  test("outputs that are not running yet are linked: they will read the encode when they start", () => {
    const p = parse({
      outputs: FLEET(),
      health: { "3": outputHealth({ status: "stopped", startedAtMs: null }) },
    });
    assert.equal(outOf(p, "3").sharedEncode?.id, ENC);
    assert.deepEqual(
      p.renditions[0].dependents.map((d) => d.id),
      ["3", "4"],
    );
  });

  test("a running direct output gets no waiting warning, even while the encode is down", () => {
    const p = parse({
      outputs: FLEET(),
      encodes: ENCODES({ ready: false, status: "failed" }),
      health: { "3": outputHealth({ renditionId: null }) },
    });
    assert.equal(sharedEncodeIssue(outOf(p, "3")), null);
  });
});

describe("sharedEncodeIssue", () => {
  const view = (
    rendition: Partial<SharedEncodeHealth> = {},
    output: Partial<OutputStatus> = {},
  ) => {
    const p = parse({
      outputs: FLEET(),
      encodes: ENCODES(rendition),
      health: {
        "3": outputHealth({
          status: "stopped",
          startedAtMs: null,
          ...output,
        }),
      },
    });
    return outOf(p, "3");
  };

  test("waiting for a rendition that is not ready yet", () => {
    const issue = sharedEncodeIssue(view({ status: "running", ready: false }));
    assert.ok(issue);
    assert.equal(issue.severity, "warning");
    assert.equal(issue.message, "Waiting for Shared encode 720p · track 2");
  });

  test("a failed rendition is named with its last error line", () => {
    const issue = sharedEncodeIssue(
      view({
        status: "failed",
        ready: false,
        lastError: `${Date.now()}\nexit=1\nConnection refused`,
        failures: 2,
      }),
    );
    assert.ok(issue);
    assert.equal(issue.severity, "warning");
    assert.equal(issue.message, "Shared encode failed: Connection refused");
  });

  test("a rendition that is between retries with a current error counts as failed", () => {
    const issue = sharedEncodeIssue(
      view({
        status: "stopped",
        startedAtMs: null,
        failures: 1,
        ready: false,
        lastError: `${Date.now()}\nexit=1\nBroken pipe`,
      }),
    );
    assert.ok(issue);
    assert.equal(issue.message, "Shared encode failed: Broken pipe");
  });

  test("also while the output itself is in the failed state after being restarted by the rendition", () => {
    const issue = sharedEncodeIssue(
      view({ status: "running", ready: false }, { status: "failed" }),
    );
    assert.ok(issue);
    assert.match(issue.message, /^Waiting for Shared encode /);
  });

  test("nothing to say when the rendition is ready, the output runs, or it is stopped", () => {
    assert.equal(
      sharedEncodeIssue(view({ status: "running", ready: true })),
      null,
    );
    assert.equal(
      sharedEncodeIssue(
        view({ ready: false, status: "running" }, { status: "running" }),
      ),
      null,
    );
    const p = parse({
      outputs: FLEET().map((o) =>
        o.id === "3" ? { ...o, desiredState: "stopped" as const } : o,
      ),
    });
    assert.equal(sharedEncodeIssue(outOf(p, "3")), null);
  });

  test("an output without a shared encode has no issue", () => {
    const p = parse({ outputs: FLEET() });
    assert.equal(sharedEncodeIssue(outOf(p, "1")), null);
    assert.equal(sharedEncodeIssue(outOf(p, "7")), null);
  });

  test("a rendition whose desired state is stopped is idle, not an error", () => {
    const p = parse({
      outputs: FLEET(),
      encodes: ENCODES({ wanted: false, status: "stopped", ready: false }),
      health: { "3": outputHealth({ status: "stopped", startedAtMs: null }) },
    });
    const issue = sharedEncodeIssue(outOf(p, "3"));
    assert.ok(issue);
    assert.match(issue.message, /^Waiting for Shared encode /);
  });
});

describe("sharedEncodeLabel and sharedEncodeUsage", () => {
  // Only these four fields of a rendition are read here.
  const r = (
    video: string,
    audio: string,
    dependents: unknown[] = [],
    readers: number | null = null,
  ) =>
    ({
      videoEncoding: video,
      audioEncoding: audio,
      dependents,
      readers,
    }) as unknown as OutputView;

  test("names the video unless it is copy and the audio track as T<n>", () => {
    assert.equal(sharedEncodeLabel(r("720p", "1")), "720p · T2 160k");
    assert.equal(sharedEncodeLabel(r("copy", "0")), "T1 160k");
    assert.equal(sharedEncodeLabel(r("copy", "0c1")), "T1 Ch2 160k");
    assert.equal(sharedEncodeLabel(r("1080p", "copy")), "1080p");
  });

  test("counts the outputs that use it and the clients reading it", () => {
    assert.equal(
      sharedEncodeUsage(r("copy", "0", [{}], null)),
      "1 out · 0 reads",
    );
    assert.equal(
      sharedEncodeUsage(r("copy", "0", [{}, {}], 1)),
      "2 outs · 1 read",
    );
  });
});

describe("Shared encodes card", () => {
  const side = (
    status: SharedEncodeStatus,
    issues: StatusIssue[] = [],
  ): SharedEncodeSide => ({
    status,
    issues,
  });
  const deps = (
    overrides: Partial<SharedEncodeCardDeps> = {},
  ): SharedEncodeCardDeps => ({
    restartLocked: () => false,
    ...overrides,
  });
  // The pipeline with the verdicts the two halves of the dot show replaced: the encode's
  // own, and the input's.
  const withSides = (
    pipeline: PipelineView,
    { ffmpeg, input }: { ffmpeg?: SharedEncodeSide; input?: SharedEncodeSide },
  ): PipelineView => ({
    ...pipeline,
    input: { ...pipeline.input, verdict: input ?? pipeline.input.verdict },
    renditions: pipeline.renditions.map((r) => ({
      ...r,
      verdict: { ...r.verdict, withoutInput: ffmpeg ?? r.verdict.withoutInput },
    })),
  });
  const pipelineWith = (
    renditionHealth: Partial<SharedEncodeHealth> = {},
    rows = FLEET(),
  ) =>
    parse({
      outputs: rows,
      encodes: ENCODES({
        ready: true,
        readers: 2,
        cpuPercent: 41,
        memoryUsageBytes: 90 * 1024 * 1024,
        memoryLimitBytes: 650 * 1024 * 1024,
        ...renditionHealth,
      }),
    });

  test("counts uptime on the server's clock, not the browser's", (t) => {
    // The browser's clock runs an hour behind the server's.
    const serverNowMs = Date.now() + 3_600_000;
    state.health.generatedAt = new Date(serverNowMs).toISOString();
    t.after(() => {
      state.health.generatedAt = "";
    });
    const p = pipelineWith({ startedAtMs: serverNowMs - 65_000 });

    assert.match(renderSharedEncodeRows(p, deps()), />1m 5s</);
  });

  test("shows one row per rendition with name, counts, uptime and metrics", () => {
    const html = renderSharedEncodeRows(pipelineWith(), deps());

    assert.equal((html.match(/data-shared-encode=/g) ?? []).length, 1);
    assert.ok(
      !html.includes("Shared encode"),
      "the card title already says it; the row shows only the encoding",
    );
    assert.match(html, />720p</);
    assert.match(html, />T2 160k</);
    assert.match(html, /2 outs · 2 reads/);
    assert.match(html, /1m 5s/);
    // An encode always shows its CPU (what it costs); the other figures only when off.
    assert.match(html, /title="CPU \(% of a core\)"[^>]*>41%?</);
    assert.ok(
      !/title="(bitrate|memory)/.test(html),
      "a healthy encode has no other figure",
    );
  });

  test("shows each figure that is off as its own badge, like an output card", () => {
    const html = renderSharedEncodeRows(
      pipelineWith({
        bitrateKbps: 120,
        memoryUsageBytes: 600 * 1024 * 1024,
        speed: 0.8,
      }),
      deps(),
    );

    assert.match(
      html,
      /badge-warning[^>]*title="bitrate: below 200 kbps">120 kbps</,
    );
    assert.match(html, /title="memory"/);
    assert.match(html, /title="speed \(x realtime\)"/);
    assert.match(html, /title="CPU \(% of a core\)"/);
  });

  describe("status dot", () => {
    const dot = (html: string) =>
      firstMatch(html, /<div aria-label="status"[^>]*>/)[0];
    // The text of the problems, on the row under the dot.
    const issues = (html: string) =>
      firstMatch(
        html,
        /data-shared-encode-issues>((?:<div[^>]*>[^<]*<\/div>)+)<\/div>/,
      )[1];

    test("is split: the left half is FFmpeg, the right half is the SRS input", () => {
      const html = renderSharedEncodeRows(
        withSides(pipelineWith(), {
          ffmpeg: side("error", [{ severity: "error", message: "x" }]),
          input: side("warn", [{ severity: "warning", message: "y" }]),
        }),
        deps(),
      );
      assert.match(
        dot(html),
        /var\(--dot-bad\) 0 45%, transparent 45% 55%, var\(--dot-warn\) 55% 100%/,
      );
    });

    test("lists the problems of both halves on the row, with no tooltip", () => {
      const html = renderSharedEncodeRows(
        withSides(pipelineWith(), {
          ffmpeg: side("error", [{ severity: "error", message: "enc died" }]),
          input: side("warn", [
            { severity: "warning", message: "no keyframes" },
          ]),
        }),
        deps(),
      );
      const text = issues(html);
      assert.match(
        text,
        /<div class="text-error text-xs leading-snug">enc died<\/div>/,
      );
      assert.match(
        text,
        /<div class="text-warning text-xs leading-snug">no keyframes<\/div>/,
      );
      assert.ok(
        text.indexOf("enc died") < text.indexOf("no keyframes"),
        "FFmpeg first",
      );
      assert.ok(!/aria-label="status"[^>]*js-tooltip/.test(html));
    });

    test("a healthy encode lists nothing", () => {
      assert.ok(
        !/data-shared-encode-issues/.test(
          renderSharedEncodeRows(pipelineWith(), deps()),
        ),
      );
    });

    test("an encode nobody uses is grey on both sides", () => {
      const html = renderSharedEncodeRows(
        withSides(
          pipelineWith({
            status: "stopped",
            startedAtMs: null,
            ready: false,
            wanted: false,
          }),
          { input: side("error", [{ severity: "error", message: "z" }]) },
        ),
        deps(),
      );
      assert.match(
        dot(html),
        /var\(--dot-off\) 0 45%, transparent 45% 55%, var\(--dot-off\) 55% 100%/,
      );
      assert.ok(
        !/>z</.test(html),
        "the input problem is not listed while idle",
      );
    });
  });

  test("sharedEncodeIndicator greys both halves for an encode nobody uses", () => {
    const rendition = pipelineWith().renditions[0];
    const input = side("error", [{ severity: "error", message: "z" }]);
    const live = sharedEncodeIndicator(rendition, side("good"), input);
    assert.equal(live.input.status, "error");
    const idle = sharedEncodeIndicator(
      { ...rendition, desiredState: "stopped" },
      side("good"),
      input,
    );
    assert.deepEqual([idle.ffmpeg.status, idle.input.status], ["off", "off"]);
    assert.deepEqual(idle.input.issues, []);
  });

  test("shows the encoding as badges like an output card: video if not copy, audio as T<n>", () => {
    const only = (video: string, audio: string) =>
      renderSharedEncodeRows(
        parse({
          outputs: [],
          encodes: {
            [ENC]: encodeHealth({
              videoEncoding: video,
              audioEncoding: audio,
              ready: true,
              readers: 0,
            }),
          },
        }),
        deps(),
      );
    const both = only("720p", "1");
    assert.match(
      both,
      /<span class="badge badge-sm badge-accent badge-soft whitespace-nowrap">720p<\/span>/,
    );
    assert.match(
      both,
      /<span class="badge badge-xs badge-accent badge-soft whitespace-nowrap">T2 160k<\/span>/,
    );

    const audioOnly = only("copy", "0");
    assert.match(audioOnly, />T1 160k</);
    assert.ok(!audioOnly.includes(">copy<"), "copy video is not a badge");
    assert.ok(!audioOnly.includes("badge-sm badge-accent"));

    const videoOnly = only("1080p", "copy");
    assert.match(videoOnly, />1080p</);
    assert.ok(
      !videoOnly.includes("badge-xs badge-accent"),
      "source audio is not a badge",
    );
  });

  test("uses singular forms and zero readers", () => {
    const p = parse({
      outputs: FLEET(),
      encodes: ENCODES({ readers: 0 }),
      // The other one started direct.
      health: {
        "3": outputHealth({ renditionId: ENC }),
        "4": outputHealth({ renditionId: null }),
      },
    });
    assert.match(renderSharedEncodeRows(p, deps()), /1 out · 0 reads/);
    const p1 = pipelineWith({ readers: 1 });
    assert.match(renderSharedEncodeRows(p1, deps()), /2 outs · 1 read\b/);
  });

  test("renders nothing for a pipeline without renditions", () => {
    assert.equal(
      renderSharedEncodeRows(
        parse({ outputs: [outputRow("1")], encodes: {} }),
        deps(),
      ),
      "",
    );
  });

  test("shows failures and the current last error with its time", () => {
    const ts = new Date(2026, 9, 17, 12, 34, 56).getTime();
    const html = renderSharedEncodeRows(
      pipelineWith({
        status: "failed",
        startedAtMs: null,
        failures: 3,
        lastError: `${ts}\nexit=1\nServer returned 403`,
        hasErrorHistory: true,
      }),
      deps(),
    );

    assert.match(html, /Server returned 403/);
    assert.match(html, /12:34:56/);
    assert.match(html, />3</, "failure count");
    assert.match(html, /data-action="error-info" data-out-id="1:720p_a1"/);
  });

  test("no error line while the rendition is stopped, no failure badge at zero", () => {
    const ts = Date.now();
    const pipeline = parse({
      outputs: FLEET(),
      encodes: ENCODES({
        status: "stopped",
        lastError: `${ts}\nboom`,
        startedAtMs: null,
        wanted: false,
      }),
    });
    // (A pipeline without renditions would have failed inside the render below.)
    assert.ok(pipeline);
    const stopped = renderSharedEncodeRows(pipeline, deps());
    assert.ok(!stopped.includes("boom"));
    assert.ok(
      !renderSharedEncodeRows(pipelineWith(), deps()).includes("badge-error"),
    );
  });

  test("History only when there is a history; Restart only enabled while running and not locked", () => {
    const none = renderSharedEncodeRows(pipelineWith(), deps());
    assert.ok(!none.includes('data-action="error-info"'));
    assert.match(
      none,
      /data-action="restart-shared" data-out-id="1:720p_a1"(?![^>]*disabled)/,
    );

    const locked = renderSharedEncodeRows(
      pipelineWith(),
      deps({ restartLocked: () => true }),
    );
    assert.match(locked, /data-action="restart-shared"[^>]*disabled/);

    const stopped = renderSharedEncodeRows(
      pipelineWith({ status: "stopped", startedAtMs: null, ready: false }),
      deps(),
    );
    assert.match(stopped, /data-action="restart-shared"[^>]*disabled/);
    assert.equal(RESTART_LOCKOUT_MS, 5000);
  });

  test("History is red only while the latest record is a crash", () => {
    const button = (over: Partial<OutputStatus>) =>
      firstMatch(
        renderSharedEncodeRows(
          pipelineWith({ hasErrorHistory: true, ...over }),
          deps(),
        ),
        /<button[^>]*data-action="error-info"[^>]*>/,
      )[0];

    assert.match(button({ lastError: `${Date.now()}\nexit=1` }), /text-error/);
    assert.ok(!/text-error/.test(button({ lastError: null })));
  });

  test("Restart is styled like Start/Stop and sits between the status dot and the encoding", () => {
    const html = renderSharedEncodeRows(pipelineWith(), deps());
    const dot = html.indexOf('aria-label="status"');
    const restart = html.indexOf('data-action="restart-shared"');
    const name = html.indexOf(">720p<");
    const history = html.indexOf('data-action="error-info"');

    assert.ok(
      dot >= 0 && dot < restart && restart < name,
      "dot, then Restart, then the encoding",
    );
    assert.match(
      html,
      /<button class="btn btn-xs btn-square btn-warning btn-outline"[^>]*data-action="restart-shared"/,
    );
    assert.ok(
      !/btn-ghost[^>]*data-action="restart-shared"/.test(html),
      "not the ghost icon button",
    );
    assert.equal(history, -1, "no history yet in this fixture");
    const withHistory = renderSharedEncodeRows(
      pipelineWith({ hasErrorHistory: true }),
      deps(),
    );
    assert.ok(
      withHistory.indexOf('data-action="error-info"') >
        withHistory.indexOf(">720p<"),
      "History stays on the right",
    );
  });

  test("one wrapping row like an output card: dot, Restart, every badge, History pushed to the end", () => {
    const html = renderSharedEncodeRows(
      pipelineWith({ hasErrorHistory: true, failures: 2, bitrateKbps: 120 }),
      deps(),
    );
    const at = (needle: string) => html.indexOf(needle);
    const order = [
      at('aria-label="status"'),
      at('data-action="restart-shared"'),
      at(">720p<"),
      at(">T2 160k<"),
      at("1m 5s"),
      at("2 outs · 2 reads"),
      at("120 kbps"),
      at("badge-error"),
      at('data-action="error-info"'),
    ];

    assert.ok(
      order.every((i) => i >= 0),
      JSON.stringify(order),
    );
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
      "dot, Restart, encoding, uptime, counts, metrics, failures, then History",
    );
    // All of them are siblings in one wrapping flex row, so they only wrap when
    // the card is too narrow; History is the right-aligned item at the end.
    assert.equal(
      (html.match(/flex-wrap/g) ?? []).length,
      1,
      "a single wrapping row",
    );
    assert.match(html, /ml-auto[^"]*">\s*<button[^>]*data-action="error-info"/);
  });

  test("lists the dependent output names in the tooltip", () => {
    const html = renderSharedEncodeRows(pipelineWith(), deps());
    assert.match(html, /js-tooltip/);
    assert.match(html, /YouTube/);
    assert.match(html, /Twitch/);
    assert.ok(!html.includes("Plain"), "only outputs that use it");
  });

  test("every string from names and errors is escaped", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const rows = FLEET().map((o) => (o.id === "3" ? { ...o, name: evil } : o));
    const html = renderSharedEncodeRows(
      parse({
        outputs: rows,
        encodes: ENCODES({
          name: evil,
          ready: false,
          status: "failed",
          startedAtMs: null,
          failures: 1,
          lastError: `${Date.now()}\n${evil}`,
        }),
      }),
      deps(),
    );

    assert.ok(!html.includes("<img"), html);
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  });
});
