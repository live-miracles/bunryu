import * as api from "../core/api.ts";
import {
  applyChartAction,
  type ChartPoint,
  chartPoints,
  chartWindow,
  LIVE_CHART_VIEW,
  shorterRange,
} from "../core/chart-view.ts";
import { createLegHistory } from "../core/leg-history.ts";
import { legHealthLabel } from "../core/relay-status.ts";
import { state } from "../core/state.ts";
import { escapeHtml, fmtMbpsValue, fmtMs, NO_VALUE } from "../core/utils.ts";
import type { LegHistorySample } from "../types.ts";
import {
  chartControlsHtml,
  chartNow,
  drawTimeChart,
  wireChartControls,
} from "./time-charts.ts";

const legHistory = createLegHistory({ fetch: api.getLegHistory });
// The range and position of the charts; live again each time the modal opens.
let chartView = LIVE_CHART_VIEW;

const LEG_COLORS = [
  "#38bdf8",
  "#a78bfa",
  "#f59e0b",
  "#34d399",
  "#fb7185",
  "#f97316",
];

// The value axis of a cumulative-counter chart. It spans what the window holds, not
// zero up: after hours of accumulated drops the next step would be a hair on a scale
// starting at zero. The span is a whole, even number so the middle label is whole too,
// and at least 2 so a flat line still has an axis.
export function chartValueRange(values: number[]): {
  min: number;
  max: number;
} {
  if (values.length === 0) return { min: 0, max: 2 };
  const min = Math.max(0, Math.floor(Math.min(...values)));
  const span = Math.max(2, 2 * Math.ceil((Math.max(...values) - min) / 2));
  return { min, max: min + span };
}

// The charts of a leg. Each leg has its own, with its own value axis: two legs with very
// different counts on one axis would flatten the quieter one.
const LEG_CHARTS: {
  id: string;
  title: string;
  value: (sample: LegHistorySample) => number | null;
}[] = [
  { id: "loss", title: "Cumulative packet loss", value: (s) => s.lossTotal },
  { id: "drop", title: "Cumulative packet drops", value: (s) => s.dropTotal },
];

const formatCount = (value: number): string => value.toLocaleString();

const LEG_HISTORY_ERROR_HTML =
  '<p class="text-sm text-error">Unable to load SRT input history. Please try again.</p>';

// Draws what has been loaded, at the current range and position.
function renderLegHistoryCharts(pipelineId: string): void {
  const wrap = document.getElementById("srt-leg-history-content");
  const controls = document.getElementById("srt-leg-history-controls");
  const legs = legHistory.legs(pipelineId);
  if (!wrap || !controls || !legs) return;

  const stamps = (index: 0 | -1): number[] =>
    legs.flatMap((leg) => leg.samples.at(index)?.ts ?? []);
  const oldestTs = legs.length > 0 ? Math.min(...stamps(0)) : null;
  const now = chartNow(Math.max(0, ...stamps(-1)));
  const shown = chartWindow(chartView, now);
  const move = (action: Parameters<typeof applyChartAction>[1]): void => {
    chartView = applyChartAction(chartView, action, now, oldestTs);
    renderLegHistoryCharts(pipelineId);
  };
  controls.innerHTML = chartControlsHtml(chartView, now, oldestTs);
  wireChartControls(controls, move);

  // A leg keeps its colour while others come and go. Only counters the relay reported in
  // this stretch get a chart.
  const shownLegs = legs
    .map((leg, index) => {
      const samples = leg.samples.filter(
        (s) => s.ts >= shown.from && s.ts <= shown.to,
      );
      return {
        ip: leg.ip,
        samples,
        color: LEG_COLORS[index % LEG_COLORS.length],
        charts: LEG_CHARTS.filter(({ value }) =>
          samples.some((s) => value(s) !== null),
        ).map((chart) => ({
          ...chart,
          canvasId: `srt-leg-${chart.id}-chart-${index}`,
        })),
      };
    })
    .filter((leg) => leg.charts.length > 0);
  if (shownLegs.length === 0) {
    wrap.innerHTML =
      '<p class="text-sm text-muted">No SRT packet loss/drop history is available for this period.</p>';
    delete wrap.dataset.charts;
    return;
  }

  // The canvases are rebuilt only when the set of charts changes (a leg appears or a
  // counter starts being reported), not on every poll.
  const charts = shownLegs
    .flatMap((leg) => leg.charts.map((c) => `${c.canvasId}:${leg.ip}`))
    .join(",");
  if (wrap.dataset.charts !== charts) {
    wrap.innerHTML = shownLegs
      .map(
        (leg) => `<div class="mb-3">
            <div class="mb-1 inline-flex items-center gap-1 text-xs font-semibold"><span class="inline-block h-2 w-2 rounded-full" style="background:${leg.color}"></span>${escapeHtml(leg.ip)}</div>
            <div class="grid grid-cols-1 gap-x-4 gap-y-2 @2xl:grid-cols-2">${leg.charts
              .map(
                (chart) =>
                  `<div><div class="text-xs text-muted mb-1">${chart.title}</div><canvas id="${chart.canvasId}" class="w-full h-24"></canvas></div>`,
              )
              .join("")}</div>
        </div>`,
      )
      .join("");
    wrap.dataset.charts = charts;
  }
  for (const { samples, color, charts: legCharts } of shownLegs)
    for (const { canvasId, value } of legCharts)
      drawTimeChart(canvasId, {
        window: shown,
        points: (columns) => chartPoints(samples, value, shown, columns),
        axis: (points: ChartPoint[]) => ({
          ...chartValueRange(points.flatMap((p) => [p.min, p.max])),
          steps: 2,
        }),
        color,
        filled: false,
        formatAxis: formatCount,
        formatValue: formatCount,
        onZoom:
          shorterRange(chartView.rangeMs) === null
            ? null
            : (ts) => move({ type: "zoom", ts }),
      });
}

async function loadLegHistory(pipelineId: string): Promise<void> {
  const outcome = await legHistory.refresh(pipelineId);
  if (outcome === "superseded") return;
  // A failed poll keeps the charts already loaded.
  if (legHistory.legs(pipelineId)) {
    renderLegHistoryCharts(pipelineId);
    return;
  }
  const content = document.getElementById("srt-leg-history-content");
  if (content) content.innerHTML = LEG_HISTORY_ERROR_HTML;
}

function renderLegHistorySection(): string {
  return `<div id="srt-leg-history-section" class="font-sans mx-auto mt-1 w-full max-w-5xl">
        <div id="srt-leg-history-controls"></div>
        <div id="srt-leg-history-content" class="@container"><p class="text-sm text-muted">Loading leg history…</p></div>
    </div>`;
}

// Hover explanations for each statistic, keyed by the row label. Shown via the
// shared `.js-tooltip` portal (see initHoverTooltips in render.ts).
const SRT_STAT_DESCRIPTIONS: Record<string, string> = {
  IP: "Remote IP address of the sender (encoder) for this bonded link.",
  Port: "Remote UDP port the sender is transmitting from.",
  Health:
    "Leg health based on its connection state and whether packets are still flowing. OK is healthy, WARN is pending or stalled, ERROR is an unknown state or heavy packet drops.",
  "Health issue":
    "The specific condition that moved this link out of OK health.",
  State: "Whether this leg is currently connected and delivering packets.",
  "Recv Packets Total":
    "Total SRT data packets received, including retransmitted copies and duplicates across bonded legs.",
  "Recv Unique Packets Total":
    "Packets received after removing duplicates across bonded legs — what is actually delivered to the stream.",
  "Recv Loss Total":
    "Packets detected as missing on the network (sequence gaps). SRT tries to recover them by retransmission, so loss does not always mean lost video.",
  "Recv Drop Total":
    "Packets that were never recovered in time and were dropped. These cause visible glitches or audio/video artefacts.",
  "Retransmit Total":
    "Packets that had to be sent again because the receiver reported them missing. High values indicate a lossy network.",
  "Sent Packets Total":
    "Total SRT data packets sent to the destination, including retransmissions.",
  "Send Loss Total":
    "Packets the destination reported as lost and requested again (NAK). Indicates loss on the path to the destination.",
  "Send Drop Total":
    "Packets dropped on the sender because they were too late to be delivered within the latency window.",
  RTT: "Round-Trip Time: how long a packet takes to travel to the peer and back. Higher RTT needs a larger latency setting to allow retransmissions.",
  Latency:
    "Negotiated SRT latency: the buffer window that lets SRT retransmit lost packets before playout. Larger is safer on bad networks but adds delay.",
  Bandwidth:
    "Estimated link capacity measured by SRT packet probing. If the stream rate approaches this, expect loss.",
  "Recv Rate": "Current incoming data rate on this link.",
  "Send Rate": "Current outgoing data rate to the destination.",
  "Belated Total":
    "Packets that arrived after their scheduled delivery time and were too late to use.",
  "Belated Avg":
    "Average lateness of belated packets. Consistently high values suggest increasing latency.",
  "Undecrypt Total":
    "Packets that could not be decrypted, typically due to a passphrase mismatch or key-rotation problem.",
  "Reorder Distance":
    "Largest observed out-of-order gap, in packets. High values point to multi-path or heavily jittered delivery.",
  "Recv Buffer":
    "Amount of media currently held in the receive buffer waiting to be played out.",
  "Send Buffer":
    "Amount of media currently queued in the send buffer awaiting delivery or acknowledgement.",
};

const ICON_INFO = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`;

// A statistic the relay did not report (null, shown as NO_VALUE) has no row; a
// reported 0 does, since "no drops" is worth seeing.
export function srtDetailRow(label: string, value: string): string {
  if (value === NO_VALUE || value === "") return "";
  const description = SRT_STAT_DESCRIPTIONS[label];
  const info = description
    ? `<span class="js-tooltip inline-flex shrink-0 opacity-50 hover:opacity-100" tabindex="0" aria-label="${escapeHtml(description)}">${ICON_INFO}<div class="js-tooltip-content hidden"><div class="max-w-xs text-xs whitespace-normal">${escapeHtml(description)}</div></div></span>`
    : "";
  return `<div class="flex items-center gap-3 py-1 border-b border-base-content/10 last:border-b-0">
        <span class="inline-flex items-center gap-1"><span class="text-muted">${label}</span>${info}</span>
        <span>${value}</span>
    </div>`;
}

// A section whose statistics were all unreported is left out with its title.
export function srtDetailSection(title: string, rowsHtml: string): string {
  if (!rowsHtml) return "";
  return `<section class="border-base-content/10 bg-base-100/50 min-w-0 rounded-lg border p-2">
        <div class="text-xs font-semibold uppercase text-muted mb-1">${escapeHtml(title)}</div>
        <div class="text-xs">${rowsHtml}</div>
    </section>`;
}

function fmtRawCount(n: number | null | undefined): string {
  return n != null ? n.toLocaleString() : NO_VALUE;
}

// Full, unabbreviated dump of every field the relay reports for a stream's
// input/output/legs — the compact stats row and bonded-legs table only
// surface a curated subset, this is the "show me everything" escape hatch.
// Split from showSrtBondingDetails so the modal's refresh button can re-pull
// the latest polled state.pipelines snapshot without reopening the dialog.
function renderSrtStatsSections(pipelineId: string): string {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  if (!pipeline) return '<p class="text-muted text-sm">No SRT relay data.</p>';

  const { input, output } = pipeline.srtBonding;

  const inputRows = (
    input.legs.length > 0
      ? [
          srtDetailRow(
            "Recv Packets Total",
            fmtRawCount(input.recvPacketsTotal),
          ),
          srtDetailRow(
            "Recv Unique Packets Total",
            fmtRawCount(input.recvUniquePacketsTotal),
          ),
          srtDetailRow("Recv Drop Total", fmtRawCount(input.recvDropTotal)),
          srtDetailRow("Latency", fmtMs(input.latencyMs)),
        ]
      : [
          srtDetailRow(
            "Recv Packets Total",
            fmtRawCount(input.recvPacketsTotal),
          ),
          srtDetailRow(
            "Recv Unique Packets Total",
            fmtRawCount(input.recvUniquePacketsTotal),
          ),
          srtDetailRow("Recv Loss Total", fmtRawCount(input.recvLossTotal)),
          srtDetailRow("Recv Drop Total", fmtRawCount(input.recvDropTotal)),
          srtDetailRow("Retransmit Total", fmtRawCount(input.retransTotal)),
          srtDetailRow("RTT", fmtMs(input.rttMs)),
          srtDetailRow("Latency", fmtMs(input.latencyMs)),
          srtDetailRow("Bandwidth", fmtMbpsValue(input.bandwidthMbps)),
          srtDetailRow("Recv Rate", fmtMbpsValue(input.recvRateMbps)),
          srtDetailRow("Belated Total", fmtRawCount(input.belatedTotal)),
          srtDetailRow("Belated Avg", fmtMs(input.belatedAvgMs)),
          srtDetailRow("Undecrypt Total", fmtRawCount(input.undecryptTotal)),
          srtDetailRow("Reorder Distance", fmtRawCount(input.reorderDistance)),
          srtDetailRow("Recv Buffer", fmtMs(input.rcvBufMs)),
        ]
  ).join("");

  const outputRows = [
    srtDetailRow("Sent Packets Total", fmtRawCount(output.sentPacketsTotal)),
    srtDetailRow("Send Loss Total", fmtRawCount(output.sendLossTotal)),
    srtDetailRow("Send Drop Total", fmtRawCount(output.sendDropTotal)),
    srtDetailRow("Retransmit Total", fmtRawCount(output.retransTotal)),
    srtDetailRow("RTT", fmtMs(output.rttMs)),
    srtDetailRow("Latency", fmtMs(output.latencyMs)),
    srtDetailRow("Bandwidth", fmtMbpsValue(output.bandwidthMbps)),
    srtDetailRow("Send Rate", fmtMbpsValue(output.sendRateMbps)),
    srtDetailRow("Undecrypt Total", fmtRawCount(output.undecryptTotal)),
    srtDetailRow("Send Buffer", fmtMs(output.sndBufMs)),
  ].join("");

  const legsHtml =
    input.legs.length === 0
      ? `<p class="text-muted text-sm">${input.bonded ? "No bonded legs." : "No active SRT connection."}</p>`
      : input.legs
          .map((leg, idx) => {
            const legRows = [
              srtDetailRow("IP", escapeHtml(leg.ip)),
              srtDetailRow("Port", String(leg.port)),
              srtDetailRow("Health", legHealthLabel(leg)),
              ...(leg.healthReason
                ? [srtDetailRow("Health issue", escapeHtml(leg.healthReason))]
                : []),
              srtDetailRow("State", escapeHtml(leg.state)),
              srtDetailRow("RTT", fmtMs(leg.rttMs)),
              srtDetailRow("Latency", fmtMs(leg.latencyMs)),
              srtDetailRow(
                "Recv Packets Total",
                fmtRawCount(leg.recvPacketsTotal),
              ),
              srtDetailRow(
                "Recv Unique Packets Total",
                fmtRawCount(leg.recvUniquePacketsTotal),
              ),
              srtDetailRow("Recv Loss Total", fmtRawCount(leg.recvLossTotal)),
              srtDetailRow("Recv Drop Total", fmtRawCount(leg.recvDropTotal)),
              srtDetailRow("Retransmit Total", fmtRawCount(leg.retransTotal)),
              srtDetailRow("Bandwidth", fmtMbpsValue(leg.bandwidthMbps)),
              srtDetailRow("Recv Rate", fmtMbpsValue(leg.recvRateMbps)),
              srtDetailRow("Belated Total", fmtRawCount(leg.belatedTotal)),
              srtDetailRow("Belated Avg", fmtMs(leg.belatedAvgMs)),
              srtDetailRow("Undecrypt Total", fmtRawCount(leg.undecryptTotal)),
              srtDetailRow(
                "Reorder Distance",
                fmtRawCount(leg.reorderDistance),
              ),
              srtDetailRow("Recv Buffer", fmtMs(leg.rcvBufMs)),
            ].join("");
            return srtDetailSection(
              `${input.bonded ? `Leg ${idx + 1}` : "Source"} — ${escapeHtml(leg.ip)}`,
              legRows,
            );
          })
          .join("");

  return `<div class="srt-stat-grid">${srtDetailSection("Input", inputRows)}${legsHtml}${srtDetailSection("Output", outputRows)}</div>`;
}

function renderSrtBondingDetailsContent(
  pipelineId: string,
  target?: HTMLElement | null,
): void {
  const titleEl = document.getElementById("logs-modal-title");
  const contentEl = target ?? document.getElementById("logs-modal-content");
  if (!contentEl) return;

  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  if (titleEl)
    titleEl.textContent = `SRT Relay Details — ${pipeline?.name ?? pipelineId}`;
  if (!pipeline) {
    contentEl.innerHTML =
      '<p class="text-muted text-sm">No SRT relay data.</p>';
    return;
  }

  contentEl.innerHTML =
    renderLegHistorySection() +
    `<div class="font-sans" data-srt-stats-body>${renderSrtStatsSections(pipelineId)}</div>`;
  chartView = LIVE_CHART_VIEW;
  renderLegHistoryCharts(pipelineId);
  void loadLegHistory(pipelineId);
}

export function showSrtBondingDetails(pipelineId: string): void {
  const modal = document.getElementById(
    "logs-modal",
  ) as HTMLDialogElement | null;
  if (!modal) return;

  modal.classList.add("srt-details-modal");
  modal.dataset.srtPipelineId = pipelineId;
  renderSrtBondingDetailsContent(pipelineId);
  fitSrtDetailsDialog(modal);
  modal.showModal();
}

export function refreshSrtBondingDetailsModal(pipelineId: string): void {
  const modal = document.getElementById(
    "logs-modal",
  ) as HTMLDialogElement | null;
  if (!modal?.open || modal.dataset.srtPipelineId !== pipelineId) return;
  const statsBody = modal.querySelector("[data-srt-stats-body]");
  if (statsBody) statsBody.innerHTML = renderSrtStatsSections(pipelineId);
  fitSrtDetailsDialog(modal);
  void loadLegHistory(pipelineId);
}

function fitSrtDetailsDialog(modal: HTMLDialogElement): void {
  const box = modal.querySelector(".modal-box") as HTMLElement | null;
  const grid = modal.querySelector(".srt-stat-grid") as HTMLElement | null;
  if (!box || !grid) return;

  const boxStyle = getComputedStyle(box);
  const horizontalPadding =
    Number.parseFloat(boxStyle.paddingLeft) +
    Number.parseFloat(boxStyle.paddingRight);
  const maxWidth = window.innerWidth * 0.96;
  const availableContentWidth = Math.max(1, maxWidth - horizontalPadding);
  const gap = Number.parseFloat(getComputedStyle(grid).columnGap) || 8;
  const rem =
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize) ||
    16;
  const maxColumnWidth = 22 * rem;
  const itemCount = Math.max(1, grid.children.length);
  const columns = Math.max(
    1,
    Math.min(
      itemCount,
      Math.floor((availableContentWidth + gap) / (maxColumnWidth + gap)),
    ),
  );
  const columnWidth = Math.min(
    maxColumnWidth,
    (availableContentWidth - gap * (columns - 1)) / columns,
  );
  const gridWidth = columnWidth * columns + gap * (columns - 1);

  box.style.width = `${gridWidth + horizontalPadding}px`;
  box.style.maxWidth = `${maxWidth}px`;
  grid.style.gridTemplateColumns = `repeat(${columns}, minmax(0, ${columnWidth}px))`;
}

if (typeof window !== "undefined") {
  window.addEventListener("resize", () => {
    const modal = document.getElementById(
      "logs-modal",
    ) as HTMLDialogElement | null;
    if (modal?.open && modal.classList.contains("srt-details-modal"))
      fitSrtDetailsDialog(modal);
  });
}
