import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LiveStream } from "../src/services/liveStreams.ts";
import type { ProbeResult } from "../src/services/mediaProbe.ts";
import { createPipelineInputs } from "../src/services/pipelineInputs.ts";
import type {
  ProbeScheduler,
  ProbeStatus,
} from "../src/services/probeScheduler.ts";
import type { SrtRelayStreamStatus } from "../src/services/srtRelay.ts";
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
function fakeProbes() {
  const calls: string[] = [];
  const statuses = new Map<number, ProbeStatus>();
  const probes: Pick<
    ProbeScheduler,
    "ensure" | "clear" | "keepOnly" | "status" | "reprobe" | "shutdown"
  > = {
    ensure: (id, key, protocol) => {
      calls.push(`ensure ${id} ${key} ${protocol}`);
      return true;
    },
    reprobe: (id, key, protocol) => {
      calls.push(`reprobe ${id} ${key} ${protocol}`);
      return true;
    },
    clear: (id) => {
      calls.push(`clear ${id}`);
      statuses.delete(id);
    },
    keepOnly: (ids) => calls.push(`keepOnly ${[...ids].join(",")}`),
    status: (id) => statuses.get(id) ?? null,
    shutdown: () => calls.push("shutdown"),
  };
  return { probes, calls, statuses };
}

function setup() {
  const main = fakeProbes();
  const backup = fakeProbes();
  const relayAsked: string[] = [];
  const events: ({ event: string } & Record<string, unknown>)[] = [];
  const inputs = createPipelineInputs({
    probes: { main: main.probes, backup: backup.probes },
    relay: {
      getStreamStatus: (streamId) => {
        relayAsked.push(streamId);
        return { inputActive: true } as unknown as SrtRelayStreamStatus;
      },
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
  return { inputs, main, backup, relayAsked, events, poll };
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

  test("an input that stops publishing has the time it did, until it is back; a changed key or type is no drop", () => {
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
    poll([], { ...PIPELINE, streamKey: "key02_bbbb" });
    assert.equal(dropped(), null, "its key was replaced");
    poll(on);
    poll([]);
    inputs.forgetInput(1, "backup");
    assert.equal(dropped(), null, "its type was changed");
  });

  test("each input is asked of the server of its own type, and probed over it", () => {
    const { inputs, main, backup } = setup();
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
    assert.deepEqual(main.calls, ["ensure 1 key01_aaaa rtmp"]);
    assert.deepEqual(backup.calls, ["ensure 1 back_key01_aaaa srt"]);
  });

  test("an input whose type was changed is forgotten, the other one is not", () => {
    const { inputs, main, backup, poll } = setup();
    poll([live("key01_aaaa"), live("back_key01_aaaa")]);
    main.calls.length = 0;
    backup.calls.length = 0;
    inputs.forgetInput(1, "backup");
    assert.equal(inputs.isLive(1, "backup"), false);
    assert.equal(inputs.isLive(1, "main"), true);
    assert.deepEqual([main.calls, backup.calls], [[], ["clear 1"]]);
  });

  test("a live input is probed on its own stream name and only its own scheduler is asked", () => {
    const { main, backup, poll } = setup();
    const staggers = poll([live("back_key01_aaaa")]);
    assert.deepEqual(backup.calls, ["ensure 1 back_key01_aaaa rtmp"]);
    assert.deepEqual(main.calls, []);
    assert.equal(staggers.ffprobe, 1, "the poll's ffprobe stagger moves on");
  });

  test("a pipeline with backup off is not probed and forgets what it held", () => {
    const { inputs, main, backup, poll } = setup();
    poll([live("key01_aaaa")]);
    assert.equal(inputs.isLive(1, "main"), true);
    main.calls.length = 0;
    backup.calls.length = 0;
    const staggers = poll([live("key01_aaaa")], {
      ...PIPELINE,
      backup: false,
    });
    assert.equal(inputs.isLive(1, "main"), false);
    assert.deepEqual(main.calls, ["clear 1"]);
    assert.deepEqual(backup.calls, [], "nothing was held for the backup input");
    assert.equal(staggers.ffprobe, 0);

    // Nothing is held any more: another poll asks nothing.
    main.calls.length = 0;
    backup.calls.length = 0;
    poll([], { ...PIPELINE, backup: false });
    assert.deepEqual([...main.calls, ...backup.calls], []);
  });

  test("an input that disconnects drops its probe result", () => {
    const { inputs, main, poll } = setup();
    poll([live("key01_aaaa")]);
    main.calls.length = 0;
    poll([]);
    assert.equal(inputs.isLive(1, "main"), false);
    assert.deepEqual(main.calls, ["clear 1"]);
  });

  test("a new publisher on an input drops the probe of the old one", () => {
    const { main, poll } = setup();
    poll([live("key01_aaaa")]);
    main.calls.length = 0;
    poll([live("key01_aaaa", { publisherId: "other" })]);
    assert.deepEqual(main.calls, ["clear 1", "ensure 1 key01_aaaa rtmp"]);
  });

  test("an input whose server cannot be read keeps its last state, asks no probe and is not ready", () => {
    const { inputs, main, poll } = setup();
    poll([live("key01_aaaa")]);
    assert.equal(inputs.isReady(1, "main"), true);
    main.calls.length = 0;
    poll([], PIPELINE, false);
    assert.equal(inputs.isLive(1, "main"), true);
    assert.equal(inputs.isReady(1, "main"), false);
    assert.equal(inputs.status(PIPELINE, "main").known, false);
    assert.deepEqual(main.calls, []);

    // Its key replaced meanwhile: nothing is known to be live on the new one.
    poll([], { ...PIPELINE, streamKey: "key02_bbbb" }, false);
    assert.equal(inputs.isLive(1, "main"), false);
    assert.deepEqual(main.calls, ["clear 1"]);
  });

  test("an input's status carries its probe and the relay's view of its stream id", () => {
    const { inputs, main, relayAsked, poll } = setup();
    const srtMain = { ...PIPELINE, mainType: "srt" as const };
    poll([live("key01_aaaa", { protocol: "srt" })], srtMain);
    const probe = { ok: true } as unknown as ProbeStatus;
    main.statuses.set(1, probe);
    const status = inputs.status(srtMain, "main");
    assert.equal(status.live, true);
    assert.equal(status.protocol, "srt");
    assert.equal(status.probe, probe);
    assert.equal(status.relay.inputActive, true);
    assert.deepEqual(relayAsked, ["key01_aaaa"]);
    const idle = inputs.status(srtMain, "backup");
    assert.equal(idle.live, false);
    assert.equal(idle.probe, null);
    assert.equal(idle.protocol, null);
    assert.equal(idle.relay.inputActive, false, "nothing of an RTMP input");
    assert.deepEqual(relayAsked, ["key01_aaaa"]);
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

  test("keepOnly forgets a deleted pipeline everywhere, shutdown stops both schedulers", () => {
    const { inputs, main, backup, poll } = setup();
    poll([live("key01_aaaa")]);
    inputs.keepOnly(new Set([2]));
    assert.equal(inputs.isLive(1, "main"), false);
    assert.ok(main.calls.includes("keepOnly 2"));
    assert.ok(backup.calls.includes("keepOnly 2"));
    inputs.shutdown();
    assert.ok(main.calls.includes("shutdown"));
    assert.ok(backup.calls.includes("shutdown"));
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
    const { inputs, main, backup, poll } = setup();
    poll(both());
    main.statuses.set(1, probeOf(1920));
    backup.statuses.set(1, probeOf(1920));
    assert.equal(inputs.mismatch(PIPELINE), null);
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
    const { inputs, main, backup, poll } = setup();
    poll(both());
    main.statuses.set(1, probeOf(1920));
    backup.statuses.set(1, probeOf(1280, 44100));
    assert.match(
      inputs.mismatch(PIPELINE) ?? "",
      /^Main and Backup differ in format \(h264 High 4\.0 1920x1080, 1 audio track \(aac LC 48000 Hz 2ch\) vs h264 High 4\.0 1280x1080, 1 audio track \(aac LC 44100 Hz 2ch\)\): switching between them restarts the outputs$/,
    );
  });

  test("protocol and format together are one sentence", () => {
    const { inputs, main, backup, poll } = setup();
    poll(both({ protocol: "srt" }), mixed);
    main.statuses.set(1, probeOf(1920));
    backup.statuses.set(1, probeOf(1280));
    assert.match(
      inputs.mismatch(mixed) ?? "",
      /differ in protocol \(.*\) and format \(/,
    );
  });

  test("with the on-air input down, the other is compared with how the on-air one last looked", () => {
    const { inputs, main, backup, poll } = setup();
    poll(both());
    main.statuses.set(1, probeOf(1920));
    backup.statuses.set(1, probeOf(1280));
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
    const { inputs, main, backup, poll } = setup();
    poll(both());
    main.statuses.set(1, probeOf(1920));
    backup.statuses.set(1, probeOf(1280));
    poll(both());
    poll([], { ...PIPELINE, backup: false });
    poll([live("back_key01_aaaa")]);
    assert.equal(inputs.mismatch(PIPELINE), null);
  });

  test("nothing is said while an input is down or not probed yet", () => {
    const { inputs, main, backup, poll } = setup();
    poll([live("key01_aaaa")]);
    assert.equal(inputs.mismatch(PIPELINE), null);
    poll(both());
    main.statuses.set(1, probeOf(1920));
    assert.equal(inputs.mismatch(PIPELINE), null, "backup not probed");
    backup.statuses.set(1, { ...probeOf(1280), ok: false, result: null });
    assert.equal(inputs.mismatch(PIPELINE), null, "backup probe failed");
  });
});
