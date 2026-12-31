import type { MediaFile, MediaProbe, VideoProbe } from "../types.ts";
import { audioSpecLines, videoSpec } from "./media-spec.ts";
import { escapeHtml } from "./utils.ts";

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

// "01:02:03": a video input's start time as its field shows it.
export function formatClock(seconds: number): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(Math.floor(seconds / 3600))}:${two(Math.floor((seconds % 3600) / 60))}:${two(seconds % 60)}`;
}

// A file name of at most `max` characters, cut in the middle so that its start, and its end
// with the extension, still show. For a <select>, where CSS cannot do it.
export function shortName(name: string, max = 32): string {
  const chars = Array.from(name);
  if (chars.length <= max) return name;
  const head = Math.ceil((max - 1) / 2);
  return `${chars.slice(0, head).join("")}…${chars.slice(head - max + 1).join("")}`;
}

// A file name on one line, cut in the middle only when it does not fit: the first half is cut
// at its end and the second at its start. `<bdi>` keeps the second half's text in order.
export function middleEllipsisHtml(name: string): string {
  const chars = Array.from(name);
  const half = Math.ceil(chars.length / 2);
  const part = (from: number, to?: number) =>
    escapeHtml(chars.slice(from, to).join(""));
  return `<span class="flex min-w-0 whitespace-pre" title="${escapeHtml(name)}"><span class="overflow-hidden text-ellipsis">${part(0, half)}</span><span class="overflow-hidden text-clip" style="direction: rtl"><bdi dir="ltr">${part(half)}</bdi></span></span>`;
}

export interface VideoChoice {
  name: string;
  // The file name, shortened; plain text. The format shows below the field.
  label: string;
}

// The videos a pipeline's video input can name, by name: those in the media folder, and the
// chosen one when it is not there (pasted from another server, or deleted), so the field
// still shows it.
export function videoChoices(
  files: readonly MediaFile[],
  chosen: string | null,
): VideoChoice[] {
  const choices = files
    .filter((f) => f.video)
    .map((f) => ({
      name: f.name,
      label: f.probeError
        ? `${shortName(f.name)} (cannot be read)`
        : shortName(f.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (chosen && !choices.some((c) => c.name === chosen))
    choices.unshift({
      name: chosen,
      label: `${shortName(chosen)} (missing)`,
    });
  return choices;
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

// A video's format as two lines, its video ("1920x1080 50fps H.264 High") and its audio
// ("AAC 48 kHz stereo · 2 tracks"). Plain text: escape them.
export function formatLines(probe: MediaProbe): string[] {
  const lines: string[] = [];
  const video = probe.video;
  if (video) {
    lines.push(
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
  let sound = "no audio";
  if (audio) {
    const channels =
      audio.channel === 1
        ? "mono"
        : audio.channel === 2
          ? "stereo"
          : `${audio.channel} ch`;
    sound = [
      codecName(audio.codec),
      audio.sample_rate ? `${audio.sample_rate / 1000} kHz` : "",
      channels,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (probe.audioTracks.length > 1) {
    sound += ` · ${probe.audioTracks.length} tracks`;
  }
  return [...lines, sound];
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

// The chosen video's format on the Video tab, in the rows and words of the live input's
// stream specification, with its length: "" when there is nothing to show (no video, a
// missing one, or no probe yet).
export function videoFormatHtml(video: VideoProbe | null): string {
  if (!video) return "";
  const row = (label: string, value: string) =>
    `<span class="text-muted">${label}</span><div class="min-w-0 break-words tabular-nums">${value}</div>`;
  let rows: string;
  if (video.probe) {
    const audio = audioSpecLines(video.probe.audioTracks, video.probe.audio);
    rows =
      row("Video", videoSpec(video.probe.video) ?? "—") +
      (audio.length > 0 ? row("Audio", audio.join("<br>")) : "") +
      row("Length", formatLength(video.durationSec));
  } else {
    const why = escapeHtml(video.probeError ?? "unknown error");
    rows = row(
      "Format",
      `<span class="text-error">Cannot be read: ${why}</span>`,
    );
  }
  return `<div class="grid grid-cols-[4.5rem_1fr] gap-x-3 gap-y-0.5 text-xs">${rows}</div>`;
}
