import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { readRelayConfig } from "../utils/relayConfig.ts";
import { extractStreamResource } from "../utils/srs.ts";

const SRT_RELAY_FETCH_TIMEOUT_MS = 2000;

export interface SrtRelayStats {
  status: "running" | "stopping" | "stopped" | "failed";
  pid: number | null;
  startedAtMs: number | null;
  lastError: string | null;
  port: number;
}

export type SrtRelayLegState = "pending" | "idle" | "running" | "unknown";

export interface SrtRelayLegStatus {
  ip: string;
  port: number;
  state: SrtRelayLegState;
  rttMs: number | null;
  latencyMs: number | null;
  recvPacketsTotal: number | null;
  recvUniquePacketsTotal: number | null;
  recvLossTotal: number | null;
  recvDropTotal: number | null;
  retransTotal: number | null;
  bandwidthMbps: number | null;
  recvRateMbps: number | null;
  belatedTotal: number | null;
  belatedAvgMs: number | null;
  undecryptTotal: number | null;
  reorderDistance: number | null;
  rcvBufMs: number | null;
  health?: "ok" | "warn" | "error";
  healthReason?: string | null;
}

export interface SrtRelayInputStatus {
  // False for an ordinary single-link SRT caller. Such an input has no legs in
  // the relay's own status; parseStreamStatus presents it as one link (see
  // plainInputLink) so everything downstream can treat both kinds alike.
  bonded: boolean;
  // The encoder's address for a plain input; null for a bonded group, whose
  // legs[] carry the addresses.
  peer: { ip: string; port: number } | null;
  recvPacketsTotal: number | null;
  recvUniquePacketsTotal: number;
  // Bonded group sockets do not expose deduplicated loss or receive-
  // retransmission counters. Those values are available per leg instead.
  recvLossTotal: number | null;
  recvDropTotal: number | null;
  retransTotal: number | null;
  rttMs: number | null;
  // Negotiated SRT buffering latency. For a bonded group this is derived as
  // the max latencyMs across legs (see SrtRelayLegStatus) since the group
  // socket's own srt_bstats never fills this in.
  latencyMs: number | null;
  // bandwidthMbps..rcvBufMs are only populated for a non-bonded input; a
  // real bonded group leaves these null (check legs[] instead).
  bandwidthMbps: number | null;
  recvRateMbps: number | null;
  belatedTotal: number | null;
  belatedAvgMs: number | null;
  undecryptTotal: number | null;
  reorderDistance: number | null;
  rcvBufMs: number | null;
  legs: SrtRelayLegStatus[];
}

export interface SrtRelayOutputStatus {
  sentPacketsTotal: number;
  sendLossTotal: number;
  sendDropTotal: number;
  retransTotal: number;
  rttMs: number | null;
  latencyMs: number | null;
  bandwidthMbps: number | null;
  sendRateMbps: number | null;
  undecryptTotal: number | null;
  sndBufMs: number | null;
}

export interface SrtRelayStreamStatus {
  inputActive: boolean;
  outputConnected: boolean;
  retryFailures: number;
  forwardedPackets: number;
  forwardedBytes: number;
  lastPacketAt: number | null;
  lastInputPacketAt: number | null;
  input: SrtRelayInputStatus;
  output: SrtRelayOutputStatus;
  lastErrorAt: number | null;
  lastError: string | null;
}

// The encoder on a stream now.
export interface SrtPublisher {
  // Another id is another session (see samePublisher).
  id: string;
  // What it sent over the last RECV_RATE_WINDOW_MS; null until two reads span enough time.
  recvKbps: number | null;
}

// A process that pulls a stream from Goryu.
export interface SrtReader {
  connectedAt: number;
  bytesSent: number;
  packetsDropped: number;
}

export interface SrtRelayService {
  // Reads Goryu's status once (a call during a read waits for that one) and never rejects:
  // the others answer from the last read, and `getStats().status` is "running" only when it
  // succeeded.
  refresh(): Promise<void>;
  getStats(): SrtRelayStats;
  getStreamStatus(streamId: string): SrtRelayStreamStatus;
  // Null when nobody publishes the stream, or Goryu could not be read.
  getPublisher(streamId: string): SrtPublisher | null;
  // The stream's readers, also those that wait for a publisher.
  getReaders(streamId: string): SrtReader[];
  shutdown(): void;
}

interface RelayStatusResponseLeg {
  ip?: string;
  port?: number;
  state?: string;
  rttMs?: number | null;
  latencyMs?: number | null;
  recvPacketsTotal?: number | null;
  recvUniquePacketsTotal?: number | null;
  recvLossTotal?: number | null;
  recvDropTotal?: number | null;
  retransTotal?: number | null;
  bandwidthMbps?: number | null;
  recvRateMbps?: number | null;
  belatedTotal?: number | null;
  belatedAvgMs?: number | null;
  undecryptTotal?: number | null;
  reorderDistance?: number | null;
  rcvBufMs?: number | null;
}

interface RelayStatusResponseInput {
  bonded?: boolean;
  peer?: { ip?: unknown; port?: unknown } | null;
  recvPacketsTotal?: number | null;
  recvUniquePacketsTotal?: number;
  recvLossTotal?: number | null;
  recvDropTotal?: number | null;
  retransTotal?: number | null;
  rttMs?: number | null;
  latencyMs?: number | null;
  bandwidthMbps?: number | null;
  recvRateMbps?: number | null;
  belatedTotal?: number | null;
  belatedAvgMs?: number | null;
  undecryptTotal?: number | null;
  reorderDistance?: number | null;
  rcvBufMs?: number | null;
  legs?: RelayStatusResponseLeg[];
}

interface RelayStatusResponseOutput {
  sentPacketsTotal?: number;
  sendLossTotal?: number;
  sendDropTotal?: number;
  retransTotal?: number;
  rttMs?: number | null;
  latencyMs?: number | null;
  bandwidthMbps?: number | null;
  sendRateMbps?: number | null;
  undecryptTotal?: number | null;
  sndBufMs?: number | null;
}

interface RelayStatusResponseReader {
  streamId?: unknown;
  connectedAt?: unknown;
  bytesSent?: unknown;
  packetsDropped?: unknown;
}

interface RelayStatusResponse {
  pid?: number;
  startedAtMs?: number;
  updatedAtMs?: number;
  lastError?: string | null;
  activeStreamIds?: string[];
  streamStates?: Array<{
    streamId?: string;
    inputActive?: boolean;
    outputConnected?: boolean;
    retryFailures?: number;
    forwardedPackets?: number;
    forwardedBytes?: number;
    lastPacketAt?: number;
    lastInputPacketAt?: number;
    input?: RelayStatusResponseInput;
    output?: RelayStatusResponseOutput;
    lastErrorAt?: number;
    lastError?: string | null;
    readers?: RelayStatusResponseReader[];
  }>;
  waitingReaders?: RelayStatusResponseReader[];
}

const VALID_LEG_STATES: readonly SrtRelayLegState[] = [
  "pending",
  "idle",
  "running",
];
const MAX_REASONABLE_BELATED_AVG_MS = 1_000_000_000;

function numOrNull(v: unknown): number | null {
  return typeof v === "number" ? v : null;
}

function belatedAvgOrNull(v: unknown): number | null {
  const value = numOrNull(v);
  return value !== null &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_REASONABLE_BELATED_AVG_MS
    ? value
    : null;
}

function parseLegState(state: string | undefined): SrtRelayLegState {
  return (VALID_LEG_STATES as readonly string[]).includes(state ?? "")
    ? (state as SrtRelayLegState)
    : "unknown";
}

function parseLeg(leg: RelayStatusResponseLeg): SrtRelayLegStatus {
  return {
    ip: leg.ip ?? "",
    port: typeof leg.port === "number" ? leg.port : 0,
    state: parseLegState(leg.state),
    rttMs: numOrNull(leg.rttMs),
    latencyMs: numOrNull(leg.latencyMs),
    recvPacketsTotal: numOrNull(leg.recvPacketsTotal),
    recvUniquePacketsTotal: numOrNull(leg.recvUniquePacketsTotal),
    recvLossTotal: numOrNull(leg.recvLossTotal),
    recvDropTotal: numOrNull(leg.recvDropTotal),
    retransTotal: numOrNull(leg.retransTotal),
    bandwidthMbps: numOrNull(leg.bandwidthMbps),
    recvRateMbps: numOrNull(leg.recvRateMbps),
    belatedTotal: numOrNull(leg.belatedTotal),
    belatedAvgMs: belatedAvgOrNull(leg.belatedAvgMs),
    undecryptTotal: numOrNull(leg.undecryptTotal),
    reorderDistance: numOrNull(leg.reorderDistance),
    rcvBufMs: numOrNull(leg.rcvBufMs),
  };
}

const EMPTY_INPUT_STATUS: SrtRelayInputStatus = {
  bonded: true,
  peer: null,
  recvPacketsTotal: null,
  recvUniquePacketsTotal: 0,
  recvLossTotal: null,
  recvDropTotal: null,
  retransTotal: null,
  rttMs: null,
  latencyMs: null,
  bandwidthMbps: null,
  recvRateMbps: null,
  belatedTotal: null,
  belatedAvgMs: null,
  undecryptTotal: null,
  reorderDistance: null,
  rcvBufMs: null,
  legs: [],
};

const EMPTY_OUTPUT_STATUS: SrtRelayOutputStatus = {
  sentPacketsTotal: 0,
  sendLossTotal: 0,
  sendDropTotal: 0,
  retransTotal: 0,
  rttMs: null,
  latencyMs: null,
  bandwidthMbps: null,
  sendRateMbps: null,
  undecryptTotal: null,
  sndBufMs: null,
};

const EMPTY_STREAM_STATUS: SrtRelayStreamStatus = {
  inputActive: false,
  outputConnected: false,
  retryFailures: 0,
  forwardedPackets: 0,
  forwardedBytes: 0,
  lastPacketAt: null,
  lastInputPacketAt: null,
  input: EMPTY_INPUT_STATUS,
  output: EMPTY_OUTPUT_STATUS,
  lastErrorAt: null,
  lastError: null,
};

function parsePeer(
  peer: RelayStatusResponseInput["peer"],
): SrtRelayInputStatus["peer"] {
  if (!peer || typeof peer.ip !== "string" || typeof peer.port !== "number")
    return null;
  return { ip: peer.ip, port: peer.port };
}

function parseInputStatus(
  input: RelayStatusResponseInput | undefined,
): SrtRelayInputStatus {
  if (!input) return { ...EMPTY_INPUT_STATUS };
  return {
    bonded: input.bonded !== false,
    peer: input.bonded === false ? parsePeer(input.peer) : null,
    recvPacketsTotal: numOrNull(input.recvPacketsTotal),
    recvUniquePacketsTotal:
      typeof input.recvUniquePacketsTotal === "number"
        ? input.recvUniquePacketsTotal
        : 0,
    recvLossTotal: numOrNull(input.recvLossTotal),
    recvDropTotal: numOrNull(input.recvDropTotal),
    retransTotal: numOrNull(input.retransTotal),
    rttMs: numOrNull(input.rttMs),
    latencyMs: numOrNull(input.latencyMs),
    bandwidthMbps: numOrNull(input.bandwidthMbps),
    recvRateMbps: numOrNull(input.recvRateMbps),
    belatedTotal: numOrNull(input.belatedTotal),
    belatedAvgMs: belatedAvgOrNull(input.belatedAvgMs),
    undecryptTotal: numOrNull(input.undecryptTotal),
    reorderDistance: numOrNull(input.reorderDistance),
    rcvBufMs: numOrNull(input.rcvBufMs),
    legs: Array.isArray(input.legs) ? input.legs.map(parseLeg) : [],
  };
}

function parseOutputStatus(
  output: RelayStatusResponseOutput | undefined,
): SrtRelayOutputStatus {
  if (!output) return { ...EMPTY_OUTPUT_STATUS };
  return {
    sentPacketsTotal:
      typeof output.sentPacketsTotal === "number" ? output.sentPacketsTotal : 0,
    sendLossTotal:
      typeof output.sendLossTotal === "number" ? output.sendLossTotal : 0,
    sendDropTotal:
      typeof output.sendDropTotal === "number" ? output.sendDropTotal : 0,
    retransTotal:
      typeof output.retransTotal === "number" ? output.retransTotal : 0,
    rttMs: numOrNull(output.rttMs),
    latencyMs: numOrNull(output.latencyMs),
    bandwidthMbps: numOrNull(output.bandwidthMbps),
    sendRateMbps: numOrNull(output.sendRateMbps),
    undecryptTotal: numOrNull(output.undecryptTotal),
    sndBufMs: numOrNull(output.sndBufMs),
  };
}

// A plain input has full aggregate statistics but no legs. Presenting it as a
// single running link gives the health poll, the history graphs, the downlink
// total and the dashboard tables one shape to handle for both kinds of input;
// `bonded` tells them which wording and redundancy rules apply.
function plainInputLink(
  input: SrtRelayInputStatus,
  peer: { ip: string; port: number },
) {
  const link: SrtRelayLegStatus = {
    ip: peer.ip,
    port: peer.port,
    state: "running",
    rttMs: input.rttMs,
    latencyMs: input.latencyMs,
    recvPacketsTotal: input.recvPacketsTotal,
    recvUniquePacketsTotal: input.recvUniquePacketsTotal,
    recvLossTotal: input.recvLossTotal,
    recvDropTotal: input.recvDropTotal,
    retransTotal: input.retransTotal,
    bandwidthMbps: input.bandwidthMbps,
    recvRateMbps: input.recvRateMbps,
    belatedTotal: input.belatedTotal,
    belatedAvgMs: input.belatedAvgMs,
    undecryptTotal: input.undecryptTotal,
    reorderDistance: input.reorderDistance,
    rcvBufMs: input.rcvBufMs,
  };
  return link;
}

function parseStreamStatus(
  s: NonNullable<RelayStatusResponse["streamStates"]>[number],
): SrtRelayStreamStatus {
  const input = parseInputStatus(s.input);
  if (s.inputActive && !input.bonded && input.peer && input.legs.length === 0) {
    input.legs = [plainInputLink(input, input.peer)];
  }
  return {
    inputActive: !!s.inputActive,
    outputConnected: !!s.outputConnected,
    retryFailures: typeof s.retryFailures === "number" ? s.retryFailures : 0,
    forwardedPackets:
      typeof s.forwardedPackets === "number" ? s.forwardedPackets : 0,
    forwardedBytes: typeof s.forwardedBytes === "number" ? s.forwardedBytes : 0,
    lastPacketAt: typeof s.lastPacketAt === "number" ? s.lastPacketAt : null,
    lastInputPacketAt:
      typeof s.lastInputPacketAt === "number" ? s.lastInputPacketAt : null,
    input,
    output: parseOutputStatus(s.output),
    lastErrorAt: typeof s.lastErrorAt === "number" ? s.lastErrorAt : null,
    lastError: s.lastError ?? null,
  };
}

function parseReader(r: RelayStatusResponseReader): SrtReader {
  return {
    connectedAt: numOrNull(r.connectedAt) ?? 0,
    bytesSent: numOrNull(r.bytesSent) ?? 0,
    packetsDropped: numOrNull(r.packetsDropped) ?? 0,
  };
}

// SRT carries MPEG-TS seven packets at a time.
const TS_PAYLOAD_BYTES = 7 * 188;
// As long as the 30 s rate SRS reports for an RTMP input.
const RECV_RATE_WINDOW_MS = 30_000;
const RECV_RATE_MIN_SPAN_MS = 4_000;

interface PublisherSession {
  id: string;
  input: SrtRelayInputStatus;
  packets: { at: number; total: number }[];
}

// Whether two reads of a stream saw the same encoder connection. Goryu does not number
// them, but a new one starts its counters again, and comes from other ports: the encoder's,
// or every leg's of a bonded group.
function samePublisher(
  before: SrtRelayInputStatus,
  now: SrtRelayInputStatus,
): boolean {
  if (before.bonded !== now.bonded) return false;
  if (now.recvUniquePacketsTotal < before.recvUniquePacketsTotal) return false;
  if (!now.bonded)
    return (
      before.peer?.ip === now.peer?.ip && before.peer?.port === now.peer?.port
    );
  // A group between legs says nothing.
  if (before.legs.length === 0 || now.legs.length === 0) return true;
  return now.legs.some((leg) =>
    before.legs.some((old) => old.ip === leg.ip && old.port === leg.port),
  );
}

// The rate from the packets counted. Goryu's own `recvRateMbps` is libsrt's average since
// the encoder connected, which hides a collapse, and a bonded group has none.
function recvKbpsOf({ packets }: PublisherSession): number | null {
  const first = packets[0];
  const last = packets.at(-1);
  if (!first || !last || last.at - first.at < RECV_RATE_MIN_SPAN_MS)
    return null;
  // Bits per millisecond are kilobits per second.
  return (
    ((last.total - first.total) * TS_PAYLOAD_BYTES * 8) / (last.at - first.at)
  );
}

export function createSrtRelayService(
  diagnostics?: DiagnosticsLogger,
): SrtRelayService {
  let stats: SrtRelayStats = {
    status: "stopped",
    pid: null,
    startedAtMs: null,
    lastError: null,
    port: readRelayConfig().input_port,
  };
  let streamStates = new Map<string, SrtRelayStreamStatus>();
  let readers = new Map<string, SrtReader[]>();
  // The encoders of the last successful read, kept while Goryu cannot be read, so one that
  // was there all along is not a new one afterwards.
  let publishers = new Map<string, PublisherSession>();
  let publishersOf: number | null = null;
  let nextPublisher = 1;
  let everReachedRelay = false;
  let refreshInFlight: Promise<void> | null = null;
  let previousStatus: SrtRelayStats["status"] = stats.status;
  const previousStreamStates = new Map<string, SrtRelayStreamStatus>();

  function trackPublishers(startedAtMs: number | null): void {
    const at = Date.now();
    // Another Goryu process has no connection of the old one's.
    const known = startedAtMs === publishersOf ? publishers : new Map();
    publishersOf = startedAtMs;
    publishers = new Map();
    for (const [streamId, { inputActive, input }] of streamStates) {
      if (!inputActive) continue;
      const before: PublisherSession | undefined = known.get(streamId);
      const session =
        before && samePublisher(before.input, input)
          ? before
          : { id: `srt-${nextPublisher++}`, input, packets: [] };
      session.input = input;
      session.packets = session.packets.filter(
        (p) => at - p.at <= RECV_RATE_WINDOW_MS,
      );
      session.packets.push({ at, total: input.recvUniquePacketsTotal });
      publishers.set(streamId, session);
    }
  }

  function trackReaders(data: RelayStatusResponse): void {
    readers = new Map();
    const add = (streamId: unknown, reader: RelayStatusResponseReader) => {
      if (typeof streamId !== "string") return;
      const list = readers.get(streamId);
      if (list) list.push(parseReader(reader));
      else readers.set(streamId, [parseReader(reader)]);
    };
    for (const s of data.streamStates ?? [])
      for (const reader of s.readers ?? []) add(s.streamId, reader);
    for (const reader of data.waitingReaders ?? [])
      add(reader.streamId, reader);
  }

  async function refresh(): Promise<void> {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        const relayConfig = readRelayConfig();
        const statusUrl = `http://127.0.0.1:${relayConfig.status_port}/status`;
        const res = await fetch(statusUrl, {
          signal: AbortSignal.timeout(SRT_RELAY_FETCH_TIMEOUT_MS),
          headers: { Connection: "close" },
        });
        if (!res.ok) throw new Error(`Relay status HTTP ${res.status}`);
        const data = (await res.json()) as RelayStatusResponse;
        const pid = typeof data.pid === "number" ? data.pid : null;
        const startedAtMs =
          typeof data.startedAtMs === "number" ? data.startedAtMs : null;
        streamStates = new Map(
          (data.streamStates ?? [])
            .filter(
              (s): s is typeof s & { streamId: string } =>
                typeof s.streamId === "string" && s.streamId.length > 0,
            )
            .map((s) => [s.streamId, parseStreamStatus(s)]),
        );
        trackPublishers(startedAtMs);
        trackReaders(data);
        everReachedRelay = true;
        stats = {
          status: "running",
          pid,
          startedAtMs,
          lastError: data.lastError ?? null,
          port: relayConfig.input_port,
        };
        if (previousStatus !== stats.status) {
          diagnostics?.event("relay-transition", {
            from: previousStatus,
            to: stats.status,
            pid,
            error: stats.lastError,
          });
          previousStatus = stats.status;
        }
        for (const [streamId, next] of streamStates) {
          const previous = previousStreamStates.get(streamId);
          if (!previous) {
            diagnostics?.event("relay-input-transition", {
              streamId,
              inputActive: next.inputActive,
              outputConnected: next.outputConnected,
            });
            continue;
          }
          if (
            previous.inputActive !== next.inputActive ||
            previous.outputConnected !== next.outputConnected
          ) {
            diagnostics?.event("relay-input-transition", {
              streamId,
              fromInputActive: previous.inputActive,
              toInputActive: next.inputActive,
              fromOutputConnected: previous.outputConnected,
              toOutputConnected: next.outputConnected,
              retryFailures: next.retryFailures,
              error: next.lastError,
            });
          }
        }
        previousStreamStates.clear();
        for (const [streamId, value] of streamStates)
          previousStreamStates.set(streamId, value);
      } catch (err) {
        const relayConfig = readRelayConfig();
        streamStates = new Map();
        readers = new Map();
        stats = {
          status: everReachedRelay ? "failed" : "stopped",
          pid: null,
          startedAtMs: null,
          lastError: err instanceof Error ? err.message : String(err),
          port: relayConfig.input_port,
        };
        if (previousStatus !== stats.status) {
          diagnostics?.event("relay-transition", {
            from: previousStatus,
            to: stats.status,
            error: stats.lastError,
          });
          previousStatus = stats.status;
        }
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  }

  // The stream id Goryu has for a stream: as given, or another way to write the same one.
  function rawIdOf(streamId: string): string {
    if (streamStates.has(streamId)) return streamId;
    const wantedResource = extractStreamResource(streamId);
    if (wantedResource) {
      for (const rawStreamId of streamStates.keys()) {
        if (extractStreamResource(rawStreamId) === wantedResource)
          return rawStreamId;
      }
    }
    return streamId;
  }

  return {
    refresh,

    getStats(): SrtRelayStats {
      return stats;
    },

    getStreamStatus(streamId: string): SrtRelayStreamStatus {
      return streamStates.get(rawIdOf(streamId)) ?? { ...EMPTY_STREAM_STATUS };
    },

    getPublisher(streamId: string): SrtPublisher | null {
      const id = rawIdOf(streamId);
      if (!streamStates.get(id)?.inputActive) return null;
      const session = publishers.get(id);
      return session ? { id: session.id, recvKbps: recvKbpsOf(session) } : null;
    },

    getReaders: (streamId: string) => readers.get(rawIdOf(streamId)) ?? [],

    shutdown(): void {
      stats = {
        status: "stopping",
        pid: stats.pid,
        startedAtMs: stats.startedAtMs,
        lastError: stats.lastError,
        port: stats.port,
      };
    },
  };
}
