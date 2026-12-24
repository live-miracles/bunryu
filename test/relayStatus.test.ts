import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  legHealthColor,
  legHealthLabel,
  relayHealth,
} from "../public/ts/core/relay-status.ts";
import type {
  PipelineAlert,
  PipelineView,
  SrtBondingInputStatus,
  SrtBondingLeg,
  SrtBondingStatus,
} from "../public/ts/types.ts";

const NOW = 1_000_000;
const FRESH = NOW - 1000;
const STALE = NOW - 16_000;

// The fakes below carry only the fields relay-status reads, so each factory holds the one
// cast to the real type. A leg's `state` is a plain string here because one test checks that
// a state nobody knows reads as WARN.
type LegOverride = Omit<Partial<SrtBondingLeg>, "state"> & { state?: string };

const leg = (over: LegOverride = {}) =>
  ({
    ip: "203.0.113.10",
    state: "running",
    health: "ok",
    healthReason: null,
    ...over,
  }) as SrtBondingLeg;

// A healthy, plain (not bonded) SRT input.
const pipeline = (
  over: Partial<SrtBondingStatus> = {},
  input: Partial<SrtBondingInputStatus> = {},
): PipelineView =>
  ({
    alerts: [],
    input: { isSrt: true },
    srtBonding: {
      inputActive: true,
      publishConflict: false,
      localSrtPublisherConflict: false,
      lastInputPacketAt: FRESH,
      lastError: null,
      input: { bonded: false, expectedLegs: 1, legs: [leg()], ...input },
      ...over,
    },
  }) as unknown as PipelineView;

const health = (p: PipelineView, running = true) =>
  relayHealth(p, running, NOW);
const messages = (h: ReturnType<typeof health>) =>
  h.issues.map((i) => i.message);

describe("relayHealth", () => {
  test("a plain input that is flowing is good, with no issues", () => {
    assert.deepEqual(health(pipeline()), { status: "good", issues: [] });
  });

  test("is off while the relay is down or the input is not active", () => {
    const off = { status: "off", issues: [] };
    assert.deepEqual(health(pipeline(), false), off);
    assert.deepEqual(health(pipeline({ inputActive: false })), off);
  });

  test("takes the time it is asked at: the same packets are flowing, then stale", () => {
    const p = pipeline();
    assert.equal(relayHealth(p, true, NOW).status, "good");
    const later = relayHealth(p, true, NOW + 20_000);
    assert.equal(later.status, "warn");
    assert.deepEqual(messages(later), ["No input packets received recently"]);
  });

  describe("the link", () => {
    test("a leg in error makes it an error and names the leg and the reason", () => {
      const h = health(
        pipeline(
          {},
          { legs: [leg({ health: "error", healthReason: "link flapping" })] },
        ),
      );
      assert.equal(h.status, "error");
      assert.deepEqual(messages(h), ["Input 203.0.113.10: link flapping"]);
      assert.equal(h.issues[0].severity, "error");
    });

    test("a bonded group with no legs left is an error, not reduced redundancy", () => {
      const h = health(
        pipeline({}, { bonded: true, expectedLegs: 2, legs: [] }),
      );
      assert.equal(h.status, "error");
      assert.deepEqual(messages(h), ["No bonded legs reporting"]);
    });

    test("a bonded group that lost a leg warns, and says how many are down", () => {
      const h = health(
        pipeline(
          {},
          { bonded: true, expectedLegs: 2, legs: [leg({ ip: "10.0.0.1" })] },
        ),
      );
      assert.equal(h.status, "warn");
      assert.deepEqual(messages(h), ["1 of 2 bonded legs down"]);
    });

    test("a bonded group with one leg and one expected has no redundancy", () => {
      const h = health(
        pipeline({}, { bonded: true, expectedLegs: 1, legs: [leg()] }),
      );
      assert.equal(h.status, "warn");
      assert.deepEqual(messages(h), ["Only 1 leg connected — no redundancy"]);
    });

    test("a bonded group with all its legs is good", () => {
      const h = health(
        pipeline(
          {},
          {
            bonded: true,
            expectedLegs: 2,
            legs: [leg(), leg({ ip: "10.0.0.2" })],
          },
        ),
      );
      assert.equal(h.status, "good");
    });

    test("a bonded group with no legs says so once, not also that no packets arrive", () => {
      const h = health(
        pipeline(
          { lastInputPacketAt: STALE },
          { bonded: true, expectedLegs: 2, legs: [] },
        ),
      );
      assert.equal(h.status, "error");
      assert.deepEqual(messages(h), ["No bonded legs reporting"]);
      // A plain input still says it.
      assert.deepEqual(
        messages(health(pipeline({ lastInputPacketAt: STALE }))),
        ["No input packets received recently"],
      );
    });

    test("a leg outage and a stalled feed are both listed", () => {
      const h = health(
        pipeline(
          { lastInputPacketAt: STALE },
          {
            bonded: true,
            expectedLegs: 3,
            legs: [
              leg({ health: "warn", healthReason: "high loss" }),
              leg({ ip: "10.0.0.2" }),
            ],
          },
        ),
      );
      assert.equal(h.status, "warn");
      assert.deepEqual(messages(h), [
        "Leg 203.0.113.10: high loss",
        "1 of 3 bonded legs down",
        "No input packets received recently",
      ]);
    });
  });

  test("a key live over both protocols is an error that says which one is used", () => {
    const srt = health(pipeline({ publishConflict: true }));
    assert.equal(srt.status, "error");
    assert.deepEqual(messages(srt), [
      "This stream key is live over both RTMP and SRT. The SRT one is used: stop the other.",
    ]);
    const onRtmp = pipeline({ publishConflict: true });
    onRtmp.input.isSrt = false;
    assert.deepEqual(messages(health(onRtmp)), [
      "This stream key is live over both RTMP and SRT. The RTMP one is used: stop the other.",
    ]);
    const local = pipeline({
      publishConflict: true,
      localSrtPublisherConflict: true,
    });
    local.input.isSrt = false;
    assert.deepEqual(messages(health(local)), [
      "This stream key is live over both RTMP and SRT. The RTMP one is used: stop the other. The SRT one is another pipeline's output.",
    ]);
  });

  describe("server alerts", () => {
    const alert = (
      code: string,
      over: Partial<PipelineAlert> = {},
    ): PipelineAlert => ({
      code,
      severity: "warning",
      message: `${code} happened`,
      sinceMs: 5,
      ...over,
    });

    test("are listed even while the relay is down", () => {
      const p = pipeline();
      p.alerts = [alert("srt-link-unstable")];
      const h = health(p, false);
      assert.deepEqual(messages(h), ["srt-link-unstable happened"]);
      assert.equal(h.issues[0].sinceMs, 5);
    });

    test("leave out per-leg alerts, which the leg reasons already say", () => {
      const p = pipeline();
      p.alerts = [alert("bonded-leg-no-flow"), alert("bonded-leg-quality")];
      assert.deepEqual(health(p).issues, []);
    });
  });
});

describe("leg health", () => {
  test("colours and labels a leg by its reported health", () => {
    assert.equal(legHealthLabel(leg({ health: "warn" })), "WARN");
    assert.equal(legHealthLabel(leg()), "OK");
    assert.notEqual(
      legHealthColor(leg({ health: "error" })),
      legHealthColor(leg()),
    );
    assert.notEqual(
      legHealthColor(leg({ health: "warn" })),
      legHealthColor(leg()),
    );
  });
});

describe("relayHealth with interval alerts", () => {
  const withAlerts = (
    alerts: Partial<PipelineAlert>[],
    over: Partial<SrtBondingStatus> = {},
  ) => {
    const p = pipeline(over);
    p.alerts = alerts.map((a) => ({
      severity: "warning",
      code: "srt-packet-loss",
      message: "loss",
      sinceMs: NOW,
      ...a,
    }));
    return p;
  };

  test("a warning alert turns the status to a warning, an error alert to an error", () => {
    assert.equal(health(withAlerts([{}])).status, "warn");
    assert.equal(health(withAlerts([{ severity: "error" }])).status, "error");
  });

  test("an alert never lowers a status, and the reasons stay the state own", () => {
    const stale = withAlerts([{}], { lastInputPacketAt: STALE });
    const h = health(stale);
    assert.equal(h.status, "warn");
    assert.deepEqual(messages(h), [
      "loss",
      "No input packets received recently",
    ]);
    const worse = health(
      withAlerts([{}], { lastInputPacketAt: STALE, inputActive: true }),
    );
    assert.equal(worse.status, "warn");
  });

  test("an input that is off stays off", () => {
    assert.equal(
      health(withAlerts([{}], { inputActive: false })).status,
      "off",
    );
    assert.equal(relayHealth(withAlerts([{}]), false, NOW).status, "off");
  });

  test("a leg-down alert is the one report of the legs down, with no second reason", () => {
    const p = withAlerts(
      [{ code: "bonded-leg-down", message: "1 of 2 bonded legs is down." }],
      {},
    );
    p.srtBonding.input = {
      ...p.srtBonding.input,
      bonded: true,
      expectedLegs: 2,
      legs: [leg()],
    };
    const h = health(p);
    assert.deepEqual(
      messages(h).filter((m) => /legs/.test(m)),
      ["1 of 2 bonded legs is down."],
    );
    p.alerts = [];
    assert.ok(
      messages(health(p)).some((m) => /1 of 2 bonded legs down/.test(m)),
    );
  });
});
