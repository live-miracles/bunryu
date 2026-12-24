import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LiveStream } from "../src/services/liveStreams.ts";
import type { ProbeResult } from "../src/services/mediaProbe.ts";
import type {
  KeyframeResult,
  ProbeStatus,
} from "../src/services/probeScheduler.ts";
import type {
  SrtRelayInputStatus,
  SrtRelayLegStatus,
  SrtRelayOutputStatus,
  SrtRelayStreamStatus,
} from "../src/services/srtRelay.ts";
import type { Output } from "../src/types.ts";
import {
  buildPipelineHealth,
  displayedMedia,
  hasLocalSrtConflict,
  localSrtTargetResource,
  localSrtTargets,
  type PipelineReadings,
  switchHint,
} from "../src/utils/pipelineHealth.ts";
import type {
  SrsStream,
  SrsStreamAudio,
  SrsStreamVideo,
} from "../src/utils/srs.ts";
import type { SrtRecentStats } from "../src/utils/srtRecent.ts";

const SRT_PORT = 10080;

// The cases set only the fields they read of SRS's and the probe's larger records; this
// gives such a partial record its type, in one place.
const fake = <T>(fields: Partial<T>) => fields as T;

describe("localSrtTargetResource", () => {
  const resource = (url: string) => localSrtTargetResource(url, SRT_PORT);

  test("names the stream a local SRS SRT destination publishes into", () => {
    assert.equal(
      resource("srt://127.0.0.1:10080?streamid=#!::r=live/key01,m=publish"),
      "live/key01",
    );
    assert.equal(
      resource("srt://localhost:10080?streamid=%23!::r=live/key01,m=publish"),
      "live/key01",
    );
    assert.equal(
      resource(
        "srt://localhost:10080?streamid=%23%21%3A%3Ar%3Dlive%2Fkey01%2Cm%3Dpublish",
      ),
      "live/key01",
    );
  });

  test("ignores non-local hosts, other ports, other protocols and unparsable URLs", () => {
    assert.equal(
      resource("srt://192.0.2.10:10080?streamid=#!::r=live/key01,m=publish"),
      null,
    );
    assert.equal(
      resource("srt://127.0.0.1:10081?streamid=#!::r=live/key01,m=publish"),
      null,
    );
    assert.equal(resource("rtmp://127.0.0.1:10080/live/key01"), null);
    assert.equal(resource("srt://[::1"), null);
  });
});

describe("localSrtTargets and hasLocalSrtConflict", () => {
  type TargetOutput = Pick<
    Output,
    "id" | "pipelineId" | "desiredState" | "url"
  >;
  const out = (
    id: number,
    pipelineId: number,
    key: string,
    over: Partial<TargetOutput> = {},
  ): TargetOutput => ({
    id,
    pipelineId,
    desiredState: "running",
    url: `srt://127.0.0.1:${SRT_PORT}?streamid=#!::r=live/${key},m=publish`,
    ...over,
  });
  const build = (
    outputs: TargetOutput[],
    isRunning = () => true,
    srtPort = () => SRT_PORT,
  ) => localSrtTargets(outputs, isRunning, srtPort);

  test("another pipeline's running output into this key is a conflict", () => {
    const index = build([out(3, 2, "key01")]);
    assert.equal(hasLocalSrtConflict(index, 1, "key01"), true);
  });

  test("a pipeline's own output, another key or no outputs are not", () => {
    const index = build([out(1, 1, "key01"), out(3, 2, "key02")]);
    assert.equal(hasLocalSrtConflict(index, 1, "key01"), false);
    assert.equal(hasLocalSrtConflict(index, 3, "key03"), false);
    assert.equal(hasLocalSrtConflict(build([]), 1, "key01"), false);
  });

  test("only an output that is desired running and running counts", () => {
    const stopped = out(3, 2, "key01", { desiredState: "stopped" });
    assert.equal(hasLocalSrtConflict(build([stopped]), 1, "key01"), false);
    const crashed = out(4, 2, "key01");
    assert.equal(
      hasLocalSrtConflict(
        build([crashed], () => false),
        1,
        "key01",
      ),
      false,
    );
  });

  test("two outputs of one pipeline conflict with another one once", () => {
    const index = build([
      out(3, 2, "key01"),
      out(4, 2, "key01"),
      out(1, 1, "key01"),
    ]);
    assert.deepEqual([...(index.get("live/key01") ?? [])].sort(), [1, 2]);
    assert.equal(hasLocalSrtConflict(index, 1, "key01"), true);
    assert.equal(hasLocalSrtConflict(index, 2, "key01"), true);
  });

  test("the SRT port is read only when a running SRT output exists", () => {
    let reads = 0;
    const port = () => {
      reads += 1;
      return SRT_PORT;
    };
    build(
      [out(1, 1, "k", { url: "rtmp://a.example/live/k" })],
      () => true,
      port,
    );
    build([out(1, 1, "k", { desiredState: "stopped" })], () => true, port);
    build([out(1, 1, "k")], () => false, port);
    assert.equal(reads, 0);
    build([out(1, 1, "k"), out(2, 1, "k")], () => true, port);
    assert.equal(reads, 1, "once for the whole poll");
  });

  test("a failing port read fails the build, as the config check does", () => {
    assert.throws(
      () =>
        build(
          [out(1, 1, "k")],
          () => true,
          () => {
            throw new Error("Failed to read SRS config");
          },
        ),
      /Failed to read SRS config/,
    );
  });
});

describe("what the dashboard shows of the media", () => {
  const probed = fake<ProbeStatus>({
    ok: true,
    result: fake<ProbeResult>({
      video: fake<SrsStreamVideo>({ codec: "h264", width: 1920, height: 1080 }),
      audio: null,
      audioTracks: [],
    }),
  });
  const stream = fake<SrsStream>({
    video: fake<SrsStreamVideo>({ codec: "h264", width: 1280, height: 720 }),
  });

  test("a successful probe wins over what SRS reports", () => {
    const media = displayedMedia(probed, stream);
    assert.equal(media.probed, probed.result);
    assert.equal(media.video?.width, 1920);
  });

  test("a failed or missing probe falls back to SRS, then to nothing", () => {
    assert.deepEqual(
      displayedMedia(fake<ProbeStatus>({ ok: false, result: null }), stream),
      {
        probed: null,
        video: stream.video,
      },
    );
    assert.deepEqual(displayedMedia(null, null), {
      probed: null,
      video: null,
    });
  });
});

describe("buildPipelineHealth", () => {
  const rawRelay = (
    over: Partial<SrtRelayStreamStatus> = {},
  ): SrtRelayStreamStatus => ({
    inputActive: false,
    outputConnected: false,
    retryFailures: 0,
    forwardedPackets: 0,
    forwardedBytes: 0,
    lastPacketAt: null,
    lastInputPacketAt: null,
    lastError: null,
    lastErrorAt: null,
    input: fake<SrtRelayInputStatus>({ bonded: false, peer: null, legs: [] }),
    output: fake<SrtRelayOutputStatus>({}),
    ...over,
  });
  const recent = (over: Partial<SrtRecentStats> = {}): SrtRecentStats => ({
    input: null,
    output: null,
    legs: new Map(),
    ...over,
  });
  const readings = (
    over: Partial<PipelineReadings> = {},
  ): PipelineReadings => ({
    stream: null,
    srsPublisher: undefined,
    publishConflict: false,
    connected: false,
    protocol: null,
    uptimeMs: 5000,
    probe: { status: null, inFlightSince: null, keyframes: null },
    relay: {
      status: rawRelay(),
      expectedLegs: 0,
      legHealth: new Map(),
      recent: recent(),
    },
    localSrtPublisherConflict: false,
    ...over,
  });

  test("an input nobody publishes to has no media and no uptime", () => {
    const { input } = buildPipelineHealth(readings());
    assert.equal(input.connected, false);
    assert.equal(input.isSrt, false);
    assert.equal(input.mediaOk, null);
    assert.equal(input.keyframes, null);
    assert.equal(input.publisherIp, null);
    assert.equal(input.uptimeMs, null);
    assert.equal(input.readers, 0);
    assert.deepEqual(input.audioTracks, []);
  });

  test("a live RTMP input carries its stream figures, probe and publisher", () => {
    const stream = fake<LiveStream>({
      protocol: "rtmp",
      publisherIp: "203.0.113.9",
      publisherType: "rtmp-publish",
      recvBitrateKbps: 4000,
      sendBitrateKbps: 8000,
      readers: 2,
      srs: fake<SrsStream>({
        video: fake<SrsStreamVideo>({
          codec: "h264",
          width: 1280,
          height: 720,
        }),
        audio: fake<SrsStreamAudio>({ codec: "aac" }),
      }),
    });
    const keyframes = fake<KeyframeResult>({ checkedAt: 1 });
    const { input } = buildPipelineHealth(
      readings({
        stream,
        connected: true,
        protocol: "rtmp",
        probe: {
          status: fake<ProbeStatus>({
            ok: true,
            startedAt: 10,
            checkedAt: 20,
            error: null,
            result: null,
          }),
          inFlightSince: null,
          keyframes,
        },
      }),
    );
    assert.equal(input.isSrt, false);
    assert.equal(input.readers, 2);
    assert.equal(input.recvBitrateKbps, 4000);
    assert.equal(input.sendBitrateKbps, 8000);
    assert.equal(input.uptimeMs, 5000);
    assert.equal(input.publisherIp, "203.0.113.9");
    assert.equal(input.publisherType, "rtmp-publish");
    assert.equal(input.mediaOk, true);
    assert.equal(input.mediaProbeStartedAt, 10);
    assert.equal(input.mediaCheckedAt, 20);
    assert.equal(input.keyframes, keyframes);
    assert.equal(input.video?.width, 1280);
    assert.deepEqual(input.audio, { codec: "aac" });
  });

  test("a probe in flight shows its start before the last result", () => {
    const { input } = buildPipelineHealth(
      readings({
        connected: true,
        probe: {
          status: fake<ProbeStatus>({
            ok: false,
            startedAt: 10,
            checkedAt: 20,
            error: "x",
            result: null,
          }),
          inFlightSince: 30,
          keyframes: null,
        },
      }),
    );
    assert.equal(input.mediaProbeStartedAt, 30);
    assert.equal(input.mediaOk, false);
    assert.equal(input.mediaError, "x");
  });

  test("the relay block says whether it is the pipeline's input, and who publishes the key to SRS", () => {
    const srt = buildPipelineHealth(
      readings({ connected: true, protocol: "srt" }),
    );
    assert.equal(srt.input.isSrt, true);
    assert.equal(srt.srtBonding.acceptedBySrs, true);
    assert.equal(srt.srtBonding.publishConflict, false);
    assert.equal(srt.srtBonding.srsPublisher, null);
    const idle = buildPipelineHealth(
      readings({ connected: false, protocol: "srt" }),
    );
    assert.equal(idle.input.isSrt, false);

    const srsPublisher = { id: "c1", ip: "203.0.113.9", type: "rtmp-publish" };
    const conflict = buildPipelineHealth(
      readings({
        connected: true,
        protocol: "rtmp",
        srsPublisher,
        publishConflict: true,
        localSrtPublisherConflict: true,
      }),
    );
    assert.equal(conflict.srtBonding.acceptedBySrs, false);
    assert.equal(conflict.srtBonding.publishConflict, true);
    assert.equal(conflict.srtBonding.localSrtPublisherConflict, true);
    assert.deepEqual(conflict.srtBonding.srsPublisher, srsPublisher);
  });

  test("a leg's health is looked up by ip:port and its recent counters by ip", () => {
    const legs = [
      fake<SrtRelayLegStatus>({
        ip: "203.0.113.1",
        port: 4001,
        state: "running",
      }),
      fake<SrtRelayLegStatus>({
        ip: "203.0.113.2",
        port: 4002,
        state: "running",
      }),
    ];
    const legRecent = {
      spanMs: 60000,
      packets: 10,
      loss: 1,
      retrans: 0,
      drop: 0,
    };
    const { srtBonding } = buildPipelineHealth(
      readings({
        relay: {
          status: rawRelay({
            inputActive: true,
            input: fake<SrtRelayInputStatus>({
              bonded: true,
              peer: null,
              legs,
            }),
          }),
          expectedLegs: 2,
          legHealth: new Map([
            ["203.0.113.1:4001", { health: "warn", reason: "Leg is unstable" }],
            ["203.0.113.2:9999", { health: "error", reason: "other port" }],
          ]),
          recent: recent({
            input: legRecent,
            legs: new Map([["203.0.113.2", legRecent]]),
          }),
        },
      }),
    );
    const [first, second] = srtBonding.input.legs;
    assert.equal(srtBonding.input.expectedLegs, 2);
    assert.equal(srtBonding.input.recent, legRecent);
    assert.equal(first.health, "warn");
    assert.equal(first.healthReason, "Leg is unstable");
    assert.equal(first.recent, null);
    assert.equal(
      second.health,
      "ok",
      "a health kept under another port is not this leg",
    );
    assert.equal(second.healthReason, null);
    assert.equal(second.recent, legRecent);
  });
});

describe("switchHint", () => {
  test("names the other input when the on-air one is down and the other is live", () => {
    assert.equal(
      switchHint("main", false, true),
      "Backup is live: switch in the Backup tab",
    );
    assert.equal(
      switchHint("backup", false, true),
      "Main is live: switch in the Main tab",
    );
  });

  test("says nothing while the on-air input is live, or when both are down", () => {
    assert.equal(switchHint("main", true, true), null);
    assert.equal(switchHint("main", true, false), null);
    assert.equal(switchHint("main", false, false), null);
  });
});
