import type { OutputErrorRecord } from "../types.ts";

// How a Job's History says whether its error is current (see the History rules in db/index.ts).
export function toLastErrorString(
  error: OutputErrorRecord | null,
): string | null {
  return error ? `${error.lastTs ?? error.ts}\n${error.message}` : null;
}

// Warnings are informational and do not affect whether a crash is current.
// A stop that followed repeated failed attempts also counts as current, but only
// while the output stays stopped: starting it again hides it without a new record.
export function currentCrashRecord(
  history: OutputErrorRecord[],
  desiredState: string,
): OutputErrorRecord | null {
  const latest = history.filter((e) => e.kind !== "warning").at(-1);
  if (!latest) return null;
  if (latest.kind === "crash")
    return latest.recoveredTs === undefined ? latest : null;
  return latest.kind === "stopped" &&
    latest.failedAttempts &&
    desiredState === "stopped"
    ? latest
    : null;
}
