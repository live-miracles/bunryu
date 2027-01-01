import {
  isCleanUrlText,
  MAX_AUDIO_CHANNELS,
  MAX_AUDIO_TRACKS,
} from "./inputLimits.ts";

interface VideoEncodingPreset {
  args: string[];
}

// The vertical encodes halve a frame rate above 30 (50 to 25, 60 to 30) before any other
// filtering, which saves their CPU. A rate FFmpeg could not tell (0) or misread from
// timestamps (1000) becomes 30, so it can never multiply the frames to encode.
const VERTICAL_FPS =
  "fps='if(between(source_fps,1,31),source_fps,if(between(source_fps,31,61),source_fps/2,30))'";

// 720x1280: the middle of the picture, 720x648 from a 16:9 input, over a blurred copy
// that fills the frame. The copy is blurred at a quarter of the size and scaled up:
// it looks the same as blurring at full size and costs much less.
const VERTICAL_BLUR_FILTER = [
  `${VERTICAL_FPS},split=2[bg][fg]`,
  "[bg]crop='min(iw,ih*9/16)':'min(ih,iw*16/9)',scale=180:320:flags=fast_bilinear,boxblur=3:1,scale=720:1280:flags=fast_bilinear[bg]",
  "[fg]crop='min(iw,ih*10/9)':ih,scale=720:-2:flags=fast_bilinear[fg]",
  "[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1",
].join(";");

// Capped bitrate, a keyframe about every 2 s (50 frames at 25-30 fps) and 8-bit 4:2:0,
// which vertical platforms expect whatever the input is.
const VERTICAL_X264_ARGS = [
  "-c:v",
  "libx264",
  "-preset",
  "veryfast",
  "-pix_fmt",
  "yuv420p",
  "-g",
  "50",
  "-b:v",
  "3000k",
  "-maxrate",
  "3000k",
  "-bufsize",
  "6000k",
];

export const ENCODINGS: Record<string, VideoEncodingPreset> = {
  copy: {
    args: ["-c:v", "copy"],
  },
  "720p": {
    args: [
      "-vf",
      "scale=1280:720",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-b:v",
      "3000k",
    ],
  },
  "1080p": {
    args: [
      "-vf",
      "scale=1920:1080",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-b:v",
      "5000k",
    ],
  },
  vertical_rotate: {
    args: [
      "-vf",
      // The longer side becomes 1280, so no input shape can make a larger picture.
      `${VERTICAL_FPS},scale=1280:1280:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,transpose=1`,
      ...VERTICAL_X264_ARGS,
    ],
  },
  vertical_blur: {
    args: ["-vf", VERTICAL_BLUR_FILTER, ...VERTICAL_X264_ARGS],
  },
};

// The AAC bitrates, in kbps, a re-encoded track can have. The default is left out of the
// stored value, so two ways of asking for it can't make two shared encodes.
const AUDIO_BITRATES = [96, 128, 160, 192, 256, 320];
const DEFAULT_AUDIO_BITRATE = 160;

// "1c0b192" is the selection "1c0" at 192 kbps; without a "b" it is at the default. One
// bitrate applies to every track of a track list.
export function splitAudioBitrate(audioEncoding: string): {
  selection: string;
  bitrate: number;
} {
  const m = /^(.*)b(\d+)$/.exec(audioEncoding);
  return m
    ? { selection: m[1]!, bitrate: Number(m[2]) }
    : { selection: audioEncoding, bitrate: DEFAULT_AUDIO_BITRATE };
}

// One audio track, and optionally the one audio channel of it to send on both sides: "1" is
// track 1, "1c0" its channel 0 (both counted from 0). Null for copy and for a track list,
// which takes no channel.
export function parseSingleTrack(
  audioEncoding: string,
): { track: string; channel: string | null } | null {
  const m = /^(\d+)(?:c(\d+))?$/.exec(
    splitAudioBitrate(audioEncoding).selection,
  );
  return m ? { track: m[1]!, channel: m[2] ?? null } : null;
}

// What an output's audio becomes when its pipeline's inputs start or stop including an SRT
// one. An RTMP destination moves between "copy" and Track 1 only: copy from SRT can jitter,
// and Track 1 from RTMP re-encodes for nothing. A chosen track or channel is never changed,
// as it could not be got back, and neither is an SRT destination. The dashboard's form has
// the same rule (adjustedAudioEncoding in public/ts/core/audio-encoding.ts).
export function audioEncodingForInputChange(
  audioEncoding: string,
  url: string,
  hasSrtInput: boolean,
): string {
  if (url.startsWith("srt://")) return audioEncoding;
  if (hasSrtInput) return audioEncoding === "copy" ? "0" : audioEncoding;
  return splitAudioBitrate(audioEncoding).selection === "0"
    ? "copy"
    : audioEncoding;
}

// Any non-'copy' audioEncoding (an explicit track selection) forces a real
// transcode. On an SRT origin this also fixes timestamp jitter (raw MPEG-TS
// PCR rounding / packet-loss gaps): aresample=async=1 tracks the real clock by
// adding/dropping samples to absorb that drift without inventing new PTS,
// which needs a real decode. A native RTMP origin has well-behaved timestamps
// (its pull never passes through an SRT to RTMP remux), so a transcode from an
// RTMP origin just normalizes the codec/format with no filter.
// `channel` sends that one channel of the track on both sides (null keeps the track's own
// sound, downmixed to stereo). A channel the track doesn't have is silence, not an error:
// the dashboard's advice line is what reports it.
function encodeAudioArgs(
  isSrtOrigin: boolean,
  channel: string | null,
  bitrate: number,
): string[] {
  const filters: string[] = [];
  if (isSrtOrigin) filters.push("aresample=async=1:first_pts=0");
  if (channel !== null)
    filters.push(`pan=stereo|c0=c${channel}|c1=c${channel}`);
  return [
    ...(filters.length > 0 ? ["-af", filters.join(",")] : []),
    "-c:a",
    "aac",
    "-b:a",
    `${bitrate}k`,
    "-ac",
    "2",
    "-ar",
    "48000",
  ];
}

// Explicit map for FLV: ffmpeg's default picks the highest-channel stream, which
// can be an unwanted program mix. 'copy' means "default track" (0) and stays
// optional ('?') since a source with no audio at all is a legitimate,
// non-error case. An explicit numeric selection is a deliberate pick of a
// specific track, so it's mapped without '?': if the input doesn't actually
// have that track (e.g. picked before the input connected, or it just has
// fewer tracks than expected), ffmpeg fails fast instead of silently shipping
// a muted output — same as the SRT/mpegts path in buildAudioMapArgs below.
function buildSinkMapArgs(audioTrack: string, isSrt: boolean): string[] {
  if (isSrt) return buildAudioMapArgs(audioTrack);
  if (audioTrack === "copy") {
    return ["-map", "0:v:0?", "-map", "0:a:0?"];
  }
  const idx = audioTrack.split(",")[0].trim();
  return ["-map", "0:v:0?", "-map", `0:a:${idx}`];
}

// To SRT 'copy' sends every audio track; without a map ffmpeg would pick one. A track the
// input declares but sends no data on makes ffmpeg exit ("sample rate not set"): the
// dashboard's advice line names it.
function buildAudioMapArgs(audioTrack: string): string[] {
  if (audioTrack === "copy") return ["-map", "0:v:0?", "-map", "0:a?"];
  const indices = audioTrack
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const args: string[] = ["-map", "0:v:0"];
  for (const idx of indices) {
    args.push("-map", `0:a:${idx}`);
  }
  return args;
}

// The environment every FFmpeg/ffprobe child gets: only what it can use, never
// the app's own (BUNRYU_DASHBOARD_PASSWORD would otherwise sit in
// /proc/<pid>/environ of every output). SSL_CERT_* lets RTMPS find a CA bundle
// if TLS verification is ever turned on; LD_LIBRARY_PATH keeps a dynamically
// linked ffmpeg working.
const FFMPEG_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "LD_LIBRARY_PATH",
];

export function ffmpegEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of FFMPEG_ENV_KEYS) {
    if (env[key] !== undefined) result[key] = env[key];
  }
  return result;
}

// Abort the pull if no input data is read for this long (microseconds, ffmpeg's
// -rw_timeout unit). SRS holds publisher-less RTMP pulls open indefinitely (Goryu ends an
// SRT one after 10 s), so without this an output whose input never returns (or sits on a
// stale half-open socket) would hang "running" forever. On timeout ffmpeg exits, the retry loop takes
// over, and the output is restarted once the input is live again. Exported so
// the preview's ffmpeg pull uses the same bound.
export const INPUT_TIMEOUT_US = 10 * 60 * 1_000_000; // 10 minutes

// Give up on an RTMP/RTMPS destination whose writes stay blocked. A destination
// that accepts the connection but then stops reading (or never answers) leaves
// the TCP socket ESTABLISHED, which the socket watchdog treats as healthy, and
// without a bound ffmpeg waits forever; only the progress watchdog restarts it
// (about 45-50 s after progress stops, 90 s or more if the destination never
// answered at all). With this, ffmpeg exits on its own. Measured with the pinned
// ffmpeg: 10 s when the destination never answers (RTMP and RTMPS), 30 s when
// RTMP writes block mid-stream (3x the value), about 10 s for RTMPS; a connect
// that never completes already ends after ffmpeg's own 5 s, and a healthy
// destination is unaffected. Only RTMP/RTMPS: for SRT the option means something
// else. Never use -timeout here: for RTMP it switches the output to listen mode.
export const OUTPUT_IO_TIMEOUT_US = 10 * 1_000_000;

function outputTimeoutArgs(url: string): string[] {
  return url.startsWith("rtmp://") || url.startsWith("rtmps://")
    ? ["-rw_timeout", String(OUTPUT_IO_TIMEOUT_US)]
    : [];
}

// FFmpeg sends RTMP in 128-byte chunks, two writes each, unless the server announces a larger
// size. YouTube announces none, which made an output to it cost several times the CPU of one to
// another platform. `-rtmp_chunk_size` is our own patch (scripts/ffmpeg/): another FFmpeg exits on
// it, which the startup check names (ffmpegCheck.ts).
const YOUTUBE_CHUNK_SIZE = 4096;

function chunkSizeArgs(url: string): string[] {
  const isYoutube =
    /^rtmps?:\/\/(?:[^/?#]*@)?(?:[^/?#@:]+\.)?youtube\.com(?=[:/?#]|$)/i.test(
      url,
    );
  return isYoutube ? ["-rtmp_chunk_size", String(YOUTUBE_CHUNK_SIZE)] : [];
}

// How long the muxer holds one stream back to wait for the other: an input's video can stop
// for seconds while its audio goes on
// (fail-reports/2026-12-19-video-gap-av-desync-shared-encode.md). The default, 10 s, is
// longer than the 5 s of silence after which SRS drops a publisher. Copied video only: an
// encoder's own delay can exceed 1 s, and FFmpeg then fails at start.
const COPY_INTERLEAVE_WAIT_US = 1_000_000;

// True for the command line of an FFmpeg that buildFfmpegArgs built: it always reads
// its input with the long `-rw_timeout` and reports `-progress pipe:1`, which no
// other FFmpeg of ours (a preview has no progress pipe) does together. Used to find
// the ones a previous instance left behind; a test keeps the builder and this in step.
export function isOutputFfmpegArgs(args: readonly string[]): boolean {
  const progressIdx = args.indexOf("-progress");
  const timeoutIdx = args.indexOf("-rw_timeout");
  return (
    progressIdx >= 0 &&
    args[progressIdx + 1] === "pipe:1" &&
    timeoutIdx >= 0 &&
    args[timeoutIdx + 1] === String(INPUT_TIMEOUT_US)
  );
}

// A Switcher reads its input on this host, so a stall is a stuck session, not a slow network: ten seconds without data ends the process, and its supervisor starts it
// again. Microseconds, like -rw_timeout. Over RTMP only: an SRT pull keeps to the limit in its URL
// (srtPullUrl), and Goryu closes it about 10 s after the encoder went away.
const SWITCHER_INPUT_TIMEOUT_US = 10 * 1_000_000;

// The command of a Switcher (services/switcher.ts): copy everything the input has onto the
// pipeline's own stream key, with timestamps shifted by `offsetSec`, the time since the
// pipeline's switch epoch or, if later, where the last Switcher's timestamps ended, so the
// readers of the key see no step back across the swap of one Switcher for the next.
// `-progress pipe:1` is also the SIGPIPE coupling that ends an orphan (see
// createOutputService). Over SRT the format probe is cut short: with the default (over 5 s)
// the new publisher comes too late for the readers of the key, which close (ADR 0012).
export function buildSwitcherArgs(
  inputUrl: string,
  publishUrl: string,
  offsetSec: number,
): string[] {
  const isSrt = inputUrl.startsWith("srt://");
  return switcherArgs(
    [
      "-rw_timeout",
      String(SWITCHER_INPUT_TIMEOUT_US),
      ...(isSrt ? ["-analyzeduration", "1000000", "-probesize", "500000"] : []),
      "-i",
      inputUrl,
    ],
    ["0"],
    publishUrl,
    offsetSec,
  );
}

// How a Switcher plays a pipeline's video input: over and over, or once from `startSec`.
export interface SwitcherVideo {
  file: string;
  loop: boolean;
  startSec: number;
}

// The command of a Switcher on the pipeline's video input: the file at its own pace (`-re`),
// copied like a live input onto the Switcher stream. A start time plays the file once from
// there, never with `-stream_loop`: every loop would start at 0 again, and timestamps go
// backwards (design decisions, the video input); a looping video's first pass from a start time
// is such a run, and the Switcher loops it from 0 after. Only `file:` is read, whatever the name looks like. No
// read timeout: a local file does not stall, and the end of one played once is a clean exit.
// Unlike a live input a file can have tracks the stream cannot carry (a cover image, subtitles,
// over RTMP a second audio track), and FFmpeg ends at the first of them: only the video and the
// audio tracks the protocol takes are read.
export function buildSwitcherFileArgs(
  video: SwitcherVideo,
  publishUrl: string,
  offsetSec: number,
): string[] {
  return switcherArgs(
    [
      "-re",
      ...(video.startSec > 0
        ? ["-ss", String(video.startSec)]
        : video.loop
          ? ["-stream_loop", "-1"]
          : []),
      "-protocol_whitelist",
      "file",
      "-i",
      `file:${video.file}`,
    ],
    ["0:V:0?", publishUrl.startsWith("srt://") ? "0:a?" : "0:a:0?"],
    publishUrl,
    offsetSec,
  );
}

function switcherArgs(
  inputArgs: string[],
  maps: string[],
  publishUrl: string,
  offsetSec: number,
): string[] {
  return [
    "-nostats",
    "-loglevel",
    "warning",
    "-stats_period",
    "3",
    ...inputArgs,
    "-progress",
    "pipe:1",
    ...maps.flatMap((map) => ["-map", map]),
    "-c",
    "copy",
    "-output_ts_offset",
    offsetSec.toFixed(3),
    "-f",
    publishUrl.startsWith("srt://") ? "mpegts" : "flv",
    publishUrl,
  ];
}

// The `offsetSec` a command line of buildSwitcherArgs was built with.
export function switcherOffsetSec(args: readonly string[]): number {
  return Number(args[args.indexOf("-output_ts_offset") + 1]);
}

// True for the command line of an FFmpeg that buildSwitcherArgs built: no other FFmpeg of
// ours shifts its output timestamps. Used to find the ones a previous instance left behind,
// which would hold the pipeline's key against the new Switcher.
export function isSwitcherFfmpegArgs(args: readonly string[]): boolean {
  const progressIdx = args.indexOf("-progress");
  return (
    progressIdx >= 0 &&
    args[progressIdx + 1] === "pipe:1" &&
    args.includes("-output_ts_offset")
  );
}

// The segment muxer always splits: a recording that is not to be split gets a segment longer
// than it can last (10 years).
const UNSPLIT_SEGMENT_SEC = 10 * 365 * 24 * 3600;

// The command of a recording (services/recordings.ts): copy every track of what the outputs
// read into MPEG-TS, which stays playable up to its last packet whatever stops the writer,
// with a new file every `splitMinutes`, or never for 0. `destination` is a `file:` pattern with
// strftime fields (utils/recording.ts), so each file is named for the time it starts. The input is on this
// host, so a stall is a stuck session, as for a Switcher. `-progress pipe:1` also ends an
// orphan by SIGPIPE.
export function buildRecordingArgs(
  inputUrl: string,
  destination: string,
  splitMinutes: number,
): string[] {
  return [
    "-nostats",
    "-loglevel",
    "warning",
    "-stats_period",
    "3",
    "-rw_timeout",
    String(SWITCHER_INPUT_TIMEOUT_US),
    "-i",
    inputUrl,
    "-progress",
    "pipe:1",
    "-map",
    "0",
    "-c",
    "copy",
    "-f",
    "segment",
    "-segment_time",
    String(splitMinutes > 0 ? splitMinutes * 60 : UNSPLIT_SEGMENT_SEC),
    "-segment_format",
    "mpegts",
    // Written packet by packet: a process that has to be killed (FFmpeg does not leave a
    // read with nothing to read on one SIGTERM) loses none of what it had read.
    "-segment_format_options",
    "flush_packets=1",
    "-reset_timestamps",
    "1",
    "-strftime",
    "1",
    destination,
  ];
}

// True for the command line of an FFmpeg that buildRecordingArgs built: no other FFmpeg of
// ours writes MPEG-TS segments with progress on stdout.
export function isRecordingFfmpegArgs(args: readonly string[]): boolean {
  const progressIdx = args.indexOf("-progress");
  return (
    progressIdx >= 0 &&
    args[progressIdx + 1] === "pipe:1" &&
    args.includes("-segment_format")
  );
}

// Build a single ffmpeg command that pulls the input once and pushes it to one
// destination. The destination's audio track(s) are selected via -map; SRT
// destinations use mpegts, everything else uses flv.
// Own keys only: `constructor` and `toString` are on every plain object but are no preset.
export function isKnownEncoding(name: string): boolean {
  return Object.hasOwn(ENCODINGS, name);
}

// An audio transcode decodes the input's audio, so a wrong reading of it at start
// (sample rate, channel layout) is heard on every output until the process is
// restarted (fail-reports/2026-11-28-shared-encode-audio-distortion.md). Only
// those processes run at `info` so the stream description is on stderr; the
// others, which copy, stay at `warning`.
export function logsInputInfo(audioEncoding: string): boolean {
  return audioEncoding !== "copy";
}

// What FFmpeg printed about its input: from the first `Input #` line to the
// `Press [q]` / `Output #` line that follows the stream mapping. `push` returns
// those lines (the pull URL, which carries the stream key, masked) once, when the
// block ends, and null for every other line.
const INPUT_INFO_MAX_LINES = 24;
const INPUT_INFO_MAX_LINE_CHARS = 300;

export function createInputInfoCollector(): {
  push(line: string): string[] | null;
} {
  let lines: string[] | null = null;
  let done = false;
  return {
    push(raw) {
      if (done) return null;
      const line = raw.trimEnd();
      if (lines === null) {
        if (!/^Input #\d+/.test(line)) return null;
        lines = [];
      } else if (
        /^(Press \[q\]|Output #\d+)/.test(line) ||
        lines.length >= INPUT_INFO_MAX_LINES
      ) {
        done = true;
        return lines;
      }
      lines.push(
        line
          .replace(/ from '[^']*'/, " from '<input>'")
          .slice(0, INPUT_INFO_MAX_LINE_CHARS),
      );
      return null;
    },
  };
}

export function buildFfmpegArgs(
  inputUrl: string,
  url: string,
  audioEncoding: string,
  videoEncoding = "copy",
): string[] {
  const isSrtDestination = url.startsWith("srt://");
  const isRtmpDestination =
    url.startsWith("rtmp://") || url.startsWith("rtmps://");
  const isSrtOrigin = inputUrl.startsWith("srt://");
  const preset = isKnownEncoding(videoEncoding) ? videoEncoding : "copy";
  const encArgs = ENCODINGS[preset].args;
  const args: string[] = [
    // Keep stderr quiet: '-nostats' drops the ~2/s "frame=…bitrate=…" line and
    // '-loglevel warning' the one-time info banner. With hundreds of outputs
    // those stderr writes are pure GC/event-loop pressure on the parent, and we
    // already read live bitrate from '-progress pipe:1'. Warnings/errors are
    // still emitted so the stderr tail explains failures. An audio transcode
    // (a handful at a time) keeps the banner, which says how FFmpeg read the
    // input's streams; see logsInputInfo.
    "-nostats",
    "-loglevel",
    logsInputInfo(audioEncoding) ? "info" : "warning",
    ...(logsInputInfo(audioEncoding) ? ["-hide_banner"] : []),
    // Emit '-progress pipe:1' every 3s instead of the default ~1s. The only
    // consumer (live bitrate) is sampled at the 5s health-poll cadence, so a
    // sub-5s update rate is invisible — at hundreds of outputs the extra
    // stdout writes are pure event-loop/GC churn on the parent. 3s keeps each
    // poll's bitrate at most ~3s stale while cutting the write rate ~3x.
    // (Progress on stdout is also the SIGPIPE keepalive that lets ffmpeg
    // self-exit when the parent dies; at 3s that detection is still prompt.)
    "-stats_period",
    "3",
    // Drop packets the demuxer/decoder already knows are broken (bad CRC,
    // desynced bitstream) before they reach the AAC decoder. Without this, a
    // glitchy input can hand the decoder a corrupt frame it misparses as a
    // bogus channel layout (seen as "Full-on remixing from 22.2" in the
    // 2026-07-10 incident), which is what triggered the swresample memory
    // blow-up — see fail-reports/2026-07-10-pipeline1-output-oom-cascade.md.
    "-fflags",
    "+discardcorrupt",
    "-err_detect",
    "crccheck+bitstream",
    "-rw_timeout",
    String(INPUT_TIMEOUT_US),
  ];

  // Bonded SRT recovery can deliver a short burst of already-buffered
  // MPEG-TS packets. Pace only live SRT-to-RTMP/RTMPS outputs so YouTube
  // does not see those packets as faster-than-real-time video. SRT outputs
  // retain their existing behavior, and RTMP-origin outputs do not need this
  // guard.
  if (isSrtOrigin && isRtmpDestination) args.push("-readrate", "1");
  args.push("-i", inputUrl, "-progress", "pipe:1");

  const { selection, bitrate } = splitAudioBitrate(audioEncoding);
  const single = parseSingleTrack(audioEncoding);
  const mapArgs = buildSinkMapArgs(
    single?.track ?? selection,
    isSrtDestination,
  );
  // 'copy' always means a literal stream copy, regardless of origin/destination
  // protocol. Anything else (an explicit track index/list) forces a real
  // transcode — see encodeAudioArgs for when that adds a filter.
  const audioArgs =
    audioEncoding === "copy"
      ? (["-c:a", "copy"] as const)
      : encodeAudioArgs(isSrtOrigin, single?.channel ?? null, bitrate);
  const fmt = isSrtDestination ? ["-f", "mpegts"] : ["-f", "flv"];
  args.push(
    ...mapArgs,
    ...encArgs,
    ...audioArgs,
    ...(preset === "copy"
      ? ["-max_interleave_delta", String(COPY_INTERLEAVE_WAIT_US)]
      : []),
    ...fmt,
    ...chunkSizeArgs(url),
    ...outputTimeoutArgs(url),
    url,
  );
  return args;
}

export function validateOutputUrl(url: string): boolean {
  return (
    isCleanUrlText(url) &&
    (url.startsWith("rtmp://") ||
      url.startsWith("rtmps://") ||
      url.startsWith("srt://"))
  );
}

export function validateAudioEncoding(value: unknown): string | null {
  // Only an absent/empty encoding defaults to 'copy' — checking truthiness
  // instead would also catch other-typed falsy JSON values (0, false) sent
  // by a raw API call and silently reinterpret them as 'copy' rather than
  // rejecting them.
  if (value === undefined || value === null || value === "" || value === "copy")
    return "copy";
  if (typeof value !== "string") return null;
  const { selection, bitrate } = splitAudioBitrate(value.trim());
  if (!AUDIO_BITRATES.includes(bitrate)) return null;
  const valid = validateAudioSelection(selection);
  if (valid === null || bitrate === DEFAULT_AUDIO_BITRATE) return valid;
  return `${valid}b${bitrate}`;
}

// The tracks, and the channel, of a re-encode.
function validateAudioSelection(value: string): string | null {
  const single = parseSingleTrack(value);
  if (single && single.channel !== null) {
    return Number(single.track) < MAX_AUDIO_TRACKS &&
      Number(single.channel) < MAX_AUDIO_CHANNELS
      ? value
      : null;
  }
  const parts = value.split(",").map((s) => s.trim());
  if (parts.length > MAX_AUDIO_TRACKS) return null;
  if (!parts.every((p) => /^\d+$/.test(p) && Number(p) < MAX_AUDIO_TRACKS))
    return null;
  return parts.join(",");
}
