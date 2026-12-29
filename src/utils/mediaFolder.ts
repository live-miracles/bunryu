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
