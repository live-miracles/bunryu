import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  createAvDesyncTracker,
  isTimestampFlood,
  noteDiscontinuity,
  noteOutputReport,
  stuckDesyncMs,
} from "../src/utils/avDesync.ts";

const REPORT_MS = 3_000;

// One output's life: reports every 3 s, a fault from `at` for `gapS`, then a flood of
// corrections of `jumpS`. `stopped` is what the fault stops. The shapes were recorded from
// the pinned FFmpeg.
function verdict(fault: {
  stopped: "one stream" | "whole input" | "nothing";
  gapS: number;
  jumpS: number;
  floodDelayS?: number;
  floodS?: number;
}): number | null {
  const t = createAvDesyncTracker();
  const from = 20_000;
  const back = from + fault.gapS * 1000;
  const floodAt = back + (fault.floodDelayS ?? 0) * 1000;
  const end = floodAt + (fault.floodS ?? 20) * 1000;
  let outTimeUs = 0;
  let size = 0;
  for (let now = 0; now <= end; now += 50) {
    const down = now >= from && now < back;
    if (!down || fault.stopped === "nothing") outTimeUs += 50_000;
    if (!down || fault.stopped !== "whole input") size += 1000;
    if (now >= floodAt) {
      const sign = now % 100 === 0 ? "" : "-";
      noteDiscontinuity(
        t,
        now,
        `[vist#0:1/h264 @ 0x1] timestamp discontinuity (stream id=257): ${sign}${fault.jumpS * 1e6}, new offset= -1`,
      );
    }
    if (now % REPORT_MS === 0) noteOutputReport(t, now, outTimeUs, size);
  }
  return stuckDesyncMs(t, end);
}

describe("stuckDesyncMs", () => {
  test("one stream stopped as long as its timestamps then jump: stuck out of sync", () => {
    for (const gapS of [10.2, 11.457, 15, 18, 33])
      assert.equal(
        verdict({ stopped: "one stream", gapS, jumpS: gapS }),
        gapS * 1000,
      );
  });

  test("the same warnings with no media missing from one stream alone are left alone", () => {
    // Timestamps jump, the media is complete.
    assert.equal(verdict({ stopped: "nothing", gapS: 0, jumpS: 15 }), null);
    // The whole input dropped, then one stream's timestamps jump by as long.
    assert.equal(
      verdict({ stopped: "whole input", gapS: 15, jumpS: 15 }),
      null,
    );
  });

  test("a gap that does not explain the jump is left alone", () => {
    assert.equal(
      verdict({ stopped: "one stream", gapS: 15, jumpS: 30 }),
      null,
      "the jump is longer",
    );
    assert.equal(
      verdict({ stopped: "one stream", gapS: 30, jumpS: 12 }),
      null,
      "the jump is shorter",
    );
    assert.equal(
      verdict({ stopped: "one stream", gapS: 12, jumpS: 12, floodDelayS: 10 }),
      null,
      "the jump came later",
    );
  });

  test("waits for the flood to last, and forgets it once it stops", () => {
    const fault = { stopped: "one stream", gapS: 12, jumpS: 12 } as const;
    assert.equal(verdict({ ...fault, floodS: 10 }), null);
    const t = createAvDesyncTracker();
    t.flood = {
      startedAtMs: 0,
      lastAtMs: 20_000,
      count: 500,
      jumpMs: 12_000,
      gapMs: 12_000,
    };
    assert.equal(stuckDesyncMs(t, 21_000), 12_000);
    assert.equal(stuckDesyncMs(t, 26_000), null);
  });
});

test("a single correction and other warnings are not a flood", () => {
  const t = createAvDesyncTracker();
  noteDiscontinuity(t, 0, "[h264 @ 0x1] non-existing PPS 0 referenced");
  assert.equal(t.flood, null);
  noteDiscontinuity(
    t,
    0,
    "[vist#0:1/h264 @ 0x1] timestamp discontinuity (stream id=257): 15000000, new offset= -1",
  );
  assert.equal(isTimestampFlood(t), false);
});
