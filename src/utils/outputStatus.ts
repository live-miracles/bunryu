import type { Output } from "../types.ts";
import { sharedEncodeIds } from "./renditions.ts";

// What state an output is in and why: the one place these rules live. The verdict they give
// (dot colour, Issues text) goes to the dashboard in /api/health (healthVerdicts.ts), and
// `reportedState` below turns it into what the Key Vault reporter sends. The dashboard has
// no copy; the few values it repeats for display are pinned in test/statusConstants.test.ts.

// The dashboard repeats this one (LOW_BITRATE_KBPS in public/ts/core/utils.ts) for badges.
const LOW_BITRATE_KBPS = 200;

export type OutStatus = "good" | "warn" | "error" | "off";

// The part of a health snapshot's per-output entry (HealthSnapshot) that decides the status.
export interface OutputHealthEntry {
  status: string;
  bitrateKbps: number | null;
  startedAtMs: number | null;
  failures: number;
  warningReason: string | null;
  warningSinceMs: number | null;
  renditionId: string | null;
}

// A shared encode's entry: the same fields, plus what the encode is and, as it has no row, its
// current error (an output's is read from its row).
export interface SharedEncodeHealthEntry
  extends Omit<OutputHealthEntry, "renditionId"> {
  name: string;
  videoEncoding: string;
  audioEncoding: string;
  lastError: string | null;
  // Meant to run (an output's desired state).
  wanted: boolean;
  // Running and already writing data.
  ready: boolean;
}

// One output as the dashboard's OutputView sees it (core/pipeline.ts parsePipelines).
export interface OutputStatusView {
  // An output's id as the string the dashboard and verdict keys use, or a shared encode's id.
  id: string;
  name: string;
  url: string;
  desiredState: "running" | "stopped";
  videoEncoding: string;
  audioEncoding: string;
  status: "running" | "stopped" | "failed";
  bitrateKbps: number | null;
  startedAtMs: number | null;
  failures: number;
  warningReason: string | null;
  warningSinceMs: number | null;
  // The message part of the stored "<ts_ms>\n<message>", and its time.
  lastError: string | null;
  lastErrorAt: number | null;
  renditionId: string | null;
  // A shared encode (a row of the Overview's Pipeline processes, no output): whether it
  // is writing data. null for an output.
  ready: boolean | null;
  isSharedEncode: boolean;
  // Your outputs: the shared encode this one pulls, if any.
  sharedEncode: OutputStatusView | null;
}

export interface OutputIssue {
  severity: "warning" | "error";
  message: string;
}

// Output.lastError is "<ts_ms>\n<message>" (derived from the History in db/).
function parseLastError(
  raw: string | null,
): { message: string; ts: number } | null {
  if (!raw) return null;
  const nl = raw.indexOf("\n");
  if (nl === -1) return { message: raw, ts: 0 };
  const ts = parseInt(raw.slice(0, nl), 10);
  return { message: raw.slice(nl + 1), ts: Number.isNaN(ts) ? 0 : ts };
}

// The outputs grouped by the pipeline they belong to.
export function outputsByPipeline(
  outputs: readonly Output[],
): Map<number, Output[]> {
  const byPipeline = new Map<number, Output[]>();
  for (const output of outputs) {
    const list = byPipeline.get(output.pipelineId);
    if (list) list.push(output);
    else byPipeline.set(output.pipelineId, [output]);
  }
  return byPipeline;
}

// The outputs of one pipeline as views, each linked to the shared encode it pulls
// (the same rule as parsePipelines), followed by a view of each shared encode, which is
// how an output finds its encode; `isSharedEncode` tells them apart. `health` and
// `sharedEncodes` are the pipeline's entries of the health snapshot; an output with none
// is stopped.
export function buildOutputViews(
  outputs: readonly Output[],
  health: Record<string, OutputHealthEntry> | undefined,
  sharedEncodes?: Record<string, SharedEncodeHealthEntry>,
): OutputStatusView[] {
  const viewOf = (
    base: Pick<
      OutputStatusView,
      "id" | "name" | "url" | "desiredState" | "videoEncoding" | "audioEncoding"
    >,
    oh:
      | (Omit<OutputHealthEntry, "renditionId"> & {
          renditionId?: string | null;
        })
      | undefined,
    lastError: string | null,
  ): OutputStatusView => {
    const err = parseLastError(lastError);
    return {
      ...base,
      status:
        (oh?.status as OutputStatusView["status"] | undefined) ?? "stopped",
      bitrateKbps: oh?.bitrateKbps ?? null,
      startedAtMs: oh?.startedAtMs ?? null,
      failures: oh?.failures ?? 0,
      warningReason: oh?.warningReason ?? null,
      warningSinceMs: oh?.warningSinceMs ?? null,
      lastError: err?.message ?? null,
      lastErrorAt: err?.ts ?? null,
      renditionId: oh?.renditionId ?? null,
      ready: null,
      isSharedEncode: false,
      sharedEncode: null,
    };
  };
  const encodeViews = Object.entries(sharedEncodes ?? {}).map(([id, e]) => ({
    ...viewOf(
      {
        id,
        name: e.name,
        url: "",
        desiredState: e.wanted ? "running" : "stopped",
        videoEncoding: e.videoEncoding,
        audioEncoding: e.audioEncoding,
      },
      e,
      e.lastError,
    ),
    ready: e.ready,
    isSharedEncode: true,
  }));
  const byId = new Map(encodeViews.map((e) => [e.id, e]));
  const configured = sharedEncodeIds(outputs);
  const views = outputs.map((o) => {
    const view = viewOf(
      { ...o, id: String(o.id) },
      health?.[o.id],
      o.lastError,
    );
    // A running output reads what it was started with; any other one will read what the
    // configuration says.
    const encodeId =
      view.status === "running" ? view.renditionId : configured.get(o.id);
    return {
      ...view,
      sharedEncode: (encodeId && byId.get(encodeId)) || null,
    };
  });
  return [...views, ...encodeViews];
}

function lastErrorLine(output: OutputStatusView): string {
  return (
    (output.lastError ?? "")
      .split("\n")
      .filter((line) => line.trim())
      .slice(-1)[0] ?? ""
  );
}

// The last line of the output's current error, or '' when it has none. A crash stays current
// until the output has run cleanly for a minute after it (STABLE_RUN_MS in services/outputs.ts),
// so an output that crashes again seconds after restarting does not flash healthy in between;
// a stopped output keeps one only when it was stopped after repeated failed attempts.
export function currentErrorLine(output: OutputStatusView): string {
  if (!output.lastError || output.lastErrorAt === null) return "";
  return lastErrorLine(output);
}

export function summarizeOutputError(
  error: string | null | undefined,
  fallback: string,
): string {
  if (!error) return fallback;

  const lastLine =
    error
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? "";
  if (!lastLine) return fallback;

  const singleLine = lastLine.replace(/\s+/g, " ");
  return singleLine.length > 160
    ? `${singleLine.slice(0, 157)}...`
    : singleLine;
}

// An output that pulls a shared encode which is not up yet is waiting, not failing.
export function sharedEncodeIssue(
  output: OutputStatusView,
): OutputIssue | null {
  const rendition = output.sharedEncode;
  if (
    !rendition ||
    output.desiredState !== "running" ||
    output.status === "running"
  ) {
    return null;
  }
  if (rendition.ready) return null;
  if (rendition.status === "failed" || currentErrorLine(rendition)) {
    const line = lastErrorLine(rendition);
    return {
      severity: "warning",
      message: line ? `Shared encode failed: ${line}` : "Shared encode failed.",
    };
  }
  return { severity: "warning", message: `Waiting for ${rendition.name}` };
}

// `includeInput` false leaves out "the input is not live", which a shared encode's status
// shows on its own side of the dot.
export function outputHealth(
  o: OutputStatusView,
  input: { connected: boolean },
  includeInput = true,
): { status: OutStatus; issues: OutputIssue[] } {
  if (o.desiredState === "stopped") return { status: "off", issues: [] };

  const sharedIssue = sharedEncodeIssue(o);
  if (sharedIssue) return { status: "warn", issues: [sharedIssue] };

  const withFailures = (message: string): string =>
    o.failures > 0
      ? `${o.failures} error${o.failures === 1 ? "" : "s"} since last start. ${message}`
      : message;
  const error = (
    message: string,
  ): { status: OutStatus; issues: OutputIssue[] } => ({
    status: "error",
    issues: [{ severity: "error", message: withFailures(message) }],
  });
  const warn = (
    message: string,
  ): { status: OutStatus; issues: OutputIssue[] } => ({
    status: "warn",
    issues: [{ severity: "warning", message }],
  });

  if (o.status === "failed") {
    return error(summarizeOutputError(o.lastError, "Output process failed."));
  }
  // A crash not yet followed by a minute of clean running: retrying, or back up but not yet
  // trusted. Red on every view until then.
  if (currentErrorLine(o)) {
    return error(
      summarizeOutputError(
        o.lastError,
        o.status === "running"
          ? "Output restarted after an error."
          : "Output failed and is waiting to retry.",
      ),
    );
  }

  if (o.status === "running") {
    if (includeInput && !input.connected)
      return warn("Output is running but input is not live.");
    // What is wrong with the shared encode it reads is wrong with its stream as well. A
    // warning of its own comes first.
    const encode = o.sharedEncode;
    const warnings = [
      o.warningReason,
      encode?.status === "running" && encode.warningReason !== null
        ? `From ${encode.name}: ${encode.warningReason}`
        : null,
    ].filter((message) => message !== null);
    if (warnings.length > 0) {
      return {
        status: "warn",
        issues: warnings.map((message) => ({ severity: "warning", message })),
      };
    }
    if (o.bitrateKbps !== null && o.bitrateKbps >= LOW_BITRATE_KBPS) {
      return { status: "good", issues: [] };
    }
    if (o.bitrateKbps === null)
      return warn("Output is running but no bitrate is reported yet.");
    return warn(
      `Output bitrate is ${Math.round(o.bitrateKbps)} kb/s, below ${LOW_BITRATE_KBPS} kb/s.`,
    );
  }

  // status === 'stopped' but desiredState === 'running': waiting for its input or a retry
  return warn("Output is waiting to start or retry.");
}

export type ReportedStatus = "running" | "warning" | "error" | "stopped";

export interface ReportedState {
  status: ReportedStatus;
  // Why, in one line, unredacted: it is the output's own error or warning text.
  message: string;
  // A stop after repeated failed attempts: an error that stays until the output is started again.
  stoppedAfterFailures: boolean;
}

// The state the Key Vault reporter sends. The dashboard's "Problems" rule
// (outputProblem in public/ts/core/problems.ts) without its advisory
// warnings (a destination shared with another output, encoding advice): those are
// about the configuration, not about whether the stream is being delivered. A stop after
// repeated failures is an error here, so an outside monitor learns the output gave up; the
// dashboard shows it as a yellow line on the card only.
export function reportedState(
  o: OutputStatusView,
  input: { connected: boolean },
): ReportedState {
  if (o.desiredState === "stopped") {
    // Only a stop after repeated failures keeps its error while stopped.
    return currentErrorLine(o)
      ? {
          status: "error",
          message: summarizeOutputError(
            o.lastError,
            "Stopped after repeated failures.",
          ),
          stoppedAfterFailures: true,
        }
      : { status: "stopped", message: "", stoppedAfterFailures: false };
  }
  const health = outputHealth(o, input);
  if (health.status === "error") {
    return {
      status: "error",
      message: health.issues[0].message,
      stoppedAfterFailures: false,
    };
  }
  if (health.status === "warn") {
    return {
      status: "warning",
      message: health.issues[0].message,
      stoppedAfterFailures: false,
    };
  }
  return { status: "running", message: "", stoppedAfterFailures: false };
}
