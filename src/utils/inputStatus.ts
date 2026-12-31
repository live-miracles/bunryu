import type { ShownIgnoredPublisher } from "../services/ignoredPublishers.ts";
import { otherProtocol } from "./inputKeys.ts";
import type { ReportedStatus } from "./outputStatus.ts";
import type { PipelineAlert } from "./srtLinkAlerts.ts";

// The state of a pipeline's input and why: the one place these rules live. The verdict they
// give (dot colour, Issues text) goes to the dashboard in /api/health (healthVerdicts.ts),
// and `reportedInputState` below turns it into what the Key Vault reporter sends. The
// dashboard has no copy; the few values it repeats for display are pinned in
// test/statusConstants.test.ts.

// The dashboard repeats these two (LOW_BITRATE_KBPS in public/ts/core/utils.ts and
// INPUT_BITRATE_STATS_WARMUP_MS in public/ts/core/status.ts) for the bitrate it shows.
const LOW_BITRATE_KBPS = 200;
const INPUT_BITRATE_STATS_WARMUP_MS = 30_000;

// Alerts about the input itself, which belong to its status; every other pipeline alert
// is about the SRT relay link. The dashboard repeats this list (INPUT_ALERT_CODES in
// public/ts/core/pipeline.ts) to sort alerts into the input's and the relay's.
export const INPUT_ALERT_CODES: ReadonlySet<string> = new Set([
  "input-flapping",
  "publisher-reconnected",
  "input-low-framerate",
  "input-high-framerate",
  "input-interlaced",
  "input-keyframe-interval",
  // A pipeline with backup on was switched to its other input automatically.
  "input-auto-switched",
  // Its video kept failing and gave way to a live input.
  "video-failed",
  // The Switcher of a pipeline with backup on keeps failing while its input is live.
  "switcher-failing",
  // A pipeline's recording (services/recordings.ts).
  "recording-failing",
  "recording-disk-full",
  // The standby input of a pipeline with backup on (standbyInput.ts).
  "standby-input-dropped",
  "standby-input-failing",
]);

export type InputStatus = "good" | "warn" | "error" | "off";

// The part of a health snapshot's per-pipeline input (InputHealth in services/health.ts)
// that decides the status.
export interface InputStatusEntry {
  connected: boolean;
  mediaOk: boolean | null;
  mediaError: string | null;
  // When the probe started failing; the error's "since".
  mediaFailingSince?: number | null;
  // When the current probe started: the "since" of the waiting state, so every surface
  // says how long the input has been waiting.
  mediaProbeStartedAt?: number | null;
  recvBitrateKbps: number | null;
  uptimeMs: number | null;
  audioTracks: readonly unknown[];
  audio: unknown | null;
  // An encoder connected over the protocol that is not the input's type.
  ignoredPublisher: ShownIgnoredPublisher | null;
}

export interface InputIssue {
  severity: "warning" | "error";
  message: string;
  // An alert's code and start, for the dashboard's hint and "since"; the other issues have none.
  code?: string;
  sinceMs?: number;
}

// The input as the status rules need it, from a health snapshot's input (which can be
// missing or partial before the first poll that sees the pipeline): nothing connected.
export function toInputStatusEntry(
  input: Partial<InputStatusEntry> | undefined,
): InputStatusEntry {
  return {
    connected: false,
    mediaOk: null,
    mediaError: null,
    recvBitrateKbps: null,
    uptimeMs: null,
    audioTracks: [],
    audio: null,
    ignoredPublisher: null,
    ...input,
  };
}

function inputStatusMessage(input: InputStatusEntry): string {
  if (input.mediaError) return input.mediaError;
  if (input.mediaOk === null) {
    return "Waiting for ffprobe to finish and return the input encoding.";
  }
  return "Input connected, waiting for valid media.";
}

// SRS reports a zero receive bitrate until its rolling statistics are populated; that
// startup placeholder is not a low bitrate.
function inputBitrateStatsReady(input: InputStatusEntry): boolean {
  return (
    input.uptimeMs !== null && input.uptimeMs >= INPUT_BITRATE_STATS_WARMUP_MS
  );
}

// An ignored publisher is a warning beside the input's own stream, and an error without it:
// the encoder looks connected on its own side while nothing is received.
function ignoredPublisherIssue(
  input: InputStatusEntry,
): (InputIssue & { code: string }) | null {
  if (!input.ignoredPublisher) return null;
  const { protocol, ip, inputLive } = input.ignoredPublisher;
  const sent = protocol.toUpperCase();
  const type = otherProtocol(protocol).toUpperCase();
  const from = ip ? ` from ${ip}` : "";
  return {
    severity: inputLive ? "warning" : "error",
    message: inputLive
      ? `An encoder is also connected over ${sent}${from} and is ignored: this input is set to ${type}.`
      : `Receiving ${sent}${from}, but this input is set to ${type}: change the encoder or the input type.`,
    code: IGNORED_PUBLISHER_CODE,
  };
}

// `alerts` are all of the pipeline's alerts (PipelineHealth.alerts); the ones about the
// input itself are merged into the input's status, as the dashboard does in parsePipelines.
export function inputHealth(
  input: InputStatusEntry,
  alerts: readonly PipelineAlert[] = [],
): { status: InputStatus; issues: InputIssue[] } {
  const ignored = ignoredPublisherIssue(input);
  if (!input.connected)
    return ignored
      ? {
          status: ignored.severity === "error" ? "error" : "warn",
          issues: [ignored],
        }
      : { status: "off", issues: [] };
  const own = ownHealth(input, alerts);
  if (!ignored) return own;
  return {
    status: own.status === "error" ? "error" : "warn",
    issues: [...own.issues, ignored],
  };
}

// The status of a connected input by its own stream.
function ownHealth(
  input: InputStatusEntry,
  alerts: readonly PipelineAlert[],
): { status: InputStatus; issues: InputIssue[] } {
  // A failed probe takes precedence over the transient pending state.
  if (input.mediaOk === false || input.mediaError) {
    return {
      status: "error",
      issues: [
        {
          severity: "error",
          message: inputStatusMessage(input),
          code: "input-unreadable",
          ...(input.mediaFailingSince
            ? { sinceMs: input.mediaFailingSince }
            : {}),
        },
      ],
    };
  }
  // A connected publisher is not ready until ffprobe has returned its media details.
  if (input.mediaOk === null) {
    return {
      status: "warn",
      issues: [
        {
          severity: "warning",
          message: inputStatusMessage(input),
          ...(input.mediaProbeStartedAt
            ? { sinceMs: input.mediaProbeStartedAt }
            : {}),
        },
      ],
    };
  }
  const issues: InputIssue[] = [];
  if (
    inputBitrateStatsReady(input) &&
    input.recvBitrateKbps !== null &&
    input.recvBitrateKbps < LOW_BITRATE_KBPS
  ) {
    issues.push({
      severity: "warning",
      message: `Input bitrate is ${Math.round(input.recvBitrateKbps)} kb/s, below ${LOW_BITRATE_KBPS} kb/s.`,
    });
  }
  // Deliberate: every stream this server forwards is meant to have audio, so a video-only
  // input is a warning, not a normal case, and there is no way to silence it.
  if (input.audioTracks.length === 0 && input.audio === null) {
    issues.push({
      severity: "warning",
      message: "No audio track detected in input.",
      code: "input-no-audio",
    });
  }
  for (const alert of alerts) {
    if (!INPUT_ALERT_CODES.has(alert.code)) continue;
    issues.push({
      severity: alert.severity,
      message: alert.message,
      code: alert.code,
      sinceMs: alert.sinceMs,
    });
  }
  if (issues.some((issue) => issue.severity === "error"))
    return { status: "error", issues };
  return { status: issues.length > 0 ? "warn" : "good", issues };
}

const IGNORED_PUBLISHER_CODE = "ignored-publisher";
export const NO_SIGNAL_MESSAGE = "No signal is arriving.";
const STANDBY_FAILING_REPORT =
  "The standby input has a problem; the one on air is not affected.";

export interface ReportedInputState {
  status: ReportedStatus;
  // Why, in one line, unredacted: it can be an ffprobe error.
  message: string;
}

// The state the Key Vault reporter sends for an input. No signal at all (`off`) is an
// error when an output of the pipeline should be running, since that is when somebody
// is waiting for it, and just `stopped` (idle) when nothing should run.
export function reportedInputState(
  input: InputStatusEntry,
  alerts: readonly PipelineAlert[],
  outputsShouldRun: boolean,
): ReportedInputState {
  // The encoder's address stays on this server, and the standby input's text can hold one.
  const ignoredPublisher = input.ignoredPublisher && {
    ...input.ignoredPublisher,
    ip: null,
  };
  const reported = alerts.map((alert) =>
    alert.code === "standby-input-failing"
      ? { ...alert, message: STANDBY_FAILING_REPORT }
      : alert,
  );
  const health = inputHealth({ ...input, ignoredPublisher }, reported);
  // Beside an input that cannot be read now, the warning does not hide that there is no signal.
  if (!input.connected && health.status !== "error") {
    return outputsShouldRun
      ? { status: "error", message: NO_SIGNAL_MESSAGE }
      : { status: "stopped", message: "" };
  }
  if (health.status === "good") return { status: "running", message: "" };
  return {
    status: health.status === "error" ? "error" : "warning",
    message: health.issues[0].message,
  };
}
