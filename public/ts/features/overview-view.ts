import { onAirBadge } from "../core/backup-input.ts";
import {
  applyChartAction,
  type ChartAction,
  chartWindow,
  shorterRange,
} from "../core/chart-view.ts";
import { audioSpecLines, videoSpec } from "../core/media-spec.ts";
import { deriveOutputMedia } from "../core/output-media.ts";
import { countLabel, searchBoxHtml } from "../core/overview-filter.ts";
import {
  affectedOutputsIssue,
  attentionItems,
  buildOverviewModel,
  type OverviewTable,
  type ProcessRow,
  type UsageRow,
} from "../core/overview-model.ts";
import { legHealthColor, legHealthLabel } from "../core/relay-status.ts";
import { healthNowMs, state } from "../core/state.ts";
import {
  displayInputBitrateKbps,
  errorTone,
  type InputStatus,
  type OutStatus,
  type StatusIssue,
} from "../core/status.ts";
import {
  escapeHtml,
  fmtMbpsValue,
  fmtMs,
  formatBitrate,
  formatBytes,
  formatCpuPercent,
  formatUptime,
  setHtmlKeepScroll,
} from "../core/utils.ts";
import type { AudioTrackInfo, OutputView, SrtBondingLeg } from "../types.ts";
import { onAirBadgeHtml } from "./backup-tabs.ts";
import {
  formatOutputMemory,
  ICON_HISTORY,
  outputMemoryLevel,
} from "./output-badges.ts";
import { formatOutputName } from "./output-card.ts";
import {
  inputAggregateStatsAreDropOnly,
  recentFigure,
} from "./srt-bonding-view.ts";
import { statusMarkHtml } from "./status-mark.ts";
import { issueLinesHtml } from "./status-tooltip.ts";
import {
  chartCard,
  chartControlsHtml,
  chartNow,
  drawHostCharts,
  wireChartControls,
} from "./time-charts.ts";

type OverviewIssue = StatusIssue;

function memorySeverityClass(
  o: Parameters<typeof outputMemoryLevel>[0],
): string {
  const level = outputMemoryLevel(o);
  return level ? `text-${level} font-semibold` : "";
}

// An output with advice (see core/output-advice.ts) gets a yellow outline, as its dot does on
// the Status view; a stopped one is a grey circle with the outline instead of the dash.
const NOTICE_OUTLINE = "outline:2px solid var(--dot-warn);outline-offset:1px";

function overviewStatusBadge(
  st: InputStatus | OutStatus,
  notices: string[] = [],
): string {
  const outline = notices.length > 0 ? ` style="${NOTICE_OUTLINE}"` : "";
  if (st === "error")
    return `<span class="badge badge-sm badge-error"${outline}>ERROR</span>`;
  if (st === "warn")
    return `<span class="badge badge-sm badge-warning"${outline}>WARNING</span>`;
  if (st === "off") {
    return notices.length > 0
      ? `<span title="Stopped">${statusMarkHtml("off", { notice: true })}</span>`
      : '<span class="tabular-nums text-xs text-muted">—</span>';
  }
  return `<span class="badge badge-sm badge-success"${outline}>OK</span>`;
}

// The issues, then the advice (yellow lines that are not issues: they do not count). Empty
// when there are none.
function renderOverviewIssues(
  issues: OverviewIssue[],
  notices: string[] = [],
): string {
  const advice = notices
    .map(
      (n) =>
        `<div class="text-warning text-xs leading-snug">${escapeHtml(n)}</div>`,
    )
    .join("");
  return issueLinesHtml(issues, true) + advice;
}

// What a table row needs for the full-width line under it: its issues, and the stream
// specification where the panel is too narrow for its column (`.wide-table` in input.css).
function detailRow(
  colspan: number,
  tint: string,
  issuesHtml: string,
  spec = "",
): { rowClass: string; html: string } {
  if (!issuesHtml && !spec) return { rowClass: "", html: "" };
  const specHtml = spec
    ? `<div class="detail-spec text-muted text-xs tabular-nums">${spec.replaceAll("<br>", " · ")}</div>`
    : "";
  return {
    rowClass: issuesHtml ? "has-detail has-issues" : "has-detail",
    html: `<tr class="detail-row ${issuesHtml ? "" : "spec-only"}" ${tint}><td colspan="${colspan}">${specHtml}${issuesHtml}</td></tr>`,
  };
}

// The most lines "Needs attention" lists before it points to the Issues filter.
const ATTENTION_SHOWN = 6;

// The History button after a name on the Overview, only on a row with something wrong: every
// started output has some History, so one on each row would say nothing.
function overviewHistoryBtn(
  o: Pick<OutputView, "id" | "desiredState" | "lastError" | "failures">,
  kind: "output" | ProcessRow["kind"],
  pipelineId: string,
): string {
  if (o.lastError === null && o.failures === 0) return "";
  const title =
    o.failures > 0
      ? `History: ${o.failures} error${o.failures === 1 ? "" : "s"} since last started`
      : "History";
  return `<button class="btn btn-xs btn-square btn-ghost -my-1 align-middle text-${errorTone(o)}" data-history-kind="${kind}" data-pipeline-id="${pipelineId}" data-process-id="${escapeHtml(o.id)}" title="${title}" aria-label="History">${ICON_HISTORY}</button>`;
}

export function renderOverview(): void {
  const overviewEl = document.getElementById("overview-col");
  if (!overviewEl) return;

  const td = (val: string | number | null | undefined): string =>
    `<td class="tabular-nums text-xs">${val ?? "—"}</td>`;

  // One "Stream specification" cell replaces the separate V.Codec/Resolution/FPS/Scan/
  // A.Codec/Ch/Sample Rate columns (protocol has its own Type column). Multiple audio
  // tracks stack as extra lines within the same cell instead of extra table rows.
  const streamSpec = (
    video: Parameters<typeof videoSpec>[0],
    audioTracks: AudioTrackInfo[] | null,
    fallbackAudio: Parameters<typeof audioSpecLines>[1],
  ): string => {
    const vSpec = videoSpec(video);
    const audioLines = audioSpecLines(audioTracks, fallbackAudio);
    return [vSpec, ...audioLines].filter(Boolean).join("<br>");
  };

  const typeBadge = (protocol: string | null): string =>
    protocol
      ? `<span class="badge badge-sm badge-outline">${protocol}</span>`
      : "—";

  const statusBg = (error: boolean, warn: boolean): string =>
    error
      ? 'style="background:color-mix(in oklab, var(--dot-bad) 12%, transparent)"'
      : warn
        ? 'style="background:color-mix(in oklab, var(--dot-warn) 12%, transparent)"'
        : "";

  const model = buildOverviewModel({
    pipelines: state.pipelines,
    metrics: state.metrics,
    relayProcessRunning: state.health.srtRelay?.status === "running",
    nowMs: healthNowMs(),
    filter: state.overviewFilter,
    inputSearch: state.inputSearch,
    outputSearch: state.outputSearch,
  });
  const activeOnly = state.overviewFilter === "active";
  const issuesOnly = state.overviewFilter === "issues";

  // A table with no row to draw shows the sentence its model gives instead.
  const emptyRow = (colspan: number, message: string): string =>
    `<tr><td colspan="${colspan}" class="py-4 text-center text-muted">${escapeHtml(message)}</td></tr>`;
  const tableRows = <Row>(
    table: OverviewTable<Row>,
    colspan: number,
    draw: (row: Row) => string,
    separator = "",
  ): string =>
    table.rows.length > 0
      ? table.rows.map(draw).join(separator)
      : table.empty
        ? emptyRow(colspan, table.empty)
        : "";

  const legCells = (leg: SrtBondingLeg | null): string => {
    if (!leg)
      return `${td(null)}${td(null)}${td(null)}${td(null)}${td(null)}${td(null)}${td(null)}`;
    const color = legHealthColor(leg);
    const health = legHealthLabel(leg);
    const title = leg.healthReason ?? `Transport state: ${leg.state}`;
    const legFigure = recentFigure(leg.recent, false);
    return `
            <td title="${escapeHtml(title)}"><span class="inline-flex items-center gap-1"><span class="inline-block h-1.5 w-1.5 shrink-0 rounded-full" style="background:${color}"></span>${health}<span class="text-muted">(${escapeHtml(leg.state)})</span></span></td>
            <td class="tabular-nums text-xs">${escapeHtml(leg.ip)}</td>
            <td class="tabular-nums whitespace-nowrap text-xs${legFigure.quiet ? " opacity-50" : ""}" title="${escapeHtml(legFigure.title)}">${legFigure.text}</td>
            <td class="tabular-nums text-xs">${fmtMs(leg.rttMs)}</td>
            <td class="tabular-nums text-xs">${fmtMbpsValue(leg.recvRateMbps)}</td>
            <td class="tabular-nums text-xs">${fmtMs(leg.rcvBufMs)}</td>
            <td class="tabular-nums text-xs">${fmtMs(leg.latencyMs)}</td>`;
  };

  // ── Goryu ───────────────────────────────
  const relayRows = tableRows(model.relay, 11, ({ pipeline: p, relay }) => {
    const legs = p.srtBonding.input.legs;
    const rowspan = legs.length > 1 ? ` rowspan="${legs.length}"` : "";
    const tint = statusBg(relay.status === "error", relay.status === "warn");
    const detail = detailRow(11, tint, renderOverviewIssues(relay.issues));
    const rowAttr = `class="${detail.rowClass}" ${tint}`;
    const aggregateStatsAreDropOnly = inputAggregateStatsAreDropOnly(
      p.srtBonding.input,
    );
    const sharedCells = `
            <td class="font-semibold cursor-pointer hover:underline js-select-pipeline" data-id="${p.id}"${rowspan}>${escapeHtml(p.name)}</td>
            <td${rowspan}>${overviewStatusBadge(relay.status)}</td>
            <td class="tabular-nums text-xs"${rowspan}>${p.input.connected ? formatUptime(p.input.uptimeMs) : "—"}</td>`;
    const inputFigure = recentFigure(
      p.srtBonding.input.recent,
      aggregateStatsAreDropOnly,
    );
    const inputFigureClass = inputFigure.dropped
      ? " text-warning font-semibold"
      : inputFigure.quiet
        ? " opacity-50"
        : "";
    const totalsCells = `
            <td class="tabular-nums whitespace-nowrap text-xs${inputFigureClass}" title="${escapeHtml(inputFigure.title)}"${rowspan}>${inputFigure.text}</td>`;

    if (legs.length > 1) {
      return (
        legs
          .map(
            (leg, i) =>
              `<tr ${rowAttr}>${i === 0 ? sharedCells : ""}${i === 0 ? totalsCells : ""}${legCells(leg)}</tr>`,
          )
          .join("") + detail.html
      );
    }
    return `<tr ${rowAttr}>${sharedCells}${totalsCells}${legCells(legs[0] ?? null)}</tr>${detail.html}`;
  });

  // ── Inputs ────────────────────────────────────────────
  const inputRows = tableRows(
    model.inputs,
    7,
    ({ pipeline: p, affectedOutputs: affected, lines }) => {
      // One row per input; the name cell spans them. Each row shows its own input's data, and
      // the outputs' trouble and the pipeline's advice belong to the on-air row.
      // It also spans their detail lines, of which some are hidden: each pipeline is a <tbody>
      // of its own, which is where a span ends.
      const spanned = lines.length > 1;
      const rowspan = spanned ? ` rowspan="${lines.length * 2}"` : "";
      return lines
        .map((line, i) => {
          const inp = line.view.input;
          const affectedHere = line.onAir ? affected : 0;
          const { status } = inp.verdict;
          const isWarn = status === "warn" || affectedHere > 0;
          const isError = status === "error";
          const audioTracks =
            inp.audioTracks.length > 0 ? inp.audioTracks : null;
          const spec = streamSpec(inp.video, audioTracks, inp.audio);
          const label = line.label
            ? `${escapeHtml(line.label)}${line.onAir ? ' <span class="badge badge-xs badge-info align-middle" title="The pipeline\'s outputs read this input, whether or not it is publishing">On air</span>' : ""}`
            : '<span class="text-muted">—</span>';
          const nameCell =
            i === 0
              ? `<td class="overview-name-col font-semibold cursor-pointer hover:underline js-select-pipeline" data-id="${p.id}"${rowspan}>${escapeHtml(p.name)}${onAirBadge(p) ? ` ${onAirBadgeHtml(p, "badge-xs align-middle")}` : ""}</td>`
              : "";
          const tint = statusBg(isError, isWarn);
          const detail = detailRow(
            spanned ? 6 : 7,
            tint,
            renderOverviewIssues(
              affectedHere > 0
                ? [affectedOutputsIssue(affectedHere)]
                : inp.verdict.issues,
              line.notices,
            ),
            spec,
          );
          return `<tr class="${detail.rowClass}" ${tint}>
                ${nameCell}
                <td class="text-xs">${label}</td>
                <td>${overviewStatusBadge(status)}</td>
                <td class="tabular-nums text-xs">${inp.connected ? formatUptime(inp.uptimeMs) : "—"}</td>
                <td class="tabular-nums text-xs">${inp.connected ? formatBitrate(displayInputBitrateKbps(inp)) : "—"}</td>
                <td>${typeBadge(line.type)}</td>
                <td class="spec-col text-xs tabular-nums">${spec || "—"}</td>
            </tr>${detail.html}`;
        })
        .join("");
    },
    "</tbody><tbody>",
  );

  // ── Outputs ───────────────────────────────────────────
  const outputRows = tableRows(
    model.outputs,
    8,
    ({ pipeline: p, output: o, status: st, notices }) => {
      const isOn = o.status === "running";
      const media = isOn ? deriveOutputMedia(p.input, o) : null;
      const outUptimeMs =
        o.startedAtMs !== null ? healthNowMs() - o.startedAtMs : null;
      const protocolLabel = o.url
        ? o.url.startsWith("srt://")
          ? "SRT"
          : "RTMP"
        : null;
      const spec = streamSpec(media?.video ?? null, null, media?.audio ?? null);
      const tint = statusBg(st === "error", st === "warn");
      const detail = detailRow(
        8,
        tint,
        renderOverviewIssues(o.verdict.issues, notices),
        spec,
      );
      return `<tr class="${detail.rowClass}" ${tint}>
            <td class="overview-name-col cursor-pointer hover:underline js-select-pipeline" data-id="${p.id}" title="${escapeHtml(o.name)}"><span class="text-muted text-xs">${escapeHtml(p.name)} ·</span> ${escapeHtml(formatOutputName(o.name))} ${overviewHistoryBtn(o, "output", p.id)}</td>
            <td>${overviewStatusBadge(st, notices)}</td>
            <td class="tabular-nums text-xs">${outUptimeMs !== null ? formatUptime(outUptimeMs) : "—"}</td>
            ${td(formatBitrate(o.bitrateKbps))}
            <td class="tabular-nums text-xs">${o.cpuPercent != null ? formatCpuPercent(o.cpuPercent) : "—"}</td>
            <td class="tabular-nums text-xs ${memorySeverityClass(o)}">${formatOutputMemory(o) ?? "—"}</td>
            <td>${typeBadge(protocolLabel)}</td>
            <td class="spec-col text-xs tabular-nums">${spec || "—"}</td>
        </tr>${detail.html}`;
    },
  );

  // ── Pipeline processes ────────────────────────────────
  // The output row's shape. The Overview changes nothing: a process is restarted from its card
  // on the pipeline page.
  const processRows = tableRows(model.processes, 6, (row) => {
    const { pipeline: p, status: st, figures: r } = row;
    const uptimeMs =
      r.startedAtMs !== null ? healthNowMs() - r.startedAtMs : null;
    const tint = statusBg(st === "error", st === "warn");
    const detail = detailRow(6, tint, renderOverviewIssues(row.issues));
    return `<tr class="${detail.rowClass}" ${tint}>
            <td class="overview-name-col cursor-pointer hover:underline js-select-pipeline" data-id="${p.id}"><span class="text-muted text-xs">${escapeHtml(p.name)} ·</span> ${escapeHtml(row.label)} ${overviewHistoryBtn({ ...r, id: row.id, desiredState: row.desiredState }, row.kind, p.id)}</td>
            <td>${overviewStatusBadge(st)}</td>
            <td class="tabular-nums text-xs">${uptimeMs !== null ? formatUptime(uptimeMs) : "—"}</td>
            ${td(formatBitrate(r.bitrateKbps))}
            <td class="tabular-nums text-xs">${r.cpuPercent != null ? formatCpuPercent(r.cpuPercent) : "—"}</td>
            <td class="tabular-nums text-xs ${memorySeverityClass(r)}">${formatOutputMemory(r) ?? "—"}</td>
        </tr>${detail.html}`;
  });

  const thead = (cols: string[]) =>
    `<thead><tr>${cols.map((c) => (c.startsWith("<th") ? c : `<th>${c}</th>`)).join("")}</tr></thead>`;
  const SPEC_HEAD = '<th class="spec-col">Stream specification</th>';

  const oldestTs = state.metricsHistory[0]?.ts ?? null;
  const now = chartNow(state.metricsHistory.at(-1)?.ts);
  const shown = chartWindow(state.chartView, now);
  const last = state.metricsHistory
    .filter((s) => s.ts >= shown.from && s.ts <= shown.to)
    .at(-1);
  const fmtBps = (bps: number) => formatBitrate((bps * 8) / 1000);

  const chartsHtml = `
    <div id="chart-controls">${chartControlsHtml(state.chartView, now, oldestTs)}</div>
    <div class="host-charts mb-6">
        ${chartCard("chart-cpu", "CPU", last ? `${last.cpu}%` : "—")}
        ${chartCard("chart-ram", "RAM", last ? `${Math.round((last.ramUsed / last.ramTotal) * 100)}%` : "—")}
        ${chartCard("chart-rx", "Downlink", last ? fmtBps(last.rxBps) : "—")}
        ${chartCard("chart-tx", "Uplink", last ? fmtBps(last.txBps) : "—")}
    </div>`;

  const usage = model.usage;
  const fmtProcCpu = (percent: number | null): string =>
    percent == null ? "—" : formatCpuPercent(percent);
  const fmtProcRam = (bytes: number | null): string =>
    bytes != null ? formatBytes(bytes) : "—";
  const appColTitle =
    "App = node + SRS + Goryu + every running ffmpeg output and shared encode (downlink: RTMP inputs + SRT links; uplink: every running ffmpeg output).";
  const systemColTitle =
    "System = whole-machine usage, including processes outside Bunryu.";
  const cpuRowTitle =
    "CPU is relative to one core: 100% = one full core, so it can exceed 100%.";
  const downlinkRowTitle =
    "Per process: SRS = RTMP publishers; Goryu = SRT links.";
  const uplinkRowTitle =
    "Per process: Outs = every running ffmpeg output pushing to a destination (CPU and RAM also count shared encodes).";
  const cell = (value: string, title = ""): string =>
    `<td class="tabular-nums text-xs"${title ? ` title="${title}"` : ""}>${value}</td>`;
  const usageCells = (
    row: UsageRow,
    fmt: (value: number | null) => string,
  ): string =>
    cell(fmt(row.node)) +
    cell(fmt(row.srs)) +
    cell(fmt(row.relay)) +
    cell(fmt(row.outs)) +
    cell(fmt(row.app), appColTitle) +
    cell(fmt(row.system), systemColTitle);

  const systemUsageHtml = `
    <div class="overflow-x-auto">
        <table class="table table-sm">
            <thead>
                <tr>
                    <th class="tabular-nums text-xs font-normal text-muted" title="How long the dashboard process has been running">${usage.uptimeSeconds != null ? `Up ${formatUptime(usage.uptimeSeconds * 1000)}` : ""}</th>
                    <th>Node</th>
                    <th>SRS</th>
                    <th>Goryu</th>
                    <th>Outs</th>
                    <th title="${appColTitle}">App total</th>
                    <th title="${systemColTitle}">System</th>
                </tr>
            </thead>
            <tbody>
                <tr>
                    <td class="text-xs text-muted" title="${cpuRowTitle}">CPU</td>
                    ${usageCells(usage.cpuPercent, fmtProcCpu)}
                </tr>
                <tr>
                    <td class="text-xs text-muted">RAM</td>
                    ${usageCells(usage.ramBytes, fmtProcRam)}
                </tr>
                <tr>
                    <td class="text-xs text-muted" title="${downlinkRowTitle}">Downlink ↓</td>
                    ${usageCells(usage.downlinkKbps, formatBitrate)}
                </tr>
                <tr>
                    <td class="text-xs text-muted" title="${uplinkRowTitle}">Uplink ↑</td>
                    ${usageCells(usage.uplinkKbps, formatBitrate)}
                </tr>
            </tbody>
        </table>
    </div>`;

  const filterChips = `
    <div role="tablist" class="tabs tabs-lift mb-4">
        <a role="tab" id="ov-filter-all" aria-selected="${state.overviewFilter === "all"}" class="tab gap-1 ${state.overviewFilter === "all" ? "tab-active" : ""}">
            All
            <span class="badge badge-xs badge-ghost">${model.totals.all}</span>
        </a>
        <a role="tab" id="ov-filter-active" aria-selected="${activeOnly}" class="tab gap-1 ${activeOnly ? "tab-active" : ""}">
            Active
            <span class="badge badge-xs badge-ghost">${model.totals.active}</span>
        </a>
        <a role="tab" id="ov-filter-issues" aria-selected="${issuesOnly}" class="tab gap-1 ${issuesOnly ? "tab-active" : ""}">
            Issues
            <span class="badge badge-xs badge-ghost">${model.totals.issues}</span>
        </a>
    </div>`;

  // No relay pipelines at all: omit the section instead of an empty table. A
  // filter that merely hides every row keeps it, so its message still shows.
  const relaySectionHtml =
    model.relay.total === 0
      ? ""
      : `
        <h2 class="section-title mb-2">SRT links <span class="badge badge-neutral badge-sm ml-1">${model.relay.total}</span></h2>
        <div class="wide-table mb-6">
            <table class="table table-sm table-relay">
                ${thead(["Pipeline", "Status", "Uptime", '<span title="Over the last 10 minutes. Bonded group inputs show the packets still missing after the legs backed each other up (Drop); non-bonded inputs show Loss / Rexmit / Drop"><span class="whitespace-nowrap">In L / R / D</span> <span class="font-normal text-muted">10 min</span></span>', "State", model.relay.legIpHeader, '<span title="Loss / Rexmit / Drop on this link over the last 10 minutes"><span class="whitespace-nowrap">L / R / D</span> <span class="font-normal text-muted">10 min</span></span>', "RTT", "Rate", "Buffer", "Latency"])}
                <tbody>${relayRows}</tbody>
            </table>
        </div>`;

  // No pipeline processes at all: omit the section, like the SRT links'. The Outputs
  // search box filters it too, so it has none of its own.
  const processesSectionHtml =
    model.processes.total === 0
      ? ""
      : `
        <h2 class="section-title mt-6 mb-2">Pipeline processes <span class="badge badge-neutral badge-sm ml-1">${countLabel(model.processes.rows.length, model.processes.total)}</span></h2>
        <div class="wide-table">
            <table class="table table-sm">
                ${thead(["Pipeline · Process", "Status", "Uptime", "Bitrate", "CPU", "RAM"])}
                <tbody>${processRows}</tbody>
            </table>
        </div>`;

  // ── What needs attention ──────────────────────────────
  const attention = attentionItems(model);
  // The Issues filter already shows the tables with these rows alone.
  const attentionHtml =
    issuesOnly || attention.length === 0
      ? ""
      : `
    <section class="border-base-content/10 bg-raised mb-6 rounded-lg border px-3 py-2">
        <h2 class="card-title">Needs attention</h2>
        ${attention
          .slice(0, ATTENTION_SHOWN)
          .map((item) => {
            const text = item.messages.join(" · ");
            return `<div class="flex min-w-0 cursor-pointer items-center gap-2 py-1 text-xs js-select-pipeline" data-id="${item.pipelineId}">
                ${statusMarkHtml(item.status, { notice: item.notice, classes: "mx-0.5" })}
                <span class="max-w-[45%] shrink-0 truncate hover:underline"><span class="text-muted">${escapeHtml(item.pipelineName)} ·</span> <span class="font-semibold">${escapeHtml(item.name)}</span></span>
                <span class="min-w-0 truncate" title="${escapeHtml(text)}">${escapeHtml(text)}</span>
            </div>`;
          })
          .join("")}
        ${attention.length > ATTENTION_SHOWN ? `<button type="button" class="link my-1 text-xs" data-click="show-issues">Show all ${model.totals.issues}</button>` : ""}
    </section>`;

  // The whole Overview is rebuilt on every refresh, so a search box being typed in
  // would lose focus and caret: remember them and put them back afterwards.
  const focused = document.activeElement;
  const typingIn =
    focused instanceof HTMLInputElement &&
    overviewEl.contains(focused) &&
    focused.id
      ? {
          id: focused.id,
          start: focused.selectionStart,
          end: focused.selectionEnd,
        }
      : null;

  setHtmlKeepScroll(
    overviewEl,
    `
        ${chartsHtml}
        ${attentionHtml}
        <div id="ov-lists" class="scroll-mt-28 md:scroll-mt-2">${filterChips}</div>
        ${relaySectionHtml}
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 class="section-title">Inputs <span class="badge badge-neutral badge-sm ml-1">${countLabel(model.inputs.rows.length, model.inputs.total)}</span></h2>
            ${searchBoxHtml("ov-search-inputs", "Search by name, key or URL", state.inputSearch)}
        </div>
        <div class="wide-table mb-6">
            <table class="table table-sm">
                ${thead(["Pipeline", '<span title="Main and Backup of a pipeline with backup on; the on-air one feeds its outputs">Input</span>', "Status", "Uptime", "Bitrate", "Type", SPEC_HEAD])}
                <tbody>${inputRows}</tbody>
            </table>
        </div>
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 class="section-title">Outputs <span class="badge badge-neutral badge-sm ml-1">${countLabel(model.outputs.rows.length, model.outputs.total)}</span></h2>
            ${searchBoxHtml("ov-search-outputs", "Search by name or URL", state.outputSearch)}
        </div>
        <div class="wide-table">
            <table class="table table-sm">
                ${thead(["Pipeline · Output", "Status", "Uptime", "Bitrate", "CPU", "RAM", "Type", SPEC_HEAD])}
                <tbody>${outputRows}</tbody>
            </table>
        </div>
        ${processesSectionHtml}
        <h2 class="section-title mt-6 mb-2">Host usage</h2>
        ${systemUsageHtml}`,
  );

  if (typingIn) {
    const box = document.getElementById(typingIn.id);
    if (box instanceof HTMLInputElement) {
      box.focus();
      box.setSelectionRange(typingIn.start, typingIn.end);
    }
  }

  const moveCharts = (action: ChartAction): void => {
    state.chartView = applyChartAction(state.chartView, action, now, oldestTs);
    renderOverview();
  };
  drawHostCharts(
    "chart",
    state.metricsHistory,
    shown,
    shorterRange(state.chartView.rangeMs) === null
      ? null
      : (ts) => moveCharts({ type: "zoom", ts }),
  );
  const chartControls = document.getElementById("chart-controls");
  if (chartControls) wireChartControls(chartControls, moveCharts);
  document.getElementById("ov-filter-all")?.addEventListener("click", () => {
    state.overviewFilter = "all";
    renderOverview();
  });
  document.getElementById("ov-filter-active")?.addEventListener("click", () => {
    state.overviewFilter = "active";
    renderOverview();
  });
  document.getElementById("ov-filter-issues")?.addEventListener("click", () => {
    state.overviewFilter = "issues";
    renderOverview();
  });
  // Search boxes filter their own table by name as you type. Text being composed
  // (an IME) is applied when the composition ends, since a re-render would break it.
  const wireSearch = (id: string, apply: (value: string) => void): void => {
    const box = document.getElementById(id);
    if (!(box instanceof HTMLInputElement)) return;
    const update = (): void => {
      apply(box.value);
      renderOverview();
    };
    box.addEventListener("input", (e) => {
      if (!(e as InputEvent).isComposing) update();
    });
    box.addEventListener("compositionend", update);
  };
  wireSearch("ov-search-inputs", (value) => {
    state.inputSearch = value;
  });
  wireSearch("ov-search-outputs", (value) => {
    state.outputSearch = value;
  });
  // Assignment (not addEventListener) since overviewEl itself persists across
  // renders while its contents are fully replaced above — addEventListener
  // would stack a new listener on every render.
  overviewEl.onclick = (e) => {
    const history = (e.target as Element).closest<HTMLElement>(
      "[data-history-kind]",
    );
    if (history) {
      const { historyKind, pipelineId, processId } = history.dataset;
      if (!pipelineId || !processId) return;
      void import("./editor.ts").then((ed) => {
        void (historyKind === "recording"
          ? ed.showRecordingHistory(pipelineId)
          : historyKind === "switcher"
            ? ed.showSwitcherHistory(pipelineId)
            : ed.showOutputError(pipelineId, processId));
      });
      return;
    }
    const cell = (e.target as Element).closest(
      ".js-select-pipeline",
    ) as HTMLElement | null;
    if (cell?.dataset.id) window.selectPipeline(cell.dataset.id);
  };
}
