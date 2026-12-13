import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createPipelineInputs } from "../src/services/pipelineInputs.ts";
import type {
  ProbeScheduler,
  ProbeStatus,
} from "../src/services/probeScheduler.ts";
import type { SrtRelayStreamStatus } from "../src/services/srtRelay.ts";
import type { PipelineInput } from "../src/types.ts";
import type { SrsStream } from "../src/utils/srs.ts";

const PIPELINE = { id: 1, streamKey: "key01_aaaa", backup: true };

function srsStream(
  name: string,
  over: Partial<SrsStream> = {},
): [string, SrsStream] {
  return [
    `live/${name}`,
    {
      id: `id-${name}`,
      app: "live",
      name,
      vhost: "__defaultVhost__",
      tcUrl: "rtmp://x/live",
      live_ms: 0,
      publish: { active: true, cid: `cid-${name}` },
      kbps: { recv_30s: 0, send_30s: 0 },
      clients: 0,
      frames: 0,
      recv_bytes: 0,
      send_bytes: 0,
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
    streams: [string, SrsStream][],
    pipeline: { id: number; streamKey: string; backup: boolean } = PIPELINE,
    srsReachable = true,
  ) => {
    const staggers = { ffprobe: 0, restart: 0 };
    inputs.observe(pipeline, new Map(streams), srsReachable, staggers);
    return staggers;
  };
  return { inputs, main, backup, relayAsked, events, poll };
}

describe("pipeline inputs (main and backup)", () => {
  test("each input is live when SRS has an active publisher on its own stream name", () => {
    const { inputs, poll } = setup();
    poll([srsStream("key01_aaaa_backup")]);
    assert.equal(inputs.isLive(1, "main"), false);
    assert.equal(inputs.isLive(1, "backup"), true);
    // The plain key is the Switcher's, not an input.
    poll([srsStream("key01_aaaa")]);
    assert.equal(inputs.isLive(1, "main"), false);
    assert.equal(inputs.isLive(1, "backup"), false);
  });

  test("the protocol of an input follows how it publishes, per input", () => {
    const { inputs, poll } = setup();
    poll([
      srsStream("key01_aaaa_main", { tcUrl: "srt://x:10080" }),
      srsStream("key01_aaaa_backup"),
    ]);
    assert.equal(inputs.getProtocol(1, "main"), "srt");
    assert.equal(inputs.getProtocol(1, "backup"), "rtmp");
    poll([srsStream("key01_aaaa_backup")]);
    assert.equal(inputs.getProtocol(1, "main"), null);
  });

  test("a live input is probed on its own stream name and only its own scheduler is asked", () => {
    const { main, backup, poll } = setup();
    const staggers = poll([srsStream("key01_aaaa_backup")]);
    assert.deepEqual(backup.calls, ["ensure 1 key01_aaaa_backup rtmp"]);
    assert.deepEqual(main.calls, []);
    assert.equal(staggers.ffprobe, 1, "the poll's ffprobe stagger moves on");
  });

  test("a pipeline with backup off is not probed and forgets what it held", () => {
    const { inputs, main, backup, poll } = setup();
    poll([srsStream("key01_aaaa_main")]);
    assert.equal(inputs.isLive(1, "main"), true);
    main.calls.length = 0;
    backup.calls.length = 0;
    const staggers = poll([srsStream("key01_aaaa_main")], {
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
    poll([srsStream("key01_aaaa_main")]);
    main.calls.length = 0;
    poll([]);
    assert.equal(inputs.isLive(1, "main"), false);
    assert.deepEqual(main.calls, ["clear 1"]);
  });

  test("a new publisher on an input drops the probe of the old one", () => {
    const { main, poll } = setup();
    poll([srsStream("key01_aaaa_main")]);
    main.calls.length = 0;
    poll([
      srsStream("key01_aaaa_main", { publish: { active: true, cid: "other" } }),
    ]);
    assert.deepEqual(main.calls, ["clear 1", "ensure 1 key01_aaaa_main rtmp"]);
  });

  test("an unreachable SRS keeps the last known state and asks no probe", () => {
    const { inputs, main, poll } = setup();
    poll([srsStream("key01_aaaa_main")]);
    main.calls.length = 0;
    poll([], PIPELINE, false);
    assert.equal(inputs.isLive(1, "main"), true);
    assert.deepEqual(main.calls, []);
  });

  test("an input's status carries its probe and the relay's view of its stream id", () => {
    const { inputs, main, relayAsked, poll } = setup();
    poll([srsStream("key01_aaaa_main", { tcUrl: "srt://x:10080" })]);
    const probe = { ok: true } as unknown as ProbeStatus;
    main.statuses.set(1, probe);
    const status = inputs.status(PIPELINE, "main");
    assert.equal(status.live, true);
    assert.equal(status.protocol, "srt");
    assert.equal(status.probe, probe);
    assert.equal(status.relay.inputActive, true);
    assert.deepEqual(relayAsked, ["#!::r=live/key01_aaaa_main,m=publish"]);
    const idle = inputs.status(PIPELINE, "backup");
    assert.equal(idle.live, false);
    assert.equal(idle.probe, null);
    assert.equal(idle.protocol, null);
  });

  test("transitions of an input are written to diagnostics with the input named", () => {
    const { events, poll } = setup();
    poll([srsStream("key01_aaaa_backup", { tcUrl: "srt://x" })]);
    poll([]);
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
    poll([srsStream("key01_aaaa_main")]);
    inputs.keepOnly(new Set([2]));
    assert.equal(inputs.isLive(1, "main"), false);
    assert.ok(main.calls.includes("keepOnly 2"));
    assert.ok(backup.calls.includes("keepOnly 2"));
    inputs.shutdown();
    assert.ok(main.calls.includes("shutdown"));
    assert.ok(backup.calls.includes("shutdown"));
  });
});
