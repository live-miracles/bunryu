// Which stretch of time a time chart shows and what it draws there: the range and position
// behind the chart controls, the samples thinned to what a pixel can show, and the time
// labels. No drawing and no clock: `features/time-charts.ts` has both.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const CHART_RANGES = [
  { ms: 15 * MINUTE_MS, label: "15 min" },
  { ms: HOUR_MS, label: "1 h" },
  { ms: 6 * HOUR_MS, label: "6 h" },
  { ms: 24 * HOUR_MS, label: "24 h" },
] as const;

export interface ChartView {
  rangeMs: number;
  // Where the shown stretch ends, or null at the live edge. Fixed, so a past stretch stays
  // where it is while new samples arrive.
  endTs: number | null;
}

export interface ChartWindow {
  from: number;
  to: number;
}

export type ChartAction =
  | { type: "older" }
  | { type: "newer" }
  | { type: "live" }
  | { type: "range"; rangeMs: number }
  // A click on the chart: the next shorter range around that time.
  | { type: "zoom"; ts: number };

export const LIVE_CHART_VIEW: ChartView = {
  rangeMs: CHART_RANGES[0].ms,
  endTs: null,
};

export function chartWindow(view: ChartView, now: number): ChartWindow {
  const to = view.endTs ?? now;
  return { from: to - view.rangeMs, to };
}

// The view ending at `endTs`, or live when that is not in the past.
function endingAt(rangeMs: number, endTs: number, now: number): ChartView {
  return { rangeMs, endTs: endTs >= now ? null : endTs };
}

// `oldestTs` is the oldest sample held, or null without one.
export function applyChartAction(
  view: ChartView,
  action: ChartAction,
  now: number,
  oldestTs: number | null,
): ChartView {
  const { from, to } = chartWindow(view, now);
  const stepMs = (view.rangeMs * 2) / 3;
  switch (action.type) {
    case "older":
      // No further than the oldest sample at the left edge.
      if (!hasOlder(view, now, oldestTs)) return view;
      return endingAt(
        view.rangeMs,
        Math.max(to - stepMs, (oldestTs ?? from) + view.rangeMs),
        now,
      );
    case "newer":
      return endingAt(view.rangeMs, to + stepMs, now);
    case "live":
      return { ...view, endTs: null };
    case "range":
      // A past stretch keeps its middle.
      return view.endTs === null
        ? { rangeMs: action.rangeMs, endTs: null }
        : endingAt(
            action.rangeMs,
            view.endTs - view.rangeMs / 2 + action.rangeMs / 2,
            now,
          );
    case "zoom": {
      const rangeMs = shorterRange(view.rangeMs);
      return rangeMs === null
        ? view
        : endingAt(rangeMs, action.ts + rangeMs / 2, now);
    }
  }
}

export function hasOlder(
  view: ChartView,
  now: number,
  oldestTs: number | null,
): boolean {
  return oldestTs !== null && oldestTs < chartWindow(view, now).from;
}

export function shorterRange(rangeMs: number): number | null {
  return CHART_RANGES.filter((range) => range.ms < rangeMs).at(-1)?.ms ?? null;
}

// What one pixel column shows: the lowest and highest value of the samples in it.
export interface ChartPoint {
  firstTs: number;
  lastTs: number;
  min: number;
  max: number;
}

// The samples of the window, at most one point per column, so a five-second spike still
// shows on a day. Columns are counted from the epoch, not from the window's start: at the
// live edge a sample would otherwise change column, and the line shimmer, on every poll.
export function chartPoints<T extends { ts: number }>(
  samples: readonly T[],
  value: (sample: T) => number | null,
  { from, to }: ChartWindow,
  columns: number,
): ChartPoint[] {
  const columnMs = (to - from) / Math.max(1, columns);
  const points: ChartPoint[] = [];
  let column = Number.NaN;
  for (const sample of samples) {
    if (sample.ts < from || sample.ts > to) continue;
    const v = value(sample);
    if (v === null) continue;
    const sampleColumn = Math.floor(sample.ts / columnMs);
    const point = points.at(-1);
    if (point && sampleColumn === column) {
      point.lastTs = sample.ts;
      point.min = Math.min(point.min, v);
      point.max = Math.max(point.max, v);
    } else {
      points.push({ firstTs: sample.ts, lastTs: sample.ts, min: v, max: v });
      column = sampleColumn;
    }
  }
  return points;
}

// Samples come every 5 s; without one for this long there is a hole in the line.
const GAP_MS = 30 * 1000;

// The points in runs without a hole: each run is one line.
export function chartRuns(points: readonly ChartPoint[]): ChartPoint[][] {
  const runs: ChartPoint[][] = [];
  for (const point of points) {
    const run = runs.at(-1);
    const previous = run?.at(-1);
    if (run && previous && point.firstTs - previous.lastTs <= GAP_MS)
      run.push(point);
    else runs.push([point]);
  }
  return runs;
}

// The point nearest to `ts`, or null when none is within `withinMs`.
export function pointAt(
  points: readonly ChartPoint[],
  ts: number,
  withinMs: number,
): ChartPoint | null {
  const distance = (p: ChartPoint): number =>
    Math.max(p.firstTs - ts, ts - p.lastTs, 0);
  let nearest: ChartPoint | null = null;
  for (const point of points)
    if (!nearest || distance(point) < distance(nearest)) nearest = point;
  return nearest && distance(nearest) <= withinMs ? nearest : null;
}

const TICK_STEPS_MIN = [1, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720];

// Round local times to label, no more than `maxTicks` of them. Counted from local midnight:
// in a zone such as India's, whole hours are not whole hours since the epoch.
export function timeTicks(
  { from, to }: ChartWindow,
  maxTicks: number,
): number[] {
  const spanMin = (to - from) / MINUTE_MS;
  const stepMs =
    (TICK_STEPS_MIN.find((step) => spanMin / step <= maxTicks) ??
      TICK_STEPS_MIN[TICK_STEPS_MIN.length - 1]) * MINUTE_MS;
  const midnight = new Date(from).setHours(0, 0, 0, 0);
  const ticks: number[] = [];
  let ts = midnight + Math.ceil((from - midnight) / stepMs) * stepMs;
  for (; ts <= to; ts += stepMs) ticks.push(ts);
  return ticks;
}
