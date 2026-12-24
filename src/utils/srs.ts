import { INPUT_TIMEOUT_US } from "./ffmpeg.ts";
import { readRelayConfig } from "./relayConfig.ts";
import { readSrsConfigValues } from "./srsConfig.ts";

const SRS_CLIENT_FETCH_TIMEOUT_MS = 3000;
const SRS_CLIENT_HEALTH_FETCH_TIMEOUT_MS = 1000;
const SRS_CLIENT_HEALTH_FETCH_COUNT = 1000;
const SRS_CLIENT_KICK_TIMEOUT_MS = 1000;
const SRS_STREAMS_FETCH_TIMEOUT_MS = 5000;
const SRS_SUMMARIES_FETCH_TIMEOUT_MS = 2000;
const SRS_VERSION_FETCH_TIMEOUT_MS = 2000;
// SRS's /api/v1/streams silently caps the response at 10 entries unless an
// explicit count is given (undocumented default; see ossrs/srs#4358 and
// ossrs/srs#4580) — with more than 10 concurrent streams across pipelines,
// whichever ones fall outside that window vanish from the response and their
// pipelines misread as input-not-live.
const SRS_STREAMS_FETCH_COUNT = 1000;

export interface SrsStreamVideo {
  codec: string;
  profile: string;
  level: string;
  width: number;
  height: number;
  fps?: number | null;
  fieldOrder?: string | null;
}

export interface SrsStreamAudio {
  codec: string;
  sample_rate: number;
  channel: number;
  profile: string;
}

export interface AudioTrackInfo {
  index: number;
  codec: string;
  sampleRate: number;
  channels: number;
  profile: string;
  language: string | null;
  title: string | null;
  pid: number | null;
}

export interface SrsStream {
  id: string;
  name: string;
  vhost: string;
  app: string;
  tcUrl?: string;
  live_ms: number;
  publish: { active: boolean; cid?: string };
  kbps: { recv_30s: number; send_30s: number };
  clients: number;
  // Video frames only: SRS 7's `frames` adds the audio frames. Added in batches, about
  // every 5 s for RTMP.
  video_frames: number;
  recv_bytes: number;
  send_bytes: number;
  video?: SrsStreamVideo;
  audio?: SrsStreamAudio;
}

export interface SrsClient {
  id: string;
  ip?: string;
  type?: string;
  app?: string;
  stream?: string;
  name?: string;
  url?: string;
  tcUrl?: string;
  publish?: boolean;
  // Seconds connected, bytes moved each way and the 30 s rates (a player's
  // send_30s lags for its first seconds; send_bytes does not).
  alive?: number;
  send_bytes?: number;
  recv_bytes?: number;
  kbps?: { recv_30s: number; send_30s: number };
}

// Disconnects every SRS client on one of the given streams, each written "app/stream".
// One listing of the clients serves them all.
export async function kickSrsClientsByStreams(
  streams: ReadonlySet<string>,
): Promise<void> {
  const srsApiUrl = readSrsConfigValues().apiUrl;
  const PAGE_SIZE = 100;

  // Collect all matching client ids first, then delete. Deleting while
  // paginating shifts SRS's offset-based pages under us, skipping clients.
  const toKick: string[] = [];
  let start = 0;
  while (true) {
    const res = await fetch(
      `${srsApiUrl}/api/v1/clients?start=${start}&count=${PAGE_SIZE}`,
      {
        signal: AbortSignal.timeout(SRS_CLIENT_FETCH_TIMEOUT_MS),
      },
    );
    if (!res.ok) return;
    const data = (await res.json()) as {
      clients?: SrsClient[];
    };
    const clients = data.clients ?? [];
    for (const client of clients) {
      // `url` is "/app/name"; a client's `stream` is an id of SRS's own, not the name.
      if (client.url && streams.has(client.url.slice(1))) {
        toKick.push(client.id);
      }
    }
    if (clients.length < PAGE_SIZE) break;
    start += PAGE_SIZE;
  }

  for (const id of toKick) {
    await fetch(`${srsApiUrl}/api/v1/clients/${id}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(SRS_CLIENT_FETCH_TIMEOUT_MS),
    }).catch((err: unknown) => {
      console.warn(
        `[srs] kick of client ${id} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
}

export async function fetchSrsClientsForHealth(): Promise<SrsClient[]> {
  const srsApiUrl = readSrsConfigValues().apiUrl;
  const res = await fetch(
    `${srsApiUrl}/api/v1/clients?start=0&count=${SRS_CLIENT_HEALTH_FETCH_COUNT}`,
    {
      signal: AbortSignal.timeout(SRS_CLIENT_HEALTH_FETCH_TIMEOUT_MS),
      headers: { Connection: "close" },
    },
  );
  if (!res.ok) throw new Error(`SRS clients API ${res.status}`);
  const data = (await res.json()) as { code: number; clients?: SrsClient[] };
  return data.clients || [];
}

export async function fetchSrsStreams(): Promise<SrsStream[]> {
  const srsApiUrl = readSrsConfigValues().apiUrl;
  const res = await fetch(
    `${srsApiUrl}/api/v1/streams/?start=0&count=${SRS_STREAMS_FETCH_COUNT}`,
    {
      signal: AbortSignal.timeout(SRS_STREAMS_FETCH_TIMEOUT_MS),
      headers: { Connection: "close" },
    },
  );
  if (!res.ok) throw new Error(`SRS API ${res.status}`);
  const data = (await res.json()) as { code: number; streams: SrsStream[] };
  return data.streams || [];
}

// Disconnects one SRS client. Throws when SRS does not confirm it (a 404 means the client
// had already gone).
export async function kickSrsClient(clientId: string): Promise<void> {
  const res = await fetch(
    `${readSrsConfigValues().apiUrl}/api/v1/clients/${encodeURIComponent(clientId)}`,
    {
      method: "DELETE",
      signal: AbortSignal.timeout(SRS_CLIENT_KICK_TIMEOUT_MS),
      headers: { Connection: "close" },
    },
  );
  if (!res.ok) throw new Error(`SRS clients API ${res.status}`);
}

// SRS's own CPU and memory use, as GET /api/v1/summaries answers it. Throws when SRS
// does not answer well.
export async function fetchSrsSummaries(): Promise<unknown> {
  const res = await fetch(`${readSrsConfigValues().apiUrl}/api/v1/summaries`, {
    signal: AbortSignal.timeout(SRS_SUMMARIES_FETCH_TIMEOUT_MS),
    headers: { Connection: "close" },
  });
  if (!res.ok) throw new Error(`SRS summaries HTTP ${res.status}`);
  return res.json();
}

// SRS's version, or null when it does not answer or does not say.
export async function fetchSrsVersion(): Promise<string | null> {
  try {
    const res = await fetch(`${readSrsConfigValues().apiUrl}/api/v1/versions`, {
      signal: AbortSignal.timeout(SRS_VERSION_FETCH_TIMEOUT_MS),
    });
    const data = (await res.json()) as { data?: { version?: string } };
    return data?.data?.version ?? null;
  } catch {
    return null;
  }
}

// What the health poll reads from SRS. The default asks its HTTP API; a test passes a
// fake that says which streams and clients SRS has, and records the kicks.
export interface SrsApi {
  streams(): Promise<SrsStream[]>;
  clients(): Promise<SrsClient[]>;
  kick(clientId: string): Promise<void>;
}

export const httpSrsApi: SrsApi = {
  streams: fetchSrsStreams,
  clients: fetchSrsClientsForHealth,
  kick: kickSrsClient,
};

export function rtmpPullUrl(streamKey: string): string {
  const srs = readSrsConfigValues();
  return `rtmp://${srs.rtmpHost}:${srs.rtmpPort}/live/${streamKey}`;
}

// Where this host's processes read an SRT input: Goryu's reader port, which is on loopback
// and takes no passphrase. It passes on the encoder's MPEG-TS untouched, so every audio
// track and the timestamps survive.
//
// A 200 ms receive buffer (`latency`, microseconds) rides out a busy host; libsrt's default
// is 120 ms.
//
// `timeout` (libsrt's own socket-I/O timeout, microseconds) bounds how long ffmpeg blocks
// when Goryu holds the connection open but sends nothing (Goryu itself closes a reader about
// 10 s after the publisher went away). The generic `-rw_timeout` CLI flag used elsewhere does
// NOT apply to the srt:// protocol (confirmed against ffmpeg's own protocol option list),
// so without this the pull can block indefinitely. The same bound as `-rw_timeout`.
export function srtPullUrl(streamKey: string): string {
  return `srt://127.0.0.1:${readRelayConfig().reader_port}?streamid=${streamKey}&latency=200000&transtype=live&timeout=${INPUT_TIMEOUT_US}`;
}

export function rtmpPublishUrl(streamKey: string, host: string): string {
  return `rtmp://${host}:${readSrsConfigValues().rtmpPort}/live/${streamKey}`;
}

// Goryu takes the SRT encoders; the stream id is the stream name alone.
export function srtPublishUrl(
  streamKey: string,
  host: string,
  passphrase?: string | null,
): string {
  const url = `srt://${host}:${readRelayConfig().input_port}?streamid=${streamKey}`;
  if (!passphrase) return url;
  return `${url}&passphrase=${encodeURIComponent(passphrase)}&pbkeylen=16`;
}

// The stream id of an SRT URL, percent-encoded or not; null when it has none.
export function srtStreamIdOf(url: string): string | null {
  const id = /[?&]streamid=([^&]*)/.exec(url)?.[1];
  if (!id) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}
