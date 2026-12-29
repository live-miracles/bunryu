import type { RecordingView } from "../types.ts";

// What the pipeline's header says about its recording; the server decides the state.

// The split field's minutes: blank is 0 (no split), anything but a whole number of minutes
// up to a day null. The server holds the same bound.
export function parseSplitMinutes(text: string): number | null {
  const value = text.trim();
  if (value === "") return 0;
  const minutes = Number(value);
  return /^\d+$/.test(value) && minutes <= 24 * 60 ? minutes : null;
}

const WAITING_TEXT: Record<
  Exclude<RecordingView["state"], "recording">,
  string
> = {
  waiting: "Record on, waiting",
  retrying: "Recording failed, retrying",
  "disk-full": "Recording stopped: disk full",
};

export interface RecordingBadge {
  // The dot's colour.
  status: "error" | "off";
  text: string;
  title: string;
}

// hh:mm:ss, the hours going past 99 as they must.
export function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

// Null with Record off.
export function recordingBadge(
  recording: RecordingView | null,
  nowMs: number,
): RecordingBadge | null {
  if (!recording) return null;
  if (recording.state === "recording") {
    return {
      // The red dot of a recording, not a fault.
      status: "error",
      text: `REC ${formatClock(recording.startedAtMs === null ? 0 : nowMs - recording.startedAtMs)}`,
      title: "Recording what the outputs read into the media folder",
    };
  }
  return {
    status: recording.state === "waiting" ? "off" : "error",
    text: WAITING_TEXT[recording.state],
    title:
      recording.state === "waiting"
        ? "Recording starts when the input publishes"
        : (recording.verdict.issues[0]?.message ?? ""),
  };
}
