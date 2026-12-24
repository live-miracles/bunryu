import type { SrsClient, SrsStream } from "../utils/srs.ts";
import type { InputProtocol } from "./inputState.ts";
import type { SrtReader, SrtRelayService } from "./srtRelay.ts";

// Which input streams are live, from the two servers that carry them: SRS has the RTMP
// ones, Goryu the SRT ones. Everything that follows an input (the input lifecycle, the
// per-input tracking of a pipeline with backup on, auto-switch) asks `input`, so the rule
// for a server whose status cannot be read is here only: nothing is concluded about what
// it carries, and the other server's inputs are not affected. The publish hooks ask `heldBy`,
// so an encoder is refused by the same rule that decides which protocol is on air.

// A server unreadable for this long no longer holds the keys it carried: an encoder moved to
// the other protocol gets in, and its stream becomes the input. Shorter, and a failed status
// read would let a stray second encoder take the air.
const KEY_HOLD_MS = 10_000;

const otherProtocol = (protocol: InputProtocol): InputProtocol =>
  protocol === "srt" ? "rtmp" : "srt";

// A live stream as the server that carries it reports it.
export interface LiveStream {
  protocol: InputProtocol;
  // Another id is another publisher session: a reconnect, a takeover, a server restart.
  publisherId: string | null;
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
  // False when the server that decides whether the input is live could not be read: the last
  // known state stands, and `stream` is null.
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
  // The state of the input that publishes `name` in the `live` app, the same all poll long.
  input(name: string): InputReading;
  // The protocol that holds the name, so that a publish over the other one is refused. Null
  // when it is free: not live, or live on a server that has been unreadable for too long.
  heldBy(name: string): InputProtocol | null;
  // The key is live over both protocols.
  isDoublePublished(name: string): boolean;
  // Forgets every stream name that is not in the set.
  keepOnly(names: ReadonlySet<string>): void;
}

export function createLiveStreams(
  relay: Pick<
    SrtRelayService,
    "getStats" | "getStreamStatus" | "getPublisher" | "getReaders"
  >,
): LiveStreams {
  const readable: Record<InputProtocol, boolean> = { rtmp: false, srt: false };
  // When the server of each protocol stopped answering; null while it answers.
  const unreadableSince: Record<InputProtocol, number | null> = {
    rtmp: null,
    srt: null,
  };
  let srsStreams = new Map<string, SrsStream>();
  let srsPublishers = new Map<string, SrsClient>();
  // The protocol each name was last seen live over, and whether it was live when last known.
  const lastSeen = new Map<
    string,
    { protocol: InputProtocol; live: boolean }
  >();
  let readings = new Map<string, InputReading>();

  const find: Record<InputProtocol, (name: string) => LiveStream | null> = {
    rtmp(name) {
      const stream = srsStreams.get(name);
      if (!stream) return null;
      const cid = stream.publish.cid ?? null;
      const publisher = cid === null ? undefined : srsPublishers.get(cid);
      return {
        protocol: "rtmp",
        publisherId: cid,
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

  function heldBy(name: string): InputProtocol | null {
    const last = lastSeen.get(name);
    if (!last?.live) return null;
    const since = unreadableSince[last.protocol];
    return since !== null && Date.now() - since >= KEY_HOLD_MS
      ? null
      : last.protocol;
  }

  function read(name: string): InputReading {
    const last = lastSeen.get(name);
    if (last?.live && !readable[last.protocol]) {
      const other = otherProtocol(last.protocol);
      const moved = heldBy(name) === null ? find[other](name) : null;
      if (!moved) return { known: false, stream: null };
      lastSeen.set(name, { protocol: other, live: true });
      return { known: true, stream: moved };
    }
    // The protocol already on air stays while its publisher does. With none before, RTMP
    // is looked at first: a key live over both is an error either way.
    const first = last?.protocol ?? "rtmp";
    const stream = find[first](name) ?? find[otherProtocol(first)](name);
    if (stream) {
      lastSeen.set(name, { protocol: stream.protocol, live: true });
      return { known: true, stream };
    }
    // Never seen: it may be live on the server that cannot be read.
    if (!last) return { known: readable.rtmp && readable.srt, stream: null };
    last.live = false;
    return { known: readable[last.protocol], stream: null };
  }

  return {
    update({ streams, clients }) {
      readable.rtmp = streams !== null;
      readable.srt = relay.getStats().status === "running";
      for (const protocol of ["rtmp", "srt"] as const)
        unreadableSince[protocol] = readable[protocol]
          ? null
          : (unreadableSince[protocol] ?? Date.now());
      srsStreams = new Map(
        (streams ?? [])
          .filter((s) => s.app === "live" && s.publish?.active)
          .map((s) => [s.name, s]),
      );
      srsPublishers = new Map(
        clients.filter((c) => c.publish && c.id).map((c) => [c.id, c]),
      );
      readings = new Map();
    },

    isReadable: (protocol) => readable[protocol],

    input(name) {
      let reading = readings.get(name);
      if (!reading) {
        reading = read(name);
        readings.set(name, reading);
      }
      return reading;
    },

    heldBy,

    isDoublePublished: (name) =>
      find.rtmp(name) !== null && find.srt(name) !== null,

    keepOnly(names) {
      for (const name of lastSeen.keys())
        if (!names.has(name)) lastSeen.delete(name);
    },
  };
}
