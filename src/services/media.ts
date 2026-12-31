import fs from "node:fs";
import path from "node:path";
import type { MediaErrorCode } from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { errnoCode } from "../utils/errors.ts";
import {
  isHiddenName,
  isPlainFileName,
  isUploadPartName,
  isVideoName,
  MEDIA_DISK_FULL_PERCENT,
  mediaDiskUsedPercent,
  newNameProblem,
  uploadPartName,
  VIDEO_EXTENSIONS,
} from "../utils/mediaFolder.ts";
import {
  type FileProbe,
  isProbeUsable,
  type ProbeFailure,
  type ProbeResult,
  probeError,
  runFileProbe,
} from "./mediaProbe.ts";

// The media folder (ADR 0016). The folder is the only list: everything here reads it when
// asked, and nothing watches it.

// ffprobes of videos running at once, so a first listing does not start one per file.
const MAX_PROBES = 2;

// What the rest of the server knows about a video, by its file name.
export interface MediaUsage {
  // Why the file may not be renamed or deleted ("on air in pipeline X", "being recorded"),
  // or null.
  inUse(name: string): string | null;
  // The files being recorded now: read once for a whole listing.
  recordingFiles(): ReadonlySet<string>;
  pipelinesUsing(name: string): { id: number; name: string }[];
  // The dashboard renamed the file: moves the pipelines' references to the new name.
  renamed(oldName: string, newName: string): void;
}

export const NO_MEDIA_USAGE: MediaUsage = {
  inUse: () => null,
  recordingFiles: () => new Set(),
  pipelinesUsing: () => [],
  renamed: () => {},
};

export interface VideoProbe {
  // Null when the file cannot be read as a video; `probeError` then says why.
  probe: ProbeResult | null;
  durationSec: number | null;
  probeError: string | null;
}

export interface MediaFile extends VideoProbe {
  name: string;
  size: number;
  // Milliseconds since the epoch.
  modifiedAt: number;
  // By extension; false means the file is listed as "not a video" and never probed.
  video: boolean;
  recording: boolean;
  pipelines: { id: number; name: string }[];
}

export interface MediaListing {
  files: MediaFile[];
  diskUsedPercent: number | null;
  uploadsRefused: boolean;
}

export class MediaError extends Error {
  code: MediaErrorCode;
  // For "offset": the size of the part file, where the upload stands.
  offset?: number;
  constructor(code: MediaErrorCode, message: string, offset?: number) {
    super(message);
    this.code = code;
    this.offset = offset;
  }
}

export interface MediaService {
  dir: string;
  list(): Promise<MediaListing>;
  // Reads the file again and returns its probe, a new one when its size or modification
  // time changed: the check before a switch to the video. Null when there is no such video.
  probe(name: string): Promise<VideoProbe | null>;
  // Whether the video is in the folder, by a stat only, and the probe of the file as it is now
  // when a listing, a choice or a switch already took one (a peek never starts a probe): what
  // the health poll shows of each video input, with no wait. False for a name that is not a
  // video's. A stat that fails for another reason than a missing file (EACCES, EIO) counts as
  // there: a passing error never takes a video off air.
  peek(name: string): { exists: boolean; probe: VideoProbe | null };
  // The file's full path; throws when there is no such file.
  pathOf(name: string): string;
  // The file's full path for a download; refused while it is being recorded.
  downloadPath(name: string): string;
  rename(oldName: string, newName: string): void;
  remove(name: string): void;
  // Appends one chunk of an upload of `size` bytes at `offset`; offset 0 starts it again.
  // Resolves with the file once all `size` bytes are there, null before that.
  upload(
    name: string,
    offset: number,
    size: number,
    chunk: Buffer,
  ): Promise<MediaFile | null>;
  cancelUpload(name: string): Promise<void>;
}

export interface MediaServiceOptions {
  dir: string;
  diagnostics: Pick<DiagnosticsLogger, "event">;
  usage?: MediaUsage;
  runProbe?: (
    file: string,
    onFailure: (failure: ProbeFailure) => void,
  ) => Promise<FileProbe | null>;
  diskUsedPercent?: (dir: string) => number | null;
}

interface FileStat {
  size: number;
  mtimeMs: number;
}

// An upload whose page was closed gets no more chunks, and its part would hold disk space.
const ABANDONED_UPLOAD_MS = 60 * 60 * 1000;
const ABANDONED_UPLOAD_CHECK_MS = 10 * 60 * 1000;

// A probe stays good while the file keeps its size and modification time.
const probeKey = (stat: FileStat): string => `${stat.size}:${stat.mtimeMs}`;

// A probe of one version of a file: `key` is its size and modification time, `settled` the
// result once it is in.
interface ProbeEntry {
  key: string;
  probe: Promise<VideoProbe>;
  settled: VideoProbe | null;
}

export function createMediaService({
  dir: configuredDir,
  diagnostics,
  usage = NO_MEDIA_USAGE,
  runProbe = runFileProbe,
  diskUsedPercent = mediaDiskUsedPercent,
}: MediaServiceOptions): MediaService {
  const dir = path.resolve(configuredDir);
  // By file name; `key` is its size and modification time, so a changed file is probed again.
  // A failed probe is kept too, until the file changes.
  const probes = new Map<string, ProbeEntry>();
  // The size each running upload was started with, so a second upload of the same name
  // with another size cannot append to it.
  const uploadSizes = new Map<string, number>();
  // One write at a time for each part file.
  const writes = new Map<string, Promise<unknown>>();
  // The last stat error of each name a peek met, so a lasting one is logged once.
  const statFailures = new Map<string, string>();
  let probing = 0;
  const probeQueue: (() => void)[] = [];

  // Removes what is left of the uploads whose last chunk came before this time (Unix ms).
  function removeUploadParts(before: number): void {
    try {
      const parts = fs.readdirSync(dir).filter((name) => {
        const stat = isUploadPartName(name) && statFile(path.join(dir, name));
        return stat && stat.mtimeMs < before;
      });
      for (const part of parts) fs.rmSync(path.join(dir, part));
      if (parts.length > 0) {
        diagnostics.event("media-upload-parts-removed", { parts });
      }
    } catch (err) {
      console.error(`[media] cannot remove old uploads in ${dir}:`, err);
    }
  }

  // Nothing here may stop the server: without the folder the media page shows the error.
  try {
    fs.mkdirSync(dir, { recursive: true });
    // An upload cannot be resumed after a restart.
    removeUploadParts(Infinity);
  } catch (err) {
    console.error(`[media] cannot prepare ${dir}:`, err);
    diagnostics.event("media-folder-failed", { dir, error: String(err) });
  }
  setInterval(
    () => removeUploadParts(Date.now() - ABANDONED_UPLOAD_MS),
    ABANDONED_UPLOAD_CHECK_MS,
  ).unref();

  // The path of a name inside the folder. Every file access goes through here.
  function inside(name: string): string {
    const file = path.resolve(dir, name);
    if (!isPlainFileName(name) || path.dirname(file) !== dir) {
      throw new MediaError("invalid", "Invalid file name");
    }
    return file;
  }

  // Null for anything but a regular file: a symlink could point anywhere on the server.
  function statFile(file: string): FileStat | null {
    try {
      const stat = fs.lstatSync(file);
      return stat.isFile() ? stat : null;
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG") {
        return null;
      }
      throw err;
    }
  }

  function existing(name: string): { file: string; stat: FileStat } {
    const file = inside(name);
    const stat = statFile(file);
    if (!stat) throw new MediaError("not-found", "No such file");
    return { file, stat };
  }

  async function takeProbeSlot(): Promise<void> {
    if (probing < MAX_PROBES) {
      probing++;
      return;
    }
    // The slot is handed over by the probe that ends, so `probing` stays.
    await new Promise<void>((resolve) => probeQueue.push(resolve));
  }

  function releaseProbeSlot(): void {
    const next = probeQueue.shift();
    if (next) next();
    else probing--;
  }

  async function takeProbe(name: string, file: string): Promise<VideoProbe> {
    await takeProbeSlot();
    // Set from the callback, which TypeScript cannot see run: an array keeps its type.
    const failures: ProbeFailure[] = [];
    try {
      const found = await runProbe(file, (f) => {
        failures.push(f);
      });
      if (found && isProbeUsable(found.result)) {
        return {
          probe: found.result,
          durationSec: found.durationSec,
          probeError: null,
        };
      }
      const error = probeError(found?.result ?? null);
      diagnostics.event("media-probe-failed", {
        name,
        error,
        ...failures.at(-1),
      });
      return { probe: null, durationSec: null, probeError: error };
    } catch (err) {
      diagnostics.event("media-probe-failed", { name, error: String(err) });
      return { probe: null, durationSec: null, probeError: String(err) };
    } finally {
      releaseProbeSlot();
    }
  }

  function probeEntry(name: string, stat: FileStat): ProbeEntry {
    const key = probeKey(stat);
    const cached = probes.get(name);
    if (cached?.key === key) return cached;
    const entry: ProbeEntry = {
      key,
      probe: takeProbe(name, path.join(dir, name)),
      settled: null,
    };
    // takeProbe never rejects.
    void entry.probe.then((result) => {
      entry.settled = result;
    });
    probes.set(name, entry);
    return entry;
  }

  const cachedProbe = (name: string, stat: FileStat): Promise<VideoProbe> =>
    probeEntry(name, stat).probe;

  async function describe(
    name: string,
    stat: FileStat,
    recording: ReadonlySet<string> = usage.recordingFiles(),
  ): Promise<MediaFile> {
    const video = isVideoName(name);
    return {
      name,
      size: stat.size,
      modifiedAt: Math.round(stat.mtimeMs),
      video,
      recording: recording.has(name),
      pipelines: usage.pipelinesUsing(name),
      ...(video
        ? await cachedProbe(name, stat)
        : { probe: null, durationSec: null, probeError: null }),
    };
  }

  function refused(): { percent: number | null; full: boolean } {
    const percent = diskUsedPercent(dir);
    return {
      percent,
      full: percent !== null && percent >= MEDIA_DISK_FULL_PERCENT,
    };
  }

  async function list(): Promise<MediaListing> {
    const found: [string, FileStat][] = [];
    for (const name of fs.readdirSync(dir)) {
      if (isHiddenName(name)) continue;
      const stat = statFile(path.join(dir, name));
      if (stat) found.push([name, stat]);
    }
    const names = new Set(found.map(([name]) => name));
    for (const name of probes.keys()) {
      if (!names.has(name)) probes.delete(name);
    }
    found.sort(([a], [b]) => a.localeCompare(b));
    const recording = usage.recordingFiles();
    const files = await Promise.all(
      found.map(([name, stat]) => describe(name, stat, recording)),
    );
    const { percent, full } = refused();
    return { files, diskUsedPercent: percent, uploadsRefused: full };
  }

  function refuseInUse(name: string): void {
    const reason = usage.inUse(name);
    if (reason) {
      throw new MediaError("in-use", `The file is ${reason}`);
    }
  }

  function rename(oldName: string, newName: string): void {
    const { file } = existing(oldName);
    const problem = newNameProblem(newName);
    if (problem) throw new MediaError("invalid", problem);
    if (isVideoName(oldName) && !isVideoName(newName)) {
      throw new MediaError(
        "invalid",
        `A video's name ends in ${VIDEO_EXTENSIONS.join(", ")}`,
      );
    }
    refuseInUse(oldName);
    if (newName === oldName) return;
    const target = inside(newName);
    // rename() would replace an existing file without a word.
    if (fs.existsSync(target)) {
      throw new MediaError("exists", "A file with that name exists");
    }
    fs.renameSync(file, target);
    usage.renamed(oldName, newName);
    diagnostics.event("media-renamed", { name: oldName, newName });
  }

  function remove(name: string): void {
    const { file, stat } = existing(name);
    refuseInUse(name);
    fs.unlinkSync(file);
    probes.delete(name);
    diagnostics.event("media-deleted", { name, size: stat.size });
  }

  function oneAtATime<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const run = (writes.get(name) ?? Promise.resolve()).then(fn, fn);
    const settled = run.then(
      () => {},
      () => {},
    );
    writes.set(name, settled);
    void settled.then(() => {
      if (writes.get(name) === settled) writes.delete(name);
    });
    return run;
  }

  async function writeChunk(
    name: string,
    offset: number,
    size: number,
    chunk: Buffer,
  ): Promise<MediaFile | null> {
    const target = inside(name);
    const problem = newNameProblem(name);
    if (problem) throw new MediaError("invalid", problem);
    if (!isVideoName(name)) {
      throw new MediaError(
        "invalid",
        `Only ${VIDEO_EXTENSIONS.join(", ")} files can be uploaded`,
      );
    }
    if (
      !Number.isSafeInteger(size) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      chunk.length === 0 ||
      offset + chunk.length > size
    ) {
      throw new MediaError("invalid", "Invalid offset, size or chunk");
    }
    if (fs.existsSync(target)) {
      throw new MediaError("exists", "A file with that name exists");
    }
    if (refused().full) {
      throw new MediaError(
        "disk-full",
        `The disk is ${MEDIA_DISK_FULL_PERCENT}% full or more: uploads are refused`,
      );
    }

    const part = path.join(dir, uploadPartName(name));
    const have = statFile(part)?.size ?? 0;
    if (offset !== 0 && (offset !== have || uploadSizes.get(name) !== size)) {
      throw new MediaError(
        "offset",
        "The upload does not continue where the server's copy ends",
        have,
      );
    }
    uploadSizes.set(name, size);
    try {
      await fs.promises.writeFile(part, chunk, {
        flag: offset === 0 ? "w" : "a",
      });
    } catch (err) {
      // Back to the last whole chunk, so a retry can continue from it.
      await fs.promises.truncate(part, offset).catch((truncateError) => {
        console.warn(`[media] could not truncate ${part}:`, truncateError);
      });
      diagnostics.event("media-upload-failed", {
        name,
        offset,
        size,
        error: String(err),
      });
      throw err;
    }
    if (offset + chunk.length < size) return null;

    // Looked at again: a file may have appeared while the chunk was written.
    if (fs.existsSync(target)) {
      throw new MediaError("exists", "A file with that name exists");
    }
    fs.renameSync(part, target);
    uploadSizes.delete(name);
    diagnostics.event("media-uploaded", { name, size });
    return describe(name, existing(name).stat);
  }

  return {
    dir,
    list,
    async probe(name) {
      const stat = isVideoName(name) ? statFile(inside(name)) : null;
      return stat ? cachedProbe(name, stat) : null;
    },
    peek(name) {
      let stat: FileStat | null;
      try {
        stat = isVideoName(name) ? statFile(inside(name)) : null;
        statFailures.delete(name);
      } catch (err) {
        if (err instanceof MediaError) return { exists: false, probe: null };
        // Unknown, so left as it was: logged once per error until a stat works again.
        const error = String(err);
        if (statFailures.get(name) !== error) {
          statFailures.set(name, error);
          console.error(`[media] cannot stat ${name}:`, err);
          diagnostics.event("media-stat-failed", { name, error });
        }
        return { exists: true, probe: probes.get(name)?.settled ?? null };
      }
      if (!stat) return { exists: false, probe: null };
      const cached = probes.get(name);
      return {
        exists: true,
        probe: cached?.key === probeKey(stat) ? cached.settled : null,
      };
    },
    pathOf: (name) => existing(name).file,
    downloadPath(name) {
      const { file } = existing(name);
      if (usage.recordingFiles().has(name)) {
        throw new MediaError("in-use", "The file is being recorded");
      }
      return file;
    },
    rename,
    remove,
    upload: (name, offset, size, chunk) =>
      oneAtATime(name, () => writeChunk(name, offset, size, chunk)),
    cancelUpload: (name) =>
      oneAtATime(name, async () => {
        inside(name);
        uploadSizes.delete(name);
        await fs.promises.rm(path.join(dir, uploadPartName(name)), {
          force: true,
        });
      }),
  };
}
