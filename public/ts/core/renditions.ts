import { audioEncodingLabel, parseSingleTrack } from "./audio-encoding.ts";

// Twins of the helpers in src/utils/renditions.ts (the dashboard cannot import
// backend code). test/renditions.test.ts runs both on the same inputs and asserts
// they agree, so change them together.
// The recipe key of a shared encode, or of an output that shares one
// (sharedRecipe in the backend): `<video>_a<audio>`. `encodings` is the server's
// list of video presets (ConfigData.encodings); an unknown preset is built as
// copy, so it is not an encode.
export function sharedRecipeKey(
  output: { videoEncoding: string; audioEncoding: string; url: string },
  encodings: readonly string[],
): string | null {
  const { videoEncoding, audioEncoding, url } = output;
  // Copied audio to SRT keeps every track, which the encode's RTMP stream cannot carry.
  if (audioEncoding === "copy" && url.startsWith("srt://")) return null;
  if (!encodings.includes(videoEncoding)) return null;
  if (audioEncoding !== "copy" && !parseSingleTrack(audioEncoding)) return null;
  if (videoEncoding === "copy" && audioEncoding === "copy") return null;
  return `${videoEncoding}_a${audioEncoding}`;
}

export function renditionKey(rendition: {
  videoEncoding: string;
  audioEncoding: string;
}): string {
  return `${rendition.videoEncoding}_a${rendition.audioEncoding}`;
}

// The dashboard's own, with no backend twin: the encode as the Overview names it,
// "720p · T2", the video unless it is copy and the audio track as T<n> (T1 is track 0),
// with Ch<n> when one channel is sent on both sides.
export function sharedEncodeLabel(rendition: {
  videoEncoding: string;
  audioEncoding: string;
}): string {
  const parts: string[] = [];
  if (rendition.videoEncoding !== "copy") parts.push(rendition.videoEncoding);
  if (rendition.audioEncoding !== "copy")
    parts.push(audioEncodingLabel(rendition.audioEncoding));
  return parts.join(" · ");
}
