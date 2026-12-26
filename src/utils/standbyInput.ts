import type { PipelineInput } from "../types.ts";
import { INPUT_LABELS } from "./inputKeys.ts";
import {
  type InputStatusEntry,
  inputHealth,
  toInputStatusEntry,
} from "./inputStatus.ts";
import type { RaisedAlert } from "./srtLinkAlerts.ts";

// The alerts a pipeline has for its standby input, while its on-air one is live: a backup that
// is not usable must be seen before it is needed.

export const STANDBY_DROPPED_CODE = "standby-input-dropped";
export const STANDBY_FAILING_CODE = "standby-input-failing";

// A standby input that stops publishing is an error first, so that it is noticed, then a warning,
// then quiet: it may have been stopped on purpose, and a colour that never clears is ignored.
export const STANDBY_DROPPED_ERROR_MS = 60_000;
export const STANDBY_DROPPED_ALERT_MS = 15 * 60_000;

// `droppedAtMs` is when the input stopped publishing; null while it publishes, and for one that
// never did, which is no alert: a set-up or a dry run often starts with one encoder.
export function standbyAlerts(
  which: PipelineInput,
  input: Partial<InputStatusEntry>,
  droppedAtMs: number | null,
  now: number,
): RaisedAlert[] {
  const name = `${INPUT_LABELS[which]} input`;
  const alerts: RaisedAlert[] = [];
  const droppedForMs = droppedAtMs === null ? null : now - droppedAtMs;
  if (droppedForMs !== null && droppedForMs < STANDBY_DROPPED_ALERT_MS) {
    alerts.push({
      severity: droppedForMs < STANDBY_DROPPED_ERROR_MS ? "error" : "warning",
      code: STANDBY_DROPPED_CODE,
      message: `${name} stopped publishing: there is nothing to switch to.`,
    });
  }
  const entry = toInputStatusEntry(input);
  // An input that just connected waits for its first probe: not a fault.
  if (entry.connected && entry.mediaOk === null && !entry.mediaError)
    return alerts;
  // Never an error, whatever its own tab shows: the feed on air is fine.
  const { issues } = inputHealth(entry);
  if (issues.length > 0) {
    alerts.push({
      severity: "warning",
      code: STANDBY_FAILING_CODE,
      message: `${name}: ${issues.map((issue) => issue.message).join(" ")}`,
    });
  }
  return alerts;
}
