import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LiveStream } from "../src/services/liveStreams.ts";
import type { ProbeResult } from "../src/services/mediaProbe.ts";
import { createPipelineInputs } from "../src/services/pipelineInputs.ts";
import type { ProbeStatus } from "../src/services/probeScheduler.ts";
import type { InputProtocol, PipelineInput } from "../src/types.ts";

const PIPELINE = {
  id: 1,
  streamKey: "key01_aaaa",
  backup: true,
  onAir: "main" as PipelineInput,
  mainType: "rtmp" as InputProtocol,
  backupType: "rtmp" as InputProtocol,
};

function live(
  name: string,
  over: Partial<LiveStream> = {},
): [string, LiveStream] {
  return [
    name,
    {
      protocol: "rtmp",
      publisherId: `cid-${name}`,
      sinceMs: 0,
      publisherIp: null,
      publisherType: null,
      recvBitrateKbps: 0,
      sendBitrateKbps: 0,
      readers: 0,
      srs: null,
      ...over,
    },
  ];
}

// A probe scheduler that records what it is asked and answers with scripted statuses.
function setup() {
  const calls: string[] = [];
  const statuses: Record<PipelineInput, ProbeStatus | null> = {
    main: null,
    backup: null,
  };
  const events: ({ event: string } & Record<string, unknown>)[] = [];
  const inputs = createPipelineInputs({
    probes: {
      ensure: ({ pipelineId, input, streamName, protocol }) => {
        calls.push(`ensure ${pipelineId} ${input} ${streamName} ${protocol}`);
        return true;
      },
      clear: (id, input) => {
        calls.push(`clear ${id} ${input}`);
        statuses[input] = null;
      },
      status: (_id, input) => statuses[input],
    },
    diagnostics: {
      event: (event, fields = {}) => events.push({ event, ...fields }),
      close: async () => {},
    },
  });
  const poll = (
    streams: [string, LiveStream][],
    pipeline = PIPELINE,
    known = true,
  ) => {
    const staggers = { ffprobe: 0, restart: 0 };
    const byName = new Map(streams);
    inputs.observe(
      pipeline,
      { input: (name) => ({ known, stream: byName.get(name) ?? null }) },
      staggers,
    );
    return staggers;
  };
  return { inputs, calls, statuses, events, poll };
}

describe("pipeline inputs (main and backup)", () => {
  test("each input is live when its own stream name is", () => {
    const { inputs, poll } = setup();
    poll([live("back_key01_aaaa")]);
    assert.equal(inputs.isLive(1, "main"), false);
    assert.equal(inputs.isLive(1, "backup"), true);
    // What the Switcher publishes is no input.
    poll([live("swch_key01_aaaa")]);
    assert.equal(inputs.isLive(1, "main"), false);
    assert.equal(inputs.isLive(1, "backup"), false);
  });

  test("an input that stops publishing has the time it did, until it is back; a changed type is no drop", () => {
    const { inputs, poll } = setup();
    const dropped = () => inputs.status(PIPELINE, "backup").droppedAtMs;
    const on = [live("back_key01_aaaa")];
    poll([]);
    assert.equal(dropped(), null, "it never published");
    poll(on);
    assert.equal(dropped(), null);
    poll([], PIPELINE, false);
    assert.equal(dropped(), null, "its server cannot be read");
    poll([]);
    assert.notEqual(dropped(), null);
    poll(on);
    assert.equal(dropped(), null, "it is back");
    poll([]);
    inputs.forgetInput(1, "backup");
    assert.equal(dropped(), null, "its type was changed");
  });

  test("each input is asked of the server of its own type, and probed over it", () => {
    const { inputs, calls } = setup();
    const asked: string[] = [];
    inputs.observe(
      { ...PIPELINE, backupType: "srt" },
      {
        input: (name, type) => {
          asked.push(`${name} ${type}`);
          return { known: true, stream: live(name, { protocol: type })[1] };
        },
      },
      { ffprobe: 0 },
    );
    assert.deepEqual(asked, ["key01_aaaa rtmp", "back_key01_aaaa srt"]);
    assert.deepEqual(calls, [
      "ensure 1 main key01_aaaa rtmp",
      "ensure 1 backup back_key01_aaaa srt",
    ]);
  });

  test("an input whose type was changed is forgotten, the other one is not", () => {
    const { inputs, calls, poll } = setup();
    poll([live("key01_aaaa"), live("back_key01_aaaa")]);
    calls.length = 0;
    inputs.forgetInput(1, "backup");
    assert.equal(inputs.isLive(1, "backup"), false);
    assert.equal(inputs.isLive(1, "main"), true);
    assert.deepEqual(calls, ["clear 1 backup"]);
  });

  test("a live input is probed on its own stream name and the other one is not", () => {
    const { calls, poll } = setup();
    const staggers = poll([live("back_key01_aaaa")]);
    assert.deepEqual(calls, ["ensure 1 backup back_key01_aaaa rtmp"]);
    assert.equal(staggers.ffprobe, 1, "the poll's ffprobe stagger moves on");
  });

  test("a pipeline with backup off is not probed and forgets what it held", () => {
    const { inputs, calls, poll } = setup();
    poll([live("key01_aaaa")]);
    assert.equal(inputs.isLive(1, "main"), true);
    calls.length = 0;
    const staggers = poll([live("key01_aaaa")], {
      ...PIPELINE,
      backup: false,
    });
    assert.equal(inputs.isLive(1, "main"), false);
    assert.deepEqual(
      calls,
      ["clear 1 backup"],
      "main's probe is still the input lifecycle's",
    );
    assert.equal(staggers.ffprobe, 0);
  });

  test("an input that disconnects drops its probe result", () => {
    const { inputs, calls, poll } = setup();
    poll([live("key01_aaaa")]);
    calls.length = 0;
    poll([]);
    assert.equal(inputs.isLive(1, "main"), false);
    assert.deepEqual(calls, ["clear 1 main"]);
  });

  test("a new publisher on an input drops the probe of the old one", () => {
    const { calls, poll } = setup();
    poll([live("key01_aaaa")]);
    calls.length = 0;
    poll([live("key01_aaaa", { publisherId: "other" })]);
    assert.deepEqual(calls, ["clear 1 main", "ensure 1 main key01_aaaa rtmp"]);
  });

  test("an input whose server cannot be read keeps its last state, asks no probe and is not ready", () => {
    const { inputs, calls, poll } = setup();
    poll([live("key01_aaaa")]);
    assert.equal(inputs.isReady(1, "main"), true);
    calls.length = 0;
    poll([], PIPELINE, false);
    assert.equal(inputs.isLive(1, "main"), true);
    assert.equal(inputs.isReady(1, "main"), false);
    assert.equal(inputs.status(PIPELINE, "main").known, false);
    assert.deepEqual(calls, []);
  });

  test("an input's status carries its protocol and its probe", () => {
    const { inputs, statuses, poll } = setup();
    const srtMain = { ...PIPELINE, mainType: "srt" as const };
    poll([live("key01_aaaa", { protocol: "srt" })], srtMain);
    const probe = { ok: true } as unknown as ProbeStatus;
    statuses.main = probe;
    const status = inputs.status(srtMain, "main");
    assert.equal(status.live, true);
    assert.equal(status.protocol, "srt");
    assert.equal(status.probe, probe);
    const idle = inputs.status(srtMain, "backup");
    assert.equal(idle.live, false);
    assert.equal(idle.probe, null);
    assert.equal(idle.protocol, null);
  });

  test("transitions of an input are written to diagnostics with the input named", () => {
    const { events, poll } = setup();
    const srtBackup = { ...PIPELINE, backupType: "srt" as const };
    poll([live("back_key01_aaaa", { protocol: "srt" })], srtBackup);
    poll([], srtBackup);
    const input: PipelineInput = "backup";
    assert.deepEqual(
      events.map((e) => [e.event, e.pipelineId, e.input, e.from, e.to]),
      [
        ["pipeline-input-transition", 1, input, "offline", "live"],
        ["pipeline-input-transition", 1, input, "live", "offline"],
      ],
    );
    assert.equal(events[0].protocol, "srt");
  });

  test("keepOnly forgets a deleted pipeline", () => {
    const { inputs, poll } = setup();
    poll([live("key01_aaaa")]);
    inputs.keepOnly(new Set([2]));
    assert.equal(inputs.isLive(1, "main"), false);
  });
});

describe("mismatch between the main and the backup input", () => {
  const probeOf = (width: number, sampleRate = 48000): ProbeStatus => {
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
  };
  const mixed = { ...PIPELINE, backupType: "srt" as const };
  const both = (over: Partial<LiveStream> = {}) => [
    live("key01_aaaa"),
    live("back_key01_aaaa", over),
  ];

  test("inputs that publish the same way and probe alike do not differ", () => {
    const { inputs, statuses, poll } = setup();
    poll(both());
    statuses.main = probeOf(1920);
    statuses.backup = probeOf(1920);
    assert.equal(inputs.mismatch(PIPELINE), null);
  });

  test("an input is probed once its current publisher is, whatever the last one was", () => {
    const { inputs, statuses, poll } = setup();
    const name = "back_key01_aaaa";
    poll([live(name)]);
    assert.equal(inputs.isProbed(1, "backup"), false);
    statuses.backup = probeOf(1920);
    poll([live(name)]);
    assert.equal(inputs.isProbed(1, "backup"), true);
    poll([live(name, { publisherId: "another" })]);
    assert.equal(inputs.isProbed(1, "backup"), false);
    assert.notEqual(
      inputs.probeOf(1, "backup"),
      null,
      "the last one's is kept",
    );
  });

  test("a different protocol is named, and says that switching restarts the outputs", () => {
    const { inputs, poll } = setup();
    poll(both({ protocol: "srt" }), mixed);
    assert.equal(
      inputs.mismatch(mixed),
      "Main and Backup differ in protocol (rtmp vs srt): switching between them restarts the outputs",
    );
  });

  test("a different format is named with both formats", () => {
    const { inputs, statuses, poll } = setup();
    poll(both());
    statuses.main = probeOf(1920);
    statuses.backup = probeOf(1280, 44100);
    assert.match(
      inputs.mismatch(PIPELINE) ?? "",
      /^Main and Backup differ in format \(h264 High 4\.0 1920x1080, 1 audio track \(aac LC 48000 Hz 2ch\) vs h264 High 4\.0 1280x1080, 1 audio track \(aac LC 44100 Hz 2ch\)\): switching between them restarts the outputs$/,
    );
  });

  test("protocol and format together are one sentence", () => {
    const { inputs, statuses, poll } = setup();
    poll(both({ protocol: "srt" }), mixed);
    statuses.main = probeOf(1920);
    statuses.backup = probeOf(1280);
    assert.match(
      inputs.mismatch(mixed) ?? "",
      /differ in protocol \(.*\) and format \(/,
    );
  });

  test("with the on-air input down, the other is compared with how the on-air one last looked", () => {
    const { inputs, statuses, poll } = setup();
    poll(both());
    statuses.main = probeOf(1920);
    statuses.backup = probeOf(1280);
    poll(both());
    assert.match(inputs.mismatch(PIPELINE) ?? "", /differ in format/);

    poll([live("back_key01_aaaa")]);
    assert.equal(inputs.isLive(1, "main"), false);
    assert.match(
      inputs.mismatch(PIPELINE) ?? "",
      /differ in format \(h264 High 4\.0 1920x1080.* vs h264 High 4\.0 1280x1080/,
      "a switch away from a dead input is as much a change of format",
    );
    assert.equal(
      inputs.mismatch({ ...PIPELINE, onAir: "backup" }),
      null,
      "nothing to switch to while the other input is down",
    );
  });

  test("turning backup off forgets how the inputs looked", () => {
    const { inputs, statuses, poll } = setup();
    poll(both());
    statuses.main = probeOf(1920);
    statuses.backup = probeOf(1280);
    poll(both());
    poll([], { ...PIPELINE, backup: false });
    poll([live("back_key01_aaaa")]);
    assert.equal(inputs.mismatch(PIPELINE), null);
  });

  test("nothing is said while an input is down or not probed yet", () => {
    const { inputs, statuses, poll } = setup();
    poll([live("key01_aaaa")]);
    assert.equal(inputs.mismatch(PIPELINE), null);
    poll(both());
    statuses.main = probeOf(1920);
    assert.equal(inputs.mismatch(PIPELINE), null, "backup not probed");
    statuses.backup = { ...probeOf(1280), ok: false, result: null };
    assert.equal(inputs.mismatch(PIPELINE), null, "backup probe failed");
  });
});
