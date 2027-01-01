import type { InputProtocol } from "../types.ts";
import type { SrsClient, SrsStream } from "../utils/srs.ts";
import type { SrtReader, SrtRelayService } from "./srtRelay.ts";

// Which input streams are live, from the two servers that carry them: SRS has the RTMP
// ones, Goryu the SRT ones. Everything that follows an input (the input lifecycle, the
// per-input tracking of a pipeline with backup on, auto-switch) asks `input` with the input's
// type (ADR 0015), so the rule for a server whose status cannot be read is here only: nothing
// is concluded about what it carries, and the other server's inputs are not affected.

// A live stream as the server that carries it reports it.
export interface LiveStream {
  protocol: InputProtocol;
  // Another id is another publisher session: a reconnect, a takeover, a server restart.
  publisherId: string | null;
  // When this publisher session was first seen: a switch of the on-air input or a server that
  // could not be read for a while does not start it again, another publisher does.
  sinceMs: number;
  publisherIp: string | null;
  publisherType: string | null;
  recvBitrateKbps: number | null;
  // Goryu does not report what it sends in total.
  sendBitrateKbps: number | null;
  readers: number;
  // SRS's own record, for what only SRS measures (the frame counter, the codecs).
  srs: SrsStream | null;
}

export interface InputReading {
  // False when the server of the input's type could not be read: the last known state
  // stands, and `stream` is null.
  known: boolean;
  stream: LiveStream | null;
}

// SRS's answer to one poll; null streams when they could not be read.
export interface SrsReading {
  streams: SrsStream[] | null;
  clients: SrsClient[];
}

export interface LiveStreams {
  // Takes this poll's reading of SRS and the last one of Goryu.
  update(srs: SrsReading): void;
  // Whether the server of this protocol could be read at this poll.
  isReadable(protocol: InputProtocol): boolean;
  // What the server of `type` says about the stream `name` in the `live` app.
  input(name: string, type: InputProtocol): InputReading;
}

export function createLiveStreams(
  relay: Pick<
    SrtRelayService,
    "getStats" | "getStreamStatus" | "getPublisher" | "getReaders"
  >,
): LiveStreams {
  const readable: Record<InputProtocol, boolean> = { rtmp: false, srt: false };
  let srsStreams = new Map<string, SrsStream>();
  let srsPublishers = new Map<string, SrsClient>();
  // The RTMP publisher sessions of the last poll that could read SRS, by stream name.
  // srtRelay.ts keeps the SRT ones.
  let srsSessions = new Map<string, { cid: string | null; sinceMs: number }>();

  const find: Record<InputProtocol, (name: string) => LiveStream | null> = {
    rtmp(name) {
      const stream = srsStreams.get(name);
      const session = srsSessions.get(name);
      if (!stream || !session) return null;
      const { cid, sinceMs } = session;
      const publisher = cid === null ? undefined : srsPublishers.get(cid);
      return {
        protocol: "rtmp",
        publisherId: cid,
        sinceMs,
        publisherIp: publisher?.ip ?? null,
        publisherType: publisher?.type ?? null,
        recvBitrateKbps: stream.kbps?.recv_30s ?? null,
        sendBitrateKbps: stream.kbps?.send_30s ?? null,
        // SRS counts the publisher as a client.
        readers: Math.max(0, (stream.clients ?? 0) - 1),
        srs: stream,
      };
    },
    srt(name) {
      const publisher = readable.srt ? relay.getPublisher(name) : null;
      if (!publisher) return null;
      const readers: SrtReader[] = relay.getReaders(name);
      return {
        protocol: "srt",
        publisherId: publisher.id,
        sinceMs: publisher.sinceMs,
        // None for a bonded group: each leg has its own.
        publisherIp: relay.getStreamStatus(name).input.peer?.ip ?? null,
        publisherType: "srt-publish",
        recvBitrateKbps: publisher.recvKbps,
        sendBitrateKbps: null,
        readers: readers.length,
        srs: null,
      };
    },
  };

  return {
    update({ streams, clients }) {
      readable.rtmp = streams !== null;
      readable.srt = relay.getStats().status === "running";
      srsStreams = new Map(
        (streams ?? [])
          .filter((s) => s.app === "live" && s.publish?.active)
          .map((s) => [s.name, s]),
      );
      if (streams !== null) {
        const now = Date.now();
        srsSessions = new Map(
          [...srsStreams].map(([name, { publish }]) => {
            const cid = publish.cid ?? null;
            const before = srsSessions.get(name);
            return [name, before?.cid === cid ? before : { cid, sinceMs: now }];
          }),
        );
      }
      srsPublishers = new Map(
        clients.filter((c) => c.publish && c.id).map((c) => [c.id, c]),
      );
    },

    isReadable: (protocol) => readable[protocol],

    input: (name, type) => ({
      known: readable[type],
      stream: find[type](name),
    }),
  };
}
