import {
  CHART_RANGES,
  type ChartAction,
  type ChartPoint,
  type ChartView,
  type ChartWindow,
  chartPoints,
  chartRuns,
  chartWindow,
  hasOlder,
  pointAt,
  timeTicks,
} from "../core/chart-view.ts";
import { healthNowMs } from "../core/state.ts";
import {
  formatBitrate,
  formatBitrateAxis,
  formatClockTime,
} from "../core/utils.ts";
import type { MetricSample } from "../types.ts";

// The time charts of the Overview, the Status view and the SRT details modal, and the
// controls that move them. `core/chart-view.ts` decides what is shown.

// "Now" for the live edge, on the server's clock like the samples. A sample can be a little
// newer than the last health snapshot.
export function chartNow(newestTs: number | undefined): number {
  return Math.max(healthNowMs(), newestTs ?? 0);
}

function roundUpNice(v: number): number {
  if (v <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
}

// Canvas drawing cannot take var() or light-dark(), so a CSS colour is resolved by
// letting the browser compute it on a throwaway element (an `rgb()` or `rgba()` string).
function resolveColor(value: string): string {
  const probe = document.createElement("span");
  probe.style.color = value;
  document.body.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  return resolved;
}

function withAlpha(rgb: string, alpha: number): string {
  return rgb.startsWith("rgb(")
    ? rgb.replace("rgb(", "rgba(").replace(")", `, ${alpha})`)
    : rgb.replace(/[\d.]+\)$/, `${alpha})`);
}

export interface ValueAxis {
  min: number;
  max: number;
  // The number of equal steps between the labels.
  steps: number;
}

export interface TimeChart {
  window: ChartWindow;
  // The samples as points, given the number of pixel columns there are.
  points: (columns: number) => ChartPoint[];
  axis: (points: ChartPoint[]) => ValueAxis;
  // A CSS colour.
  color: string;
  filled: boolean;
  formatAxis: (value: number, max: number) => string;
  formatValue: (value: number) => string;
  // Makes a click on the chart zoom in there; null when it does nothing.
  onZoom: ((ts: number) => void) | null;
}

interface PaintedChart {
  chart: TimeChart;
  points: ChartPoint[];
  // The plot's left edge and width, in CSS pixels.
  left: number;
  plotW: number;
}

const MARGIN = { right: 8, top: 6, bottom: 22 };
const MIN_LEFT = 42;
// Room for one "14:05" label.
const TICK_LABEL_W = 48;
// How far from a sample, at least, the pointer still shows it.
const HOVER_REACH_MS = 15_000;

// The charts on screen by canvas id, and the one the pointer is on. A redraw (every poll, and
// the Overview replaces its canvases) brings the pointer's value back from here.
const painted = new Map<string, PaintedChart>();
let hover: { id: string; x: number } | null = null;

function tsAt({ chart, left, plotW }: PaintedChart, x: number): number {
  const { from, to } = chart.window;
  const share = Math.min(1, Math.max(0, (x - left) / plotW));
  return from + share * (to - from);
}

function hoverLabel(
  { chart }: PaintedChart,
  ts: number,
  point: ChartPoint | null,
): string {
  if (!point) return `${formatClockTime(ts)}  no data`;
  const { firstTs, lastTs, min, max } = point;
  const low = chart.formatValue(min);
  const high = chart.formatValue(max);
  const time =
    firstTs === lastTs
      ? `${formatClockTime(firstTs)}:${new Date(firstTs).getSeconds().toString().padStart(2, "0")}`
      : formatClockTime(firstTs);
  return `${time}  ${low === high ? low : `${low} – ${high}`}`;
}

export function drawTimeChart(id: string, chart: TimeChart): void {
  const canvas = document.getElementById(id);
  if (!(canvas instanceof HTMLCanvasElement)) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 500;
  const H = canvas.clientHeight || 160;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  ctx.scale(dpr, dpr);
  canvas.dataset.timeChart = "";
  canvas.style.cursor = chart.onZoom ? "zoom-in" : "";

  const gridColor = resolveColor("var(--chart-grid)");
  const labelColor = resolveColor("var(--muted)");
  const lineColor = resolveColor(chart.color);
  ctx.font = `10px ${getComputedStyle(canvas).fontFamily}`;

  const points = chart.points(Math.max(1, Math.round(W - MIN_LEFT)));
  const axis = chart.axis(points);
  const axisLabels = Array.from({ length: axis.steps + 1 }, (_, i) =>
    chart.formatAxis(
      axis.min + ((axis.max - axis.min) * i) / axis.steps,
      axis.max,
    ),
  );
  const left = Math.max(
    MIN_LEFT,
    ...axisLabels.map((label) => ctx.measureText(label).width + 8),
  );
  const plotW = Math.max(1, W - left - MARGIN.right);
  const plotH = Math.max(1, H - MARGIN.top - MARGIN.bottom);
  const bottom = MARGIN.top + plotH;
  const { from, to } = chart.window;
  const xOf = (ts: number): number =>
    left + ((ts - from) / (to - from)) * plotW;
  const yOf = (value: number): number =>
    bottom - ((value - axis.min) / (axis.max - axis.min)) * plotH;

  const gridLine = (x1: number, y1: number, x2: number, y2: number): void => {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };
  ctx.strokeStyle = gridColor;
  ctx.fillStyle = labelColor;
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 4]);
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  axisLabels.forEach((label, i) => {
    const y = bottom - (plotH * i) / axis.steps;
    gridLine(left, y, W - MARGIN.right, y);
    ctx.fillText(label, left - 5, y);
  });
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const ts of timeTicks(chart.window, plotW / TICK_LABEL_W)) {
    const x = xOf(ts);
    gridLine(x, MARGIN.top, x, bottom);
    ctx.fillText(formatClockTime(ts), Math.min(x, W - 15), bottom + 5);
  }
  ctx.setLineDash([]);

  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = "round";
  for (const run of chartRuns(points)) {
    const first = run[0];
    const last = run[run.length - 1];
    if (run.length === 1) {
      ctx.fillStyle = lineColor;
      ctx.beginPath();
      ctx.arc(xOf(first.firstTs), yOf(first.max), 1.5, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    if (chart.filled) {
      ctx.beginPath();
      ctx.moveTo(xOf(first.firstTs), bottom);
      for (const p of run) ctx.lineTo(xOf(p.firstTs), yOf(p.max));
      ctx.lineTo(xOf(last.firstTs), bottom);
      ctx.closePath();
      ctx.fillStyle = withAlpha(lineColor, 0.14);
      ctx.fill();
    }
    ctx.beginPath();
    for (const p of run) {
      const x = xOf(p.firstTs);
      ctx.lineTo(x, yOf(p.min));
      if (p.max !== p.min) ctx.lineTo(x, yOf(p.max));
    }
    ctx.stroke();
  }

  const current: PaintedChart = { chart, points, left, plotW };
  painted.set(id, current);
  if (hover?.id !== id) return;
  const pointerTs = tsAt(current, hover.x);
  const point = pointAt(
    points,
    pointerTs,
    Math.max(HOVER_REACH_MS, (2 * (to - from)) / plotW),
  );
  const x = xOf(point ? point.firstTs : pointerTs);
  ctx.strokeStyle = labelColor;
  ctx.lineWidth = 1;
  gridLine(x, MARGIN.top, x, bottom);
  const label = hoverLabel(current, pointerTs, point);
  const labelW = ctx.measureText(label).width + 10;
  const labelX = Math.min(Math.max(left, x - labelW / 2), W - labelW);
  ctx.fillStyle = resolveColor("var(--color-base-100)");
  ctx.fillRect(labelX, MARGIN.top, labelW, 16);
  ctx.strokeRect(labelX, MARGIN.top, labelW, 16);
  ctx.fillStyle = resolveColor("var(--color-base-content)");
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(label, labelX + 5, MARGIN.top + 8.5);
}

function setHover(next: typeof hover): void {
  const ids = new Set([hover?.id, next?.id]);
  hover = next;
  for (const id of ids) {
    const entry = id === undefined ? undefined : painted.get(id);
    if (id !== undefined && entry) drawTimeChart(id, entry.chart);
  }
}

const chartUnder = (target: EventTarget | null): HTMLCanvasElement | null =>
  target instanceof HTMLCanvasElement && "timeChart" in target.dataset
    ? target
    : null;

// One set of listeners for every chart, on the page: the canvases come and go with the
// renders. (There is no document in the unit tests that import a module using this one.)
if (typeof document !== "undefined") {
  document.addEventListener("pointermove", (e) => {
    const canvas = chartUnder(e.target);
    if (canvas) setHover({ id: canvas.id, x: e.offsetX });
    else if (hover) setHover(null);
  });
  // Without a related target the pointer has left the page.
  document.addEventListener("pointerout", (e) => {
    if (hover && !e.relatedTarget) setHover(null);
  });
  document.addEventListener("click", (e) => {
    const entry = painted.get(chartUnder(e.target)?.id ?? "");
    entry?.chart.onZoom?.(tsAt(entry, e.offsetX));
  });
}

const formatPercent = (v: number): string => `${Math.round(v)}%`;

const HOST_CHARTS: {
  id: string;
  value: (sample: MetricSample) => number;
  // The scale never ends below this.
  minPeak: number;
  formatAxis: (value: number, max: number) => string;
  formatValue: (value: number) => string;
}[] = [
  {
    id: "cpu",
    value: (s) => s.cpu,
    minPeak: 100,
    formatAxis: formatPercent,
    formatValue: formatPercent,
  },
  {
    id: "ram",
    value: (s) => (s.ramUsed / s.ramTotal) * 100,
    minPeak: 100,
    formatAxis: formatPercent,
    formatValue: formatPercent,
  },
  // kbps with a 10 kbps floor, so an idle host still gets distinct tick labels.
  {
    id: "rx",
    value: (s) => (s.rxBps * 8) / 1000,
    minPeak: 10,
    formatAxis: formatBitrateAxis,
    formatValue: formatBitrate,
  },
  {
    id: "tx",
    value: (s) => (s.txBps * 8) / 1000,
    minPeak: 10,
    formatAxis: formatBitrateAxis,
    formatValue: formatBitrate,
  },
];

// The host's four charts, on the canvases `<idPrefix>-cpu`, `-ram`, `-rx` and `-tx`.
export function drawHostCharts(
  idPrefix: string,
  samples: MetricSample[],
  shown: ChartWindow,
  onZoom: TimeChart["onZoom"],
): void {
  for (const { id, value, minPeak, formatAxis, formatValue } of HOST_CHARTS)
    drawTimeChart(`${idPrefix}-${id}`, {
      window: shown,
      points: (columns) => chartPoints(samples, value, shown, columns),
      axis: (points) => ({
        min: 0,
        max: roundUpNice(Math.max(minPeak, ...points.map((p) => p.max))),
        steps: 4,
      }),
      color: `var(--chart-${id})`,
      filled: true,
      formatAxis,
      formatValue,
      onZoom,
    });
}

// "14:05", with the day in front when it is not today.
function formatDayTime(ts: number, now: number): string {
  const date = new Date(ts);
  return date.toDateString() === new Date(now).toDateString()
    ? formatClockTime(ts)
    : `${date.toLocaleDateString([], { weekday: "short" })} ${formatClockTime(ts)}`;
}

// The controls above a set of charts, at its two edges: the ranges, and the shown stretch
// between its arrows with Live. A phone gives each group a full row.
export function chartControlsHtml(
  view: ChartView,
  now: number,
  oldestTs: number | null,
): string {
  const { from, to } = chartWindow(view, now);
  const live = view.endTs === null;
  const ranges = CHART_RANGES.map(
    ({ ms, label }) =>
      `<button type="button" class="btn btn-xs join-item max-sm:flex-1 ${ms === view.rangeMs ? "btn-accent btn-soft" : ""}" data-chart-range="${ms}" aria-pressed="${ms === view.rangeMs}">${label}</button>`,
  ).join("");
  const arrow = (nav: "older" | "newer", disabled: boolean): string =>
    `<button type="button" class="btn btn-xs join-item text-base" data-chart-nav="${nav}" title="${nav === "older" ? "Earlier" : "Later"}" aria-label="${nav === "older" ? "Earlier" : "Later"}" ${disabled ? "disabled" : ""}>${nav === "older" ? "&#8249;" : "&#8250;"}</button>`;
  // The time's width fits two days' names, so the left arrow stays under the pointer.
  return `<div class="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div class="join max-sm:w-full">${ranges}</div>
        <div class="join items-center max-sm:w-full">
            ${arrow("older", !hasOlder(view, now, oldestTs))}
            <span class="tabular-nums text-xs inline-flex w-36 justify-center whitespace-nowrap max-sm:flex-1">${formatDayTime(from, now)} – ${formatDayTime(to, now)}</span>
            ${arrow("newer", live)}
            <span class="bg-base-content/10 mx-0.5 h-3.5 w-px"></span>
            <button type="button" class="btn btn-xs join-item ${live ? "btn-accent btn-soft" : "text-muted"}" data-chart-nav="live" aria-pressed="${live}" title="${live ? "Showing the latest samples" : "Back to the latest samples"}"><span class="size-1.5 rounded-full border border-current ${live ? "bg-current" : ""}"></span>Live</button>
        </div>
    </div>`;
}

export function wireChartControls(
  root: HTMLElement,
  apply: (action: ChartAction) => void,
): void {
  for (const button of root.querySelectorAll<HTMLButtonElement>(
    "[data-chart-range]",
  ))
    button.addEventListener("click", () =>
      apply({ type: "range", rangeMs: Number(button.dataset.chartRange) }),
    );
  for (const type of ["older", "newer", "live"] as const)
    root
      .querySelector(`[data-chart-nav="${type}"]`)
      ?.addEventListener("click", () => apply({ type }));
}

export function chartCard(
  id: string,
  label: string,
  currentVal: string,
): string {
  return `<div class="border-base-content/10 bg-base-100/50 rounded-lg border p-2.5">
        <div class="mb-2 flex items-center justify-between">
            <span class="text-xs font-semibold text-muted">${label}</span>
            <span class="text-xs font-semibold tabular-nums">${currentVal}</span>
        </div>
        <canvas id="${id}" style="width:100%;height:160px;display:block"></canvas>
    </div>`;
}
