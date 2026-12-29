import path from "node:path";
import { type DiskUsage, readDiskUsage } from "./procStats.ts";

// The media folder (ADR 0016): a fixed `media/` beside the database, and the only list of
// videos. Uploads and recordings are written into it; a pipeline's video input names one of
// its files.

export function mediaDir(databasePath: string): string {
  return path.join(path.dirname(databasePath), "media");
}

// The containers a video may be in. Any other file is listed as "not a video".
export const VIDEO_EXTENSIONS = [".ts", ".mp4", ".mov", ".mkv"] as const;

export function isVideoName(name: string): boolean {
  const ext = path.extname(name).toLowerCase();
  return VIDEO_EXTENSIONS.some((e) => e === ext);
}

// A file whose name starts with a dot is never listed: an upload in progress (`.part`) or a
// copy over SSH that is not finished yet.
export function isHiddenName(name: string): boolean {
  return name.startsWith(".");
}

// Recording stops, and uploads are refused, at this percent of the media folder's disk used,
// so a full folder never stops the database or the outputs. Recording resumes below the
// resume threshold, so a reading that hovers near the line is not a stream of stops.
export const MEDIA_DISK_FULL_PERCENT = 95;
export const MEDIA_DISK_RESUME_PERCENT = 90;

// The percent of the media folder's filesystem in use, or null when it cannot be read.
export function mediaDiskUsedPercent(
  dir: string,
  read: (dir: string) => DiskUsage | null = readDiskUsage,
): number | null {
  const disk = read(dir);
  if (!disk) return null;
  return ((disk.totalBytes - disk.availableBytes) / disk.totalBytes) * 100;
}

// The largest chunk of a dashboard upload. The Cloudflare tunnel refuses a request body over
// 100 MB.
export const MEDIA_CHUNK_MAX_BYTES = 32 * 1024 * 1024;

// Room is left under the filesystem's 255 bytes for the `.` and `.part` of an upload.
const NEW_NAME_MAX_BYTES = 240;

// The part file a dashboard upload of this video is written into.
export function uploadPartName(name: string): string {
  return `.${name}.part`;
}

export function isUploadPartName(name: string): boolean {
  return name.startsWith(".") && name.endsWith(".part");
}

// A name that stays inside the media folder and is listed there. A file put there over SSH
// may be named anything that passes this.
export function isPlainFileName(name: string): boolean {
  return (
    name !== "" &&
    !isHiddenName(name) &&
    !name.includes("/") &&
    !name.includes("\0")
  );
}

// Why the dashboard may not give a file this name, or null when it may.
export function newNameProblem(name: string): string | null {
  if (!isPlainFileName(name))
    return "A file name has no / and does not start with a dot";
  // Control characters would forge log lines and response headers.
  if ([...name].some((c) => c < " " || c === "\x7f"))
    return "A file name has no control characters";
  if (Buffer.byteLength(name) > NEW_NAME_MAX_BYTES)
    return `A file name is at most ${NEW_NAME_MAX_BYTES} bytes`;
  return null;
}
