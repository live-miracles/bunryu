import type {
  InputProtocol,
  InputSettings,
  VideoMode,
  VideoSettings,
} from "../types.ts";
import { MAX_NAME_LENGTH, nameProblem } from "./name.ts";
import {
  completeOutputs,
  type OutputPayloadFields,
  outputsToCopy,
  type PastedOutput,
  parseOutputItems,
  splitNewOutputs,
} from "./output-payload.ts";

// What the sidebar's Copy / Paste configuration buttons put on the clipboard and read back: the
// groups and every pipeline with its group and outputs, to set up another Bunryu instance.
// Stream keys are not part of it: each instance has its own, and a pasted pipeline takes one
// of the target's. Pure: the dashboard feature does the calls.

// The same bound the server enforces on the number of groups.
export const MAX_PIPELINE_GROUPS = 50;

// The input settings and the video input are what a paste sets on a pipeline.
export type PastedInputs = InputSettings & VideoSettings;

// The input settings are copied, the video input too; which input is on air is not (a paste
// starts on main). The other server shows "video missing" until it has the file.
export interface ConfigPipeline extends PastedInputs {
  name: string;
  group: string | null;
  outputs: PastedOutput[];
}

export interface ConfigPayload {
  groups: string[];
  pipelines: ConfigPipeline[];
}

// Only the input settings of what may hold more; with backup off the backup type is main's.
export const inputSettingsOf = (p: InputSettings): InputSettings => ({
  mainType: p.mainType,
  backup: p.backup,
  backupType: p.backup ? p.backupType : p.mainType,
  autoSwitch: p.backup && p.autoSwitch,
});

const NO_VIDEO: VideoSettings = {
  video: null,
  videoMode: "loop",
  videoStartSec: 0,
};

// The input settings and the video input; there is no video input with backup off.
export const pastedInputsOf = (p: PastedInputs): PastedInputs => ({
  ...inputSettingsOf(p),
  ...(p.backup
    ? {
        video: p.video,
        videoMode: p.videoMode,
        videoStartSec: p.videoStartSec,
      }
    : NO_VIDEO),
});

const key = (name: string) => name.trim().toLowerCase();

export interface CopyablePipeline extends PastedInputs {
  name: string;
  groupId: number | null;
  outs: readonly OutputPayloadFields[];
}

// The groups in their sidebar order and the pipelines with the group's name; shared encodes
// are left out like in a pipeline's own Copy.
export function configToCopy(
  groups: readonly { id: number; name: string; position: number }[],
  pipelines: readonly CopyablePipeline[],
): ConfigPayload {
  const ordered = [...groups].sort((a, b) => a.position - b.position);
  const nameOf = new Map(ordered.map((g) => [g.id, g.name]));
  return {
    groups: ordered.map((g) => g.name),
    pipelines: pipelines.map((p) => ({
      name: p.name,
      group: p.groupId === null ? null : (nameOf.get(p.groupId) ?? null),
      ...pastedInputsOf(p),
      outputs: outputsToCopy(p.outs),
    })),
  };
}

// One group and its pipelines, in the same form, so Settings' Paste takes it too.
export function groupToCopy(
  group: { id: number; name: string; position: number },
  pipelines: readonly CopyablePipeline[],
): ConfigPayload {
  return configToCopy(
    [group],
    pipelines.filter((p) => p.groupId === group.id),
  );
}

function parseLabel(
  value: unknown,
  what: string,
): { name: string } | { error: string } {
  if (typeof value !== "string" || !value.trim()) {
    return { error: `Each ${what} must have a non-empty name.` };
  }
  const name = value.trim();
  const problem = nameProblem(name);
  if (problem) return { error: `A ${what} name ${problem}.` };
  return { name };
}

// A true or false setting, false when the copy leaves it out.
function parseSetting(
  value: unknown,
  pipeline: string,
): boolean | { error: string } {
  if (value === undefined) return false;
  if (typeof value === "boolean") return value;
  return {
    error: `The input settings of "${pipeline}" must be true or false.`,
  };
}

function parseInputType(
  value: unknown,
  pipeline: string,
): InputProtocol | { error: string } {
  if (value === "srt" || value === "rtmp") return value;
  return {
    error:
      value === undefined
        ? `The configuration does not say the input types of "${pipeline}" (mainType and backupType, "srt" or "rtmp"): it was copied from an older version. Copy it again from an updated server, or add them.`
        : `The input types of "${pipeline}" must be "srt" or "rtmp".`,
  };
}

const isVideoMode = (value: unknown): value is VideoMode =>
  value === "loop" || value === "once";

// The video input of a pasted pipeline; none when the copy leaves it out (an older version).
// The server checks the file name.
function parseVideo(
  item: Record<string, unknown>,
  pipeline: string,
): VideoSettings | { error: string } {
  const { video = null, videoMode = "loop", videoStartSec = 0 } = item;
  if (
    (video !== null && (typeof video !== "string" || !video)) ||
    !isVideoMode(videoMode) ||
    typeof videoStartSec !== "number" ||
    !Number.isInteger(videoStartSec) ||
    videoStartSec < 0
  ) {
    return {
      error: `The video input of "${pipeline}" must be a file name or null, "loop" or "once", and a start time in whole seconds.`,
    };
  }
  return { video, videoMode, videoStartSec };
}

export function parseConfigPayload(
  text: string,
  encodings: readonly string[],
): { config: ConfigPayload } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "Clipboard content is not valid JSON." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      error: "Expected a configuration copied with Copy configuration.",
    };
  }
  const { groups: rawGroups, pipelines: rawPipelines } = parsed as Record<
    string,
    unknown
  >;
  if (!Array.isArray(rawPipelines)) {
    return {
      error: "Expected a configuration copied with Copy configuration.",
    };
  }
  if (rawGroups !== undefined && !Array.isArray(rawGroups)) {
    return { error: "The configuration groups must be a list." };
  }

  // Group names in order; a pipeline's group that is not listed is added after them.
  const groups: string[] = [];
  const seenGroups = new Set<string>();
  const addGroup = (name: string) => {
    if (seenGroups.has(key(name))) return;
    seenGroups.add(key(name));
    groups.push(name);
  };
  for (const raw of rawGroups ?? []) {
    const group = parseLabel(raw, "group");
    if ("error" in group) return group;
    addGroup(group.name);
  }

  const pipelines: ConfigPipeline[] = [];
  const seenPipelines = new Set<string>();
  for (const raw of rawPipelines) {
    if (!raw || typeof raw !== "object")
      return { error: "Invalid pipeline in clipboard." };
    const item = raw as Record<string, unknown>;
    const name = parseLabel(item.name, "pipeline");
    if ("error" in name) return name;
    if (seenPipelines.has(key(name.name))) {
      return {
        error: `The pipeline "${name.name}" is in the clipboard twice.`,
      };
    }
    seenPipelines.add(key(name.name));

    let group: string | null = null;
    if (item.group !== undefined && item.group !== null) {
      const parsedGroup = parseLabel(item.group, "group");
      if ("error" in parsedGroup) return parsedGroup;
      group = parsedGroup.name;
      addGroup(group);
    }
    const backup = parseSetting(item.backup, name.name);
    if (typeof backup !== "boolean") return backup;
    const autoSwitch = parseSetting(item.autoSwitch, name.name);
    if (typeof autoSwitch !== "boolean") return autoSwitch;
    const mainType = parseInputType(item.mainType, name.name);
    if (typeof mainType !== "string") return mainType;
    const backupType = parseInputType(item.backupType, name.name);
    if (typeof backupType !== "string") return backupType;
    const video = parseVideo(item, name.name);
    if ("error" in video) return video;
    if (item.outputs !== undefined && !Array.isArray(item.outputs)) {
      return { error: `The outputs of "${name.name}" must be a list.` };
    }
    const outputs = parseOutputItems(
      (item.outputs as unknown[] | undefined) ?? [],
      encodings,
    );
    if ("error" in outputs)
      return { error: `Pipeline "${name.name}": ${outputs.error}` };
    pipelines.push({
      name: name.name,
      group,
      ...pastedInputsOf({ mainType, backup, backupType, autoSwitch, ...video }),
      outputs: outputs.outputs,
    });
  }
  if (pipelines.length === 0 && groups.length === 0) {
    return { error: "No pipelines or groups found in clipboard." };
  }
  return { config: { groups, pipelines } };
}

export interface ExistingPipeline extends PastedInputs {
  id: string;
  name: string;
  groupId: number | null;
  // The destinations it has already.
  urls: readonly string[];
  // An output of it is in use (the server then refuses to change its input settings).
  inUse: boolean;
}

export interface PipelinePastePlan {
  name: string;
  // The pipeline it adds to, or null when it is created.
  existingId: string | null;
  // The group to put it in: a new pipeline's own, or the group of an existing one that has
  // none. Null leaves it as it is (an existing pipeline in a group keeps that group).
  setGroup: string | null;
  // The input settings and video input to give it: a new pipeline's own, or those of an
  // existing one that has others and no output in use. Null leaves them as they are.
  inputs: PastedInputs | null;
  // An existing pipeline has other settings but outputs in use, so they were not applied.
  inputsSkipped: boolean;
  outputs: OutputPayloadFields[];
  skippedOutputs: number;
}

export interface ConfigPastePlan {
  newGroups: string[];
  pipelines: PipelinePastePlan[];
}

function pipelinesByName(pipelines: readonly ExistingPipeline[]) {
  const byName = new Map<string, ExistingPipeline>();
  for (const p of pipelines)
    if (!byName.has(key(p.name))) byName.set(key(p.name), p);
  return byName;
}

// The plan for a pasted pipeline that is one this instance already has.
function mergePlan(
  match: ExistingPipeline,
  pasted: ConfigPipeline,
): PipelinePastePlan {
  const { fresh, skipped } = splitNewOutputs(match.urls, pasted.outputs);
  const differs =
    match.mainType !== pasted.mainType ||
    match.backup !== pasted.backup ||
    match.backupType !== pasted.backupType ||
    match.autoSwitch !== pasted.autoSwitch ||
    match.video !== pasted.video ||
    match.videoMode !== pasted.videoMode ||
    match.videoStartSec !== pasted.videoStartSec;
  return {
    name: match.name,
    existingId: match.id,
    setGroup: match.groupId === null ? pasted.group : null,
    inputs: differs && !match.inUse ? pastedInputsOf(pasted) : null,
    inputsSkipped: differs && match.inUse,
    outputs: completeOutputs(fresh, match.urls.length),
    skippedOutputs: skipped.length,
  };
}

function createPlan(
  name: string,
  group: string | null,
  pasted: ConfigPipeline,
): PipelinePastePlan {
  return {
    name,
    existingId: null,
    setGroup: group,
    inputs: pastedInputsOf(pasted),
    inputsSkipped: false,
    outputs: completeOutputs(pasted.outputs, 0),
    skippedOutputs: 0,
  };
}

// What a paste does on this instance. Groups and pipelines are matched by name, ignoring
// case. An existing pipeline gets the pasted outputs it does not have yet (the same rule as
// pasting outputs into a pipeline), a group only when it has none, and the pasted backup input
// settings unless an output of it is in use; a pipeline that is not here is created.
export function planConfigPaste(
  config: ConfigPayload,
  existing: {
    groups: readonly { id: number; name: string }[];
    pipelines: readonly ExistingPipeline[];
  },
): ConfigPastePlan | { error: string } {
  const haveGroup = new Set(existing.groups.map((g) => key(g.name)));
  const newGroups = config.groups.filter((g) => !haveGroup.has(key(g)));
  if (existing.groups.length + newGroups.length > MAX_PIPELINE_GROUPS) {
    return {
      error: `Pasting would make ${existing.groups.length + newGroups.length} groups; at most ${MAX_PIPELINE_GROUPS} are allowed.`,
    };
  }

  const byName = pipelinesByName(existing.pipelines);
  const pipelines = config.pipelines.map((pasted) => {
    const match = byName.get(key(pasted.name));
    return match
      ? mergePlan(match, pasted)
      : createPlan(pasted.name, pasted.group, pasted);
  });
  return { newGroups, pipelines };
}

// "Name (3)" is number 3 of "Name"; a name without one is number 1. Four digits or more are a
// year or the like, part of the name.
function splitNumber(name: string): { base: string; n: number } {
  const match = /^(.*\S) \((\d{1,3})\)$/.exec(name);
  return match ? { base: match[1], n: Number(match[2]) } : { base: name, n: 1 };
}

// "Name (n)", cut so that it stays within the name limit.
function numberedName(base: string, n: number): string {
  const suffix = ` (${n})`;
  return base.slice(0, MAX_NAME_LENGTH - suffix.length).trimEnd() + suffix;
}

// Whether `p` is what an earlier paste of `pasted` made: its name with a higher number, and a
// destination in common (or no outputs on either). The destination keeps a pipeline that is
// only named alike, such as "Hall (2)" beside "Hall (1)", apart.
function isEarlierCopy(p: ExistingPipeline, pasted: ConfigPipeline): boolean {
  const { base, n } = splitNumber(pasted.name);
  const number = splitNumber(p.name).n;
  if (number <= n || key(numberedName(base, number)) !== key(p.name))
    return false;
  if (pasted.outputs.length === 0) return p.urls.length === 0;
  const urls = new Set(p.urls.map((url) => url.trim()));
  return pasted.outputs.some((o) => urls.has(o.url.trim()));
}

// What pasting into one group does: every pasted pipeline ends up in that group, whatever
// group it was copied from. One the group already has (the same name, or an earlier paste's
// numbered copy) gets what it lacks, and no two pasted ones are matched with the same
// pipeline. Any other is created; names are unique on an instance, so if its name is taken it
// gets the next free number.
export function planGroupPaste(
  config: ConfigPayload,
  group: { id: number; name: string },
  existing: readonly ExistingPipeline[],
): ConfigPastePlan {
  const byName = pipelinesByName(existing);
  const members = existing.filter((p) => p.groupId === group.id);
  // Every pipeline with its own name in the group first, so that no copy takes its place.
  const sameName = config.pipelines.map((pasted) =>
    members.find((p) => key(p.name) === key(pasted.name)),
  );
  const matched = new Set(sameName);
  // A pasted name that is free stays with the pipeline that has it.
  const taken = new Set([
    ...byName.keys(),
    ...config.pipelines.map((p) => key(p.name)),
  ]);
  const pipelines = config.pipelines.map((pasted, i) => {
    const match =
      sameName[i] ??
      members.find((p) => !matched.has(p) && isEarlierCopy(p, pasted));
    if (match) {
      matched.add(match);
      return mergePlan(match, pasted);
    }
    if (!byName.has(key(pasted.name)))
      return createPlan(pasted.name, group.name, pasted);
    const { base, n } = splitNumber(pasted.name);
    let next = n + 1;
    while (taken.has(key(numberedName(base, next)))) next++;
    const name = numberedName(base, next);
    taken.add(key(name));
    return createPlan(name, group.name, pasted);
  });
  return { newGroups: [], pipelines };
}

// Whether the plan changes anything.
export function planHasWork(plan: ConfigPastePlan): boolean {
  return (
    plan.newGroups.length > 0 ||
    plan.pipelines.some(
      (p) =>
        p.existingId === null ||
        p.setGroup !== null ||
        p.inputs !== null ||
        p.outputs.length > 0,
    )
  );
}

// What a group's Paste asks before doing it.
export function groupPasteSummary(plan: ConfigPastePlan): string {
  const names = (list: readonly PipelinePastePlan[]) =>
    list.map((p) => `"${p.name}"`).join(", ");
  const created = plan.pipelines.filter((p) => p.existingId === null);
  const updated = plan.pipelines.filter(
    (p) => p.existingId !== null && (p.outputs.length > 0 || p.inputs !== null),
  );
  const lines: string[] = [];
  if (created.length > 0) lines.push(`New pipelines: ${names(created)}.`);
  if (updated.length > 0)
    lines.push(`Added to pipelines already here: ${names(updated)}.`);
  return lines.join("\n");
}

function n(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

// What Settings' Paste asks before doing it: counts, as it can hold every pipeline of a server.
export function configPasteSummary(plan: ConfigPastePlan): string {
  const existing = plan.pipelines.filter((p) => p.existingId !== null);
  const added = [
    { count: plan.newGroups.length, noun: "group" },
    { count: plan.pipelines.length - existing.length, noun: "pipeline" },
    {
      count: plan.pipelines.reduce((sum, p) => sum + p.outputs.length, 0),
      noun: "output",
    },
  ]
    .filter(({ count }) => count > 0)
    .map(({ count, noun }) => n(count, noun));
  const grouped = existing.filter((p) => p.setGroup !== null).length;
  const changed = existing.filter((p) => p.inputs !== null).length;
  const lines: string[] = [];
  if (added.length > 0) lines.push(`Add ${added.join(", ")}.`);
  if (grouped > 0) lines.push(`Put ${n(grouped, "pipeline")} in a group.`);
  if (changed > 0)
    lines.push(`Change the input settings of ${n(changed, "pipeline")}.`);
  return lines.join("\n");
}

export interface ConfigPasteResult {
  groupsCreated: number;
  pipelinesCreated: number;
  pipelinesGrouped: number;
  outputsAdded: number;
  outputsSkipped: number;
  // Existing pipelines whose input settings were changed, and those left as they were
  // because an output of theirs is in use.
  inputsChanged: number;
  inputsSkipped: number;
  // Steps the server refused (its message was shown).
  failed: number;
}

// What the operator is told once a paste is done: a warning when anything was skipped or
// failed. A new pipeline has a stream key of its own, which its encoder has to be given.
export function configPasteMessage(r: ConfigPasteResult): {
  text: string;
  tone: "success" | "warning";
} {
  const done: string[] = [];
  if (r.pipelinesCreated > 0)
    done.push(`created ${n(r.pipelinesCreated, "pipeline")}`);
  if (r.groupsCreated > 0) done.push(`created ${n(r.groupsCreated, "group")}`);
  if (r.pipelinesGrouped > 0)
    done.push(`put ${n(r.pipelinesGrouped, "pipeline")} in a group`);
  if (r.inputsChanged > 0)
    done.push(
      `changed the input settings of ${n(r.inputsChanged, "pipeline")}`,
    );
  if (r.outputsAdded > 0) done.push(`added ${n(r.outputsAdded, "output")}`);
  const parts = [
    done.length > 0 ? `Pasted: ${done.join(", ")}.` : "Nothing was added.",
  ];
  if (r.outputsSkipped > 0) {
    parts.push(
      `Skipped ${n(r.outputsSkipped, "output")} with a destination the pipeline already uses.`,
    );
  }
  if (r.inputsSkipped > 0) {
    parts.push(
      `Left the input settings of ${n(r.inputsSkipped, "pipeline")} as it is because ${r.inputsSkipped === 1 ? "its outputs are" : "their outputs are"} in use; stop them and paste again.`,
    );
  }
  if (r.pipelinesCreated > 0) {
    parts.push("Each new pipeline has a stream key of its own.");
  }
  if (r.failed > 0) parts.push(`${n(r.failed, "step")} failed.`);
  const warn = r.outputsSkipped > 0 || r.inputsSkipped > 0 || r.failed > 0;
  return { text: parts.join(" "), tone: warn ? "warning" : "success" };
}
