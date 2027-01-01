import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { describe, test } from "node:test";
import type { InputAlertSources } from "../src/services/inputLifecycle.ts";
import { createInputLifecycle } from "../src/services/inputLifecycle.ts";
import { createInputState } from "../src/services/inputState.ts";
import type { LiveStream } from "../src/services/liveStreams.ts";
import type { ProbeResult } from "../src/services/mediaProbe.ts";
import type { ProbeScheduler } from "../src/services/probeScheduler.ts";
import type { SwitcherStream } from "../src/services/switcher.ts";
import type { InputProtocol, OnAirInput, PipelineInput } from "../src/types.ts";
import type { SrsStream, SrsStreamVideo } from "../src/utils/srs.ts";

const START = 1_700_000_000_000;
const SEC = 1000;

const pipeline = {
  id: 1,
  streamKey: "key01",
  backup: false,
  onAir: "main" as PipelineInput,
  mainType: "rtmp" as InputProtocol,
  backupType: "rtmp" as InputProtocol,
};

interface FormatRestart {
  id: number;
  why: string;
  since: number;
}

function stream(over: Partial<LiveStream> = {}): LiveStream {
  return {
    protocol: "rtmp",
    publisherId: "cid-1",
    sinceMs: 0,
    publisherIp: null,
    publisherType: null,
    recvBitrateKbps: 0,
    sendBitrateKbps: 0,
    readers: 0,
    srs: null,
    ...over,
  };
}

// What SRS reports for the stream, for the frame counter.
function srsStream(over: Partial<SrsStream> = {}): SrsStream {
  return {
    id: "stream-1",
    app: "live",
    name: "key01",
    vhost: "__defaultVhost__",
    tcUrl: "rtmp://x/live",
    live_ms: 0,
    publish: { active: true, cid: "cid-1" },
    kbps: { recv_30s: 0, send_30s: 0 },
    clients: 0,
    video_frames: 0,
    recv_bytes: 0,
    send_bytes: 0,
    ...over,
  };
}

function probeResult(
  width = 1920,
  tracks = 1,
  over: {
    video?: Partial<NonNullable<ProbeResult["video"]>>;
    track?: Partial<ProbeResult["audioTracks"][number]>;
    // Overrides only this track (an index), the others keep the defaults.
    trackAt?: [number, Partial<ProbeResult["audioTracks"][number]>];
  } = {},
): ProbeResult {
  return {
    video: {
      codec: "h264",
      profile: "High",
      level: "4.0",
      width,
      height: 1080,
      ...over.video,
    },
    audio: null,
    audioTracks: Array.from({ length: tracks }, (_, index) => ({
      index,
      codec: "aac",
      sampleRate: 48000,
      channels: 2,
      profile: "LC",
      language: null,
      title: null,
      pid: null,
      ...over.track,
      ...(over.trackAt?.[0] === index ? over.trackAt[1] : {}),
    })),
  };
}

// A lifecycle over fakes, with the clock under the test's control.
function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const logs: Array<{ pipelineId: number; event: string; message: string }> =
    [];
  const events: Array<{ event: string } & Record<string, unknown>> = [];
  const probeCalls: unknown[][] = [];
  const restarts: Array<{ id: number; base: number | undefined }> = [];
  const formatRestarts: FormatRestart[] = [];
  // What the fake probe scheduler answers: whether the call scheduled an ffprobe.
  const launches = { next: true };
  // Pipelines whose outputs' watchdogs found their input stuck since the last poll.
  const inputFaults = new Set<number>();
  const recordingRestarts: FormatRestart[] = [];
  const inputState = createInputState();
  // What the pipeline's Switcher carries, for a test with backup on.
  const switcher: { stream: SwitcherStream | null; restarts: string[] } = {
    stream: null,
    restarts: [],
  };
  const lifecycle = createInputLifecycle({
    db: {
      appendPipelineLog: (pipelineId, event, message) =>
        logs.push({ pipelineId, event, message }),
    },
    outputService: {
      restartPipelineOutputs: (id, base) => {
        restarts.push({ id, base });
        return 2;
      },
      restartRunningOutputs: (id, why, since) => {
        formatRestarts.push({ id, why, since });
        return 3;
      },
      takeInputFault: (id) => inputFaults.delete(id),
    },
    recordings: {
      restartIfOlder: (id, why, since) => {
        recordingRestarts.push({ id, why, since });
      },
    },
    inputState,
    switcher: {
      stream: () => switcher.stream,
      restart: (_id, why) => {
        switcher.restarts.push(why);
        return true;
      },
    },
    probes: {
      ensure: ({ pipelineId, input, streamName, protocol }, stagger) => {
        probeCalls.push([
          "ensure",
          pipelineId,
          input,
          streamName,
          protocol,
          stagger,
        ]);
        return launches.next;
      },
      ensureKeyframes: () => {},
      clear: (...args: Parameters<ProbeScheduler["clear"]>) => {
        probeCalls.push(["clear", ...args]);
      },
      suspect: ({ pipelineId, input, streamName, protocol }) => {
        probeCalls.push(["suspect", pipelineId, input, streamName, protocol]);
        return true;
      },
    },
    diagnostics: {
      event: (event, fields) => {
        events.push({ event, ...fields });
      },
      close: async () => {},
    },
  });
  const staggers = { ffprobe: 0, restart: 0 };
  // The input is of the type of the stream it is given (LiveStreams answers for no other).
  const observe = (s: LiveStream | null, known = true) =>
    lifecycle.observe(
      { ...pipeline, mainType: s?.protocol ?? pipeline.mainType },
      { known, stream: s },
      staggers,
    );
  // A poll of the same pipeline with backup on: `s` is the stream of the input on air.
  const observeOn = (onAir: PipelineInput, s: LiveStream | null) =>
    lifecycle.observe(
      {
        ...pipeline,
        backup: true,
        onAir,
        [`${onAir}Type`]: s?.protocol ?? "rtmp",
      },
      { known: true, stream: s },
      staggers,
    );
  const alerts = (over: Partial<InputAlertSources> = {}) =>
    lifecycle.alerts(
      1,
      {
        fpsStream: undefined,
        nominalFps: null,
        connected: true,
        keyframes: null,
        video: null,
        ...over,
      },
      Date.now(),
    );
  const tick = (ms: number) => t.mock.timers.tick(ms);
  return {
    lifecycle,
    inputState,
    logs,
    events,
    probeCalls,
    restarts,
    formatRestarts,
    recordingRestarts,
    staggers,
    launches,
    inputFaults,
    switcher,
    observe,
    observeOn,
    alerts,
    tick,
  };
}

describe("input lifecycle: transitions", () => {
  test("a stream appearing is one online transition that probes and restarts outputs", (t) => {
    const {
      observe,
      logs,
      events,
      probeCalls,
      restarts,
      staggers,
      inputState,
    } = setup(t);
    const seen = observe(stream());
    assert.deepEqual(seen, { connected: true, isSrt: false });
    assert.deepEqual(logs, [
      {
        pipelineId: 1,
        event: "online",
        message: "Input media detected (rtmp)",
      },
    ]);
    assert.equal(events[0].event, "input-transition");
    assert.deepEqual(probeCalls, [["ensure", 1, "main", "key01", "rtmp", 0]]);
    assert.deepEqual(restarts, [{ id: 1, base: 0 }]);
    assert.deepEqual(staggers, { ffprobe: 1, restart: 2 });
    assert.equal(inputState.isLive(1), true);

    // Still live: probed again (the scheduler decides if it needs to) but no second transition.
    observe(stream());
    assert.equal(logs.length, 1);
    assert.equal(restarts.length, 1);
  });

  test("the ffprobe stagger moves only when a probe was scheduled", (t) => {
    const { observe, staggers, launches } = setup(t);
    launches.next = false;
    observe(stream());
    observe(stream());
    assert.equal(staggers.ffprobe, 0);
    launches.next = true;
    observe(stream());
    assert.equal(staggers.ffprobe, 1);
  });

  test("an SRT stream is an SRT input", (t) => {
    const { observe, logs } = setup(t);
    const seen = observe(stream({ protocol: "srt" }));
    assert.equal(seen.isSrt, true);
    assert.equal(logs[0].message, "Input media detected (srt)");
  });

  test("a stream going away logs the offline transition with its uptime and clears the input", (t) => {
    const { observe, logs, probeCalls, inputState, tick } = setup(t);
    observe(stream());
    tick(90 * SEC);
    const seen = observe(null);
    assert.deepEqual(seen, { connected: false, isSrt: false });
    assert.equal(logs.at(-1)?.event, "offline");
    assert.match(
      logs.at(-1)?.message ?? "",
      /^Input disconnected \(was live for 1m 30s\)$/,
    );
    assert.deepEqual(probeCalls.at(-1), ["clear", 1, "main"]);
    assert.equal(inputState.isLive(1), false);
  });

  test("while its server cannot be read the last state stands and nothing is logged", (t) => {
    const { observe, logs, restarts, inputState } = setup(t);
    observe(stream());
    const before = logs.length;
    const seen = observe(null, false);
    // Shown as not live, but not treated as a disconnect.
    assert.deepEqual(seen, { connected: false, isSrt: false });
    assert.equal(logs.length, before);
    assert.equal(restarts.length, 1);
    assert.equal(inputState.isLive(1), true);

    // Readable again with the stream still there: no second online transition.
    observe(stream());
    assert.equal(logs.length, before);
  });

  test("a new publisher cid is a publisher change: probe cleared, alert for 30 s", (t) => {
    const { observe, events, probeCalls, alerts, tick } = setup(t);
    observe(stream());
    tick(5 * SEC);
    observe(stream({ publisherId: "cid-2" }));
    // The old publisher's probe is dropped, then the new one is scheduled.
    assert.deepEqual(
      probeCalls.slice(-2).map((c) => c[0]),
      ["clear", "ensure"],
    );
    const change = events.find((e) => e.event === "input-publisher-transition");
    assert.ok(change);
    assert.deepEqual(
      { from: change.fromCid, to: change.toCid, protocol: change.protocol },
      { from: "cid-1", to: "cid-2", protocol: "rtmp" },
    );
    assert.deepEqual(
      alerts().map((a) => a.code),
      ["publisher-reconnected"],
    );
    tick(31 * SEC);
    assert.deepEqual(alerts(), []);
  });

  test("a new publisher starts a new recording file, a first one does not", (t) => {
    const { observe, tick, recordingRestarts, formatRestarts } = setup(t);
    observe(stream());
    assert.deepEqual(recordingRestarts, []);
    tick(5 * SEC);
    observe(stream({ publisherId: "cid-2" }));
    assert.deepEqual(recordingRestarts, [
      { id: 1, why: "the encoder reconnected", since: Date.now() },
    ]);
    assert.deepEqual(formatRestarts, [], "the outputs stay connected");
  });

  test("keepOnly forgets a deleted pipeline, so a reused id is not a publisher change", (t) => {
    const { observe, lifecycle, events } = setup(t);
    observe(stream());
    lifecycle.keepOnly(new Set());
    observe(stream({ publisherId: "cid-2" }));
    assert.equal(
      events.filter((e) => e.event === "input-publisher-transition").length,
      0,
    );
  });
});

describe("input lifecycle: output watchdog faults", () => {
  test("a connected input whose output watchdog fired is re-probed, once per fault", (t) => {
    const { observe, probeCalls, inputFaults } = setup(t);
    observe(stream());
    probeCalls.length = 0;

    inputFaults.add(1);
    observe(stream());
    assert.deepEqual(
      probeCalls.map((c) => c.slice(0, 2)),
      [
        ["ensure", 1],
        ["suspect", 1],
      ],
    );
    assert.deepEqual(probeCalls[1], ["suspect", 1, "main", "key01", "rtmp"]);

    probeCalls.length = 0;
    observe(stream());
    assert.deepEqual(
      probeCalls.map((c) => c[0]),
      ["ensure"],
      "the fault was taken: the next poll asks for nothing",
    );
  });

  test("a fault on a pipeline that is not connected is left to expire", (t) => {
    const { observe, probeCalls, inputFaults } = setup(t);

    inputFaults.add(1);
    observe(null);
    assert.equal(
      probeCalls.some((c) => c[0] === "suspect"),
      false,
    );
  });
});

describe("input lifecycle: alerts", () => {
  test("three disconnects within five minutes is flapping, and it ends as they age out", (t) => {
    const { observe, alerts, tick } = setup(t);
    for (let i = 0; i < 3; i++) {
      observe(stream());
      tick(10 * SEC);
      observe(null);
      tick(10 * SEC);
    }
    const flap = alerts().find((a) => a.code === "input-flapping");
    assert.ok(flap);
    assert.match(
      flap.message,
      /^Input disconnected 3 times in the last 5 minutes\.$/,
    );
    tick(5 * 60 * SEC);
    assert.deepEqual(alerts(), []);
  });

  test("two disconnects are not flapping", (t) => {
    const { observe, alerts, tick } = setup(t);
    for (let i = 0; i < 2; i++) {
      observe(stream());
      tick(10 * SEC);
      observe(null);
    }
    assert.deepEqual(alerts(), []);
  });

  test("a frame rate more than 10 % off the probed one alerts once the 2 minute window is full", (t) => {
    const { alerts, tick } = setup(t);
    const nominalFps = 50;
    const at = (frames: number) =>
      alerts({ fpsStream: srsStream({ video_frames: frames }), nominalFps });
    assert.deepEqual(at(1000), []); // window not full yet
    tick(60 * SEC);
    assert.deepEqual(at(1000 + 60 * 25), []);
    tick(60 * SEC);
    const low = at(1000 + 120 * 25); // 25 fps against 50
    assert.deepEqual(
      low.map((a) => a.code),
      ["input-low-framerate"],
    );
    assert.match(
      low[0].message,
      /^Input is delivering 25\.0 fps; ffprobe reports 50 fps\.$/,
    );
    tick(120 * SEC);
    assert.deepEqual(
      at(1000 + 120 * 25 + 120 * 50).map((a) => a.code),
      [],
    ); // back to 50 fps
  });

  test("a frame rate within tolerance, or no stream to measure, does not alert", (t) => {
    const { alerts, tick } = setup(t);
    alerts({ fpsStream: srsStream({ video_frames: 1000 }), nominalFps: 50 });
    tick(120 * SEC);
    assert.deepEqual(
      alerts({
        fpsStream: srsStream({ video_frames: 1000 + 120 * 52 }),
        nominalFps: 50,
      }),
      [],
    );
    tick(120 * SEC);
    assert.deepEqual(alerts({ fpsStream: undefined, nominalFps: 50 }), []);
  });

  test("keyframes too far apart alert only while connected", (t) => {
    const { alerts } = setup(t);
    const keyframes = {
      windowSec: 10,
      spanSec: 10,
      keyframes: 1,
      meanGapSec: null,
      maxGapSec: 10,
      checkedAt: START,
    };
    assert.deepEqual(
      alerts({ keyframes }).map((a) => a.code),
      ["input-keyframe-interval"],
    );
    // The measurement only: the limit and what to set are the dashboard's hint.
    assert.equal(
      alerts({ keyframes })[0].message,
      "Input keyframes are too far apart: only one keyframe in 10 s of video.",
    );
    assert.deepEqual(alerts({ keyframes, connected: false }), []);
  });

  test("an interlaced input alerts, naming its scan, only while connected", (t) => {
    const { alerts } = setup(t);
    const video: SrsStreamVideo = {
      codec: "h264",
      profile: "High",
      level: "4.0",
      width: 1920,
      height: 1080,
      fps: 25,
      fieldOrder: "tt",
    };
    const found = alerts({ video });
    assert.deepEqual(
      found.map((a) => a.code),
      ["input-interlaced"],
    );
    assert.equal(found[0].severity, "warning");
    assert.match(found[0].message, /^Input is interlaced \(1080i25tff\)/);
    assert.equal(
      alerts({ video: { ...video, fieldOrder: "bb" } })[0].code,
      "input-interlaced",
    );
    assert.deepEqual(alerts({ video, connected: false }), []);
  });

  test("progressive, unknown or unprobed scan does not alert", (t) => {
    const { alerts } = setup(t);
    const video: SrsStreamVideo = {
      codec: "h264",
      profile: "High",
      level: "4.0",
      width: 1920,
      height: 1080,
      fps: 50,
    };
    for (const fieldOrder of ["progressive", "unknown", null, undefined]) {
      assert.deepEqual(
        alerts({ video: { ...video, fieldOrder } }),
        [],
        String(fieldOrder),
      );
    }
    assert.deepEqual(alerts({ video: null }), []);
  });
});

describe("input lifecycle: format changes", () => {
  test("the first probe records a format; a different one later restarts the running outputs", (t) => {
    const { lifecycle, observe, formatRestarts, logs, events, tick } = setup(t);
    observe(stream());
    lifecycle.noteProbe(1, "main", probeResult(1920));
    assert.deepEqual(formatRestarts, []);
    tick(10 * SEC);
    lifecycle.noteProbe(1, "main", probeResult(1920)); // same format: nothing
    assert.deepEqual(formatRestarts, []);

    tick(10 * SEC);
    lifecycle.noteProbe(1, "main", probeResult(1280));
    assert.equal(formatRestarts.length, 1);
    // assert.deepEqual above narrowed the array to never[]; read it as declared.
    const [restart] = formatRestarts as FormatRestart[];
    assert.equal(restart.since, START);
    assert.match(
      restart.why,
      /^input format changed from h264 High 4\.0 1920x1080, 1 audio track \(aac LC 48000 Hz 2ch\) to h264 High 4\.0 1280x1080, 1 audio track \(aac LC 48000 Hz 2ch\)$/,
    );
    assert.equal(logs.at(-1)?.event, "format_changed");
    assert.match(logs.at(-1)?.message ?? "", /restarting 3 running outputs$/);
    const changed = events.find((e) => e.event === "input-format-changed");
    assert.ok(changed);
    assert.equal(changed.outputsRestarted, 3);
    assert.equal(changed.suppressed, false);
  });

  // What a copy output writes once at start (the video and audio codec headers), so a
  // change in any of it leaves a running output with a stale header.
  const headerChanges: Array<[string, ProbeResult]> = [
    ["video profile", probeResult(1920, 1, { video: { profile: "Main" } })],
    ["video level", probeResult(1920, 1, { video: { level: "4.2" } })],
    ["video codec", probeResult(1920, 1, { video: { codec: "hevc" } })],
    ["video height", probeResult(1920, 1, { video: { height: 720 } })],
    [
      "audio sample rate",
      probeResult(1920, 1, { track: { sampleRate: 44100 } }),
    ],
    ["audio channels", probeResult(1920, 1, { track: { channels: 1 } })],
    ["audio profile", probeResult(1920, 1, { track: { profile: "HE-AAC" } })],
    ["audio codec", probeResult(1920, 1, { track: { codec: "mp2" } })],
    [
      "one of ten audio tracks",
      probeResult(1920, 10, { trackAt: [7, { sampleRate: 44100 }] }),
    ],
  ];
  for (const [name, changed] of headerChanges) {
    test(`a changed ${name} restarts the running outputs`, (t) => {
      const { lifecycle, observe, formatRestarts } = setup(t);
      observe(stream());
      lifecycle.noteProbe(
        1,
        "main",
        probeResult(1920, name === "one of ten audio tracks" ? 10 : 1),
      );
      lifecycle.noteProbe(1, "main", changed);
      assert.equal(formatRestarts.length, 1);
    });
  }

  test("a new probe with the same video and audio parameters restarts nothing", (t) => {
    const { lifecycle, observe, formatRestarts } = setup(t);
    observe(stream());
    lifecycle.noteProbe(1, "main", probeResult(1920, 10));
    // Language and title tags and the PID are no part of the codec header.
    lifecycle.noteProbe(
      1,
      "main",
      probeResult(1920, 10, { track: { language: "eng", pid: 256 } }),
    );
    assert.deepEqual(formatRestarts, []);
  });

  test("a second change within a minute restarts the outputs once the minute is over", (t) => {
    const { lifecycle, observe, formatRestarts, logs, events, tick } = setup(t);
    const publisher = (cid: string) => stream({ publisherId: cid });
    observe(publisher("cid-1"));
    lifecycle.noteProbe(1, "main", probeResult(1920));
    tick(10 * SEC);
    observe(publisher("cid-2"));
    lifecycle.noteProbe(1, "main", probeResult(1280));
    assert.equal(formatRestarts.length, 1);

    // The encoder reconnects again, back on the first format, 20 s after the restart:
    // the outputs it restarted now carry the 1280 header.
    tick(20 * SEC);
    observe(publisher("cid-3"));
    lifecycle.noteProbe(1, "main", probeResult(1920));
    assert.equal(formatRestarts.length, 1);
    assert.match(
      logs.at(-1)?.message ?? "",
      /outputs restart when the 60 s since the last format restart are over$/,
    );
    tick(20 * SEC);
    observe(publisher("cid-3"));
    assert.equal(formatRestarts.length, 1);

    tick(25 * SEC);
    observe(publisher("cid-3"));
    assert.equal(formatRestarts.length, 2);
    const deferred = (formatRestarts as FormatRestart[])[1];
    assert.equal(deferred.since, START + 30 * SEC);
    assert.match(deferred.why, /to h264 High 4\.0 1920x1080/);
    assert.equal(logs.at(-1)?.event, "format_changed");
    assert.match(logs.at(-1)?.message ?? "", /restarting 3 running outputs$/);
    assert.equal(
      events.find((e) => e.event === "input-format-deferred-restart")
        ?.outputsRestarted,
      3,
    );

    tick(70 * SEC);
    observe(publisher("cid-3"));
    assert.equal(formatRestarts.length, 2);
  });

  test("a held-back format restart outlives a disconnect: the outputs that ran through it still need it", (t) => {
    const { lifecycle, observe, formatRestarts, tick } = setup(t);
    observe(stream());
    lifecycle.noteProbe(1, "main", probeResult(1920));
    lifecycle.noteProbe(1, "main", probeResult(1280));
    tick(30 * SEC);
    lifecycle.noteProbe(1, "main", probeResult(1920));
    observe(null);
    tick(40 * SEC);
    observe(stream());
    assert.equal(formatRestarts.length, 2);
    assert.equal((formatRestarts as FormatRestart[])[1].since, START);
  });

  test("a new publisher's format counts however late its first successful probe is", (t) => {
    const { lifecycle, observe, alerts, formatRestarts, tick } = setup(t);
    observe(stream());
    lifecycle.noteProbe(1, "main", probeResult(1920));
    tick(10 * SEC);
    observe(stream({ publisherId: "cid-2" }));
    // Its first probe fails, and the reconnect alert ends before the next one.
    tick(40 * SEC);
    observe(stream({ publisherId: "cid-2" }));
    assert.deepEqual(alerts(), []);
    lifecycle.noteProbe(1, "main", probeResult(1280));
    const cutoffs = () =>
      (formatRestarts as FormatRestart[]).map((r) => r.since);
    assert.deepEqual(cutoffs(), [START + 10 * SEC]);
    // A later probe of the same connection says nothing about outputs older than it.
    tick(70 * SEC);
    lifecycle.noteProbe(1, "main", probeResult(1920));
    assert.deepEqual(cutoffs(), [START + 10 * SEC, START]);
  });

  test("a change with no known publisher start restarts nothing", (t) => {
    const { lifecycle, observe, formatRestarts, events } = setup(t);
    observe(null);
    lifecycle.noteProbe(1, "main", probeResult(1920));
    lifecycle.noteProbe(1, "main", probeResult(1280));
    assert.deepEqual(formatRestarts, []);
    assert.equal(
      events.find((e) => e.event === "input-format-changed")?.outputsRestarted,
      0,
    );
  });
});

describe("input lifecycle: a pipeline with backup on", () => {
  const main = (over: Partial<LiveStream> = {}) =>
    stream({ publisherId: "main-1", ...over });
  const back = (over: Partial<LiveStream> = {}) =>
    stream({
      publisherId: "back-1",
      ...over,
    });
  // A Switcher carrying `input` since `startedAtMs`.
  const carrying = (
    input: PipelineInput,
    startedAtMs: number,
    over: Partial<SwitcherStream> = {},
  ): SwitcherStream => ({
    input,
    protocol: "rtmp",
    startedAtMs,
    ready: true,
    ...over,
  });

  test("a switch between matching inputs only probes the two encoders: no line, no alert, no output touched", (t) => {
    const h = setup(t);
    h.observeOn("main", main());
    h.lifecycle.noteProbe(1, "main", probeResult());
    h.restarts.length = 0;
    h.logs.length = 0;
    h.events.length = 0;
    h.probeCalls.length = 0;

    h.tick(5 * SEC);
    h.switcher.stream = carrying("backup", Date.now() - SEC);
    assert.equal(h.observeOn("backup", back()).connected, true);
    h.lifecycle.noteProbe(1, "backup", probeResult());
    h.tick(5 * SEC);
    h.observeOn("backup", back());

    assert.deepEqual(h.probeCalls.slice(0, 3), [
      ["suspect", 1, "main", "key01", "rtmp"],
      ["clear", 1, "backup"],
      ["ensure", 1, "backup", "back_key01", "rtmp", 1],
    ]);
    assert.deepEqual(h.logs, []);
    assert.deepEqual(h.events, []);
    assert.deepEqual(h.alerts(), []);
    assert.deepEqual(h.restarts, []);
    assert.deepEqual(h.formatRestarts, []);
  });

  test("the on-air input going down is a disconnect, and the switch away from it an input that is back", (t) => {
    const h = setup(t);
    h.observeOn("main", main());
    h.lifecycle.noteProbe(1, "main", probeResult());
    h.observeOn("main", null);
    assert.equal(h.logs.at(-1)?.event, "offline");
    h.restarts.length = 0;

    h.switcher.stream = carrying("backup", Date.now());
    h.observeOn("backup", back());
    h.lifecycle.noteProbe(1, "backup", probeResult());
    assert.equal(h.logs.at(-1)?.event, "online");
    // Starts the outputs that stopped; one still running is not restarted.
    assert.equal(h.restarts.length, 1);
    assert.deepEqual(h.formatRestarts, []);
  });

  test("a switch to an input that differs restarts the outputs only once the Switcher carries it", (t) => {
    const h = setup(t);
    h.switcher.stream = carrying("main", START);
    h.observeOn("main", main());
    h.lifecycle.noteProbe(1, "main", probeResult(1920));

    // The Switcher is still being replaced, then starts, then publishes.
    h.tick(5 * SEC);
    h.switcher.stream = carrying("main", START, { ready: false });
    h.observeOn("backup", back({ protocol: "srt" }));
    h.switcher.stream = carrying("backup", Date.now(), {
      protocol: "srt",
      ready: false,
    });
    h.lifecycle.noteProbe(1, "backup", probeResult(1280));
    assert.deepEqual(h.formatRestarts, []);
    assert.match(
      h.logs.at(-1)?.message ?? "",
      /restart once the Switcher carries it$/,
    );

    const switcherStart = Date.now();
    h.tick(5 * SEC);
    h.switcher.stream = carrying("backup", switcherStart, { protocol: "srt" });
    h.observeOn("backup", back({ protocol: "srt" }));
    const restarted = h.formatRestarts as FormatRestart[];
    assert.equal(restarted.length, 1, "once for both differences");
    assert.equal(
      restarted[0].since,
      switcherStart,
      "an output that started on the new Switcher process is left alone",
    );
    assert.match(restarted[0].why, /type changed.*; .*format changed/);
    h.tick(5 * SEC);
    h.observeOn("backup", back({ protocol: "srt" }));
    assert.equal(restarted.length, 1);
  });

  test("a switch back to a differing input within a minute is not held back by the cooldown", (t) => {
    const h = setup(t);
    h.switcher.stream = carrying("main", START);
    h.observeOn("main", main());
    h.lifecycle.noteProbe(1, "main", probeResult(1920));
    for (const [input, s, width] of [
      ["backup", back(), 1280],
      ["main", main(), 1920],
    ] as const) {
      h.tick(10 * SEC);
      h.switcher.stream = carrying(input, Date.now());
      h.observeOn(input, s);
      h.lifecycle.noteProbe(1, input, probeResult(width));
    }
    assert.equal(h.formatRestarts.length, 2);
  });

  test("a standby input's probe restarts nothing, nor does the new input's before a poll saw the switch", (t) => {
    const h = setup(t);
    h.switcher.stream = carrying("main", START);
    h.observeOn("main", main());
    h.lifecycle.noteProbe(1, "main", probeResult(1920));
    h.tick(5 * SEC);
    // Backup differs. It is on standby, or was put on air since the last poll.
    h.lifecycle.noteProbe(1, "backup", probeResult(1280));
    assert.deepEqual([h.formatRestarts, h.switcher.restarts], [[], []]);

    h.switcher.stream = carrying("backup", Date.now());
    h.probeCalls.length = 0;
    h.observeOn("backup", back());
    assert.deepEqual(
      h.probeCalls.map((c) => c.slice(0, 3)),
      [
        ["suspect", 1, "main"],
        ["clear", 1, "backup"],
        ["ensure", 1, "backup"],
      ],
      "both probed again, and the input that left the air keeps its result",
    );
    h.lifecycle.noteProbe(1, "main", probeResult(720));
    assert.deepEqual(h.formatRestarts, [], "main is the standby one now");
    h.lifecycle.noteProbe(1, "backup", probeResult(1280));
    assert.equal(h.formatRestarts.length, 1);
  });

  test("outputs still attached after a dead input restart when the other one has another protocol", (t) => {
    const h = setup(t);
    h.switcher.stream = carrying("main", START);
    h.observeOn("main", main());
    h.observeOn("main", null);
    h.switcher.stream = carrying("backup", Date.now(), { protocol: "srt" });
    h.observeOn("backup", back({ protocol: "srt" }));
    assert.equal(h.formatRestarts.length, 1);
  });

  test("an encoder that comes back in another format gets a new Switcher process before the outputs restart", (t) => {
    const h = setup(t);
    h.switcher.stream = carrying("main", START);
    h.observeOn("main", main());
    h.lifecycle.noteProbe(1, "main", probeResult(1920));
    h.tick(5 * SEC);
    const again = main({ publisherId: "main-2" });
    h.observeOn("main", again);
    h.lifecycle.noteProbe(1, "main", probeResult(1280));
    assert.equal(h.switcher.restarts.length, 1);
    assert.deepEqual(h.formatRestarts, [], "the old process has old headers");

    h.tick(5 * SEC);
    h.switcher.stream = carrying("main", Date.now() - SEC);
    h.observeOn("main", again);
    assert.equal(h.switcher.restarts.length, 1);
    assert.equal(h.formatRestarts.length, 1);
  });
});

describe("input lifecycle: the input's settings changed", () => {
  test("a forgotten input is neither a disconnect nor a reconnect: it goes live like a first connect", (t) => {
    const h = setup(t);
    h.observe(stream());
    h.lifecycle.noteProbe(1, "main", probeResult(1920));
    const before = h.logs.length;
    h.lifecycle.forget(1);
    assert.equal(h.inputState.isLive(1), false);
    assert.equal(h.logs.length, before);

    h.observe(stream({ protocol: "srt", publisherId: "cid-2" }));
    h.lifecycle.noteProbe(1, "main", probeResult(1280));
    assert.deepEqual(
      h.logs.slice(before).map((l) => l.event),
      ["online"],
    );
    assert.deepEqual(h.formatRestarts, []);
    assert.deepEqual(h.alerts(), []);
  });
});

describe("input lifecycle: the video input on air", () => {
  const carrying = (
    input: OnAirInput,
    startedAtMs: number,
    over: Partial<SwitcherStream> = {},
  ): SwitcherStream => ({
    input,
    protocol: "rtmp",
    startedAtMs,
    ready: true,
    ...over,
  });
  const onVideo = {
    ...pipeline,
    backup: true,
    onAir: "video" as const,
    video: "slate.mp4",
  };

  test("a video put on air is a live input: the stopped outputs start and the line names the file", (t) => {
    const h = setup(t);
    h.switcher.stream = carrying("video", START);
    const seen = h.lifecycle.observeVideo(
      onVideo,
      "rtmp",
      probeResult(),
      h.staggers,
    );
    assert.deepEqual(seen, { connected: true, isSrt: false });
    assert.equal(h.restarts.length, 1);
    assert.deepEqual(h.logs.at(-1), {
      pipelineId: 1,
      event: "online",
      message: "Input media detected (video slate.mp4)",
    });
    h.restarts.length = 0;
    h.tick(5 * SEC);
    h.lifecycle.observeVideo(onVideo, "rtmp", probeResult(), h.staggers);
    assert.deepEqual(h.restarts, [], "a second poll starts nothing");
  });

  test("an output's stuck-input report asks for no probe while the video is on air", (t) => {
    const h = setup(t);
    h.inputFaults.add(1);
    h.lifecycle.observeVideo(onVideo, "rtmp", probeResult(), h.staggers);
    assert.equal(h.inputFaults.has(1), false, "the report is taken");
    assert.deepEqual(
      h.probeCalls.filter(([kind]) => kind === "suspect"),
      [],
    );
  });

  test("a live input that leaves the air is probed once more, for the video as for the other input", (t) => {
    const h = setup(t);
    const asked = () =>
      h.probeCalls
        .splice(0)
        .filter(([kind]) => kind === "suspect")
        .map((call) => call.slice(1, 4));
    h.observeOn("main", stream({ publisherId: "main-1" }));
    assert.deepEqual(asked(), []);
    h.observeOn("backup", stream({ publisherId: "backup-1" }));
    assert.deepEqual(asked(), [[1, "main", "key01"]]);
    h.observeOn("backup", stream({ publisherId: "backup-1" }));
    assert.deepEqual(asked(), [], "once per switch");
    h.lifecycle.observeVideo(onVideo, "rtmp", probeResult(), h.staggers);
    assert.deepEqual(asked(), [[1, "backup", "back_key01"]]);
    h.observeOn("main", stream({ publisherId: "main-1" }));
    assert.deepEqual(asked(), [], "the video has no encoder to probe");
  });

  test("a switch to a video that differs restarts the outputs once the Switcher carries it", (t) => {
    const h = setup(t);
    h.switcher.stream = carrying("main", START);
    h.observeOn("main", stream({ publisherId: "main-1" }));
    h.lifecycle.noteProbe(1, "main", probeResult(1920));

    h.tick(5 * SEC);
    const videoStart = Date.now();
    h.switcher.stream = carrying("video", videoStart);
    h.lifecycle.observeVideo(onVideo, "rtmp", probeResult(1280), h.staggers);
    const restarted = h.formatRestarts as FormatRestart[];
    assert.equal(restarted.length, 1);
    assert.equal(restarted[0]?.since, videoStart);
  });

  test("switching back from the video to a live input of the original format is a change too", (t) => {
    const h = setup(t);
    h.switcher.stream = carrying("main", START);
    h.observeOn("main", stream({ publisherId: "main-1" }));
    h.lifecycle.noteProbe(1, "main", probeResult(1920));
    h.tick(5 * SEC);
    h.switcher.stream = carrying("video", Date.now());
    h.lifecycle.observeVideo(onVideo, "rtmp", probeResult(1280), h.staggers);
    assert.equal(h.formatRestarts.length, 1);

    h.tick(5 * SEC);
    h.switcher.stream = carrying("main", Date.now());
    h.observeOn("main", stream({ publisherId: "main-1" }));
    h.lifecycle.noteProbe(1, "main", probeResult(1920));
    h.tick(SEC);
    h.observeOn("main", stream({ publisherId: "main-1" }));
    assert.equal(h.formatRestarts.length, 2);
  });

  test("a video of the same format restarts nothing", (t) => {
    const h = setup(t);
    h.switcher.stream = carrying("main", START);
    h.observeOn("main", stream({ publisherId: "main-1" }));
    h.lifecycle.noteProbe(1, "main", probeResult(1920));
    h.tick(5 * SEC);
    h.switcher.stream = carrying("video", Date.now());
    h.lifecycle.observeVideo(onVideo, "rtmp", probeResult(1920), h.staggers);
    h.tick(5 * SEC);
    h.lifecycle.observeVideo(onVideo, "rtmp", probeResult(1920), h.staggers);
    assert.deepEqual(h.formatRestarts, []);
  });

  test("a format restart held back by the cooldown is still made after a switch to a video of that format", (t) => {
    const h = setup(t);
    const onVideoPoll = () =>
      h.lifecycle.observeVideo(onVideo, "rtmp", probeResult(1920), h.staggers);
    h.switcher.stream = carrying("main", START);
    h.observeOn("main", stream({ publisherId: "main-1" }));
    h.lifecycle.noteProbe(1, "main", probeResult(1920));
    h.tick(5 * SEC);
    h.observeOn("main", stream({ publisherId: "main-2" }));
    h.switcher.stream = carrying("main", Date.now());
    h.lifecycle.noteProbe(1, "main", probeResult(1280));
    assert.equal(h.formatRestarts.length, 1);
    // The encoder is back on the first format, while the outputs carry the 1280 header.
    h.tick(10 * SEC);
    h.observeOn("main", stream({ publisherId: "main-3" }));
    h.lifecycle.noteProbe(1, "main", probeResult(1920));
    assert.equal(h.formatRestarts.length, 1, "held back");

    h.tick(5 * SEC);
    const videoStart = Date.now();
    h.switcher.stream = carrying("video", videoStart);
    onVideoPoll();
    assert.equal(h.formatRestarts.length, 1, "the minute is not over");
    h.tick(50 * SEC);
    onVideoPoll();
    const restarted = h.formatRestarts as FormatRestart[];
    assert.equal(restarted.length, 2);
    assert.equal(restarted[1]?.since, videoStart);
    h.tick(70 * SEC);
    onVideoPoll();
    assert.equal(restarted.length, 2);
  });
});
