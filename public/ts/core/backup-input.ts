import type { PipelineInput, PipelineView } from "../types.ts";
import type { InputStatus, StatusIssue } from "./status.ts";

// What the dashboard draws for a pipeline with a backup input (see GLOSSARY.md): the Main and
// Backup tabs, the badge, the "From" column. The server decides every status and sentence
// (ADR 0006); these rules only choose which of its answers a view shows. Pure, no DOM.

const LABELS: Record<PipelineInput, string> = {
  main: "Main",
  backup: "Backup",
};
const ORDER: readonly PipelineInput[] = ["main", "backup"];

export const inputLabel = (input: PipelineInput): string => LABELS[input];

export interface InputTabModel {
  input: PipelineInput;
  label: string;
  onAir: boolean;
  // The input has a publisher.
  live: boolean;
  // The server's verdict on this input alone: a standby input that is off is not a Problem.
  status: InputStatus;
}

// The two tabs of a pipeline with backup on, in order; none without backup.
export function inputTabModels(pipeline: PipelineView): InputTabModel[] {
  const tabs = pipeline.backup ? pipeline.inputTabs : null;
  if (!tabs) return [];
  return ORDER.map((input) => ({
    input,
    label: LABELS[input],
    onAir: pipeline.onAir === input,
    live: tabs[input].input.connected,
    status: tabs[input].input.verdict.status,
  }));
}

// The input whose tab is open: the one the operator picked, else the on-air one. Without
// backup there is only the pipeline's own input.
export function shownInput(
  pipeline: PipelineView,
  chosen: PipelineInput | undefined,
): PipelineInput {
  if (!pipeline.backup) return "main";
  return chosen ?? pipeline.onAir;
}

// The pipeline as the tab of `input` shows it: that input's own media and relay blocks in place
// of the pipeline's (which are the on-air input as the Switcher passes it on), and the name and
// URLs encoders publish it to. The alerts of the plain key (the input's own checks, the relay's)
// and the verdict that includes them describe the on-air input, so only its tab keeps them; a
// standby input shows its own verdict alone.
export function inputTabView(
  pipeline: PipelineView,
  input: PipelineInput,
): PipelineView {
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
    streamKey: `${pipeline.streamKey}_${input}`,
    rtmpPublishUrl: urls.rtmpPublishUrl,
    srtPublishUrl: urls.srtPublishUrl,
  };
}

// Backup is on and the Backup input is the one on air.
export const isOnBackup = (
  pipeline: Pick<PipelineView, "backup" | "onAir">,
): boolean => pipeline.backup && pipeline.onAir === "backup";

// The "From" column: which input the pipeline's feed comes from; null without backup.
export function fromLabel(
  pipeline: Pick<PipelineView, "backup" | "onAir">,
): string | null {
  return pipeline.backup ? LABELS[pipeline.onAir] : null;
}

export interface SwitchControl {
  label: string;
  // Why the button is disabled, else null.
  disabledReason: string | null;
}

// The button on the tab of `to`: null on the tab that is on air (and without backup).
// `pending` is a switch this page asked for and has no answer to yet.
export function switchControl(
  pipeline: PipelineView,
  to: PipelineInput,
  pending: boolean,
): SwitchControl | null {
  if (!pipeline.backup || pipeline.onAir === to) return null;
  if (pending || pipeline.switcher?.state === "switching") {
    return { label: "Switching…", disabledReason: "A switch is under way" };
  }
  const live = pipeline.inputTabs?.[to].input.connected ?? false;
  return {
    label: `Switch to ${LABELS[to]}`,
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

// What the first dialog says. The server sent a mismatch (and outputs are running): the
// outputs restart. Otherwise the Switcher's change looks like an encoder reconnecting.
export function switchConfirmation(
  pipeline: PipelineView,
  to: PipelineInput,
): SwitchConfirmation {
  const restarts = pipeline.inputMismatch ? runningOutputs(pipeline) : 0;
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
// page had not seen yet.
export function restartConfirmation(
  pipeline: PipelineView,
  to: PipelineInput,
): SwitchConfirmation {
  return {
    title: `Switch to ${LABELS[to]}?`,
    message: `Switching restarts ${outputsText(runningOutputs(pipeline))}.`,
    confirmLabel: "Switch",
    danger: true,
  };
}

// The server's sentences about a pipeline's two inputs that are advice, not status: which
// input to switch to while the on-air one is down, and that switching restarts the outputs.
// They are notices (see core/problems.ts): never a Problem, in no status or count.
export function pipelineNotices(
  pipeline: Pick<PipelineView, "backup" | "switchHint" | "inputMismatch">,
): string[] {
  if (!pipeline.backup) return [];
  return [pipeline.switchHint, pipeline.inputMismatch].filter(
    (line): line is string => !!line,
  );
}

// One side of the Switcher row's dot: its colour and the problems behind it.
export interface SwitcherSide {
  status: InputStatus;
  issues: StatusIssue[];
}

export interface SwitcherRow {
  // The left half of the dot: the Switcher's own process.
  switcher: SwitcherSide;
  // The right half: the on-air input, which is what the Switcher copies.
  input: SwitcherSide;
  // Nothing to copy because the on-air input is not publishing: both halves are grey.
  idle: boolean;
  // The input its process reads ("Main" or "Backup"); null while there is none.
  from: string | null;
  startedAtMs: number | null;
  failures: number;
  // Restart is offered while a process runs or waits to retry; a swap in progress or an idle
  // Switcher has nothing to restart.
  canRestart: boolean;
}

// The Switcher card's row, from the server's Switcher status and its verdict on the on-air
// input; null without backup. It reuses the shared encode row's look (features/shared-encodes.ts).
export function switcherRow(pipeline: PipelineView): SwitcherRow | null {
  const status = pipeline.backup ? pipeline.switcher : null;
  if (!status) return null;
  const idle = status.state === "idle";
  const onAir = pipeline.inputTabs?.[pipeline.onAir].input.verdict;
  const own: SwitcherSide =
    status.state === "running"
      ? { status: "good", issues: [] }
      : status.state === "switching"
        ? { status: "warn", issues: [] }
        : status.state === "retrying"
          ? {
              status: "error",
              issues: [
                {
                  severity: "error",
                  message: status.lastError
                    ? `Failed: ${status.lastError}`
                    : "Failed; trying again shortly",
                },
              ],
            }
          : { status: "off", issues: [] };
  return {
    switcher: own,
    input: idle
      ? { status: "off", issues: [] }
      : { status: onAir?.status ?? "off", issues: onAir?.issues ?? [] },
    idle,
    from: status.input ? LABELS[status.input] : null,
    startedAtMs: status.startedAtMs,
    failures: status.failures,
    canRestart: status.state === "running" || status.state === "retrying",
  };
}

export interface BackupFormState {
  backupDisabled: boolean;
  autoSwitchDisabled: boolean;
  // Why both are disabled (outputs are running), else null.
  reason: string | null;
}

// Which of the two checkboxes in the pipeline settings can be changed. The server only takes a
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
