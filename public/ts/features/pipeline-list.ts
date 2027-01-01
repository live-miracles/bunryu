// The left column: the pipeline list with its groups and dragging, and the publish attempts
// the server refused.
import {
  updateLayoutOrder,
  updatePipeline,
  updatePipelineGroups,
} from "../core/api.ts";
import { pipelineBusyHint, reconcileOrder } from "../core/pipeline.ts";
import { pipelineSections } from "../core/pipeline-sections.ts";
import {
  groupProblems,
  pipelineProblems,
  tallyStatuses,
  worstOfTally,
} from "../core/problems.ts";
import { rejectedVia, rejectedWhy } from "../core/rejected.ts";
import { healthNowMs, saveCollapsedGroups, state } from "../core/state.ts";
import {
  escapeHtml,
  formatUptime,
  getUrlParam,
  setBadgeCount,
  setInnerText,
} from "../core/utils.ts";
import type { PipelineGroup, PipelineView } from "../types.ts";
import { onAirBadgeHtml } from "./backup-tabs.ts";
import {
  currentLayoutOrder,
  dragCancelled,
  insertAtPointer,
} from "./list-drag.ts";
import {
  ICON_COPY_SMALL,
  ICON_HISTORY,
  ICON_PENCIL,
  ICON_TRASH,
} from "./output-badges.ts";
import { renderStatusTooltip, splitDotHtml } from "./status-tooltip.ts";

function statusBadge(n: number, cls: string): string {
  return n > 0 ? `<div class="badge badge-sm ${cls} px-2">${n}</div>` : "";
}

let draggingPipelineEl: HTMLElement | null = null;
let draggingGroupEl: HTMLElement | null = null;
// Updated on every dragover while a pipeline is being dragged, to whichever
// group (or 'ungrouped') the cursor is currently over — read once at dragend
// to decide whether the pipeline's group membership actually changed.
let currentDropGroupKey: string | null = null;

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

const ICON_PASTE = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/></svg>`;

export function renderPipelineList(): void {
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
                <button class="btn btn-xs btn-square btn-ghost js-copy-group ${empty ? "btn-disabled opacity-40" : ""}" data-group-id="${group.id}" title="${empty ? "No pipelines to copy" : "Copy the group's pipelines to clipboard"}" aria-label="Copy the pipelines of group ${name}">${ICON_COPY_SMALL}</button>
                <button class="btn btn-xs btn-square btn-ghost js-paste-group" data-group-id="${group.id}" title="Add the pipelines on the clipboard to this group" aria-label="Add the pipelines on the clipboard to group ${name}">${ICON_PASTE}</button>
                <button class="btn btn-xs btn-square btn-ghost js-edit-group" data-group-id="${group.id}" title="Rename group" aria-label="Rename group ${name}">${ICON_PENCIL}</button>
                <button class="btn btn-xs btn-square btn-ghost text-error js-delete-group" data-group-id="${group.id}" title="Delete group" aria-label="Delete group ${name}">${ICON_TRASH}</button>
            </div>
        </div>
    </li>`;
}

const ICON_WARN = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`;
const ICON_CROSS = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;

// Publish attempts the server refused (a key with no pipeline, an unrecognized name) and
// play requests over RTMP from outside. Shown apart
// from the pipeline list (below a divider) so it is clear these are not
// pipelines and nothing is being forwarded — an encoder on such a key can look
// healthy on its own side. Hidden when there is nothing recent.
export function renderRejectedPublishes(): void {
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
