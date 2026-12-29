import type { MediaProbe } from "../types.ts";

// The media page's rules, without the DOM.

// A preview's id: a pipeline's id, or this prefix and a video's name.
const FILE_PREVIEW = "file:";

export const filePreviewId = (name: string): string => `${FILE_PREVIEW}${name}`;

export function previewPath(id: string): string {
  return id.startsWith(FILE_PREVIEW)
    ? `/api/media/files/${encodeURIComponent(id.slice(FILE_PREVIEW.length))}/preview`
    : `/api/pipelines/${id}/preview`;
}

export const mediaFilePath = (name: string): string =>
  `/api/media/files/${encodeURIComponent(name)}`;

// `hh:mm:ss`, `mm:ss` or seconds, as seconds; blank is 0, anything else null.
export function parseStartTime(text: string): number | null {
  const value = text.trim();
  if (value === "") return 0;
  if (!/^\d+(:[0-5]?\d){0,2}$/.test(value)) return null;
  return value.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

// "1:02:03" or "2:03"; a dash when the length is not known.
export function formatLength(seconds: number | null): string {
  if (seconds === null) return "—";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0
    ? `${h}:${two(m)}:${two(total % 60)}`
    : `${m}:${two(total % 60)}`;
}

const CODEC_NAMES: Record<string, string> = { h264: "H.264", hevc: "H.265" };
const codecName = (codec: string): string =>
  Object.hasOwn(CODEC_NAMES, codec) ? CODEC_NAMES[codec] : codec.toUpperCase();

const INTERLACED = new Set(["tt", "bb", "tb", "bt"]);

// "1920x1080 50fps H.264 High · AAC 48 kHz stereo · 2 tracks". Plain text: escape it.
export function formatSummary(probe: MediaProbe): string {
  const parts: string[] = [];
  const video = probe.video;
  if (video) {
    parts.push(
      [
        `${video.width}x${video.height}`,
        video.fps ? `${Number(video.fps.toFixed(2))}fps` : "",
        video.fieldOrder && INTERLACED.has(video.fieldOrder)
          ? "interlaced"
          : "",
        codecName(video.codec),
        video.profile,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  const audio = probe.audio;
  if (audio) {
    const channels =
      audio.channel === 1
        ? "mono"
        : audio.channel === 2
          ? "stereo"
          : `${audio.channel} ch`;
    parts.push(
      [
        codecName(audio.codec),
        audio.sample_rate ? `${audio.sample_rate / 1000} kHz` : "",
        channels,
      ]
        .filter(Boolean)
        .join(" "),
    );
  } else {
    parts.push("no audio");
  }
  if (probe.audioTracks.length > 1) {
    parts.push(`${probe.audioTracks.length} tracks`);
  }
  return parts.join(" · ");
}

// What to do with the answer to one upload chunk. `status` 0 is no answer; `have` is the
// size of the server's copy, which it gives when the chunk does not continue it.
export function uploadStep(
  status: number,
  have: number | undefined,
  offset: number,
  length: number,
): "next" | "retry" | "fail" {
  if (status >= 200 && status < 300) return "next";
  // The chunk arrived and only its answer was lost.
  if (status === 409 && have === offset + length) return "next";
  if (status === 409 && have === offset) return "retry";
  // 507 is a full disk: sending the chunk again changes nothing.
  return status === 0 || (status >= 500 && status !== 507) ? "retry" : "fail";
}
