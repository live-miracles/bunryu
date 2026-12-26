import { audioEncodingLabel } from "./audio-encoding.ts";

// The encode as the Overview names it,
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
