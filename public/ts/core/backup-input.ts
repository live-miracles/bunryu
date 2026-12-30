import type {
  InputProtocol,
  InputSettings,
  OnAirInput,
  PipelineInput,
  PipelineView,
  StatusVerdict,
} from "../types.ts";
import type { InputStatus } from "./status.ts";

// The stream name an encoder publishes a pipeline's main or backup input to (the server's
// inputStreamName): the pipeline's plain `<key>` or `back_<key>`.
export function inputStreamName(
  streamKey: string,
  input: PipelineInput,
): string {
  return input === "main" ? streamKey : `back_${streamKey}`;
}

// The type of one input: the protocol it is read over (the server's inputTypeOf).
export const inputTypeOf = (
  settings: Pick<InputSettings, "mainType" | "backupType">,
  input: PipelineInput,
): InputProtocol =>
  input === "main" ? settings.mainType : settings.backupType;

// The types of the inputs that can feed the pipeline: the Backup's only with backup on.
export const inputTypesOf = (
  settings: Pick<InputSettings, "backup" | "mainType" | "backupType">,
): InputProtocol[] =>
  settings.backup
    ? [settings.mainType, settings.backupType]
    : [settings.mainType];

// The live input on air: null while the video is (the server's onAirLiveInput).
export const onAirLiveInput = (
  pipeline: Pick<PipelineView, "backup" | "onAir">,
): PipelineInput | null =>
  !pipeline.backup
    ? "main"
    : pipeline.onAir === "video"
      ? null
      : pipeline.onAir;

// The type of the input the pipeline's outputs read (the server's onAirInputType). The video
// is published as the Switcher stream was before it, which this page does not see: Main's
// type stands in, as it does on the server before the first switch.
export const onAirInputType = (
  pipeline: Pick<PipelineView, "mainType" | "backupType" | "backup" | "onAir">,
): InputProtocol => inputTypeOf(pipeline, onAirLiveInput(pipeline) ?? "main");

// What the dashboard draws for a pipeline with a backup input (see GLOSSARY.md): the Main,
// Backup and Video tabs, the badge, the Input column. The server decides every status and sentence
// (ADR 0006); these rules only choose which of its answers a view shows. Pure, no DOM.

const LABELS: Record<OnAirInput, string> = {
  main: "Main",
  backup: "Backup",
  video: "Video",
};
const ORDER: readonly OnAirInput[] = ["main", "backup", "video"];

export const inputLabel = (input: OnAirInput): string => LABELS[input];

// The badge of a pipeline whose outputs are not fed by Main, else null.
export function onAirBadge(
  pipeline: Pick<PipelineView, "backup" | "onAir">,
): { text: string; title: string } | null {
  if (!pipeline.backup || pipeline.onAir === "main") return null;
  return pipeline.onAir === "backup"
    ? { text: "On backup", title: "The outputs are fed by the Backup input" }
    : { text: "On video", title: "The outputs are fed by the video input" };
}

export interface InputTabModel {
  input: OnAirInput;
  label: string;
  onAir: boolean;
  // The input has a publisher; for the video, its file is in the media folder.
  live: boolean;
  // The server's verdict on this input alone, without the pipeline's alerts.
  status: InputStatus;
}

// The video tab's state. On air it shows the pipeline's own verdict; off air it is grey, and
// a missing file is a notice (pipelineNotices), never a status.
function videoTabModel(pipeline: PipelineView): InputTabModel {
  const onAir = pipeline.onAir === "video";
  return {
    input: "video",
    label: LABELS.video,
    onAir,
    live: pipeline.video !== null && !pipeline.videoMissing,
    status: onAir ? pipeline.input.verdict.status : "off",
  };
}

// The three tabs of a pipeline with backup on, in order; none without backup.
export function inputTabModels(pipeline: PipelineView): InputTabModel[] {
  const tabs = pipeline.backup ? pipeline.inputTabs : null;
  if (!tabs) return [];
  return ORDER.map((input) =>
    input === "video"
      ? videoTabModel(pipeline)
      : {
          input,
          label: LABELS[input],
          onAir: pipeline.onAir === input,
          live: tabs[input].input.connected,
          status: tabs[input].input.verdict.status,
        },
  );
}

// The input whose tab is open: the one the operator picked, else the on-air one. Without
// backup there is only the pipeline's own input.
export function shownInput(
  pipeline: PipelineView,
  chosen: OnAirInput | undefined,
): OnAirInput {
  if (!pipeline.backup) return "main";
  return chosen ?? pipeline.onAir;
}

// The pipeline as the tab of `input` shows it: that input's own media and relay blocks in place
// of the pipeline's (which are the on-air encoder's), and the name and URLs encoders publish it
// to. The pipeline's alerts (the input's own checks, the relay's, the Switcher's) and the
// verdict that includes them describe the on-air input, so only its tab keeps them; a
// standby input shows its own verdict alone. The video has no encoder: its tab is the
// pipeline while it is on air (the server reads the video's probe into the pipeline's input),
// and nothing live when it is not.
export function inputTabView(
  pipeline: PipelineView,
  input: OnAirInput,
): PipelineView {
  if (input === "video") {
    if (!pipeline.backup || pipeline.onAir === "video") return pipeline;
    return {
      ...pipeline,
      input: { ...pipeline.input, connected: false, alerts: [], verdict: GREY },
      alerts: [],
    };
  }
  const tab = pipeline.backup ? pipeline.inputTabs?.[input] : undefined;
  if (!tab) return pipeline;
  const urls = pipeline.inputs[input];
  const onAir = input === pipeline.onAir;
  return {
    ...pipeline,
    input: onAir
      ? {
          ...tab.input,
          alerts: pipeline.input.alerts,
          verdict: pipeline.input.verdict,
        }
      : tab.input,
    srtBonding: tab.srtBonding,
    alerts: onAir ? pipeline.alerts : [],
    // Encoders publish to this input's own name and URLs.
    streamKey: inputStreamName(pipeline.streamKey, input),
    rtmpPublishUrl: urls.rtmpPublishUrl,
    srtPublishUrl: urls.srtPublishUrl,
  };
}

// What a window about one input calls it: "Hall (Backup)", or the pipeline's name without backup.
export const inputTitle = (
  pipeline: Pick<PipelineView, "name" | "backup">,
  input: OnAirInput,
): string =>
  pipeline.backup ? `${pipeline.name} (${LABELS[input]})` : pipeline.name;

export interface InputLine {
  // The pipeline as this line's input shows it (inputTabView): that input's own media, relay
  // block and verdict. The pipeline itself without backup.
  view: PipelineView;
  // "Main", "Backup" or "Video" for a pipeline with backup on; null without.
  label: string | null;
  // The line the pipeline's own advice and outputs belong to: the on-air input, or the only
  // input.
  onAir: boolean;
  status: InputStatus;
  // The Overview's Type: the input's type, "Bonded" while a bonded group feeds it, or "File".
  type: string;
  // The pipeline-level advice (pipelineNotices), on the on-air line only.
  notices: string[];
}

function typeLabel(view: PipelineView, input: OnAirInput): string {
  if (input === "video") return "File";
  if (inputTypeOf(view, input) === "rtmp") return "RTMP";
  return view.input.connected && view.srtBonding.input.bonded
    ? "Bonded"
    : "SRT";
}

// The lines of the Overview's inputs table for a pipeline: one without backup, Main and Backup
// with it, and Video when one is chosen or on air. The pipeline's name cell spans them.
export function inputLines(pipeline: PipelineView): InputLine[] {
  const tabs = inputTabModels(pipeline).filter(
    (tab) => tab.input !== "video" || tab.onAir || pipeline.video !== null,
  );
  if (tabs.length === 0) {
    return [
      {
        view: pipeline,
        label: null,
        onAir: true,
        status: pipeline.input.verdict.status,
        type: typeLabel(pipeline, "main"),
        notices: [],
      },
    ];
  }
  return tabs.map((tab) => {
    const view = inputTabView(pipeline, tab.input);
    return {
      view,
      label: tab.label,
      onAir: tab.onAir,
      status: tab.status,
      type: typeLabel(view, tab.input),
      notices: tab.onAir ? pipelineNotices(pipeline) : [],
    };
  });
}

export interface SwitchControl {
  label: string;
  // Why the button is disabled, else null.
  disabledReason: string | null;
}

// Why the video cannot be put on air, else null (the server's refusals, Switcher.requestSwitch).
function videoRefusal(pipeline: PipelineView): string | null {
  if (pipeline.video === null) return "Choose a video first";
  if (pipeline.videoMissing)
    return `${pipeline.video} is not in the media folder`;
  return null;
}

// The button on the tab of `to`: null on the tab that is on air (and without backup).
// `pending` is a switch this page asked for and has no answer to yet.
export function switchControl(
  pipeline: PipelineView,
  to: OnAirInput,
  pending: boolean,
): SwitchControl | null {
  if (!pipeline.backup || pipeline.onAir === to) return null;
  if (pending || pipeline.switcher?.state === "switching") {
    return { label: "Switching…", disabledReason: "A switch is under way" };
  }
  const label = `Switch to ${LABELS[to]}`;
  if (to === "video") return { label, disabledReason: videoRefusal(pipeline) };
  const live = pipeline.inputTabs?.[to].input.connected ?? false;
  return {
    label,
    disabledReason: live ? null : `${LABELS[to]} is not publishing`,
  };
}

// The outputs a switch to the other input would restart if the two inputs differ: those wanted
// running (the server's rule, Switcher.requestSwitch).
function runningOutputs(pipeline: PipelineView): number {
  return pipeline.outs.filter((o) => o.desiredState === "running").length;
}

const outputsText = (n: number): string => `${n} output${n === 1 ? "" : "s"}`;

export interface SwitchConfirmation {
  title: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
}

// The server's mismatch for a switch to `to`: the video's against the live input for a switch
// to or from the video, else Main's against Backup's.
const switchMismatch = (
  pipeline: PipelineView,
  to: OnAirInput,
): string | null =>
  to === "video" || pipeline.onAir === "video"
    ? pipeline.videoMismatch
    : pipeline.inputMismatch;

// What the first dialog says. The server sent a mismatch (and outputs are running): the
// outputs restart. Otherwise the Switcher's change looks like an encoder reconnecting.
export function switchConfirmation(
  pipeline: PipelineView,
  to: OnAirInput,
): SwitchConfirmation {
  const restarts = switchMismatch(pipeline, to) ? runningOutputs(pipeline) : 0;
  return {
    title: `Switch to ${LABELS[to]}?`,
    message:
      restarts > 0
        ? `Switching restarts ${outputsText(restarts)}.`
        : "Outputs stay connected; viewers see a short freeze.",
    confirmLabel: "Switch",
    danger: restarts > 0,
  };
}

// The question after the server refused with `needs-confirmation`: it found a difference this
// page had not seen yet, or the format of an input is not known yet.
export function restartConfirmation(
  pipeline: PipelineView,
  to: OnAirInput,
): SwitchConfirmation {
  return {
    title: `Switch to ${LABELS[to]}?`,
    message: `The formats differ or are not known yet: switching may restart ${outputsText(runningOutputs(pipeline))}.`,
    confirmLabel: "Switch",
    danger: true,
  };
}

// The question after the server refused a change of the video on air with
// `needs-confirmation`: the new file differs from the one playing, or the format of that one is
// not known.
export function videoChangeConfirmation(
  pipeline: PipelineView,
): SwitchConfirmation {
  return {
    title: "Change the video on air?",
    message: `The formats differ or are not known: changing the video may restart ${outputsText(runningOutputs(pipeline))}.`,
    confirmLabel: "Change",
    danger: true,
  };
}

// The server's sentences about a pipeline's inputs that are advice, not status: which input to
// switch to while the on-air one is down, that switching restarts the outputs, and that the
// chosen video is not in the media folder. They are notices (see core/problems.ts): never a
// Problem, in no status or count.
export function pipelineNotices(
  pipeline: Pick<
    PipelineView,
    | "backup"
    | "autoSwitch"
    | "switchHint"
    | "inputMismatch"
    | "video"
    | "videoMissing"
  >,
): string[] {
  if (!pipeline.backup) return [];
  const mismatch =
    pipeline.autoSwitch && pipeline.inputMismatch
      ? `${pipeline.inputMismatch}. An automatic switch will restart the outputs`
      : pipeline.inputMismatch;
  const missing =
    pipeline.videoMissing && pipeline.video
      ? `Video missing: ${pipeline.video} is not in the media folder`
      : null;
  return [pipeline.switchHint, mismatch, missing].filter(
    (line): line is string => !!line,
  );
}

export interface SwitcherRow {
  // The left half of the dot: the Switcher's own process, as the server's verdict has it.
  switcher: StatusVerdict;
  // The right half: the on-air input, which is what the Switcher copies.
  input: StatusVerdict;
  // The input its process reads ("Main", "Backup" or "Video"); null while there is none.
  from: string | null;
  startedAtMs: number | null;
  failures: number;
  // Restart is offered while a process runs or waits to retry; a swap in progress or an idle
  // Switcher has nothing to restart.
  canRestart: boolean;
}

const GREY: StatusVerdict = { status: "off", issues: [] };

// The Switcher card's row, from the server's Switcher status and its verdict on the on-air
// input; null without backup. It reuses the shared encode row's look (features/shared-encodes.ts).
export function switcherRow(pipeline: PipelineView): SwitcherRow | null {
  const status = pipeline.backup ? pipeline.switcher : null;
  if (!status) return null;
  return {
    switcher: status.verdict,
    // Nothing to copy while the on-air input is not publishing: grey.
    input:
      status.state === "idle"
        ? GREY
        : pipeline.onAir === "video"
          ? pipeline.input.verdict
          : (pipeline.inputTabs?.[pipeline.onAir].input.verdict ?? GREY),
    from: status.input ? LABELS[status.input] : null,
    startedAtMs: status.startedAtMs,
    failures: status.failures,
    canRestart: status.state === "running" || status.state === "retrying",
  };
}

// The note in the pipeline settings when Main and Backup differ in type, else null.
export const inputTypesNote = (settings: InputSettings): string | null =>
  settings.backup && settings.mainType !== settings.backupType
    ? "Main and Backup differ in type: switching between SRT and RTMP restarts the outputs."
    : null;

export interface BackupFormState {
  // Also the input types.
  backupDisabled: boolean;
  autoSwitchDisabled: boolean;
  // Why all are disabled (outputs are running), else null.
  reason: string | null;
}

// Which of the input settings in the pipeline form can be changed. The server only takes a
// change with no output in use (`busyReason` is its rule, pipelineBusyHint), and automatic
// switching only exists with backup on.
export function backupFormState(
  backupChecked: boolean,
  busyReason: string | null,
): BackupFormState {
  return {
    backupDisabled: busyReason !== null,
    autoSwitchDisabled: busyReason !== null || !backupChecked,
    reason: busyReason,
  };
}
