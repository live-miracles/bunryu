// The dashboard's reading of an output's `audioEncoding`: "copy", a track ("1"), one audio
// channel of a track, sent on both sides ("1c0"), or a track list for SRT ("0,1"). Tracks
// and channels count from 0 in the value and from 1 on screen. parseSingleTrack is a twin
// of the one in src/utils/ffmpeg.ts.

export function parseSingleTrack(
  audioEncoding: string,
): { track: number; channel: number | null } | null {
  const m = /^(\d+)(?:c(\d+))?$/.exec(audioEncoding);
  if (!m) return null;
  return {
    track: Number(m[1]),
    channel: m[2] === undefined ? null : Number(m[2]),
  };
}

// The value of the form's two selects. Only a single track takes a channel ("" is none), so
// copy and a track list drop it.
export function joinAudioEncoding(track: string, channel: string): string {
  return channel !== "" && takesChannel(track) ? `${track}c${channel}` : track;
}

export function takesChannel(track: string): boolean {
  return /^\d+$/.test(track);
}

// The reverse of joinAudioEncoding.
export function splitAudioEncoding(audioEncoding: string): {
  track: string;
  channel: string;
} {
  const single = parseSingleTrack(audioEncoding);
  return single
    ? { track: String(single.track), channel: String(single.channel ?? "") }
    : { track: audioEncoding, channel: "" };
}

// "T2", "T2 Ch1" or "T1+T2", as the output cards and shared encodes name what is
// re-encoded; "" for copy.
export function audioEncodingLabel(audioEncoding: string): string {
  if (audioEncoding === "copy") return "";
  const single = parseSingleTrack(audioEncoding);
  if (single && single.channel !== null)
    return `T${single.track + 1} Ch${single.channel + 1}`;
  return audioEncoding
    .split(",")
    .map((track) => `T${parseInt(track, 10) + 1}`)
    .join("+");
}
