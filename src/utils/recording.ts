import path from "node:path";
import {
  MEDIA_DISK_FULL_PERCENT,
  MEDIA_DISK_RESUME_PERCENT,
} from "./mediaFolder.ts";

// The pure rules of recordings (services/recordings.ts).

export const MAX_RECORD_SPLIT_MINUTES = 24 * 60;

// Room is left under the 255-byte limit of a file name for the date, the extension and the
// pipeline id a clashing name gets.
const MAX_NAME_BYTES = 200;

// A pipeline's name as the start of a file name: no path separator, and no leading dot,
// which would hide the file from the media folder's list.
export function recordingFileStem(pipelineName: string): string {
  let stem = "";
  for (const char of pipelineName.replaceAll("\0", "").replaceAll("/", "_")) {
    if (Buffer.byteLength(stem + char) > MAX_NAME_BYTES) break;
    stem += char;
  }
  return stem.replace(/^\./, "_") || "recording";
}

// The stem of one pipeline's files. Two different names can make the same stem ("a/b" and
// "a_b"), and two recordings must never write one file: then the pipeline id is added.
export function uniqueRecordingStem(
  pipeline: { id: number; name: string },
  all: readonly { id: number; name: string }[],
): string {
  const stem = recordingFileStem(pipeline.name);
  const clash = all.some(
    (other) =>
      other.id !== pipeline.id &&
      recordingFileStem(other.name).toLowerCase() === stem.toLowerCase(),
  );
  return clash ? `${stem}_${pipeline.id}` : stem;
}

// Literal text inside a strftime pattern.
const literal = (text: string): string => text.replaceAll("%", "%%");

const pad = (value: number): string => String(value).padStart(2, "0");

// The date and time in a file name, `YYYY-MM-DD_HH-MM-SS` in the server's local time: what
// strftime's `%Y-%m-%d_%H-%M-%S` writes.
export function recordingTime(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

// The segment muxer's file pattern for a process started at `now`,
// `<dir>/<stem>_<YYYY-MM-DD_HH-MM-SS>.ts`, the time being the server's local time when each
// file starts. A process started in the same second as a file that `exists` would reopen that
// name, and the muxer truncates it: its files then end in `-2` (or `-3`...) instead. Its later
// files start later than any file there, so only the first could clash.
export function recordingPattern(
  dir: string,
  stem: string,
  now: Date,
  exists: (name: string) => boolean,
): string {
  let suffix = "";
  for (let n = 2; exists(`${stem}_${recordingTime(now)}${suffix}.ts`); n++) {
    suffix = `-${n}`;
  }
  return path.join(
    literal(dir),
    `${literal(stem)}_%Y-%m-%d_%H-%M-%S${suffix}.ts`,
  );
}

// Whether recording is stopped for the disk once `usedPercent` is read, given whether it was
// before: it stops at the full threshold and resumes only below the lower one. An unreadable
// disk changes nothing.
export function stoppedForDisk(
  wasStopped: boolean,
  usedPercent: number | null,
): boolean {
  if (usedPercent === null) return wasStopped;
  return wasStopped
    ? usedPercent >= MEDIA_DISK_RESUME_PERCENT
    : usedPercent >= MEDIA_DISK_FULL_PERCENT;
}
