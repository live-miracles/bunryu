// Draws the page: which panel shows, and the selected pipeline with its outputs. The left column is
// in pipeline-list.ts and the Overview in overview-view.ts.
import { reprobeInput, updateLayoutOrder } from "../core/api.ts";
import { inputTabView, inputTypeOf, shownInput } from "../core/backup-input.ts";
import { adviceByOutput } from "../core/output-advice.ts";
import {
  matchesOutputFilter,
  noMatchingOutputsText,
  type OutputsFilter,
  outputTabsHtml,
} from "../core/outputs-filter.ts";
import { type PendingOutputs, whilePending } from "../core/pending-outputs.ts";
import { pipelineBusyHint, srtPassphraseResetBlock } from "../core/pipeline.ts";
import { pipelineSummary } from "../core/pipeline-summary.ts";
import {
  outputHasIssue,
  outputIsActive,
  pipelineProblems,
} from "../core/problems.ts";
import { publishRows } from "../core/publish-modes.ts";
import { recordingBadge } from "../core/recording.ts";
import { relayHealth } from "../core/relay-status.ts";
import { healthNowMs, state } from "../core/state.ts";
import { statusColor } from "../core/status.ts";
import {
  copyText,
  escapeHtml,
  getUrlParam,
  setHtmlKeepScroll,
  setInnerText,
} from "../core/utils.ts";
import type { InputProtocol, PipelineView } from "../types.ts";
import { renderBackupHeader, renderSwitcherCard } from "./backup-tabs.ts";
import { renderInputStats } from "./input-stats-view.ts";
import {
  currentLayoutOrder,
  dragCancelled,
  insertAtPointer,
} from "./list-drag.ts";
import { renderMediaView } from "./media.ts";
import { renderMetrics as renderMetricsView } from "./metrics-view.ts";
import { openView, type View } from "./navigation.ts";
import { ICON_COPY_SMALL } from "./output-badges.ts";
import { renderOutputCard } from "./output-card.ts";
import { renderOverview } from "./overview-view.ts";
import {
  renderPipelineList,
  renderRejectedPublishes,
} from "./pipeline-list.ts";
import { renderPreview } from "./preview.ts";
import { renderSharedEncodes } from "./shared-encodes.ts";
import { renderBondedLegs, renderBondingStats } from "./srt-bonding-view.ts";
import { statusMarkHtml } from "./status-mark.ts";
import { renderStatusView } from "./status-view.ts";
import { renderVideoCard } from "./video-input.ts";

declare global {
  interface Window {
    selectPipeline: (id: string | null) => void;
  }
}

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

let draggingOutputEl: HTMLElement | null = null;
// The pipeline the Outputs list's filter was set for, and whether it hides anything.
// The saved order covers every output, so cards cannot be dragged while it does.
let outputsListPipelineId: string | null = null;
let outputsListFiltered = false;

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

// ── Pipeline info (middle column) ─────────────────────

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
  renderDeleteButton(pipeline);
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
                    <button type="button" data-copy-idx="${i}" class="btn btn-xs btn-square ${r.primary ? "btn-accent btn-soft" : "btn-ghost btn-outline"} shrink-0" title="Copy ${r.label.toLowerCase()}" aria-label="Copy ${r.label.toLowerCase()}">${ICON_COPY_SMALL}</button>
                </div>`;
      })
      .join(""),
  );
}

// ── Outputs list (right column) ───────────────────────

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

// Greyed out while an output or shared encode runs, as the server refuses the delete.
function renderDeleteButton(pipeline: PipelineView): void {
  const btn = document.getElementById("pipe-delete-btn");
  if (!btn) return;
  const busy = pipelineBusyHint(pipeline, "Stop all outputs before deleting");
  btn.classList.toggle("btn-disabled", busy !== null);
  btn.classList.toggle("opacity-40", busy !== null);
  btn.title = busy ?? "Delete pipeline";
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
