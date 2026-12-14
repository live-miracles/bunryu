import type { OutputView, PipelineView } from "../types.ts";
import { pipelineNotices } from "./backup-input.ts";
import {
  type RelayHealth,
  relayHealth,
  relayIssueList,
} from "./relay-status.ts";
import {
  type InputStatus,
  lastErrorLine,
  type OutStatus,
  type StatusIssue,
  summarizeOutputError,
} from "./status.ts";

// What is a Problem, and what status a pipeline's dot shows, worked out once. The sidebar,
// the Status view, the Overview and the Outputs list draw what this returns and decide
// nothing about it themselves, so they cannot disagree. Pure, so a test needs no DOM.
//
// Two answers are kept apart on purpose (see GLOSSARY.md):
//   - Status is the colour of a dot and the counts beside it: the server's verdict and, for
//     an input, the relay in front of it.
//   - A Problem is an input or output with a warning or error status.
//
// The advice about how an output is configured (core/output-advice.ts, which includes what
// to do about the error a stopped output keeps after repeated failures; a few outputs are
// always broken, so that must not turn a pipeline red) is no Problem. It is a "notice": a
// yellow outline round the output's dot on the Status view and the Overview, the lines in
// its tooltip and Issues cell, and the whole text on its card. A notice changes no status or
// status count. The Issues filters (the Overview, the Status view, the Outputs list) keep
// what has an issue: a Problem or a notice (`hasIssue`).

type Status = OutStatus | InputStatus;

export const isProblem = (status: Status): boolean =>
  status === "warn" || status === "error";
export const isOffline = (status: Status): boolean => status === "off";

// An error beats a warning beats a healthy status beats off.
const RANK: Record<Status, number> = { off: 0, good: 1, warn: 2, error: 3 };
export function worstStatus(a: Status, b: Status): Status {
  return RANK[b] > RANK[a] ? b : a;
}

// How many of a pipeline's (or a group's) outputs are in each status.
export type StatusTally = Record<Status, number>;

export function tallyStatuses(statuses: Status[]): StatusTally {
  const tally: StatusTally = { good: 0, warn: 0, error: 0, off: 0 };
  for (const status of statuses) tally[status] += 1;
  return tally;
}

// The one status that stands for a tally: an error beats a warning beats a healthy output,
// and no healthy output at all reads as off.
export function worstOfTally(tally: StatusTally): Status {
  return tally.error > 0
    ? "error"
    : tally.warn > 0
      ? "warn"
      : tally.good > 0
        ? "good"
        : "off";
}

// An input nobody publishes to is "off", not a problem. It becomes one in the Issues view
// when outputs of its pipeline are in trouble, because their cause is this row.
export function affectedOutputCount(
  inputStatus: Status,
  outputStatuses: Status[],
): number {
  return inputStatus === "off" ? outputStatuses.filter(isProblem).length : 0;
}

export type ProblemSeverity = "error" | "warning";

export interface OutputProblem {
  output: OutputView;
  // The dot's status: the server's verdict.
  status: OutStatus;
  // null when the output is not a Problem.
  severity: ProblemSeverity | null;
  // The first thing to look at, or '': its verdict's first issue, else its current error
  // (for a stopped output, the one it was stopped after).
  message: string;
  // Everything wrong with it, for a tooltip: its verdict's issues, else the error line of
  // `message`.
  issues: StatusIssue[];
  // The advice about it (see "notice" above); empty when it has none.
  notices: string[];
}

// An output's own error line, which an output keeps while stopped only after repeated
// failures (the server clears it otherwise). While it is wanted running the verdict is already
// red for it; while stopped it is not a Problem, only the stop's notice.
function hasErrorLine(output: OutputView): boolean {
  return output.lastErrorAt !== null && lastErrorLine(output) !== "";
}

export function outputProblem(
  output: OutputView,
  notices: readonly string[] = [],
): OutputProblem {
  const status = output.verdict.status;
  const errorLine = hasErrorLine(output);
  const severity: ProblemSeverity | null =
    status === "error"
      ? "error"
      : status === "warn" || output.warningReason
        ? "warning"
        : null;
  // The stop after repeated failures is already one of the notices (stoppedAdvice in
  // core/output-advice.ts), so a view that shows notices does not list it as an issue too.
  const stopIsNotice =
    errorLine && output.desiredState === "stopped" && notices.length > 0;
  const message =
    output.verdict.issues[0]?.message ||
    (errorLine && !stopIsNotice
      ? summarizeOutputError(
          output.lastError,
          "Stopped after repeated failures.",
        )
      : "") ||
    "";
  const issues: StatusIssue[] =
    output.verdict.issues.length > 0
      ? output.verdict.issues
      : message
        ? [{ severity: "warning", message }]
        : [];
  return { output, status, severity, message, issues, notices: [...notices] };
}

// What a render needs to judge pipelines: whether the relay runs, and the time.
export interface ProblemContext {
  relayProcessRunning: boolean;
  nowMs: number;
  // Output id → its advice lines (adviceByOutput in core/output-advice.ts). Left out by a
  // view that does not show notices.
  advice?: ReadonlyMap<string, string[]>;
}

export interface PipelineProblems {
  pipeline: PipelineView;
  // The relay path in front of the input (an SRT input through the relay).
  relay: RelayHealth;
  // The left half of the pipeline's dot: the input's verdict, raised to the relay's
  // warning or error when the relay is worse. The relay never turns an input that is off
  // into a healthy one. `issues` is the input's and the relay's, for the tooltip, and
  // `message` the one that explains the status.
  input: {
    status: InputStatus;
    issues: StatusIssue[];
    message: string;
    // The same issues in two parts, for a tooltip that names where each is: what is wrong
    // with the input itself or the link to the relay, and what is wrong with the relay's
    // forward to SRS (without its "Output: " prefix).
    inputSide: StatusIssue[];
    forwardSide: StatusIssue[];
  };
  // One entry per output of the pipeline, in order, and per shared encode (not counted
  // among the outputs).
  outputs: OutputProblem[];
  renditions: OutputProblem[];
  // The outputs' statuses.
  tally: StatusTally;
  // The pipeline's own advice (see pipelineNotices in core/backup-input.ts): no status, count
  // or Problem, but an Issue.
  notices: string[];
  // The Status view's card colour.
  severity: "error" | "warn" | "none";
  // Its input is a warning or an error, or an output is a Problem. An offline input counts
  // through its outputs.
  hasProblem: boolean;
  // The pipeline belongs in an Issues filter: it has a Problem, or it or an output has advice.
  hasIssue: boolean;
  // The pipeline belongs in an Active filter (see Active in GLOSSARY.md): its input is
  // connected, an output is active (outputIsActive), or something is wrong with it (a
  // Problem, a relay issue on the input, a failing shared encode). Advice alone does not
  // count: it is a static hint about the configuration, not something happening now.
  active: boolean;
}

export function pipelineProblems(
  pipeline: PipelineView,
  ctx: ProblemContext,
): PipelineProblems {
  const verdict = pipeline.input.verdict;
  const relay = relayHealth(pipeline, ctx.relayProcessRunning, ctx.nowMs);
  let status: InputStatus = verdict.status;
  for (const half of [relay.input, relay.output]) {
    if (isProblem(half)) status = worstStatus(status, half);
  }
  const issues = [...verdict.issues, ...relayIssueList(relay)];
  const forwardSide = relay.issues
    .filter((i) => i.side === "output")
    .map(({ issue }) => issue);
  const inputSide = [
    ...verdict.issues,
    ...relayIssueList({
      ...relay,
      issues: relay.issues.filter((i) => i.side === "input"),
    }),
  ];
  const wanted = status === "error" ? "error" : "warning";
  const message =
    (issues.find((i) => i.severity === wanted) ?? issues[0])?.message ?? "";

  const outputs = pipeline.outs.map((o) =>
    outputProblem(o, ctx.advice?.get(o.id)),
  );
  const renditions = pipeline.renditions.map((o) => outputProblem(o));
  const severity =
    status === "error" || outputs.some((o) => o.severity === "error")
      ? "error"
      : status === "warn" || outputs.some((o) => o.severity === "warning")
        ? "warn"
        : "none";
  const notices = pipelineNotices(pipeline);
  const hasProblem =
    isProblem(status) || outputs.some((o) => o.severity !== null);
  const active =
    hasProblem ||
    pipeline.input.connected ||
    issues.length > 0 ||
    outputs.some(outputIsActive) ||
    renditions.some((o) => o.message !== "");
  return {
    pipeline,
    relay,
    input: { status, issues, message, inputSide, forwardSide },
    outputs,
    renditions,
    tally: tallyStatuses(outputs.map((o) => o.status)),
    notices,
    severity,
    hasProblem,
    hasIssue:
      hasProblem ||
      notices.length > 0 ||
      outputs.some((o) => o.notices.length > 0),
    active,
  };
}

// The output belongs in an Issues filter: it is a Problem or it has advice.
export const outputHasIssue = (o: OutputProblem): boolean =>
  o.severity !== null || o.notices.length > 0;

// The output belongs in an Active filter: the operator wants it running, or something is
// wrong with it (a Problem, or the error it was stopped after). An output set to run and
// waiting for its input is active.
export const outputIsActive = (o: OutputProblem): boolean =>
  o.output.desiredState === "running" ||
  o.severity !== null ||
  hasErrorLine(o.output);

// A pipeline group's dot: the worst input among its pipelines, and the outputs of all of
// them as one tally.
export function groupProblems(members: readonly PipelineProblems[]): {
  input: InputStatus;
  outputs: StatusTally;
  output: OutStatus;
} {
  let input: InputStatus = "off";
  for (const m of members) input = worstStatus(input, m.input.status);
  const outputs = tallyStatuses(
    members.flatMap((m) => m.outputs.map((o) => o.status)),
  );
  return { input, outputs, output: worstOfTally(outputs) };
}
