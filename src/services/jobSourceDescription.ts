import type { SrsClient, SrsStream } from "../utils/srs.ts";
import type { SrtRelayService } from "./srtRelay.ts";

// What a stuck Job was reading, for its watchdog's History record and diagnostics event:
// the stream on the server that carries it (its publisher and readers) and, for a Job reading
// another Job, that Job's own process. This is what tells an input that never delivered from
// a destination that refused data.

// How long a watchdog restart waits for a server to describe the stream the Job was
// reading before it restarts the Job without that evidence.
const SOURCE_STATE_TIMEOUT_MS = 2000;
// What a server said is reused for this long, so many Jobs found stuck together (or
// one after another) cost it one request (pair), however many there are.
const SOURCE_STATE_CACHE_MS = 3000;
// Readers listed per stream in a watchdog record; the rest are counted.
const SOURCE_READERS_LISTED = 10;

export interface JobSourceDescriberDeps {
  fetchStreams: () => Promise<SrsStream[]>;
  fetchClients: () => Promise<SrsClient[]>;
  // Goryu, which carries the SRT inputs.
  srtRelay: Pick<
    SrtRelayService,
    "refresh" | "getStats" | "getStreamStatus" | "getPublisher" | "getReaders"
  >;
}

// The Job whose stream another one reads, as its process is now.
export interface UpstreamJob {
  id: string;
  running: boolean;
  ready: boolean;
  startedAtMs: number | null;
  bitrateKbps: number | null;
  lastOutputProgressAtMs: number | null;
}

export interface JobSourceDescriber {
  // Never throws for a server that fails, and waits at most SOURCE_STATE_TIMEOUT_MS for it.
  describe(
    source: {
      inputUrl: string | null;
      stream: { app: string; name: string } | null;
    },
    // Asked after the server has answered.
    upstream: () => UpstreamJob | null,
  ): Promise<{ text: string; fields: Record<string, unknown> }>;
}

interface SourceDescription {
  lines: string[];
  fields: Record<string, unknown>;
}

// What SRS says about its streams and the connections on them, both asked at
// once and each allowed to fail on its own.
interface SrsSnapshot {
  streams: PromiseSettledResult<SrsStream[]>;
  clients: PromiseSettledResult<SrsClient[]>;
}

export function formatNullable(value: number | null): string {
  return value == null ? "unknown" : String(value);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

// The answer to `read`, or why there is none after SOURCE_STATE_TIMEOUT_MS. A stuck Job's
// restart waits for this.
async function answerInTime<T>(
  read: Promise<T>,
): Promise<{ value: T; error: null } | { value: null; error: string }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const value = await Promise.race([
      read,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`no answer in ${SOURCE_STATE_TIMEOUT_MS} ms`)),
          SOURCE_STATE_TIMEOUT_MS,
        );
      }),
    ]);
    return { value, error: null };
  } catch (err) {
    return {
      value: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

// The readers of a stream, the likeliest stuck one first: all counted, the first few listed.
function describeReaders<R, L extends { aliveSec: number; sendBytes: number }>(
  readers: readonly R[],
  worstFirst: (a: R, b: R) => number,
  figuresOf: (reader: R) => L,
  // The server's own figure of a reader, ending its line.
  lastFigure: (figures: L) => string,
): { lines: string[]; fields: { count: number; list: L[] } } {
  const list = [...readers]
    .sort(worstFirst)
    .slice(0, SOURCE_READERS_LISTED)
    .map(figuresOf);
  const lines = list.map(
    (r) =>
      `  reader alive=${r.aliveSec}s sent=${formatBytes(r.sendBytes)} ${lastFigure(r)}`,
  );
  if (readers.length > list.length)
    lines.push(`  ... and ${readers.length - list.length} more`);
  return { lines, fields: { count: readers.length, list } };
}

// The process behind the stream of a Job that reads another Job.
function describeUpstream(upstream: UpstreamJob): SourceDescription {
  const now = Date.now();
  const { id, running, ready, startedAtMs, lastOutputProgressAtMs } = upstream;
  const sharedEncode = {
    id,
    running,
    ready,
    uptimeSec:
      startedAtMs === null ? null : Math.round((now - startedAtMs) / 1000),
    bitrateKbps: upstream.bitrateKbps,
    progressAgeSec:
      lastOutputProgressAtMs === null
        ? null
        : Math.round((now - lastOutputProgressAtMs) / 1000),
  };
  return {
    fields: { sharedEncode },
    lines: [
      `shared_encode ${id}: ${running ? "running" : "not running"} ready=${ready} uptime=${formatNullable(sharedEncode.uptimeSec)}s bitrate=${formatNullable(sharedEncode.bitrateKbps)}kbps progress_age=${formatNullable(sharedEncode.progressAgeSec)}s`,
    ],
  };
}

export function createJobSourceDescriber({
  fetchStreams,
  fetchClients,
  srtRelay,
}: JobSourceDescriberDeps): JobSourceDescriber {
  let srsSnapshot: { atMs: number; promise: Promise<SrsSnapshot> } | null =
    null;
  function fetchSrsSnapshot(): Promise<SrsSnapshot> {
    if (srsSnapshot && Date.now() - srsSnapshot.atMs < SOURCE_STATE_CACHE_MS) {
      return srsSnapshot.promise;
    }
    const promise = Promise.allSettled([fetchStreams(), fetchClients()]).then(
      ([streams, clients]) => ({ streams, clients }),
    );
    srsSnapshot = { atMs: Date.now(), promise };
    return promise;
  }

  let srtRead: { atMs: number; promise: Promise<void> } | null = null;
  function readSrtRelay(): Promise<void> {
    if (!srtRead || Date.now() - srtRead.atMs >= SOURCE_STATE_CACHE_MS)
      srtRead = { atMs: Date.now(), promise: srtRelay.refresh() };
    return srtRead.promise;
  }

  // An SRT stream and its readers in Goryu.
  async function describeSrtStream(name: string): Promise<SourceDescription> {
    const { error: noAnswer } = await answerInTime(readSrtRelay());
    const { status, lastError } = srtRelay.getStats();
    const error =
      noAnswer ?? (status === "running" ? null : (lastError ?? status));
    if (error !== null) {
      return {
        fields: { goryu: { error }, readers: { error } },
        lines: [
          `goryu_stream: unavailable (${error})`,
          `goryu_readers: unavailable (${error})`,
        ],
      };
    }
    const now = Date.now();
    const publisher = srtRelay.getPublisher(name);
    const { input, lastInputPacketAt } = srtRelay.getStreamStatus(name);
    const recvKbps =
      publisher?.recvKbps == null ? null : Math.round(publisher.recvKbps);
    const lastPacketAgeSec = lastInputPacketAt
      ? Math.round((now - lastInputPacketAt) / 1000)
      : null;
    const legs = input.bonded ? input.legs.length : null;
    // The ones that lost most come first, so the cap never hides the stuck one: while Goryu
    // drops a slow reader's packets it keeps sending it newer ones.
    const readers = describeReaders(
      srtRelay.getReaders(name),
      (a, b) =>
        b.packetsDropped - a.packetsDropped || a.bytesSent - b.bytesSent,
      (r) => ({
        aliveSec: Math.round((now - r.connectedAt) / 1000),
        sendBytes: r.bytesSent,
        packetsDropped: r.packetsDropped,
      }),
      (r) => `dropped=${r.packetsDropped}`,
    );
    const lines = [
      publisher
        ? `goryu_stream: publish=active ${legs === null ? "" : `legs=${legs} `}recv=${formatNullable(recvKbps)}kbps last_packet_age=${formatNullable(lastPacketAgeSec)}s`
        : "goryu_stream: publish=none",
      `goryu_readers: ${readers.fields.count} ${publisher ? "attached" : "waiting"}`,
      ...readers.lines,
    ];
    return {
      fields: {
        goryu: {
          publishing: publisher !== null,
          legs,
          recvKbps,
          lastPacketAgeSec,
        },
        readers: readers.fields,
      },
      lines,
    };
  }

  // An RTMP stream (an input, or a shared encode's) and its readers in SRS.
  async function describeSrsStream(
    app: string | null,
    name: string | null,
  ): Promise<SourceDescription> {
    const fields: Record<string, unknown> = {};
    const lines: string[] = [];
    const { value: snapshot, error: noAnswer } = await answerInTime(
      fetchSrsSnapshot(),
    );
    const failure = (
      result: PromiseSettledResult<unknown> | undefined,
    ): string | null =>
      noAnswer ??
      (result?.status === "rejected"
        ? result.reason instanceof Error
          ? result.reason.message
          : String(result.reason)
        : null);

    const streamsError = failure(snapshot?.streams);
    if (streamsError !== null || snapshot?.streams.status !== "fulfilled") {
      fields.srs = { error: streamsError };
      lines.push(`srs_stream: unavailable (${streamsError})`);
    } else {
      const s = snapshot.streams.value.find(
        (x) => x.app === app && x.name === name,
      );
      if (!s) {
        fields.srs = { found: false };
        lines.push("srs_stream: not found in SRS");
      } else {
        const video = s.video
          ? `${s.video.codec} ${s.video.width}x${s.video.height}`
          : null;
        const audio = s.audio ? s.audio.codec : null;
        fields.srs = {
          found: true,
          publishing: s.publish.active,
          clients: s.clients,
          recvKbps: s.kbps.recv_30s,
          sendKbps: s.kbps.send_30s,
          frames: s.video_frames,
          video,
          audio,
        };
        lines.push(
          `srs_stream: publish=${s.publish.active ? "active" : "none"} clients=${s.clients} recv_30s=${s.kbps.recv_30s}kbps send_30s=${s.kbps.send_30s}kbps frames=${s.video_frames} video=${video ?? "none"} audio=${audio ?? "none"}`,
        );
      }
    }

    // Each reader of the stream on its own: the stream's send rate is the sum
    // over all of them, so it cannot say whether SRS sent this reader anything.
    // Readers all connect from this host, so they cannot be told apart by
    // address; the stuck one is usually the youngest or the one with the least sent.
    const clientsError = failure(snapshot?.clients);
    if (clientsError !== null || snapshot?.clients.status !== "fulfilled") {
      fields.readers = { error: clientsError };
      lines.push(`srs_readers: unavailable (${clientsError})`);
    } else {
      // The ones SRS has sent least come first, so the cap never hides the stuck one.
      const readers = describeReaders(
        snapshot.clients.value.filter(
          (c) =>
            c.publish !== true &&
            c.name === name &&
            c.tcUrl?.endsWith(`/${app}`),
        ),
        (a, b) => (a.send_bytes ?? 0) - (b.send_bytes ?? 0),
        (c) => ({
          aliveSec: Math.round(c.alive ?? 0),
          sendBytes: c.send_bytes ?? 0,
          sendKbps: c.kbps?.send_30s ?? 0,
        }),
        (c) => `send_30s=${c.sendKbps}kbps`,
      );
      fields.readers = readers.fields;
      lines.push(
        `srs_readers: ${readers.fields.count} playing`,
        ...readers.lines,
      );
    }

    return { lines, fields };
  }

  return {
    async describe({ inputUrl, stream }, upstream) {
      const source =
        stream !== null && inputUrl?.startsWith("srt://")
          ? await describeSrtStream(stream.name)
          : await describeSrsStream(stream?.app ?? null, stream?.name ?? null);
      const upstreamJob = upstream();
      const encode = upstreamJob && describeUpstream(upstreamJob);
      const name = stream && `${stream.app}/${stream.name}`;
      return {
        text: [
          `input_source: ${name ?? "unknown"}`,
          ...source.lines,
          ...(encode?.lines ?? []),
        ].join("\n"),
        fields: { ...source.fields, stream: name, ...encode?.fields },
      };
    },
  };
}
