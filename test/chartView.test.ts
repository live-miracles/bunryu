import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  applyChartAction,
  type ChartView,
  chartPoints,
  chartRuns,
  chartWindow,
  hasOlder,
  LIVE_CHART_VIEW,
  pointAt,
  timeTicks,
} from "../public/ts/core/chart-view.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date(2026, 11, 23, 18, 0).getTime();
const OLDEST = NOW - 24 * HOUR;
const act = (
  view: ChartView,
  action: Parameters<typeof applyChartAction>[1],
  oldest: number | null = OLDEST,
) => applyChartAction(view, action, NOW, oldest);

describe("moving a chart", () => {
  test("the arrows move by two thirds of the range, and forward ends live", () => {
    const back = act(LIVE_CHART_VIEW, { type: "older" });
    assert.deepEqual(back, { rangeMs: 15 * MIN, endTs: NOW - 10 * MIN });
    assert.deepEqual(chartWindow(back, NOW), {
      from: NOW - 25 * MIN,
      to: NOW - 10 * MIN,
    });
    assert.deepEqual(act(back, { type: "newer" }), LIVE_CHART_VIEW);
  });

  test("back stops at the oldest sample", () => {
    const oldest = NOW - 20 * MIN;
    const back = act(LIVE_CHART_VIEW, { type: "older" }, oldest);
    assert.equal(chartWindow(back, NOW).from, oldest);
    assert.equal(hasOlder(back, NOW, oldest), false);
    assert.deepEqual(act(back, { type: "older" }, oldest), back);
    assert.equal(hasOlder(LIVE_CHART_VIEW, NOW, null), false);
  });

  test("a past stretch stays where it is as time passes", () => {
    const back = act(LIVE_CHART_VIEW, { type: "older" });
    assert.deepEqual(chartWindow(back, NOW + HOUR), chartWindow(back, NOW));
  });

  test("another range keeps the middle of a past stretch, and stays live when live", () => {
    const past = { rangeMs: 6 * HOUR, endTs: NOW - 6 * HOUR };
    assert.deepEqual(act(past, { type: "range", rangeMs: HOUR }), {
      rangeMs: HOUR,
      endTs: NOW - 8.5 * HOUR,
    });
    // Too long to fit before now with that middle: the latest one there is.
    const day = { rangeMs: 24 * HOUR, endTs: null };
    assert.deepEqual(act(past, { type: "range", rangeMs: 24 * HOUR }), day);
    assert.deepEqual(act(day, { type: "range", rangeMs: HOUR }), {
      rangeMs: HOUR,
      endTs: null,
    });
  });

  test("a click zooms to the next shorter range around it, down to the shortest", () => {
    const day = { rangeMs: 24 * HOUR, endTs: null };
    const spike = NOW - 16 * HOUR;
    const zoomed = act(day, { type: "zoom", ts: spike });
    assert.deepEqual(zoomed, { rangeMs: 6 * HOUR, endTs: spike + 3 * HOUR });
    assert.deepEqual(act(day, { type: "zoom", ts: NOW - HOUR }), {
      rangeMs: 6 * HOUR,
      endTs: null,
    });
    assert.deepEqual(
      act(LIVE_CHART_VIEW, { type: "zoom", ts: spike }),
      LIVE_CHART_VIEW,
    );
  });
});

describe("the points of a chart", () => {
  const every5s = (from: number, to: number, v: (ts: number) => number) =>
    Array.from({ length: (to - from) / 5000 + 1 }, (_, i) => ({
      ts: from + i * 5000,
      v: v(from + i * 5000) as number | null,
    }));
  const day = { from: NOW - 24 * HOUR, to: NOW };

  test("a day keeps a five-second spike, in no more points than there are columns", () => {
    const spike = NOW - 10 * HOUR;
    const samples = every5s(day.from, day.to, (ts) => (ts === spike ? 97 : 5));
    const points = chartPoints(samples, (s) => s.v, day, 400);
    assert.ok(points.length <= 401, `${points.length} points`);
    const [hit, ...others] = points.filter((p) => p.max > 5);
    assert.equal(others.length, 0);
    assert.equal(hit.max, 97);
    assert.equal(hit.min, 5);
    assert.ok(hit.firstTs <= spike && spike <= hit.lastTs);
  });

  test("the points already drawn stay the same as the live edge moves", () => {
    const samples = every5s(day.from, day.to + 5000, (ts) => (ts / 5000) % 7);
    const later = { from: day.from + 5000, to: day.to + 5000 };
    const middle = (window: typeof day) =>
      chartPoints(samples, (s) => s.v, window, 400).slice(10, 390);
    const before = middle(day);
    const after = new Set(middle(later).map((p) => JSON.stringify(p)));
    const kept = before.filter((p) => after.has(JSON.stringify(p)));
    assert.ok(kept.length >= before.length - 1);
  });

  test("a short range shows every sample; ones outside it or without a value are left out", () => {
    const window = { from: NOW - MIN, to: NOW };
    const samples = every5s(NOW - 2 * MIN, NOW, () => 1);
    samples[samples.length - 1].v = null;
    const points = chartPoints(samples, (s) => s.v, window, 400);
    assert.equal(points.length, 12);
    assert.equal(points[0].firstTs, window.from);
  });

  test("missing samples break the line", () => {
    const window = { from: NOW - HOUR, to: NOW };
    const samples = every5s(window.from, NOW, () => 1).filter(
      (s) => s.ts <= NOW - 30 * MIN || s.ts >= NOW - 20 * MIN,
    );
    const runs = chartRuns(chartPoints(samples, (s) => s.v, window, 400));
    assert.equal(runs.length, 2);
    assert.equal(runs[1][0].firstTs, NOW - 20 * MIN);
  });

  test("the pointer reads the nearest point, and nothing inside a hole", () => {
    const window = { from: NOW - HOUR, to: NOW };
    const samples = [
      { ts: NOW - 40 * MIN, v: 1 },
      { ts: NOW - 5 * MIN, v: 2 },
    ];
    const points = chartPoints(samples, (s) => s.v, window, 400);
    assert.equal(pointAt(points, NOW - 5 * MIN + 4000, 15_000)?.max, 2);
    assert.equal(pointAt(points, NOW - 20 * MIN, 15_000), null);
    assert.equal(pointAt([], NOW, 15_000), null);
  });
});

describe("time labels", () => {
  test("are round local times, no more than fit", () => {
    const from = new Date(2026, 11, 22, 18, 7).getTime();
    for (const rangeMs of [15 * MIN, HOUR, 6 * HOUR, 24 * HOUR]) {
      for (const max of [5, 8, 20]) {
        const ticks = timeTicks({ from, to: from + rangeMs }, max);
        assert.ok(
          ticks.length > 0 && ticks.length <= max + 1,
          `${ticks.length} ticks`,
        );
        const step = ticks.length > 1 ? (ticks[1] - ticks[0]) / MIN : 1;
        for (const ts of ticks) {
          const d = new Date(ts);
          assert.equal((d.getHours() * 60 + d.getMinutes()) % step, 0);
        }
      }
    }
  });
});
