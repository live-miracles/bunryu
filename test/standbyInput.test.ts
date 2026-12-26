import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { InputStatusEntry } from "../src/utils/inputStatus.ts";
import {
  STANDBY_DROPPED_ALERT_MS,
  STANDBY_DROPPED_ERROR_MS,
  standbyAlerts,
} from "../src/utils/standbyInput.ts";

const NOW = 10_000_000;
const OFF: Partial<InputStatusEntry> = { connected: false };
const good: Partial<InputStatusEntry> = {
  connected: true,
  mediaOk: true,
  recvBitrateKbps: 6000,
  uptimeMs: 60_000,
  audioTracks: [{}],
};
const brief = (alerts: ReturnType<typeof standbyAlerts>) =>
  alerts.map((a) => [a.code, a.severity]);

describe("the alerts for a standby input", () => {
  test("one that never published, one that is fine and one waiting for its first probe raise none", () => {
    assert.deepEqual(standbyAlerts("backup", OFF, [], null, NOW), []);
    assert.deepEqual(standbyAlerts("backup", good, [], null, NOW), []);
    assert.deepEqual(
      standbyAlerts("backup", { ...good, mediaOk: null }, [], null, NOW),
      [],
    );
  });

  test("one that stopped is an error, then a warning, then quiet", () => {
    const after = (ms: number) =>
      brief(standbyAlerts("backup", OFF, [], NOW - ms, NOW));
    const code = "standby-input-dropped";
    assert.deepEqual(after(0), [[code, "error"]]);
    assert.deepEqual(after(STANDBY_DROPPED_ERROR_MS - 1), [[code, "error"]]);
    assert.deepEqual(after(STANDBY_DROPPED_ERROR_MS), [[code, "warning"]]);
    assert.deepEqual(after(STANDBY_DROPPED_ALERT_MS - 1), [[code, "warning"]]);
    assert.deepEqual(after(STANDBY_DROPPED_ALERT_MS), []);
  });

  test("one that publishes but fails its checks is a warning that names the input", () => {
    const [alert, ...rest] = standbyAlerts(
      "main",
      { ...good, mediaOk: false, mediaError: "Invalid data" },
      [],
      null,
      NOW,
    );
    assert.deepEqual(rest, []);
    assert.equal(alert.severity, "warning");
    assert.equal(alert.message, "Main input: Invalid data");
  });

  test("the trouble of its SRT legs is a warning too, whatever their severity and before the first probe", () => {
    const legAlerts = [
      {
        severity: "error" as const,
        code: "bonded-leg-quality",
        message: "Bonded leg 203.0.113.20:5000: Leg packet drops are 9%.",
      },
    ];
    for (const mediaOk of [true, null]) {
      const alerts = standbyAlerts(
        "backup",
        { ...good, mediaOk },
        legAlerts,
        null,
        NOW,
      );
      assert.deepEqual(brief(alerts), [["standby-input-failing", "warning"]]);
      assert.equal(
        alerts[0].message,
        "Backup input: Bonded leg 203.0.113.20:5000: Leg packet drops are 9%.",
      );
    }
  });
});
