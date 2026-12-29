import type { ChildProcess } from "node:child_process";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db, InputProtocol, PipelineInput } from "../types.ts";
import { readAppConfig } from "../utils/appConfig.ts";
import { ffmpegEnv, INPUT_TIMEOUT_US } from "../utils/ffmpeg.ts";
import { inputStreamName, inputTypeOf } from "../utils/inputKeys.ts";
import { MAX_AUDIO_TRACKS } from "../utils/inputLimits.ts";
import { PipelineNotFoundError } from "../utils/pipelineNotFoundError.ts";
import { inputPullUrl } from "./inputState.ts";
import type { PipelineSource } from "./pipelineSource.ts";

const FFMPEG_CMD = readAppConfig().ffmpegPath;
const STDERR_TAIL_BYTES = 2000;
const STOP_WAIT_MS = 200;
// A preview runs an ffmpeg (video copy, audio encode) continuously, and
// stopping it relies on the browser calling /preview/stop — which does not
// always happen when the operator closes the tab (the dashboard also sends a
// beacon on pagehide, but a crash or lost network skips it). A preview counts
// as watched while either the dashboard's keepalive arrives or anyone fetches
// its HLS playlist/segments (touched from the /hls route; a live player
// refreshes the playlist every ~2s). Previews with no such signal within the
// TTL are reaped. 20s tolerates a network hiccup; the cost of a wrongly reaped
// preview is a ~10s restart. A tab hidden for minutes gets its timers
// throttled, so it is reaped too — nobody is watching, and the dashboard tears
// the player down on active=false.
const KEEPALIVE_TTL_MS = 20_000;
const REAP_INTERVAL_MS = 5_000;
// A stopped preview's ffmpeg that has not exited this long after SIGTERM is
// SIGKILLed, as outputs are: the stop already forgot it, so a hung one would
// otherwise keep running unseen, beside the next preview of the same pipeline.
const KILL_DELAY_MS = 5_000;

function resolveBaseDir(): string {
  return path.join(path.dirname(readAppConfig().databasePath), "hls");
}

// exitReason returns why the preview ffmpeg is gone (null while it runs), so a
// process that failed to spawn or exited early fails start() right away.
async function waitForPlaylist(
  m3u8Path: string,
  timeoutMs: number,
  exitReason: () => string | null,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const reason = exitReason();
    if (reason) throw new Error(reason);
    try {
      const content = fs.readFileSync(m3u8Path, "utf8");
      if (content.includes(".ts")) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, STOP_WAIT_MS));
  }
  throw new Error(
    "Preview timed out — no active input stream on this pipeline",
  );
}

// A request the pipeline's settings rule out (an input asked for while backup is off).
export class PreviewRefusedError extends Error {}

// Names a video's preview: its place in the preview map and the start of its HLS
// directories' names. A hash, so no file name reaches a path or a URL.
export function filePreviewKey(name: string): string {
  return `file-${crypto.createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
}

// The preview an HLS directory belongs to: a pipeline's directory is its id, a video's has
// a number after its key.
export function previewKeyOfDir(dir: string): string {
  return dir.replace(/^(file-[0-9a-f]+)-\d+$/, "$1");
}

export interface FilePreviewRequest {
  // The video's name in the media folder, and its full path.
  name: string;
  path: string;
  startSec: number;
  audioTrackCount: number;
}

export interface PreviewService {
  // `input`: which input of a pipeline with backup on to show (its own stream,
  // over that input's type); null for what the pipeline's outputs
  // read (see pipelineSource.ts). A pipeline has one preview: asking for another
  // input replaces the running one.
  start(
    pipelineId: number,
    audioTrackCount: number,
    input: PipelineInput | null,
  ): Promise<{ hlsUrl: string }>;
  // A video from the media folder, played in real time from `startSec`. A video has one
  // preview: asking for another start time replaces the running one.
  startFile(request: FilePreviewRequest): Promise<{ hlsUrl: string }>;
  // `key`: a pipeline's id, or filePreviewKey() for a video.
  keepalive(key: number | string): boolean;
  stop(key: number | string): void;
  shutdown(): void;
  baseDir: string;
}

export interface PreviewServiceOptions {
  ttlMs?: number;
  reapIntervalMs?: number;
  killDelayMs?: number;
}

interface PreviewEntry {
  proc: ChildProcess;
  // The URL the browser was given for this preview. Returned as-is for a
  // second start on the same pipeline — recomputing it from the new request's
  // track count could name a playlist the running ffmpeg never writes.
  hlsUrl: string;
  // What it shows of its key: a pipeline's input, or a video's start time.
  variant: string;
  outDir: string;
  // A video played to its end: its playlist stays until the preview is stopped or reaped.
  ended: boolean;
  lastKeepaliveMs: number;
}

export function createPreviewService(
  db: Db,
  pipelineSource: Pick<PipelineSource, "stream">,
  options: PreviewServiceOptions = {},
): PreviewService {
  const baseDir = resolveBaseDir();
  const previews = new Map<string, PreviewEntry>();
  const ttlMs = options.ttlMs ?? KEEPALIVE_TTL_MS;
  const reapIntervalMs = options.reapIntervalMs ?? REAP_INTERVAL_MS;
  const killDelayMs = options.killDelayMs ?? KILL_DELAY_MS;
  let videoStarts = 0;

  // A video's directories are numbered per start, so ones a previous run left would stay.
  try {
    for (const dir of fs.readdirSync(baseDir)) {
      if (dir.startsWith("file-")) removeDir(path.join(baseDir, dir));
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[preview] could not clean ${baseDir}:`, err);
    }
  }

  // Reap previews whose dashboard client went away without stopping them
  // (closed tab, crashed browser) — otherwise the ffmpeg runs forever.
  const reapTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of previews) {
      if (now - entry.lastKeepaliveMs > ttlMs) {
        console.log(`[preview] ${key} reaping: no keepalive for ${ttlMs}ms`);
        doStop(key);
      }
    }
  }, reapIntervalMs);
  reapTimer.unref?.();

  function keepalive(key: number | string): boolean {
    const entry = previews.get(String(key));
    if (!entry) return false;
    entry.lastKeepaliveMs = Date.now();
    return true;
  }

  function removeDir(dir: string): void {
    fs.rm(dir, { recursive: true, force: true }, () => {});
  }

  function doStop(id: number | string): void {
    const key = String(id);
    const entry = previews.get(key);
    if (!entry) return;
    previews.delete(key);
    const { proc } = entry;
    // Its ffmpeg is gone already, so nothing else will remove the playlist.
    if (entry.ended) {
      removeDir(entry.outDir);
      return;
    }
    proc.kill("SIGTERM");
    console.log(`[preview] ${key} stopping`);
    const killTimer = setTimeout(() => {
      if (proc.exitCode != null || proc.signalCode != null) return;
      console.warn(
        `[preview] ${key} ffmpeg pid=${proc.pid} still running ${killDelayMs}ms after SIGTERM; sending SIGKILL`,
      );
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, killDelayMs);
    killTimer.unref?.();
    proc.once("exit", () => clearTimeout(killTimer));
  }

  async function start(
    pipelineId: number,
    audioTrackCount: number,
    input: PipelineInput | null,
  ): Promise<{ hlsUrl: string }> {
    const pipeline = db.getPipeline(pipelineId);
    if (!pipeline) throw new PipelineNotFoundError();
    if (input !== null && !pipeline.backup) {
      throw new PreviewRefusedError(
        "This pipeline has no backup input: preview its stream",
      );
    }

    // What the outputs read, or one input over its own type.
    let source: { protocol: InputProtocol; url: string };
    if (input === null) {
      source = pipelineSource.stream(pipeline);
    } else {
      const protocol = inputTypeOf(pipeline, input);
      const name = inputStreamName(pipeline.streamKey, input);
      source = { protocol, url: inputPullUrl(name, protocol) };
    }
    const { protocol: inputProtocol, url: inputUrl } = source;

    // -rw_timeout mirrors the output pull: SRS holds publisher-less RTMP pulls
    // open indefinitely, so a preview whose input never returns would sit
    // blocked on read forever instead of exiting.
    return launch({
      key: String(pipelineId),
      variant: input ?? "",
      inputArgs: [
        "-fflags",
        "+genpts",
        "-rw_timeout",
        String(INPUT_TIMEOUT_US),
        "-i",
        inputUrl,
      ],
      audioTrackCount,
      endsByItself: false,
      description: inputProtocol,
    });
  }

  function startFile(request: FilePreviewRequest): Promise<{ hlsUrl: string }> {
    // `-ss` before the input starts on the keyframe at or before the time, `-re` reads in
    // real time as a live input arrives, and only the `file` protocol is allowed, as for
    // the video's probe.
    return launch({
      key: filePreviewKey(request.name),
      variant: String(request.startSec),
      inputArgs: [
        "-protocol_whitelist",
        "file",
        "-re",
        "-ss",
        String(request.startSec),
        "-i",
        request.path,
      ],
      audioTrackCount: request.audioTrackCount,
      endsByItself: true,
      description: `video from ${request.startSec}s`,
    });
  }

  async function launch({
    key,
    variant,
    inputArgs,
    audioTrackCount,
    endsByItself,
    description,
  }: {
    key: string;
    variant: string;
    inputArgs: string[];
    audioTrackCount: number;
    // A video: ffmpeg exiting with 0 is its end, not a failure.
    endsByItself: boolean;
    description: string;
  }): Promise<{ hlsUrl: string }> {
    // A preview is already running: refresh its keepalive and hand back the
    // URL it was started with (its playlist layout may differ from what this
    // request's track count would produce). Another input or start time replaces it,
    // and a video that played to its end starts again.
    const existing = previews.get(key);
    if (existing && existing.variant === variant && !existing.ended) {
      existing.lastKeepaliveMs = Date.now();
      return { hlsUrl: existing.hlsUrl };
    }
    if (existing) doStop(key);

    // Multiple audio tracks (only possible on an SRT input) become switchable
    // HLS renditions via a master playlist; otherwise a single media playlist.
    // The API already bounds this; clamp again so no caller can make this
    // allocate an argv/array proportional to an arbitrary number.
    audioTrackCount = Math.min(
      MAX_AUDIO_TRACKS,
      Math.max(1, Math.floor(audioTrackCount) || 1),
    );
    const multiTrack = audioTrackCount > 1;
    const playlistName = multiTrack ? "master.m3u8" : "index.m3u8";
    // A video's ffmpeg gets a directory of its own: the one it replaces still writes its
    // last playlist while it stops, which the new start would take for its own.
    const dirName = endsByItself ? `${key}-${++videoStarts}` : key;
    const hlsUrl = `/hls/${dirName}/${playlistName}`;

    const outDir = path.join(baseDir, dirName);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });

    // Copy the video as-is: re-encoding it to a 480p rendition took ~80% of
    // a core per open preview for a 1080p input (one copy takes ~3%), which
    // made previews unusable on a 2 vCPU server. The browser gets the
    // source bitrate instead. Only Chrome is supported, so no transcode
    // fallback: an HEVC input previews only where Chrome can decode it.
    // Segments can only start on a keyframe, so an encoder with a long GOP
    // gives longer segments and a later start than -hls_time suggests.
    const videoArgs = ["-c:v", "copy"];

    // SRT/MPEG-TS sources deliver audio with jittery, occasionally discontinuous
    // timestamps (PCR rounding + SRT packet-loss gaps). Re-encoding those 1:1
    // yields gaps and crackle ("breaking" audio). aresample fills gaps with
    // silence and soft-compensates drift so the AAC output stays continuous.
    // async=1000 lets it correct up to 1000 samples/sec; async=1 is far too
    // weak to absorb the jitter, so audio still breaks with it. Clean RTMP
    // inputs have well-behaved timestamps, so it's a near no-op for them.
    const audioArgs = [
      "-af",
      "aresample=async=1000:first_pts=0",
      "-c:a",
      "aac",
      "-ac",
      "2",
      "-ar",
      "48000",
    ];
    const hlsCommon = [
      "-f",
      "hls",
      "-hls_time",
      "2",
      "-hls_list_size",
      // Keep a larger live window on deployed servers so brief fetch/cache
      // hiccups do not push the player out of range. Tradeoff: slightly
      // more live delay and a few more short-lived segment files on disk.
      "20",
      "-hls_flags",
      "delete_segments+independent_segments",
    ];

    // The playlist whose appearance means the stream is live, and the URL the
    // browser loads. For multi-track we emit a master playlist that exposes each
    // audio track as a switchable EXT-X-MEDIA rendition (hls.js will not surface
    // audio tracks that are merely muxed into a single media playlist), so the
    // browser switches tracks natively. Single-track stays a plain media playlist.
    let outputArgs: string[];
    let readyPlaylist: string;
    if (multiTrack) {
      const audioMaps = Array.from({ length: audioTrackCount }, (_, i) => [
        "-map",
        `0:a:${i}`,
      ]).flat();
      const varStreamMap = [
        "v:0,agroup:aud",
        ...Array.from(
          { length: audioTrackCount },
          (_, i) =>
            `a:${i},agroup:aud,name:track${i + 1}${i === 0 ? ",default:yes" : ""}`,
        ),
      ].join(" ");
      outputArgs = [
        "-map",
        "0:v:0?",
        ...audioMaps,
        ...videoArgs,
        ...audioArgs,
        ...hlsCommon,
        "-hls_segment_filename",
        path.join(outDir, "v%v_%d.ts"),
        "-master_pl_name",
        "master.m3u8",
        "-var_stream_map",
        varStreamMap,
        path.join(outDir, "v%v.m3u8"),
      ];
      readyPlaylist = path.join(outDir, "v0.m3u8");
    } else {
      outputArgs = [
        "-map",
        "0:v:0?",
        "-map",
        "0:a:0?",
        ...videoArgs,
        ...audioArgs,
        ...hlsCommon,
        path.join(outDir, "index.m3u8"),
      ];
      readyPlaylist = path.join(outDir, "index.m3u8");
    }

    const proc = childProcess.spawn(FFMPEG_CMD, [...inputArgs, ...outputArgs], {
      stdio: ["ignore", "ignore", "pipe"],
      env: ffmpegEnv(),
    });

    const entry: PreviewEntry = {
      proc,
      hlsUrl,
      variant,
      outDir,
      ended: false,
      lastKeepaliveMs: Date.now(),
    };
    previews.set(key, entry);
    console.log(
      `[preview] ${key} started pid=${proc.pid} ${description} multiTrack=${multiTrack} tracks=${audioTrackCount}`,
    );

    let stderrTail = "";
    proc.stderr?.on("data", (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_BYTES);
    });

    // A failed spawn (ENOENT, EAGAIN) emits 'error' and 'close' but no
    // 'exit', so cleanup hangs off 'close'.
    let exitReason: string | null = null;
    proc.on("error", (err) => {
      exitReason = `Preview FFmpeg failed to start: ${err.message}`;
      console.warn(`[preview] ${key} ffmpeg failed to start: ${err.message}`);
    });

    proc.on("close", (code, signal) => {
      // The end of a video: keep its playlist for the player, which is some seconds
      // behind, until the preview is stopped or nobody watches it.
      if (endsByItself && code === 0 && previews.get(key) === entry) {
        entry.ended = true;
        console.log(`[preview] ${key} reached the end of the video`);
        return;
      }
      exitReason ??=
        "Preview FFmpeg exited — no active input stream on this pipeline";
      if (previews.get(key) === entry) previews.delete(key);
      // Clean up the HLS dir unless a newer preview now owns it
      // (covers both a user stop, which clears the map entry first, and a crash).
      if (previews.get(key)?.outDir !== outDir) removeDir(outDir);
      if (code && code !== 0 && signal !== "SIGTERM" && signal !== "SIGKILL") {
        console.warn(
          `[preview] ${key} ffmpeg exited code=${code}:\n${stderrTail.trim()}`,
        );
      } else {
        console.log(`[preview] ${key} exited`);
      }
    });

    try {
      await waitForPlaylist(readyPlaylist, 10_000, () => exitReason);
    } catch (err) {
      // Another start may have replaced this one while it waited.
      if (previews.get(key) === entry) doStop(key);
      throw err;
    }

    return { hlsUrl };
  }

  function shutdown(): void {
    clearInterval(reapTimer);
    for (const entry of previews.values()) {
      try {
        entry.proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
    previews.clear();
  }

  return { start, startFile, keepalive, stop: doStop, shutdown, baseDir };
}
