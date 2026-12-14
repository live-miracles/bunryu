import {
  inputLabel,
  inputTabModels,
  isOnBackup,
  pipelineNotices,
  type SwitcherRow,
  switchControl,
  switcherRow,
} from "../core/backup-input.ts";
import { healthNowMs, state } from "../core/state.ts";
import { statusColor } from "../core/status.ts";
import { escapeHtml, formatUptime } from "../core/utils.ts";
import type { PipelineInput, PipelineView, SwitcherEvent } from "../types.ts";
import { ICON_HISTORY, ICON_RESTART } from "./output-badges.ts";
import { issueLinesHtml, splitDotGradient } from "./status-tooltip.ts";

// The drawing for a pipeline with a backup input: the Main and Backup tabs, the notices under
// them and the Switcher card. What each shows is decided in core/backup-input.ts and by the
// server (ADR 0006); render.ts calls these and handles the clicks they report.

export interface BackupTabHandlers {
  // A tab was clicked.
  selectTab(pipelineId: string, input: PipelineInput): void;
  // "Switch to ..." was clicked on the tab of `to`.
  switchTo(pipelineId: string, to: PipelineInput): void;
}

// The elements that stack in the pipeline column. With backup on the open input's cards come
// first (preview, media, relay, publish) and the pipeline's own after them (Switcher, shared
// encodes), so `order` puts them in that sequence; with it off the markup's own order stands.
const COLUMN_ORDER = [
  "preview-section",
  "input-stats-container",
  "srt-bonding-card",
  "publish-card",
  "switcher-card",
  "shared-encodes-card",
];

function setColumnOrder(backupOn: boolean): void {
  COLUMN_ORDER.forEach((id, index) => {
    const el = document.getElementById(id);
    if (el) el.style.order = backupOn ? String(index + 1) : "";
  });
}

// The "On backup" badge, the tabs, the Switch button and the notices. `shown` is the input
// whose tab is open.
export function renderBackupHeader(
  pipeline: PipelineView,
  shown: PipelineInput,
  handlers: BackupTabHandlers,
): void {
  document
    .getElementById("pipe-on-backup-badge")
    ?.classList.toggle("hidden", !isOnBackup(pipeline));

  const tabs = inputTabModels(pipeline);
  const bar = document.getElementById("input-tabs");
  const list = document.getElementById("input-tab-list");
  const switchBtn = document.getElementById(
    "input-switch-btn",
  ) as HTMLButtonElement | null;
  const notices = document.getElementById("input-notices");
  setColumnOrder(tabs.length > 0);
  if (!bar || !list || !switchBtn || !notices) return;
  bar.classList.toggle("hidden", tabs.length === 0);
  bar.classList.toggle("flex", tabs.length > 0);
  if (tabs.length === 0) {
    notices.classList.add("hidden");
    return;
  }

  list.innerHTML = tabs
    .map((tab) => {
      const active = tab.input === shown;
      // A standby input that is down is grey, not a warning: it is not a Problem.
      const dot = `<span class="status shrink-0" style="background-color: ${statusColor(tab.status)}" aria-hidden="true"></span>`;
      const onAir = tab.onAir
        ? ' <span class="badge badge-xs badge-success">On air</span>'
        : "";
      return `<button type="button" role="tab" aria-selected="${active}" data-input-tab="${tab.input}" class="tab gap-1.5 ${active ? "tab-active" : ""}">${dot}${tab.label}${onAir}</button>`;
    })
    .join("");
  list.onclick = (e) => {
    const tab = (e.target as Element).closest<HTMLElement>("[data-input-tab]");
    const input = tab?.dataset.inputTab;
    if (input === "main" || input === "backup") {
      handlers.selectTab(pipeline.id, input);
    }
  };

  const control = switchControl(
    pipeline,
    shown,
    state.switching.has(pipeline.id),
  );
  switchBtn.classList.toggle("hidden", control === null);
  if (control) {
    switchBtn.textContent = control.label;
    switchBtn.disabled = control.disabledReason !== null;
    switchBtn.title = control.disabledReason ?? "";
    switchBtn.onclick = () => handlers.switchTo(pipeline.id, shown);
  }

  // The server's advice on the pipeline (never a Problem), and that this input has no publisher.
  const lines = pipelineNotices(pipeline).map((message) => ({
    severity: "warning" as const,
    message,
  }));
  const tab = tabs.find((t) => t.input === shown);
  const silent =
    tab && !tab.live
      ? `<div class="text-muted text-xs leading-snug">${inputLabel(shown)} is not publishing. Encoders publish to the URLs below.</div>`
      : "";
  notices.innerHTML = issueLinesHtml(lines) + silent;
  notices.classList.toggle("hidden", lines.length === 0 && silent === "");
}

// Restarting the Switcher cannot be repeated for this long, like a shared encode's Restart.
const RESTART_LOCKOUT_MS = 5000;
const restartedAt = new Map<string, number>();

export function noteSwitcherRestart(pipelineId: string): void {
  restartedAt.set(pipelineId, Date.now());
}

function restartLocked(pipelineId: string): boolean {
  const at = restartedAt.get(pipelineId);
  if (at === undefined) return false;
  if (Date.now() - at >= RESTART_LOCKOUT_MS) {
    restartedAt.delete(pipelineId);
    return false;
  }
  return true;
}

function rowHtml(pipeline: PipelineView, row: SwitcherRow): string {
  const gradient = splitDotGradient(
    statusColor(row.switcher.status),
    statusColor(row.input.status),
  );
  const dot = `<div aria-label="status" title="Left half: the Switcher's FFmpeg. Right half: the on-air input it copies." class="split-dot mx-1" style="background-image: ${gradient}"></div>`;
  const canRestart = row.canRestart && !restartLocked(pipeline.id);
  const restartBtn = `<button class="btn btn-xs btn-square btn-warning btn-outline" data-action="restart-switcher" title="Restart the Switcher. Nothing downstream restarts; viewers see a short freeze." aria-label="Restart"${canRestart ? "" : " disabled"}>${ICON_RESTART}</button>`;
  const badge = (text: string, title: string) =>
    `<span class="badge badge-sm badge-soft whitespace-nowrap" title="${escapeHtml(title)}">${escapeHtml(text)}</span>`;
  const parts: string[] = [];
  if (row.from) {
    parts.push(
      badge(
        `from ${row.from}`,
        "The input the Switcher is copying onto the pipeline's key",
      ),
    );
  }
  if (row.startedAtMs !== null) {
    parts.push(
      `<span class="tabular-nums text-xs text-muted whitespace-nowrap" title="How long this Switcher process has run">${escapeHtml(formatUptime(healthNowMs() - row.startedAtMs))}</span>`,
    );
  }
  const readers = pipeline.input.readers;
  parts.push(
    badge(
      `${readers} ${readers === 1 ? "read" : "reads"}`,
      "Clients reading the pipeline's stream from SRS: its outputs, shared encodes and previews",
    ),
  );
  if (row.failures > 0) {
    parts.push(
      `<span class="badge badge-sm badge-error shrink-0" title="Failures in a row">${row.failures}</span>`,
    );
  }
  const lines = row.idle
    ? '<div class="text-xs leading-snug text-muted">Idle: the on-air input is not publishing.</div>'
    : issueLinesHtml([...row.switcher.issues, ...row.input.issues], true);
  return `<div class="bg-base-100 px-2.5 py-1.5 border border-base-content/10 rounded-lg w-full min-w-0" data-switcher>
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <div class="flex items-center gap-2 shrink-0 font-semibold">${dot}${restartBtn}</div>
            ${parts.join("")}
            <div class="flex items-center gap-1 ml-auto shrink-0">
                <button class="btn btn-xs btn-square btn-ghost" data-action="switcher-history" title="History" aria-label="History">${ICON_HISTORY}</button>
            </div>
        </div>
        ${lines ? `<div class="pl-2 mt-0.5 min-w-0">${lines}</div>` : ""}
    </div>`;
}

// The Switcher card above Shared encodes; hidden without backup.
export function renderSwitcherCard(pipeline: PipelineView): void {
  const card = document.getElementById("switcher-card");
  const rowEl = document.getElementById("switcher-row");
  if (!card || !rowEl) return;
  const row = switcherRow(pipeline);
  card.classList.toggle("hidden", row === null);
  if (!row) return;
  rowEl.innerHTML = rowHtml(pipeline, row);
  rowEl.onclick = (e) => {
    const btn = (e.target as Element).closest<HTMLButtonElement>(
      "[data-action]",
    );
    if (!btn || btn.disabled) return;
    void import("./editor.ts").then((editor) => {
      if (btn.dataset.action === "restart-switcher")
        void editor.confirmRestartSwitcher(pipeline.id);
      else if (btn.dataset.action === "switcher-history")
        void editor.showSwitcherHistory(pipeline.id);
    });
  };
}

const KIND_BADGE: Record<SwitcherEvent["kind"], string> = {
  started: "badge-neutral",
  switched: "badge-info",
  restarted: "badge-neutral",
  stopped: "badge-neutral",
  exited: "badge-error",
  "start-failed": "badge-error",
};

// The Switcher's History: switches, restarts and failures, oldest first.
export function switcherHistoryHtml(history: SwitcherEvent[]): string {
  if (history.length === 0) {
    return '<p class="text-muted text-sm">Nothing recorded yet.</p>';
  }
  return history
    .map((event) => {
      const when = new Date(event.ts).toLocaleString(undefined, {
        hour12: false,
      });
      const input = event.input ? ` ${inputLabel(event.input)}` : "";
      return `<div class="mb-2"><div class="flex items-center gap-2"><span class="text-xs text-muted">${when}</span><span class="badge badge-xs ${KIND_BADGE[event.kind]}">${event.kind}${input}</span></div><div class="text-xs whitespace-pre-wrap break-all">${escapeHtml(event.message)}</div></div>`;
    })
    .join("");
}
