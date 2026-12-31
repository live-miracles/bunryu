import {
  reprobeInput,
  updateLayoutOrder,
  updatePipeline,
  updatePipelineGroups,
} from "../core/api.ts";
import {
  inputTabView,
  inputTypeOf,
  onAirBadge,
  shownInput,
} from "../core/backup-input.ts";
import {
  applyChartAction,
  type ChartAction,
  chartWindow,
  shorterRange,
} from "../core/chart-view.ts";
import { audioSpecLines, videoSpec } from "../core/media-spec.ts";
import { adviceByOutput } from "../core/output-advice.ts";
import { deriveOutputMedia } from "../core/output-media.ts";
import {
  matchesOutputFilter,
  noMatchingOutputsText,
  type OutputsFilter,
  outputTabsHtml,
} from "../core/outputs-filter.ts";
import { countLabel, searchBoxHtml } from "../core/overview-filter.ts";
import {
  affectedOutputsIssue,
  attentionItems,
  buildOverviewModel,
  type OverviewTable,
  type ProcessRow,
  type UsageRow,
} from "../core/overview-model.ts";
import { type PendingOutputs, whilePending } from "../core/pending-outputs.ts";
import {
  pipelineBusyHint,
  reconcileOrder,
  srtPassphraseResetBlock,
} from "../core/pipeline.ts";
import { pipelineSections } from "../core/pipeline-sections.ts";
import { pipelineSummary } from "../core/pipeline-summary.ts";
import {
  groupProblems,
  outputHasIssue,
  outputIsActive,
  pipelineProblems,
  tallyStatuses,
  worstOfTally,
} from "../core/problems.ts";
import { publishRows } from "../core/publish-modes.ts";
import { recordingBadge } from "../core/recording.ts";
import { rejectedVia, rejectedWhy } from "../core/rejected.ts";
import {
  legHealthColor,
  legHealthLabel,
  relayHealth,
} from "../core/relay-status.ts";
import { healthNowMs, saveCollapsedGroups, state } from "../core/state.ts";
import {
  displayInputBitrateKbps,
  errorTone,
  type InputStatus,
  type OutStatus,
  type StatusIssue,
  statusColor,
} from "../core/status.ts";
import {
  copyText,
  escapeHtml,
  fmtMbpsValue,
  fmtMs,
  formatBitrate,
  formatBytes,
  formatCpuPercent,
  formatUptime,
  getUrlParam,
  setBadgeCount,
  setHtmlKeepScroll,
  setInnerText,
} from "../core/utils.ts";
import type {
  AudioTrackInfo,
  InputProtocol,
  LayoutOrderEntry,
  OutputView,
  PipelineGroup,
  PipelineView,
  SrtBondingLeg,
} from "../types.ts";
import {
  onAirBadgeHtml,
  renderBackupHeader,
  renderSwitcherCard,
} from "./backup-tabs.ts";
import { renderInputStats } from "./input-stats-view.ts";
import { renderMediaView } from "./media.ts";
import { renderMetrics as renderMetricsView } from "./metrics-view.ts";
import { openView, type View } from "./navigation.ts";
import {
  formatOutputMemory,
  ICON_HISTORY,
  ICON_PENCIL,
  ICON_TRASH,
  outputMemoryLevel,
} from "./output-badges.ts";
import { formatOutputName, renderOutputCard } from "./output-card.ts";
import { renderPreview } from "./preview.ts";
import { renderSharedEncodes } from "./shared-encodes.ts";
import {
  inputAggregateStatsAreDropOnly,
  recentFigure,
  renderBondedLegs,
  renderBondingStats,
} from "./srt-bonding-view.ts";
import { statusMarkHtml } from "./status-mark.ts";
import {
  issueLinesHtml,
  renderStatusTooltip,
  splitDotHtml,
} from "./status-tooltip.ts";
import { renderStatusView } from "./status-view.ts";
import {
  chartCard,
  chartControlsHtml,
  chartNow,
  drawHostCharts,
  wireChartControls,
} from "./time-charts.ts";
import { renderVideoCard } from "./video-input.ts";

declare global {
  interface Window {
    selectPipeline: (id: string | null) => void;
  }
}

function statusBadge(n: number, cls: string): string {
  return n > 0 ? `<div class="badge badge-sm ${cls} px-2">${n}</div>` : "";
}

type OverviewIssue = StatusIssue;
const pendingOutputs: PendingOutputs = new Set();
// Pipelines whose Probe again was clicked, with the probe time the card showed then. The card
// is redrawn every poll, so the click is remembered here: the button stays disabled until
// the health shows a newer probe, or REPROBE_PENDING_MAX_MS passes (a probe can take 20 s to
// time out, and one the server refused or that never lands must not leave it disabled).
const REPROBE_PENDING_MAX_MS = 15_000;
const reprobing = new Map<
  string,
  { checkedAt: number | null; until: number }
>();

// ── Drag-and-drop reordering ───────────────────────────
//
// The pipeline list and outputs list are rebuilt (innerHTML) on every 5s
// poll tick regardless of whether anything changed, which would yank a
// dragged element out from under the user mid-gesture. While a drag is in
// progress, renderPipelineList/renderOutputsList skip rebuilding entirely —
// the module-level element refs below double as that "don't touch the DOM
// right now" flag, and are always cleared by the drag's `dragend`, which
// the browser guarantees fires whether the drop succeeded or was cancelled.
let draggingPipelineEl: HTMLElement | null = null;
let draggingGroupEl: HTMLElement | null = null;
let draggingOutputEl: HTMLElement | null = null;
// The pipeline the Outputs list's filter was set for, and whether it hides anything.
// The saved order covers every output, so cards cannot be dragged while it does.
let outputsListPipelineId: string | null = null;
let outputsListFiltered = false;
// Updated on every dragover while a pipeline is being dragged, to whichever
// group (or 'ungrouped') the cursor is currently over — read once at dragend
// to decide whether the pipeline's group membership actually changed.
let currentDropGroupKey: string | null = null;

// The order actually being displayed right now (post drag-and-drop, or as
// last loaded from the server) — the baseline `persist*Order` helpers below
// patch one dimension of before writing back, so an in-flight drag on one
// pipeline's outputs doesn't clobber another pipeline's already-saved order.
function currentLayoutOrder(): LayoutOrderEntry[] {
  return state.pipelines.map((p) => ({
    id: Number(p.id),
    outs: p.outs.map((o) => Number(o.id)),
  }));
}

// Persists a pipeline drag that may have also moved the pipeline into a
// different group (or out to ungrouped) — the drop position's group is
// tracked live in `currentDropGroupKey` as the user drags, since the flat
// list mixes group headers and pipeline rows and there's no other way to
// tell "the pipeline landed in group X" from the final DOM order alone.
async function persistPipelineDrop(
  newPipelineOrder: string[],
  movedId: string,
  newGroupKey: string,
): Promise<void> {
  await updateLayoutOrder(
    reconcileOrder(currentLayoutOrder(), newPipelineOrder, (e) => String(e.id)),
  );
  const pipeline = state.pipelines.find((p) => p.id === movedId);
  if (pipeline) {
    const newGroupId = newGroupKey === "ungrouped" ? null : Number(newGroupKey);
    if (newGroupId !== pipeline.groupId) {
      await updatePipeline(movedId, { groupId: newGroupId });
    }
  }
  const { refreshAfterMutation } = await import("./dashboard.ts");
  await refreshAfterMutation();
}

// Persists a reordering of the groups themselves — a whole-collection
// replace (the same endpoint the group controls use), keeping each group's id/name and
// just resubmitting them in the new order so `position` follows array index.
async function persistGroupOrder(groupIds: string[]): Promise<void> {
  const groups = reconcileOrder(state.config.groups ?? [], groupIds, (g) =>
    String(g.id),
  );
  await updatePipelineGroups(groups.map((g) => ({ id: g.id, name: g.name })));
  const { refreshAfterMutation } = await import("./dashboard.ts");
  await refreshAfterMutation();
}

// Moves the dragged row before or after the one under the pointer, by its upper or lower half.
function insertAtPointer(
  e: DragEvent,
  dragged: HTMLElement,
  over: HTMLElement,
): void {
  const rect = over.getBoundingClientRect();
  const before = e.clientY < rect.top + rect.height / 2;
  over.parentElement?.insertBefore(
    dragged,
    before ? over : over.nextElementSibling,
  );
}

// Ended with Esc or outside the list: nothing is saved, and the list is drawn as it was.
const dragCancelled = (e: DragEvent): boolean =>
  e.dataTransfer?.dropEffect === "none";

async function persistOutputOrder(
  pipelineId: string,
  newOutputOrder: string[],
): Promise<void> {
  const order = currentLayoutOrder().map((e) =>
    String(e.id) === pipelineId
      ? { ...e, outs: newOutputOrder.map(Number) }
      : e,
  );
  await updateLayoutOrder(order);
  const { refreshAfterMutation } = await import("./dashboard.ts");
  await refreshAfterMutation();
}

function memorySeverityClass(
  o: Parameters<typeof outputMemoryLevel>[0],
): string {
  const level = outputMemoryLevel(o);
  return level ? `text-${level} font-semibold` : "";
}

function setMetricSeverity(
  id: string,
  severity: "warning" | "error" | null,
): void {
  const el = document.getElementById(id);
  if (!el) return;

  const isError = severity === "error";
  const isWarning = severity === "warning";

  el.classList.toggle("text-error", isError);
  el.classList.toggle("text-warning", isWarning);
  el.classList.toggle("font-semibold", isError || isWarning);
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

// ── Pipeline list (left column) ───────────────────────

function renderPipelineList(): void {
  const listEl = document.getElementById("pipelines");
  if (!listEl) return;
  if (draggingPipelineEl || draggingGroupEl) return; // preserve the DOM while a drag is in progress

  const relayProcessRunning = state.health.srtRelay?.status === "running";
  const ctx = { relayProcessRunning, nowMs: healthNowMs() };
  const rolled = new Map(
    state.pipelines.map((p) => [p.id, pipelineProblems(p, ctx)]),
  );
  const inputStatuses = [...rolled.values()].map((r) => r.input.status);
  const inputsOn = inputStatuses.filter((s) => s === "good").length;
  const inputsWarn = inputStatuses.filter((s) => s === "warn").length;
  const inputsFailed = inputStatuses.filter((s) => s === "error").length;
  const totalOutputs = state.pipelines.reduce((s, p) => s + p.outs.length, 0);
  const outputCounts = tallyStatuses(
    [...rolled.values()].flatMap((r) => r.outputs.map((o) => o.status)),
  );
  const outputsOff = state.pipelines.reduce(
    (s, p) => s + p.outs.filter((o) => o.desiredState === "stopped").length,
    0,
  );

  setInnerText("pipe-cnt", state.pipelines.length);
  setInnerText(
    "pipe-cnt-label",
    state.pipelines.length === 1 ? "Input" : "Inputs",
  );
  setBadgeCount("pipe-oks", inputsOn);
  setBadgeCount("pipe-warns", inputsWarn + inputsFailed);
  setBadgeCount("pipe-offs", inputStatuses.filter((s) => s === "off").length);
  setInnerText("out-cnt", totalOutputs);
  setInnerText("out-cnt-label", totalOutputs === 1 ? "Output" : "Outputs");
  setBadgeCount("out-oks", outputCounts.good);
  setBadgeCount("out-warns", outputCounts.warn);
  setBadgeCount("out-errors", outputCounts.error);
  setBadgeCount("out-offs", outputsOff);

  const selectedId = getUrlParam("p");

  const renderPipelineRow = (p: PipelineView, groupKey: string): string => {
    const problems = rolled.get(p.id)!;
    const {
      good: outGood,
      warn: outWarn,
      error: outFailed,
      off: outOff,
    } = problems.tally;

    const selected = p.id === selectedId ? "is-selected" : "";
    // Same halves as the dot: everything on the way in (the input and, for SRT, its
    // links), then the outputs.
    const statusTooltip = renderStatusTooltip(
      {
        label: "Input",
        // The server's advice on the pipeline (a switch to make, a mismatch) is listed here
        // too: it is no status, only a line.
        issues: [
          ...problems.input.issues,
          ...problems.notices.map((message) => ({
            severity: "warning" as const,
            message,
          })),
        ],
        active: p.input.connected,
        ok: "Input is live.",
        off: "No input.",
      },
      {
        label: "Outputs",
        issues: problems.outputs.flatMap(({ output }) =>
          output.verdict.issues.map((issue) => ({
            severity: issue.severity,
            message: `${output.name}: ${issue.message}`,
          })),
        ),
        active: outOff < p.outs.length,
        ok: "Outputs are running normally.",
        off: "No outputs running.",
      },
    );

    const uptimeSpan =
      p.input.connected && p.input.uptimeMs !== null
        ? `<span class="side-uptime tabular-nums text-xs text-muted shrink-0">${formatUptime(p.input.uptimeMs)}</span>`
        : "";

    // History, edit and delete show while the row is hovered or has keyboard focus (like
    // a group's); a touch screen has no hover and is for looking, so it never shows them.
    // Delete is greyed out while an output or shared encode runs, as the server refuses it.
    const busy = pipelineBusyHint(p, "Stop all outputs before deleting");
    const name = escapeHtml(p.name);
    const tools = `<div class="hidden shrink-0 items-center gap-0.5 ml-auto -my-1 group-hover/pipe:flex group-focus-within/pipe:flex [@media(hover:none)]:!hidden">
                    <button class="btn btn-xs btn-square btn-ghost js-pipeline-log" title="Pipeline log" aria-label="Log of pipeline ${name}">${ICON_HISTORY}</button>
                    <button class="btn btn-xs btn-square btn-ghost js-edit-pipeline" title="Edit pipeline" aria-label="Edit pipeline ${name}">${ICON_PENCIL}</button>
                    <button class="btn btn-xs btn-square btn-ghost text-error js-delete-pipeline ${busy ? "btn-disabled opacity-40" : ""}" title="${busy ? escapeHtml(busy) : "Delete pipeline"}" aria-label="Delete pipeline ${name}">${ICON_TRASH}</button>
                </div>`;

    // The whole row drags; the buttons and the name inside it still click.
    return `<li data-pipeline-id="${p.id}" data-group-key="${groupKey}" draggable="true" class="cursor-grab" title="Drag to reorder">
            <div class="group/pipe flex items-center gap-2 ${selected} cursor-pointer js-select-pipeline" data-id="${p.id}">
                <div class="js-tooltip shrink-0">
                    ${splitDotHtml(problems.input.status, worstOfTally(problems.tally))}
                    <div class="js-tooltip-content hidden">${statusTooltip}</div>
                </div>
                ${statusBadge(outGood, "badge-success")}
                ${statusBadge(outWarn, "badge-warning")}
                ${statusBadge(outFailed, "badge-error")}
                ${statusBadge(outOff, "badge-ghost")}
                <span class="truncate min-w-0">${name}</span>
                ${uptimeSpan}
                ${onAirBadgeHtml(p, "badge-sm shrink-0")}
                ${tools}
            </div>
        </li>`;
  };

  // Groups always render first, in the order configured in the sidebar, followed by
  // ungrouped pipelines (a pipeline whose group no longer exists is ungrouped).
  const { groups: sections, ungrouped } = pipelineSections(
    state.pipelines,
    state.config.groups ?? [],
  );

  // Marks where groups end and the ungrouped pipelines begin — without it,
  // the first ungrouped row reads as if it might still belong to the group
  // above it. Always shown (even with no groups or no ungrouped pipelines)
  // so the boundary stays a stable, predictable landmark rather than
  // popping in and out as membership changes.
  const groupToUngroupedDivider =
    '<li class="border-base-content/10 my-1 border-t"></li>';

  listEl.innerHTML =
    sections
      .map(({ group: g, pipelines: members }) => {
        const collapsed = state.collapsedGroupIds.has(g.id);
        const header = renderGroupHeader(
          g,
          groupProblems(members.map((m) => rolled.get(m.id)!)),
          collapsed,
          members.length === 0,
        );
        const rows = collapsed
          ? ""
          : members.map((p) => renderPipelineRow(p, String(g.id))).join("");
        return header + rows;
      })
      .join("") +
    groupToUngroupedDivider +
    ungrouped.map((p) => renderPipelineRow(p, "ungrouped")).join("");

  listEl.onclick = (e) => {
    const groupAction = (e.target as Element).closest(
      ".js-copy-group, .js-paste-group, .js-edit-group, .js-delete-group",
    ) as HTMLElement | null;
    if (groupAction?.dataset.groupId) {
      if (groupAction.classList.contains("btn-disabled")) return;
      const groupId = Number(groupAction.dataset.groupId);
      if (groupAction.matches(".js-copy-group, .js-paste-group"))
        void import("../features/config-copy.ts").then((copy) =>
          groupAction.classList.contains("js-copy-group")
            ? copy.copyGroup(groupId)
            : copy.pasteIntoGroup(groupId),
        );
      else if (groupAction.classList.contains("js-edit-group"))
        window.editPipelineGroupBtn(groupId);
      else void window.removePipelineGroupBtn(groupId);
      return;
    }
    const pipelineAction = (e.target as Element).closest(
      ".js-pipeline-log, .js-edit-pipeline, .js-delete-pipeline",
    ) as HTMLElement | null;
    const pipelineId = pipelineAction?.closest<HTMLElement>(
      "li[data-pipeline-id]",
    )?.dataset.pipelineId;
    if (pipelineAction && pipelineId) {
      if (pipelineAction.classList.contains("btn-disabled")) return;
      void import("../features/editor.ts").then((ed) => {
        if (pipelineAction.classList.contains("js-pipeline-log"))
          void ed.showPipelineLogs(pipelineId);
        else if (pipelineAction.classList.contains("js-edit-pipeline"))
          ed.openEditPipeline(pipelineId);
        else void ed.confirmDeletePipeline(pipelineId);
      });
      return;
    }
    const toggle = (e.target as Element).closest(
      ".js-toggle-group",
    ) as HTMLElement | null;
    if (toggle?.dataset.groupId) {
      const groupId = Number(toggle.dataset.groupId);
      if (state.collapsedGroupIds.has(groupId))
        state.collapsedGroupIds.delete(groupId);
      else state.collapsedGroupIds.add(groupId);
      saveCollapsedGroups();
      renderPipelineList();
      return;
    }
    const row = (e.target as Element).closest(
      ".js-select-pipeline",
    ) as HTMLElement | null;
    if (row?.dataset.id) window.selectPipeline(row.dataset.id);
  };

  listEl.ondragstart = (e) => {
    const target = e.target as Element;
    const pipelineLi = target.closest(
      "li[data-pipeline-id]",
    ) as HTMLElement | null;
    if (pipelineLi) {
      draggingPipelineEl = pipelineLi;
      currentDropGroupKey = null;
      pipelineLi.classList.add("opacity-40");
      e.dataTransfer!.effectAllowed = "move";
      e.dataTransfer!.setData("text/plain", pipelineLi.dataset.pipelineId!);
      e.dataTransfer!.setDragImage(pipelineLi, 12, 12);
      return;
    }
    const groupLi = target.closest("li[data-group-id]") as HTMLElement | null;
    if (groupLi) {
      draggingGroupEl = groupLi;
      groupLi.classList.add("opacity-40");
      e.dataTransfer!.effectAllowed = "move";
      e.dataTransfer!.setData("text/plain", groupLi.dataset.groupId!);
      e.dataTransfer!.setDragImage(groupLi, 12, 12);
      return;
    }
    e.preventDefault();
  };

  listEl.ondragover = (e) => {
    if (!draggingGroupEl && !draggingPipelineEl) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "move";
    if (draggingGroupEl) {
      // Groups only reorder among themselves — hovering a pipeline row
      // (or empty space) simply doesn't move the header.
      const overGroupLi = (e.target as Element).closest(
        "li[data-group-id]",
      ) as HTMLElement | null;
      if (overGroupLi && overGroupLi !== draggingGroupEl)
        insertAtPointer(e, draggingGroupEl, overGroupLi);
      return;
    }

    if (!draggingPipelineEl) return;
    const overGroupLi = (e.target as Element).closest(
      "li[data-group-id]",
    ) as HTMLElement | null;
    if (overGroupLi) {
      // Dropping directly on a group's header moves the pipeline into
      // that group as its first member — the only way to target a
      // collapsed (or currently empty) group, which has no member rows
      // of its own to drop onto.
      currentDropGroupKey = overGroupLi.dataset.groupId!;
      overGroupLi.parentElement?.insertBefore(
        draggingPipelineEl,
        overGroupLi.nextElementSibling,
      );
      return;
    }
    const overPipelineLi = (e.target as Element).closest(
      "li[data-pipeline-id]",
    ) as HTMLElement | null;
    if (!overPipelineLi) {
      // Empty space below the last row — only reachable past the last
      // group's members or the ungrouped rows, so it always means "drop
      // into ungrouped, at the end" (also how an empty ungrouped bucket,
      // which otherwise has no row to drop onto, is reachable at all).
      currentDropGroupKey = "ungrouped";
      listEl.appendChild(draggingPipelineEl);
      return;
    }
    if (overPipelineLi === draggingPipelineEl) return;
    currentDropGroupKey = overPipelineLi.dataset.groupKey!;
    insertAtPointer(e, draggingPipelineEl, overPipelineLi);
  };

  listEl.ondrop = (e) => e.preventDefault();

  listEl.ondragend = (e) => {
    if (dragCancelled(e)) {
      draggingPipelineEl = draggingGroupEl = null;
      renderPipelineList();
      return;
    }
    if (draggingGroupEl) {
      draggingGroupEl.classList.remove("opacity-40");
      const groupOrder = Array.from(
        listEl.querySelectorAll("li[data-group-id]"),
      ).map((li) => (li as HTMLElement).dataset.groupId!);
      draggingGroupEl = null;
      void persistGroupOrder(groupOrder);
      return;
    }
    if (draggingPipelineEl) {
      const movedId = draggingPipelineEl.dataset.pipelineId!;
      const newGroupKey =
        currentDropGroupKey ?? draggingPipelineEl.dataset.groupKey!;
      draggingPipelineEl.classList.remove("opacity-40");
      const order = Array.from(
        listEl.querySelectorAll("li[data-pipeline-id]"),
      ).map((li) => (li as HTMLElement).dataset.pipelineId!);
      draggingPipelineEl = null;
      currentDropGroupKey = null;
      void persistPipelineDrop(order, movedId, newGroupKey);
    }
  };
}

const ICON_CHEVRON_RIGHT = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0"><path d="m9 18 6-6-6-6"/></svg>`;
const ICON_CHEVRON_DOWN = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0"><path d="m6 9 6 6 6-6"/></svg>`;

// A group's aggregate status: the input half is the worst input status among
// its member pipelines, the output half is the same good/warn/error/off
// aggregation a single pipeline row already applies to its own outputs, just
// combined across every member's outputs. Collapsed, the header shows that
// swatch plus ok/warn/error/off counts of the members' outputs, the same counts
// a pipeline row shows for its own — the whole point of collapsing is keeping
// health visible without expanding. Expanded, the header shows just the name
// since the member rows underneath already show their own status individually.
function renderGroupHeader(
  group: PipelineGroup,
  problems: ReturnType<typeof groupProblems>,
  collapsed: boolean,
  empty: boolean,
): string {
  const { outputs: outs } = problems;

  const summary = collapsed
    ? `${splitDotHtml(problems.input, problems.output)}
           ${statusBadge(outs.good, "badge-success")}
           ${statusBadge(outs.warn, "badge-warning")}
           ${statusBadge(outs.error, "badge-error")}
           ${statusBadge(outs.off, "badge-ghost")}`
    : "";

  // Copy, paste, rename and delete show on hover or keyboard focus, and take no room until
  // then. A touch screen has no hover and is for looking, not configuring, so it never shows
  // them.
  const name = escapeHtml(group.name);

  return `<li data-group-id="${group.id}" draggable="true" class="cursor-grab" title="Drag to reorder">
        <div class="group/group flex items-center gap-2 cursor-pointer js-toggle-group font-semibold opacity-90" data-group-id="${group.id}">
            ${collapsed ? ICON_CHEVRON_RIGHT : ICON_CHEVRON_DOWN}
            ${summary}
            <span class="truncate min-w-0">${name}</span>
            <div class="hidden items-center gap-0.5 ml-auto -my-1 shrink-0 group-hover/group:flex group-focus-within/group:flex [@media(hover:none)]:!hidden">
                <button class="btn btn-xs btn-square btn-ghost js-copy-group ${empty ? "btn-disabled opacity-40" : ""}" data-group-id="${group.id}" title="${empty ? "No pipelines to copy" : "Copy the group's pipelines to clipboard"}" aria-label="Copy the pipelines of group ${name}">${ICON_COPY}</button>
                <button class="btn btn-xs btn-square btn-ghost js-paste-group" data-group-id="${group.id}" title="Add the pipelines on the clipboard to this group" aria-label="Add the pipelines on the clipboard to group ${name}">${ICON_PASTE}</button>
                <button class="btn btn-xs btn-square btn-ghost js-edit-group" data-group-id="${group.id}" title="Rename group" aria-label="Rename group ${name}">${ICON_PENCIL}</button>
                <button class="btn btn-xs btn-square btn-ghost text-error js-delete-group" data-group-id="${group.id}" title="Delete group" aria-label="Delete group ${name}">${ICON_TRASH}</button>
            </div>
        </div>
    </li>`;
}

// ── Pipeline info (middle column) ─────────────────────

function renderOverview(): void {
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
          const isWarn = line.status === "warn" || affectedHere > 0;
          const isError = line.status === "error";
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
                <td>${overviewStatusBadge(line.status)}</td>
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

// Disables the SRT passphrase Reset button while the server would refuse it, and says
// why. Runs on every poll of the settings view: it only touches this button and hint.
export function renderSrtPassphraseReset(): void {
  const btn = document.getElementById(
    "reset-srt-passphrase-btn",
  ) as HTMLButtonElement | null;
  const hint = document.getElementById("reset-srt-passphrase-hint");
  if (!btn || !hint) return;
  const block = srtPassphraseResetBlock(state.pipelines);
  btn.disabled = block !== null;
  hint.textContent =
    block ??
    "A new one applies after the server or container restarts, and it can only be reset while all outputs are stopped.";
}

function isReprobing(pipeline: PipelineView): boolean {
  const click = reprobing.get(pipeline.id);
  if (!click) return false;
  if (
    pipeline.input.mediaCheckedAt !== click.checkedAt ||
    Date.now() >= click.until
  ) {
    reprobing.delete(pipeline.id);
    return false;
  }
  return true;
}

async function startReprobe(pipeline: PipelineView): Promise<void> {
  reprobing.set(pipeline.id, {
    checkedAt: pipeline.input.mediaCheckedAt,
    until: Date.now() + REPROBE_PENDING_MAX_MS,
  });
  renderPipelines();
  // The expiry is checked when drawing, so this only draws once more at the end.
  setTimeout(renderPipelines, REPROBE_PENDING_MAX_MS);
  // The API shows its own error and answers null when it refuses (nothing connected, a
  // probe already running).
  let accepted = false;
  try {
    accepted = (await reprobeInput(pipeline.id)) !== null;
  } finally {
    if (!accepted) {
      reprobing.delete(pipeline.id);
      renderPipelines();
    }
  }
}

// The panel of each view, and those of a pipeline and of the Overview: one page's are shown.
const VIEW_PANELS: Record<View, string> = {
  status: "status-col",
  logs: "srs-logs-col",
  media: "media-col",
  settings: "settings-col",
};
const PIPELINE_PANELS = ["pipe-info-col", "outs-col"];
const OVERVIEW_PANEL = "overview-col";
const ALL_PANELS = [
  ...Object.values(VIEW_PANELS),
  ...PIPELINE_PANELS,
  OVERVIEW_PANEL,
];

function renderPipelineInfo(selectedId: string | null): void {
  const pipeline = selectedId
    ? state.pipelines.find((p) => p.id === selectedId)
    : null;
  const view = openView();
  const panels = view
    ? [VIEW_PANELS[view]]
    : pipeline
      ? PIPELINE_PANELS
      : [OVERVIEW_PANEL];
  for (const id of ALL_PANELS)
    document
      .getElementById(id)
      ?.classList.toggle("hidden", !panels.includes(id));
  // `hidden` and `flex` together: the Status panel is a flex column when shown.
  document
    .getElementById(VIEW_PANELS.status)
    ?.classList.toggle("flex", view === "status");
  // The Status and Media views have the whole width: the pipeline list goes, and the panels'
  // column (a wrapper between md and xl) takes the full row.
  const fullWidth = view === "status" || view === "media";
  document
    .getElementById("pipelines-col")
    ?.classList.toggle("hidden", fullWidth);
  document
    .getElementById("main-panels")
    ?.classList.toggle("md:col-span-full", fullWidth);

  if (view) {
    // Logs/Settings content is populated once on navigation (see
    // dashboard-entry.ts), not on every poll — re-rendering here would wipe out
    // in-progress edits (e.g. a half-typed password) every 5 seconds.
    if (view === "settings") renderSrtPassphraseReset();
    else if (view === "media") renderMediaView();
    else if (view === "status") renderStatusView();
    return;
  }
  if (!pipeline) {
    renderOverview();
    return;
  }

  setInnerText("pipe-name", pipeline.name);
  renderRecordingBadge(pipeline);
  // With backup on the cards below are those of the open tab's input; the header, the Switcher
  // and the shared encodes stay the pipeline's.
  const shown = shownInput(pipeline, state.inputTabs.get(pipeline.id));
  const tabView = inputTabView(pipeline, shown);
  renderBackupHeader(pipeline, shown, {
    selectTab: (id, input) => {
      state.inputTabs.set(id, input);
      renderPipelines();
    },
    switchTo: (id, to) => {
      void import("./editor.ts").then((ed) => ed.switchToInput(id, to));
    },
  });
  renderSwitcherCard(pipeline);
  // The Video tab has no encoder: its settings take the place of the publish URLs and the
  // SRT link.
  const onVideoTab = shown === "video";
  renderVideoCard(pipeline, onVideoTab);
  const summaryEl = document.getElementById("pipe-summary");
  if (summaryEl)
    summaryEl.innerHTML =
      statusMarkHtml(pipeline.input.verdict.status) +
      pipelineSummary(pipeline)
        .map(
          (part, i, all) =>
            `<span>${escapeHtml(part)}${i < all.length - 1 ? " ·" : ""}</span>`,
        )
        .join("");
  const statsContainer = document.getElementById("input-stats-container");
  const statsEl = document.getElementById("input-stats");
  const relayProcessRunning = state.health.srtRelay?.status === "running";
  // A healthy link, and an RTMP input, have no problems to list.
  const link = relayHealth(tabView, relayProcessRunning, healthNowMs());
  const inputHtml = renderInputStats(tabView.input, {
    reprobing: isReprobing(pipeline),
    // The probe button asks for a new probe of the pipeline's own stream.
    noReprobe: pipeline.backup,
    linkIssues: link.issues,
  });
  if (statsContainer)
    statsContainer.classList.toggle("hidden", !tabView.input.connected);
  if (statsEl) {
    statsEl.innerHTML = inputHtml;
    statsEl.onclick = (e) => {
      const btn = (e.target as Element).closest('[data-action="reprobe"]');
      if (btn && !isReprobing(pipeline)) void startReprobe(pipeline);
    };
  }
  renderSharedEncodes(pipeline);
  const bondingCard = document.getElementById("srt-bonding-card");
  const bondingStats = document.getElementById("srt-bonding-stats");
  const bondingLegs = document.getElementById("srt-bonding-legs");
  const bondingInputActive = !onVideoTab && tabView.srtBonding.inputActive;
  const bondingHost = state.config.publicHost || "localhost";
  const bondingPortValue = state.health.srtRelay?.port ?? 10081;
  const relayUrlTail =
    `&streamid=${tabView.streamKey}` +
    (state.config.srtPassphrase
      ? `&passphrase=${encodeURIComponent(state.config.srtPassphrase)}&pbkeylen=16`
      : "");
  const relayUrlBase = `srt://${bondingHost}:${bondingPortValue}?mode=caller`;
  const bondingDetailsToggle = document.getElementById(
    "srt-bonding-details-toggle",
  ) as HTMLButtonElement | null;
  bondingDetailsToggle?.classList.toggle("hidden", !bondingInputActive);
  if (bondingDetailsToggle) {
    bondingDetailsToggle.onclick = () =>
      void import("../features/srt-bonding-details.ts").then((ed) =>
        ed.showSrtBondingDetails(pipeline.id, shown),
      );
  }
  document
    .getElementById("publish-card")
    ?.classList.toggle("hidden", onVideoTab);
  if (shown !== "video") {
    renderPublishToggle(`${pipeline.id}:${shown}`, !tabView.input.connected);
    renderPublishCard(tabView, inputTypeOf(pipeline, shown), {
      passphrase: state.config.srtPassphrase || "",
      relayPort: bondingPortValue,
      relayUrl: relayUrlBase + relayUrlTail,
      relayBondedUrl: `${relayUrlBase}&grouptype=broadcast${relayUrlTail}`,
    });
  }
  // Shown while an SRT input is arriving.
  bondingCard?.classList.toggle("hidden", !bondingInputActive);
  bondingCard?.classList.remove("text-muted");
  if (bondingStats) {
    bondingStats.innerHTML = renderBondingStats(
      tabView.srtBonding,
      relayProcessRunning,
    );
  }
  if (bondingLegs) {
    setHtmlKeepScroll(bondingLegs, renderBondedLegs(tabView.srtBonding.input));
  }
  void import("../features/srt-bonding-details.ts").then((ed) =>
    ed.refreshSrtBondingDetailsModal(pipeline.id),
  );

  renderPreview(tabView);
  renderOutputsList(pipeline);
}

// ── Publish card ──────────────────────────────────────

const ICON_COPY = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
const ICON_PASTE = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/></svg>`;

const ICON_EYE = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>`;
const ICON_EYE_OFF = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/><path d="m3 3 18 18"/></svg>`;

// The publish URLs matter until an encoder is connected, so the card is closed while one is;
// a click on its heading opens or closes it for that input until the page is reloaded.
const publishOpened = new Map<string, boolean>();

function renderPublishToggle(key: string, openByDefault: boolean): void {
  const toggle = document.getElementById("publish-toggle");
  if (!toggle) return;
  const open = publishOpened.get(key) ?? openByDefault;
  toggle.setAttribute("aria-expanded", String(open));
  document.getElementById("publish-rows")?.classList.toggle("hidden", !open);
  document.getElementById("publish-rows")?.classList.toggle("flex", open);
  toggle.onclick = () => {
    publishOpened.set(key, !open);
    renderPublishToggle(key, openByDefault);
  };
}

let publishCopyValues: string[] = [];
let publishCardWired = false;
let publishCardPipelineId: string | null = null;
// The name the card shows (the pipeline's stream key, or its `back_` name), which
// keys its revealed rows: each tab of a backup pipeline has its own.
let publishCardName: string | null = null;
// Secret rows revealed with the eye button, until the time given.
const PUBLISH_REVEAL_MS = 15_000;
const publishRevealUntil = new Map<string, number>();

function renderPublishCard(
  pipeline: PipelineView,
  type: InputProtocol,
  relay: {
    passphrase: string;
    relayPort: number;
    relayUrl: string;
    relayBondedUrl: string;
  },
): void {
  publishCardPipelineId = pipeline.id;
  publishCardName = pipeline.streamKey;
  setInnerText("publish-type", type.toUpperCase());
  const rowsEl = document.getElementById("publish-rows");
  if (!rowsEl) return;
  if (!publishCardWired) {
    publishCardWired = true;
    rowsEl.addEventListener("click", (e) => {
      const eye = (e.target as HTMLElement).closest<HTMLElement>(
        "[data-reveal]",
      );
      if (eye && publishCardPipelineId) {
        const rowKey = `${publishCardName}:${eye.dataset.reveal}`;
        const open = (publishRevealUntil.get(rowKey) ?? 0) > Date.now();
        if (open) publishRevealUntil.delete(rowKey);
        else {
          publishRevealUntil.set(rowKey, Date.now() + PUBLISH_REVEAL_MS);
          // Another pipeline or view may be open by then: draw what is selected.
          setTimeout(renderPipelines, PUBLISH_REVEAL_MS + 50);
        }
        renderPipelineInfo(publishCardPipelineId);
        return;
      }
      const btn = (e.target as HTMLElement).closest<HTMLElement>(
        "[data-copy-idx]",
      );
      const value = btn
        ? publishCopyValues[Number(btn.dataset.copyIdx)]
        : undefined;
      if (value !== undefined) void copyText(value);
    });
  }

  const rows = publishRows(type, {
    rtmpUrl: pipeline.rtmpPublishUrl,
    streamKey: pipeline.streamKey,
    ...relay,
  });
  publishCopyValues = rows.map((r) => r.value);
  setHtmlKeepScroll(
    rowsEl,
    rows
      .map((r, i) => {
        const rowKey = `${pipeline.streamKey}:${r.label}`;
        const revealed =
          r.secret && (publishRevealUntil.get(rowKey) ?? 0) > Date.now();
        const text = revealed ? r.value : r.shown;
        const title = r.secret ? "" : ` title="${escapeHtml(r.shown)}"`;
        const eye = r.secret
          ? `<button type="button" data-reveal="${r.label}" class="btn btn-xs btn-ghost btn-square shrink-0" title="${revealed ? "Hide" : "Show"} ${r.label.toLowerCase()} for ${PUBLISH_REVEAL_MS / 1000} s" aria-label="${revealed ? "Hide" : "Show"} ${r.label.toLowerCase()}" aria-pressed="${revealed}">${revealed ? ICON_EYE_OFF : ICON_EYE}</button>`
          : "";
        return `<div class="flex min-w-0 items-center gap-2">
                    <span class="w-28 shrink-0 text-xs text-muted">${r.label}</span>
                    <code class="min-w-0 flex-1 truncate text-xs"${title}>${escapeHtml(text)}</code>${eye}
                    <button type="button" data-copy-idx="${i}" class="btn btn-xs btn-square ${r.primary ? "btn-accent btn-soft" : "btn-ghost btn-outline"} shrink-0" title="Copy ${r.label.toLowerCase()}" aria-label="Copy ${r.label.toLowerCase()}">${ICON_COPY}</button>
                </div>`;
      })
      .join(""),
  );
}

// ── Outputs list (right column) ───────────────────────

const ICON_WARN = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`;
const ICON_CROSS = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;

function renderOutputsList(pipeline: PipelineView): void {
  const listEl = document.getElementById("outputs-list");
  if (!listEl) return;
  if (draggingOutputEl) return; // preserve the DOM while a drag is in progress

  // Nothing to copy from a pipeline without outputs.
  const noOutputs = pipeline.outs.length === 0;
  const copyBtn = document.getElementById(
    "outputs-copy-btn",
  ) as HTMLButtonElement | null;
  copyBtn?.classList.toggle("btn-disabled", noOutputs);
  copyBtn?.classList.toggle("opacity-40", noOutputs);
  if (copyBtn) {
    copyBtn.disabled = noOutputs;
    copyBtn.title = noOutputs
      ? "No outputs to copy"
      : "Copy outputs to clipboard";
  }

  const noStopped =
    pipeline.outs.length === 0 ||
    pipeline.outs.every((o) => o.desiredState !== "stopped");
  const allStopped =
    pipeline.outs.length === 0 ||
    pipeline.outs.every((o) => o.desiredState === "stopped");

  const startAllBtn = document.getElementById(
    "outputs-start-all-btn",
  ) as HTMLButtonElement | null;
  startAllBtn?.classList.toggle("btn-disabled", noStopped);
  startAllBtn?.classList.toggle("opacity-40", noStopped);
  if (startAllBtn) startAllBtn.disabled = noStopped;

  const stopAllBtn = document.getElementById(
    "outputs-stop-all-btn",
  ) as HTMLButtonElement | null;
  stopAllBtn?.classList.toggle("btn-disabled", allStopped);
  stopAllBtn?.classList.toggle("opacity-40", allStopped);
  if (stopAllBtn) stopAllBtn.disabled = allStopped;

  // The filter belongs to one pipeline: selecting another starts unfiltered.
  if (outputsListPipelineId !== pipeline.id) {
    outputsListPipelineId = pipeline.id;
    state.outputsListSearch = "";
    state.outputsListFilter = "all";
  }
  const toolbar = document.getElementById("outputs-toolbar");
  toolbar?.classList.toggle("hidden", pipeline.outs.length === 0);
  toolbar?.classList.toggle("flex", pipeline.outs.length > 0);

  if (pipeline.outs.length === 0) {
    listEl.innerHTML = '<p class="text-sm text-muted">No outputs yet.</p>';
    return;
  }

  const ctx = {
    relayProcessRunning: state.health.srtRelay?.status === "running",
    nowMs: healthNowMs(),
    advice: adviceByOutput(state.pipelines),
  };
  const rows = pipelineProblems(pipeline, ctx).outputs.map((found) => ({
    output: found.output,
    notices: found.notices,
    hasIssue: outputHasIssue(found),
    active: outputIsActive(found),
  }));
  const { outputsListSearch: query, outputsListFilter: filter } = state;
  const visible = rows.filter((row) =>
    matchesOutputFilter(row.output, row, query, filter),
  );
  outputsListFiltered =
    visible.length !== rows.length || query.trim() !== "" || filter !== "all";

  const searchBox = document.getElementById(
    "outputs-search",
  ) as HTMLInputElement | null;
  if (searchBox && searchBox.value !== query) searchBox.value = query;
  const tabs = document.getElementById("outputs-tabs");
  if (tabs) tabs.innerHTML = outputTabsHtml(filter, rows);
  listEl.innerHTML =
    visible.length === 0
      ? `<p class="text-sm text-muted">${escapeHtml(noMatchingOutputsText(query, filter))}</p>`
      : visible
          .map(({ output, notices }) =>
            renderOutputCard(output, pipeline, notices, pendingOutputs),
          )
          .join("");

  listEl.onclick = (e) => {
    const btn = (e.target as Element).closest(
      "[data-action]",
    ) as HTMLButtonElement | null;
    if (!btn || btn.disabled || btn.classList.contains("btn-disabled")) return;
    const action = btn.dataset.action!;
    const outId = btn.dataset.outId!;
    if (action === "start" || action === "stop") {
      btn.disabled = true;
      void whilePending(
        pendingOutputs,
        outId,
        async () => {
          const ed = await import("../features/editor.ts");
          if (action === "start") await ed.startOutput(pipeline.id, outId);
          else await ed.stopOutput(pipeline.id, outId);
        },
        renderPipelines,
      );
      return;
    }
    void import("../features/editor.ts").then((ed) => {
      if (action === "edit") ed.openEditOutput(pipeline.id, outId);
      else if (action === "delete")
        void ed.confirmDeleteOutput(pipeline.id, outId);
      else if (action === "error-info")
        void ed.showOutputError(pipeline.id, outId);
    });
  };

  listEl.ondragstart = (e) => {
    const target = e.target as Element;
    const card = target.closest("[data-output-card]") as HTMLElement | null;
    if (outputsListFiltered || !card) {
      e.preventDefault();
      return;
    }
    draggingOutputEl = card;
    card.classList.add("opacity-40");
    e.dataTransfer!.effectAllowed = "move";
    e.dataTransfer!.setData("text/plain", card.dataset.outputCard!);
    e.dataTransfer!.setDragImage(card, 12, 12);
  };

  listEl.ondragover = (e) => {
    if (!draggingOutputEl) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "move";
    const overCard = (e.target as Element).closest(
      "[data-output-card]",
    ) as HTMLElement | null;
    if (!overCard || overCard === draggingOutputEl) return;
    insertAtPointer(e, draggingOutputEl, overCard);
  };

  listEl.ondrop = (e) => e.preventDefault();

  listEl.ondragend = (e) => {
    if (!draggingOutputEl) return;
    draggingOutputEl.classList.remove("opacity-40");
    draggingOutputEl = null;
    if (dragCancelled(e)) {
      renderOutputsList(pipeline);
      return;
    }
    const order = Array.from(listEl.querySelectorAll("[data-output-card]")).map(
      (el) => (el as HTMLElement).dataset.outputCard!,
    );
    void persistOutputOrder(pipeline.id, order);
  };
}

// The Outputs list's filter box and All / Active / Issues tabs.
export function setOutputsListFilter(change: {
  search?: string;
  filter?: OutputsFilter;
}): void {
  if (change.search !== undefined) state.outputsListSearch = change.search;
  if (change.filter !== undefined) state.outputsListFilter = change.filter;
  const pipeline = state.pipelines.find((p) => p.id === getUrlParam("p"));
  if (pipeline) renderOutputsList(pipeline);
}

// ── Entry point ───────────────────────────────────────

export function renderMetrics(): void {
  renderMetricsView({ setMetricSeverity });
}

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

// The header's record button, a toggle like an output's start and stop, and its recording
// badge: a red dot and the running time while recording, else what keeps it from recording.
// The badge is hidden with Record off.
function renderRecordingBadge(pipeline: PipelineView): void {
  // With the option off in Settings, only a pipeline with Record on still shows these, so
  // that it can be stopped.
  document
    .getElementById("pipe-recording-controls")
    ?.classList.toggle(
      "hidden",
      state.config.backupInputOption === false && !pipeline.record,
    );
  const btn = document.getElementById("pipe-record-btn");
  if (btn && btn.dataset.busy !== "1") {
    const on = pipeline.record;
    const label = on ? "Stop recording" : "Start recording";
    btn.classList.remove("hidden");
    btn.classList.add("btn-accent");
    btn.classList.toggle("btn-outline", on);
    btn.classList.toggle("btn-stop", on);
    btn.classList.toggle("btn-soft", !on);
    btn.title = on
      ? label
      : `${label}: what the outputs read, into the media folder. Stays on across restarts until stopped.`;
    btn.setAttribute("aria-label", label);
    btn.textContent = on ? "Stop" : "Record";
  }
  // Only while there is an error to look up; Recording settings always has the History.
  document
    .getElementById("pipe-recording-history-btn")
    ?.classList.toggle("hidden", !pipeline.recording?.lastError);
  const badge = document.getElementById("pipe-recording-badge");
  if (!badge) return;
  const model = recordingBadge(pipeline.recording, healthNowMs());
  badge.classList.toggle("hidden", model === null);
  if (!model) return;
  document
    .getElementById("pipe-recording-dot")
    ?.style.setProperty("background-color", statusColor(model.status));
  setInnerText("pipe-recording-text", model.text);
  badge.title = model.title;
}

const VIEW_BUTTONS: Record<View, string> = {
  status: "status-nav-btn",
  logs: "srs-logs-nav-btn",
  media: "media-nav-btn",
  settings: "settings-nav-btn",
};

function setCurrentPage(id: string, current: boolean): void {
  const tab = document.getElementById(id);
  if (current) tab?.setAttribute("aria-current", "page");
  else tab?.removeAttribute("aria-current");
}

export function renderPipelines(): void {
  const selectedId = getUrlParam("p");
  const view = openView();
  for (const [name, id] of Object.entries(VIEW_BUTTONS))
    setCurrentPage(id, view === name);
  setCurrentPage(
    "overview-nav-btn",
    view === null && !state.pipelines.some((p) => p.id === selectedId),
  );
  document
    .getElementById(VIEW_BUTTONS.media)
    ?.classList.toggle("hidden", state.config.backupInputOption === false);
  renderPipelineList();
  renderRejectedPublishes();
  renderPipelineInfo(selectedId);
}

// Publish attempts the server refused (a key with no pipeline, an unrecognized name) and
// play requests over RTMP from outside. Shown apart
// from the pipeline list (below a divider) so it is clear these are not
// pipelines and nothing is being forwarded — an encoder on such a key can look
// healthy on its own side. Hidden when there is nothing recent.
function renderRejectedPublishes(): void {
  const el = document.getElementById("rejected-publishes");
  if (!el) return;
  const rejected = state.rejectedPublishes;
  el.classList.toggle("hidden", rejected.length === 0);
  if (rejected.length === 0) {
    el.innerHTML = "";
    return;
  }
  const rows = rejected
    .map((r) => {
      const via = rejectedVia(r);
      const why = rejectedWhy(r);
      const playBadge =
        r.kind === "play"
          ? `<span class="badge badge-sm badge-warning badge-outline shrink-0">Play request</span>`
          : "";
      const recent = r.lastAttemptAgoMs < 60_000;
      return `<li class="flex flex-col gap-1 py-1.5 ${recent ? "" : "opacity-50"}">
                <div class="flex items-center gap-2">
                    <span class="js-tooltip text-warning shrink-0 inline-flex" tabindex="0">${ICON_WARN}<div class="js-tooltip-content hidden"><div class="text-sm">${escapeHtml(why)}. Nothing is being forwarded.</div></div></span>
                    <span class="font-mono text-sm">${r.reason === "unrecognized" ? "Unrecognized" : escapeHtml(r.label)}</span>
                    <span class="badge badge-sm badge-outline shrink-0">${r.protocol === "srt" ? "SRT" : "RTMP"}</span>
                    ${playBadge}
                    <span class="min-w-0 truncate text-xs text-muted" title="${escapeHtml(via)}">${escapeHtml(via)}</span>
                </div>
                <div class="flex items-center gap-2 pl-5">
                    <span class="badge badge-sm badge-error shrink-0 gap-1 px-2" title="${r.attempts} rejected attempt${r.attempts === 1 ? "" : "s"}">${ICON_CROSS}${r.attempts}</span>
                    <span class="tabular-nums text-xs text-muted">${formatUptime(r.lastAttemptAgoMs)} ago</span>
                </div>
            </li>`;
    })
    .join("");
  el.innerHTML = `<div class="border-base-content/10 border-t pt-2">
        <div class="card-title">Rejected publish attempts</div>
        <div class="mb-1 text-xs text-muted">Not pipelines — nothing here is being forwarded</div>
        <ul>${rows}</ul>
        ${state.rejectedOmitted > 0 ? `<div class="text-xs text-muted">+${state.rejectedOmitted} more</div>` : ""}
    </div>`;
}

// ── Hover tooltips ────────────────────────────────────
//
// Status circles live inside columns with overflow-y-auto (for scrolling long
// pipeline/output lists), which clips any absolutely-positioned popup that
// tries to overflow the column's edge — the popup would show as scroll-clipped
// or blend into the column background instead of floating over neighboring
// columns. Rather than positioning content in place, we reparent the hovered
// element's `.js-tooltip-content` into a single fixed-position portal (see
// #hover-tooltip in index.html) that lives outside all scroll containers, and
// position that portal from the trigger's viewport rect. Trigger elements are
// re-rendered constantly (innerHTML swaps), so this is wired once via
// delegation on `document` rather than per-element listeners.
function initHoverTooltips(): void {
  const portal = document.getElementById("hover-tooltip");
  if (!portal) return;
  let activeTrigger: Element | null = null;

  // A popover, so it shows above an open modal dialog (the SRT bonding details have
  // tooltips of their own); a dialog's top layer would otherwise cover it.
  const hide = (): void => {
    try {
      portal.hidePopover?.();
    } catch {
      /* already hidden */
    }
    portal.classList.add("hidden");
    activeTrigger = null;
  };

  const show = (trigger: Element, content: Element): void => {
    if (!content.innerHTML.trim()) return;
    portal.innerHTML = content.innerHTML;
    portal.classList.remove("hidden");
    try {
      portal.showPopover?.();
    } catch {
      /* already showing */
    }
    const rect = trigger.getBoundingClientRect();
    const pw = portal.offsetWidth;
    const ph = portal.offsetHeight;
    let left = rect.right + 8;
    if (left + pw > window.innerWidth - 8) left = rect.left - pw - 8;
    left = Math.max(8, left);
    const top = Math.max(
      8,
      Math.min(
        rect.top + rect.height / 2 - ph / 2,
        window.innerHeight - ph - 8,
      ),
    );
    portal.style.left = `${left}px`;
    portal.style.top = `${top}px`;
    activeTrigger = trigger;
  };

  document.addEventListener("mouseover", (e) => {
    const trigger = (e.target as Element | null)?.closest?.(".js-tooltip");
    if (!trigger || trigger === activeTrigger) return;
    const content = trigger.querySelector(":scope > .js-tooltip-content");
    if (!content) return;
    show(trigger, content);
  });

  document.addEventListener("mouseout", (e) => {
    const trigger = (e.target as Element | null)?.closest?.(".js-tooltip");
    if (!trigger || trigger !== activeTrigger) return;
    const related = (e as MouseEvent).relatedTarget as Node | null;
    if (related && trigger.contains(related)) return;
    hide();
  });

  // Pipeline/output lists re-render on every poll by swapping innerHTML,
  // which can detach the currently-hovered trigger without ever firing a
  // mouseout — leaving the portal stuck open with stale content. Catch that
  // by checking connectivity whenever the DOM churns.
  new MutationObserver(() => {
    if (activeTrigger && !activeTrigger.isConnected) hide();
  }).observe(document.body, { childList: true, subtree: true });
}

initHoverTooltips();
