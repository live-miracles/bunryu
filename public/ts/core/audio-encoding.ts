import type { InputProtocol } from "../types.ts";

// The dashboard's reading of an output's `audioEncoding`: "copy", a track ("1"), one audio
// channel of a track, sent on both sides ("1c0"), or a track list for SRT ("0,1"), each
// with a bitrate after "b" when it is not the default ("1c0b192"). Tracks and channels count
// from 0 in the value and from 1 on screen. splitAudioBitrate and parseSingleTrack are twins
// of those in src/utils/ffmpeg.ts.

export const AUDIO_BITRATES = [96, 128, 160, 192, 256, 320] as const;
export const DEFAULT_AUDIO_BITRATE = 160;

export function splitAudioBitrate(audioEncoding: string): {
  selection: string;
  bitrate: number;
} {
  const m = /^(.*)b(\d+)$/.exec(audioEncoding);
  return m
    ? { selection: m[1]!, bitrate: Number(m[2]) }
    : { selection: audioEncoding, bitrate: DEFAULT_AUDIO_BITRATE };
}

export function parseSingleTrack(
  audioEncoding: string,
): { track: number; channel: number | null } | null {
  const m = /^(\d+)(?:c(\d+))?$/.exec(
    splitAudioBitrate(audioEncoding).selection,
  );
  if (!m) return null;
  return {
    track: Number(m[1]),
    channel: m[2] === undefined ? null : Number(m[2]),
  };
}

// Whether a pasted value is written as an audio setting. The server also bounds the track and
// channel numbers (validateAudioEncoding in src/utils/ffmpeg.ts).
export function isAudioEncoding(value: string): boolean {
  if (value === "copy") return true;
  const { selection, bitrate } = splitAudioBitrate(value);
  return (
    AUDIO_BITRATES.some((known) => known === bitrate) &&
    (parseSingleTrack(selection) !== null ||
      /^\d+(\s*,\s*\d+)+$/.test(selection))
  );
}

// The value of the form's three selects. Only a single track takes a channel ("" is none),
// so a track list drops it.
export function joinAudioEncoding(
  track: string,
  channel: string,
  bitrate: number,
): string {
  const selection =
    channel !== "" && takesChannel(track) ? `${track}c${channel}` : track;
  return bitrate === DEFAULT_AUDIO_BITRATE
    ? selection
    : `${selection}b${bitrate}`;
}

// What an output's audio becomes when its destination is chosen or pasted. To RTMP it moves
// between "copy" and Track 1 only: copy from an SRT input can jitter, and Track 1 from an
// RTMP input re-encodes for nothing. To SRT, Track 1 goes back to copy (every track) only as
// the destination changes from RTMP (`switchedToSrt`): otherwise one track was chosen. A
// chosen track or channel is never changed. With no input known, nothing is. The server has
// the RTMP rule for a change of input type (audioEncodingForInputChange in
// src/utils/ffmpeg.ts).
export function adjustedAudioEncoding(
  current: string,
  toRtmp: boolean,
  inputTypes: readonly InputProtocol[],
  switchedToSrt: boolean,
): string {
  if (inputTypes.length === 0) return current;
  if (toRtmp && inputTypes.includes("srt"))
    return current === "copy" ? "0" : current;
  if (!toRtmp && !switchedToSrt) return current;
  return splitAudioBitrate(current).selection === "0" ? "copy" : current;
}

export function takesChannel(track: string): boolean {
  return /^\d+$/.test(track);
}

// The tracks the form offers, counting from 0: Track 1, the others the probe found, and the
// selected one when it is beyond those, so that saving doesn't change it.
export function trackChoices(
  probed: readonly { index: number }[],
  selected: string,
): number[] {
  const count = Math.max(1, ...probed.map((track) => track.index + 1));
  return choices(count, selected);
}

// The same for a track's channels: two, or as many as the probe found.
export function channelChoices(
  probed: number | undefined,
  selected: string,
): number[] {
  return choices(Math.max(2, probed ?? 0), selected);
}

function choices(count: number, selected: string): number[] {
  const offered = Array.from({ length: count }, (_, i) => i);
  if (/^\d+$/.test(selected) && Number(selected) >= count)
    offered.push(Number(selected));
  return offered;
}

// What the form shows for a value. Copy has no settings, so they are the ones turning
// re-encode on starts with: Track 1, all channels, the default bitrate.
export function splitAudioEncoding(audioEncoding: string): {
  reencode: boolean;
  track: string;
  channel: string;
  bitrate: number;
} {
  if (audioEncoding === "copy")
    return {
      reencode: false,
      track: "0",
      channel: "",
      bitrate: DEFAULT_AUDIO_BITRATE,
    };
  const { selection, bitrate } = splitAudioBitrate(audioEncoding);
  const single = parseSingleTrack(selection);
  return {
    reencode: true,
    track: single ? String(single.track) : selection,
    channel: String(single?.channel ?? ""),
    bitrate,
  };
}

// "T2 160k", "T2 Ch1 192k" or "T1+T2 160k", as the output cards and shared encodes name what
// is re-encoded; "" for copy.
export function audioEncodingLabel(audioEncoding: string): string {
  if (audioEncoding === "copy") return "";
  const { selection, bitrate } = splitAudioBitrate(audioEncoding);
  const single = parseSingleTrack(selection);
  const tracks =
    single && single.channel !== null
      ? `T${single.track + 1} Ch${single.channel + 1}`
      : selection
          .split(",")
          .map((track) => `T${parseInt(track, 10) + 1}`)
          .join("+");
  return `${tracks} ${bitrate}k`;
}
