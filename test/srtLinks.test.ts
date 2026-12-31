import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createSrtLinks } from "../src/services/srtLinks.ts";
import type {
  SrtRelayInputStatus,
  SrtRelayLegStatus,
  SrtRelayStreamStatus,
} from "../src/services/srtRelay.ts";
import type { PipelineInput } from "../src/types.ts";
import { standbyAlerts } from "../src/utils/standbyInput.ts";

const POLL = 5000;
const START = 1_000_000;

const leg = (ip: string): SrtRelayLegStatus => ({
  ip,
  port: 5000,
  state: "running",
  rttMs: 5,
  latencyMs: 100,
  recvPacketsTotal: null,
  recvUniquePacketsTotal: null,
  recvLossTotal: 0,
  recvDropTotal: 0,
  retransTotal: 0,
  bandwidthMbps: null,
  recvRateMbps: null,
  belatedTotal: 0,
  belatedAvgMs: null,
  undecryptTotal: null,
  reorderDistance: null,
  rcvBufMs: null,
});

function stream(
  ips: string[],
  input: Partial<SrtRelayInputStatus> = {},
  rest: Partial<Omit<SrtRelayStreamStatus, "input">> = {},
): SrtRelayStreamStatus {
  return {
    inputActive: ips.length > 0,
    lastInputPacketAt: null,
    lastErrorAt: null,
    lastError: null,
    ...rest,
    input: {
      bonded: true,
      peer: null,
      recvPacketsTotal: 0,
      recvUniquePacketsTotal: 0,
      recvLossTotal: 0,
      recvDropTotal: 0,
      retransTotal: 0,
      rttMs: null,
      latencyMs: 100,
      bandwidthMbps: null,
      recvRateMbps: null,
      belatedTotal: 0,
      belatedAvgMs: null,
      undecryptTotal: null,
      reorderDistance: null,
      rcvBufMs: null,
      legs: ips.map(leg),
      ...input,
    },
  };
}

function setup({ backup = true } = {}) {
  const lines: string[] = [];
  const events: Record<string, unknown>[] = [];
  const links = createSrtLinks({
    db: {
      appendPipelineLog: (_id, _event, message) => lines.push(message) - 1,
      updatePipelineLog: (_id, logId, message) => {
        lines[logId] = message;
        return true;
      },
    },
    historyMs: 60 * 60 * 1000,
    healthWindowMs: 60_000,
    diagnostics: {
      event: (event, fields = {}) => events.push({ event, ...fields }),
      close: async () => {},
    },
  });
  let now = START;
  // Polls one input `times` times with the same status.
  const poll = (
    input: PipelineInput,
    status: SrtRelayStreamStatus,
    { times = 1, known = true, publisherId = "1" } = {},
  ) => {
    let link: ReturnType<typeof links.observe> | null = null;
    for (let i = 0; i < times; i++) {
      now += POLL;
      link = links.observe(
        { id: 1, backup },
        input,
        { status, publisherId, recvKbps: null, known },
        now,
      );
    }
    assert.ok(link);
    return link;
  };
  const codes = (alerts: { code: string }[]) => alerts.map((a) => a.code);
  return { links, lines, events, poll, codes, now: () => now };
}

const BOTH = ["203.0.113.10", "203.0.113.11"];

describe("the SRT links of a pipeline's inputs", () => {
  test("each input keeps its own group, and its lines and events name it", () => {
    const { poll, codes, lines, events } = setup();
    poll("main", stream(BOTH), { times: 5 });
    poll("backup", stream(BOTH), { times: 5 });
    const short = poll("backup", stream(BOTH.slice(0, 1)));
    assert.equal(short.expectedLegs, 2);
    assert.ok(codes(short.legAlerts).includes("bonded-leg-down"));
    const main = poll("main", stream(BOTH));
    assert.ok(!codes(main.legAlerts).includes("bonded-leg-down"));
    assert.match(lines[0], /^Main input: Bonded input connected with 2 legs/);
    assert.match(lines.at(-1) ?? "", /^Backup input: /);
    const last = events.filter((e) => e.event === "bonded-legs-changed").at(-1);
    assert.equal(last?.input, "backup");
  });

  test("a silent leg of the standby input is said once", () => {
    const { poll, now } = setup();
    const frozen = () => {
      const status = stream(BOTH.slice(0, 1));
      status.input.legs[0].recvUniquePacketsTotal = 1000;
      return status;
    };
    const { legAlerts } = poll("backup", frozen(), { times: 5 });
    assert.equal(legAlerts.length, 2);
    const [alert] = standbyAlerts(
      "backup",
      {
        connected: true,
        mediaOk: true,
        recvBitrateKbps: 6000,
        uptimeMs: 60_000,
        audioTracks: [{}],
      },
      legAlerts,
      null,
      now(),
    );
    assert.equal(alert.message.match(/stopped delivering/g)?.length, 1);
  });

  test("the lines of a pipeline with one input do not name it", () => {
    const { poll, lines } = setup({ backup: false });
    poll("main", stream(BOTH));
    assert.match(lines[0], /^Bonded input connected with 2 legs/);
  });

  test("a group stands as last known while Goryu cannot be read, and is formed anew by another connection", () => {
    const { poll } = setup();
    poll("backup", stream(BOTH), { times: 5 });
    const one = stream(BOTH.slice(0, 1));
    assert.equal(poll("backup", stream([]), { known: false }).expectedLegs, 2);
    assert.equal(poll("backup", one).expectedLegs, 2);
    assert.equal(poll("backup", one, { publisherId: "2" }).expectedLegs, 1);
  });

  test("a poll that cannot read Goryu keeps the ten-minute counts and the held alerts", () => {
    const { poll, codes } = setup();
    const counts = (received: number, lost: number) =>
      stream(BOTH, { recvUniquePacketsTotal: received, recvLossTotal: lost });
    poll("main", counts(1000, 0));
    const before = poll("main", counts(2000, 50));
    const unread = poll("main", stream([]), { known: false });
    assert.equal(unread.recent.input, null);
    const after = poll("main", counts(3000, 50));
    assert.equal(before.recent.input?.loss, 50);
    assert.equal(after.recent.input?.loss, 50);
    assert.equal(after.recent.input?.packets, 2000);
    assert.deepEqual(codes(after.intervalAlerts), ["srt-packet-loss"]);
  });

  test("an interval alert compares two polls of one connection, stays for its hold and goes with the input", () => {
    const { poll, codes } = setup();
    const counts = (received: number, lost: number) =>
      stream(BOTH, {
        recvUniquePacketsTotal: received,
        recvLossTotal: lost,
      });
    const interval = (link: ReturnType<typeof poll>) =>
      codes(link.intervalAlerts);
    assert.deepEqual(interval(poll("main", counts(1000, 0))), []);
    assert.deepEqual(interval(poll("main", counts(2000, 50))), [
      "srt-packet-loss",
    ]);
    assert.deepEqual(interval(poll("main", counts(3000, 50))), [
      "srt-packet-loss",
    ]);
    assert.deepEqual(interval(poll("main", stream([]))), []);
  });

  test("Goryu's error is one line per input, updated when it repeats", () => {
    const { poll, lines, now } = setup();
    const refused = () =>
      stream([], {}, { lastError: "refused", lastErrorAt: now() });
    poll("backup", refused());
    poll("backup", refused());
    assert.deepEqual(lines, [
      "Backup input: SRT input error: refused (seen 2 times over 5 s)",
    ]);
  });

  test("the history has the legs of both inputs, and forgets the backup's when it is turned off", () => {
    const { links, poll } = setup();
    poll("backup", stream(BOTH.slice(0, 1)));
    poll("main", stream(BOTH.slice(0, 1)));
    const inputs = () => links.history(1).map((l) => [l.input, l.ip]);
    assert.deepEqual(inputs(), [
      ["main", BOTH[0]],
      ["backup", BOTH[0]],
    ]);
    links.keepOnly([{ id: 1, backup: false }]);
    assert.deepEqual(inputs(), [["main", BOTH[0]]]);
    links.keepOnly([]);
    assert.deepEqual(inputs(), []);
  });
});
