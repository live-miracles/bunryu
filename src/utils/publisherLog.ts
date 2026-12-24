import type { LiveStream } from "../services/liveStreams.ts";

// Says who is publishing an input, for the pipeline log and the diagnostics: the address
// the server that carries the stream reports. A bonded group is described by its legs
// (utils/legLog.ts), so it gets no line here.
export function describePublisherSource(
  stream: Pick<LiveStream, "protocol" | "publisherIp">,
  srtPeer: { ip: string; port: number } | null,
): string | null {
  if (stream.protocol === "srt")
    return srtPeer ? `srt via relay from ${srtPeer.ip}:${srtPeer.port}` : null;
  return stream.publisherIp && `rtmp from ${stream.publisherIp}`;
}
