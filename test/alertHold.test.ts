import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  createAlertHold,
  SRT_ALERT_HOLD_POLLS,
} from "../src/utils/alertHold.ts";
import type { RaisedAlert } from "../src/utils/srtLinkAlerts.ts";

const alert = (over: Partial<RaisedAlert> = {}): RaisedAlert => ({
  severity: "warning",
  code: "srt-packet-loss",
  message: "loss 2%",
  ...over,
});

describe("alert hold", () => {
  test("keeps an alert for six polls after it was last raised, then lets it go", () => {
    const hold = createAlertHold();
    assert.equal(hold.apply([alert()]).length, 1);
    for (let i = 0; i < SRT_ALERT_HOLD_POLLS; i++) {
      assert.equal(
        hold.apply([]).length,
        1,
        `still held on quiet poll ${i + 1}`,
      );
    }
    assert.equal(hold.apply([]).length, 0, "gone after them");
  });

  test("raising it again restarts the hold, with the latest wording and severity", () => {
    const hold = createAlertHold();
    hold.apply([alert()]);
    hold.apply([]);
    const [held] = hold.apply([
      alert({ severity: "error", message: "loss 12%" }),
    ]);
    assert.equal(held.severity, "error");
    assert.equal(held.message, "loss 12%");
    for (let i = 0; i < SRT_ALERT_HOLD_POLLS; i++)
      assert.equal(hold.apply([]).length, 1);
    assert.equal(hold.apply([]).length, 0);
  });

  test("alerts with different codes are held separately, and clear() forgets them all", () => {
    const hold = createAlertHold();
    hold.apply([alert(), alert({ code: "srt-packets-dropped" })]);
    for (let i = 0; i < SRT_ALERT_HOLD_POLLS; i++) hold.apply([alert()]);
    assert.equal(hold.apply([alert()]).length, 1, "only the one raised again");
    hold.clear();
    assert.deepEqual(hold.apply([]), []);
  });
});
