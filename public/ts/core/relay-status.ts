import type { PipelineView, SrtBondingLeg } from "../types.ts";
import { alertHint } from "./hints.ts";
import { INPUT_ALERT_CODES } from "./pipeline.ts";
import type { OutStatus, StatusIssue } from "./status.ts";
import {
  STATUS_COLOR_ERROR,
  STATUS_COLOR_GOOD,
  STATUS_COLOR_WARN,
} from "./utils.ts";

// The verdict on a pipeline's SRT link into the SRT server, and the problems behind it.
// A pure function of what the server reported and of the time it is asked at, like
// core/status.ts, so the Overview, the pipeline list and the SRT input card say the same thing.

// How long an SRT input without a packet still counts as flowing.
const RELAY_FLOW_STALE_MS = 15000;

export interface RelayHealth {
  status: OutStatus;
  issues: StatusIssue[];
}

// An alert raises the status to its own severity: the SRT interval alerts (dropped
// packets, loss, retransmissions, latency, a bitrate collapse) and a leg's alerts are about
// the link from the encoder. The server holds an interval alert for 30 s, so the status
// does not blink.
const alertStatus = (severity: StatusIssue["severity"]): OutStatus =>
  severity === "error" ? "error" : "warn";
const worseOf = (a: OutStatus, b: OutStatus): OutStatus =>
  a === "error" || b === "error"
    ? "error"
    : a === "warn" || b === "warn"
      ? "warn"
      : a;

export function relayHealth(
  pipeline: PipelineView,
  relayProcessRunning: boolean,
  nowMs: number,
): RelayHealth {
  // What the link's own state says; the alerts below can only raise it, and the reasons
  // listed under it are the ones behind this state, not behind the alerts.
  const base = linkStatus(pipeline, relayProcessRunning, nowMs);
  let status = base;
  const issues: StatusIssue[] = [];
  for (const alert of pipeline.alerts) {
    // The leg-specific version below includes the address and the precise
    // reason, so avoid showing per-leg alerts twice in the combined list.
    if (
      alert.code === "bonded-leg-no-flow" ||
      alert.code === "bonded-leg-quality"
    ) {
      continue;
    }
    // Input alerts are shown with the input (see the input's verdict).
    if (INPUT_ALERT_CODES.has(alert.code)) continue;
    // A status that is off stays off: while the SRT server cannot be read, the server
    // keeps the alert about lost legs as last known.
    if (status !== "off") status = worseOf(status, alertStatus(alert.severity));
    issues.push({
      severity: alert.severity,
      message: alert.message,
      hint: alertHint(alert.code) ?? undefined,
      sinceMs: alert.sinceMs,
    });
  }
  if (base === "warn" || base === "error") {
    for (const message of linkReasons(pipeline, nowMs)) {
      issues.push({
        severity: base === "error" ? "error" : "warning",
        message,
      });
    }
  }
  return { status, issues };
}

export function legHealthColor(leg: SrtBondingLeg): string {
  if (leg.health === "error") return STATUS_COLOR_ERROR;
  if (leg.health === "warn") return STATUS_COLOR_WARN;
  return STATUS_COLOR_GOOD;
}

export function legHealthLabel(leg: SrtBondingLeg): string {
  return leg.health.toUpperCase();
}

function hasRecentFlow(lastPacketAt: number | null, nowMs: number): boolean {
  return lastPacketAt != null && nowMs - lastPacketAt <= RELAY_FLOW_STALE_MS;
}

// A failed leg leaves the SRT server's legs[] instead of being reported as broken, so
// legs that are down are the ones the group had (`expectedLegs`) and no longer has.
function downLegCount(pipeline: PipelineView): number {
  const { bonded, legs, expectedLegs } = pipeline.srtBonding.input;
  return bonded ? Math.max(0, expectedLegs - legs.length) : 0;
}

function linkStatus(
  pipeline: PipelineView,
  relayProcessRunning: boolean,
  nowMs: number,
): OutStatus {
  if (!relayProcessRunning) return "off";
  if (!pipeline.srtBonding.inputActive) return "off";
  if (pipeline.srtBonding.publishConflict) return "error";
  if (pipeline.srtBonding.input.legs.some((leg) => leg.health === "error"))
    return "error";
  if (pipeline.srtBonding.input.legs.some((leg) => leg.health === "warn"))
    return "warn";
  const { bonded, legs, expectedLegs } = pipeline.srtBonding.input;
  // A bonded group that had legs and has none left is a total input failure,
  // worse than reduced redundancy.
  if (bonded && legs.length === 0 && expectedLegs > 0) return "error";
  if (!hasRecentFlow(pipeline.srtBonding.lastInputPacketAt, nowMs))
    return "warn";
  // A plain input has no redundancy by design. A bonded group has it only while
  // it has two or more legs, and a leg that dropped out is redundancy lost.
  if (bonded && legs.length < Math.max(2, expectedLegs)) return "warn";
  return "good";
}

function conflictReason({ input, srtBonding }: PipelineView): string {
  const reason = `This stream key is live over both RTMP and SRT. The ${input.isSrt ? "SRT" : "RTMP"} one is used: stop the other.`;
  return srtBonding.localSrtPublisherConflict
    ? `${reason} The SRT one is another pipeline's output.`
    : reason;
}

// Every independent problem of the link, collected rather than short-circuited on the
// first match: a leg outage and a stalled feed are unrelated causes and both deserve to
// show up instead of one hiding the other.
function linkReasons(pipeline: PipelineView, nowMs: number): string[] {
  const { bonded, legs, expectedLegs } = pipeline.srtBonding.input;
  const down = downLegCount(pipeline);
  const reasons: string[] = [];

  if (pipeline.srtBonding.publishConflict)
    reasons.push(conflictReason(pipeline));

  for (const leg of legs) {
    if (leg.health !== "ok" && leg.healthReason) {
      reasons.push(
        `${bonded ? "Leg " : "Input "}${leg.ip}: ${leg.healthReason}`,
      );
    }
  }

  if (bonded) {
    if (legs.length === 0) reasons.push("No bonded legs reporting");
    else if (down > 0) {
      // Already an alert, with its own "since": say it once.
      if (!pipeline.alerts.some((a) => a.code === "bonded-leg-down"))
        reasons.push(`${down} of ${expectedLegs} bonded legs down`);
    } else if (legs.length === 1)
      reasons.push("Only 1 leg connected — no redundancy");
  }

  // A bonded group with no legs has no packets to receive: "No bonded legs reporting" says it.
  const noLegs = bonded && legs.length === 0;
  if (!noLegs && !hasRecentFlow(pipeline.srtBonding.lastInputPacketAt, nowMs)) {
    reasons.push("No input packets received recently");
  }

  return reasons;
}
