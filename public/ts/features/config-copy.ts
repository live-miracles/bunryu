import * as api from "../core/api.ts";
import {
  type ConfigPastePlan,
  type ConfigPasteResult,
  type ConfigPayload,
  configPasteMessage,
  configPasteSummary,
  configToCopy,
  type ExistingPipeline,
  groupPasteSummary,
  groupToCopy,
  parseConfigPayload,
  pastedInputsOf,
  planConfigPaste,
  planGroupPaste,
  planHasWork,
} from "../core/config-payload.ts";
import { pipelineBusyHint } from "../core/pipeline.ts";
import { state, videoEncodings } from "../core/state.ts";
import {
  confirmDialog,
  copyText,
  readClipboard,
  showNotice,
  withBusy,
} from "../core/utils.ts";
import { refreshAfterMutation } from "./dashboard.ts";

// Settings' Copy / Paste configuration and a group's own Copy / Paste: groups, pipelines and
// outputs to the clipboard, and from the clipboard into this instance
// (see core/config-payload.ts).

function groupsInOrder() {
  return [...(state.config.groups ?? [])].sort(
    (a, b) => a.position - b.position,
  );
}

export async function copyConfig(): Promise<void> {
  const config = configToCopy(groupsInOrder(), state.pipelines);
  await copyText(JSON.stringify(config, null, 2));
}

export async function copyGroup(groupId: number): Promise<void> {
  const group = groupsInOrder().find((g) => g.id === groupId);
  if (!group) return;
  const config = groupToCopy(group, state.pipelines);
  await copyText(JSON.stringify(config, null, 2));
}

function existingPipelines(): ExistingPipeline[] {
  return state.pipelines.map((p) => ({
    id: p.id,
    name: p.name,
    groupId: p.groupId,
    urls: p.outs.map((o) => o.url),
    ...pastedInputsOf(p),
    inUse: pipelineBusyHint(p, "in use") !== null,
  }));
}

async function readConfig(): Promise<ConfigPayload | null> {
  const text = await readClipboard();
  if (text === null) return null;
  const parsed = parseConfigPayload(text, videoEncodings());
  if ("error" in parsed) {
    api.showError(parsed.error);
    return null;
  }
  return parsed.config;
}

function showNothingToDo(plan: ConfigPastePlan): void {
  const message = configPasteMessage({
    ...emptyResult(),
    outputsSkipped: plan.pipelines.reduce(
      (sum, p) => sum + p.skippedOutputs,
      0,
    ),
    inputsSkipped: plan.pipelines.filter((p) => p.inputsSkipped).length,
  });
  showNotice(message.text, "warning");
}

// Adds what the clipboard has and this instance lacks; nothing that exists is changed except
// that a pipeline with no group gets the pasted one and an idle pipeline gets the pasted
// input settings, so it works while outputs run (a pipeline whose outputs are in use keeps its
// settings, and the message says so). It asks first, with the counts.
export async function pasteConfig(btn: HTMLButtonElement): Promise<void> {
  const config = await readConfig();
  if (!config) return;
  const plan = planConfigPaste(config, {
    groups: state.config.groups ?? [],
    pipelines: existingPipelines(),
  });
  if ("error" in plan) {
    api.showError(plan.error);
    return;
  }
  if (!planHasWork(plan)) {
    showNothingToDo(plan);
    return;
  }
  const confirmed = await confirmDialog({
    title: "Paste configuration?",
    message: configPasteSummary(plan),
    confirmLabel: "Paste",
  });
  if (confirmed) await withBusy(btn, () => applyPlan(plan));
}

// The sidebar is drawn again at every poll, which gives a group's Paste button back while a
// paste is still running: this refuses a second one.
let pastingIntoGroup = false;

// Adds the clipboard's pipelines to one group. It asks first, naming them, as it can create
// many pipelines at once and in the wrong group.
export async function pasteIntoGroup(groupId: number): Promise<void> {
  const group = groupsInOrder().find((g) => g.id === groupId);
  if (!group || pastingIntoGroup) return;
  pastingIntoGroup = true;
  try {
    const config = await readConfig();
    if (!config) return;
    if (config.pipelines.length === 0) {
      api.showError("No pipelines found in clipboard.");
      return;
    }
    const plan = planGroupPaste(config, group, existingPipelines());
    if (!planHasWork(plan)) {
      showNothingToDo(plan);
      return;
    }
    const confirmed = await confirmDialog({
      title: `Paste into "${group.name}"?`,
      message: groupPasteSummary(plan),
      confirmLabel: "Paste",
    });
    if (confirmed) await applyPlan(plan, group.id);
  } finally {
    pastingIntoGroup = false;
  }
}

// The server answers one pipeline at a time, so a step it refuses is counted and shown and
// the rest go on. `into` is the group of a group's Paste, by id, as two groups may have one
// name.
async function applyPlan(plan: ConfigPastePlan, into?: number): Promise<void> {
  const result = emptyResult();
  // Every group is made first, in one save: the server replaces the whole list, so this
  // sends the groups that exist as well, which keeps their ids.
  const groupIds = new Map(
    (state.config.groups ?? []).map((g) => [g.name.trim().toLowerCase(), g.id]),
  );
  if (plan.newGroups.length > 0) {
    const saved = await api.updatePipelineGroups([
      ...groupsInOrder().map((g) => ({ id: g.id, name: g.name })),
      ...plan.newGroups.map((name) => ({ name })),
    ]);
    if (!saved) return;
    state.config.groups = saved.groups;
    for (const g of saved.groups)
      groupIds.set(g.name.trim().toLowerCase(), g.id);
    result.groupsCreated = plan.newGroups.length;
  }
  const groupId = (name: string | null) =>
    name === null
      ? null
      : (into ?? groupIds.get(name.trim().toLowerCase()) ?? null);

  for (const item of plan.pipelines) {
    let pipelineId = item.existingId;
    if (pipelineId === null) {
      const created = await api.createPipeline({
        name: item.name,
        groupId: groupId(item.setGroup),
        ...(item.inputs && { inputs: item.inputs }),
      });
      if (!created) {
        result.failed++;
        continue;
      }
      pipelineId = String(created.id);
      result.pipelinesCreated++;
    } else if (item.setGroup !== null) {
      const grouped = await api.updatePipeline(pipelineId, {
        groupId: groupId(item.setGroup),
      });
      if (grouped) result.pipelinesGrouped++;
      else result.failed++;
    }
    if (item.existingId !== null && item.inputs !== null) {
      const saved = await api.updatePipeline(pipelineId, item.inputs);
      if (saved) result.inputsChanged++;
      else result.failed++;
    }
    if (item.inputsSkipped) result.inputsSkipped++;
    result.outputsSkipped += item.skippedOutputs;
    if (item.outputs.length > 0) {
      const added = await api.createOutputsBulk(pipelineId, item.outputs);
      if (added) result.outputsAdded += item.outputs.length;
      else result.failed++;
    }
  }
  await refreshAfterMutation();
  const message = configPasteMessage(result);
  showNotice(message.text, message.tone);
}

function emptyResult(): ConfigPasteResult {
  return {
    groupsCreated: 0,
    pipelinesCreated: 0,
    pipelinesGrouped: 0,
    outputsAdded: 0,
    outputsSkipped: 0,
    inputsChanged: 0,
    inputsSkipped: 0,
    failed: 0,
  };
}
