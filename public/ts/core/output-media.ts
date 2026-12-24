import type {
  AudioInfo,
  InputHealth,
  OutputView,
  VideoInfo,
} from "../types.ts";

// What a running output sends, worked out from its input and its settings, for the
// Overview's "Stream specification" cell of outputs and shared encodes. It follows the
// FFmpeg arguments in src/utils/ffmpeg.ts; nothing measures the output itself.

type MediaInput = Pick<InputHealth, "video" | "audio" | "audioTracks">;
type MediaOutput = Pick<OutputView, "url" | "videoEncoding" | "audioEncoding">;

type OutputVideoResolution = { width: number; height: number };
type OutputVideoContext = { input: MediaInput; output: MediaOutput };
type OutputVideoValue<T> = T | "copy" | ((ctx: OutputVideoContext) => T | null);
type OutputVideoDisplayPreset = {
  codec: OutputVideoValue<string>;
  resolution?: OutputVideoValue<OutputVideoResolution>;
  fps?: OutputVideoValue<number | null>;
  fieldOrder?: OutputVideoValue<string | null>;
};

const OUTPUT_VIDEO_PRESETS: Record<string, OutputVideoDisplayPreset> = {
  copy: { codec: "copy", resolution: "copy", fps: "copy", fieldOrder: "copy" },
  "720p": {
    codec: "h264",
    resolution: { width: 1280, height: 720 },
    fps: "copy",
  },
  "1080p": {
    codec: "h264",
    resolution: { width: 1920, height: 1080 },
    fps: "copy",
  },
  vertical_rotate: {
    codec: "h264",
    resolution: ({ input }) => rotatedScaleResolution(input.video, 1280),
    fps: ({ input }) => verticalFps(input.video),
    fieldOrder: "copy",
  },
  vertical_blur: {
    codec: "h264",
    resolution: { width: 720, height: 1280 },
    fps: ({ input }) => verticalFps(input.video),
    fieldOrder: "copy",
  },
};

// A chosen audio track is re-encoded to AAC stereo 48 kHz on either protocol
// (`encodeAudioArgs`); 'copy' copies the input's audio.
const REENCODED_AUDIO = {
  codec: "aac",
  profile: "LC",
  channel: 2,
  sample_rate: 48000,
};

export interface OutputMedia {
  video: Pick<
    VideoInfo,
    "codec" | "width" | "height" | "fps" | "fieldOrder" | "profile" | "level"
  > | null;
  audio: Pick<
    AudioInfo,
    "codec" | "profile" | "channel" | "sample_rate"
  > | null;
}

// The picture with its longer side scaled to `longSide`, then turned 90°.
function rotatedScaleResolution(
  video: VideoInfo | null,
  longSide: number,
): { width: number; height: number } | null {
  if (!video?.width || !video.height) return null;
  const factor = longSide / Math.max(video.width, video.height);
  const even = (side: number) =>
    Math.max(2, Math.round((side * factor) / 2) * 2);
  return { width: even(video.height), height: even(video.width) };
}

// VERTICAL_FPS in src/utils/ffmpeg.ts.
function verticalFps(video: VideoInfo | null): number | null {
  const fps = video?.fps;
  if (!fps) return null;
  if (fps <= 31) return fps;
  return fps <= 61 ? fps / 2 : 30;
}

function inputResolution(
  video: VideoInfo | null,
): OutputVideoResolution | null {
  return video ? { width: video.width, height: video.height } : null;
}

function resolveOutputVideoValue<T>(
  value: OutputVideoValue<T> | undefined,
  copyValue: T | null,
  ctx: OutputVideoContext,
): T | null {
  if (value === undefined) return null;
  if (value === "copy") return copyValue;
  if (typeof value === "function")
    return (value as (ctx: OutputVideoContext) => T | null)(ctx);
  return value;
}

export function deriveOutputMedia(
  input: MediaInput,
  output: MediaOutput,
): OutputMedia {
  const preset =
    OUTPUT_VIDEO_PRESETS[output.videoEncoding] ?? OUTPUT_VIDEO_PRESETS.copy;
  const ctx = { input, output };
  const codec = resolveOutputVideoValue(
    preset.codec,
    input.video?.codec ?? null,
    ctx,
  );
  const resolution = resolveOutputVideoValue(
    preset.resolution ?? "copy",
    inputResolution(input.video),
    ctx,
  );
  const fps = resolveOutputVideoValue(
    preset.fps ?? "copy",
    input.video?.fps ?? null,
    ctx,
  );
  const fieldOrder = resolveOutputVideoValue(
    preset.fieldOrder ?? "copy",
    input.video?.fieldOrder ?? null,
    ctx,
  );
  const copiesInputVideo = output.videoEncoding === "copy";
  const video = codec
    ? {
        codec,
        width: resolution?.width ?? 0,
        height: resolution?.height ?? 0,
        fps,
        fieldOrder,
        profile: copiesInputVideo ? (input.video?.profile ?? "") : "",
        level: copiesInputVideo ? (input.video?.level ?? "") : "",
      }
    : null;

  if (!output.url) return { video, audio: null };
  if (output.audioEncoding && output.audioEncoding !== "copy") {
    return { video, audio: REENCODED_AUDIO };
  }
  // Copied as it is: the first track over RTMP (FLV carries one), every track over SRT,
  // of which the first is shown.
  const track = input.audioTracks[0];
  const audio = track
    ? {
        codec: track.codec,
        profile: track.profile,
        channel: track.channels,
        sample_rate: track.sampleRate,
      }
    : input.audio;
  return { video, audio };
}
