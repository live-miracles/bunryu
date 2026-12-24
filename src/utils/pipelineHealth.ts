import type { InputHealth, PipelineHealth } from "../services/health.ts";
import type { InputProtocol } from "../services/inputState.ts";
import type { LegObservation } from "../services/legTracker.ts";
import type { LiveStream } from "../services/liveStreams.ts";
import type { ProbeResult } from "../services/mediaProbe.ts";
import type {
  KeyframeResult,
  ProbeStatus,
} from "../services/probeScheduler.ts";
import type { SrtRelayStreamStatus } from "../services/srtRelay.ts";
import type { Output, PipelineInput } from "../types.ts";
import { INPUT_LABELS, otherInput } from "./inputKeys.ts";
import {
  extractStreamResource,
  type SrsClient,
  type SrsStream,
  type SrsStreamVideo,
} from "./srs.ts";
import type { SrtRecentStats } from "./srtRecent.ts";

// One pipeline's input and relay blocks of the health snapshot, put together from what the
// poll read: its live stream, what the probes and the relay report, and whether its key is
// live over both protocols. Pure, with the config, the clock and the
// trackers outside, so the rules here are tested with plain objects and the poll
// (services/health.ts) keeps the order of every call that has a side effect.

export interface SrsPublisherInfo {
  id: string;
  ip: string | null;
  type: string | null;
}

export function srsPublisherInfo(
  client: SrsClient | undefined,
): SrsPublisherInfo | null {
  if (!client) return null;
  return {
    id: client.id,
    ip: client.ip ?? null,
    type: client.type ?? null,
  };
}

function isLocalSrsHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.startsWith("127.") ||
    host === "::ffff:7f00:1" ||
    host.startsWith("::ffff:127.")
  );
}

// The stream (`live/<key>`) an output destination publishes into on this server's own SRT
// port, or null when it points anywhere else.
export function localSrtTargetResource(
  url: string,
  srtPort: number,
): string | null {
  if (!url.startsWith("srt://")) return null;
  try {
    const parsed = new URL(url);
    const port = parsed.port ? Number(parsed.port) : 0;
    if (port !== srtPort) return null;
    if (!isLocalSrsHost(parsed.hostname)) return null;
  } catch {
    return null;
  }
  return extractStreamResource(url);
}

// Stream (`live/<key>`) → the pipelines whose running outputs publish into it over this
// server's SRT port. Built once per poll. `srtPort` is read only when a running SRT output
// exists, so a poll without one never touches the SRS config.
export function localSrtTargets(
  outputs: readonly Pick<
    Output,
    "id" | "pipelineId" | "desiredState" | "url"
  >[],
  isRunning: (outputId: number) => boolean,
  srtPort: () => number,
): Map<string, Set<number>> {
  const index = new Map<string, Set<number>>();
  let port: number | undefined;
  for (const output of outputs) {
    if (output.desiredState !== "running") continue;
    if (!output.url.startsWith("srt://")) continue;
    if (!isRunning(output.id)) continue;
    port ??= srtPort();
    const resource = localSrtTargetResource(output.url, port);
    if (!resource) continue;
    const pipelineIds = index.get(resource);
    if (pipelineIds) pipelineIds.add(output.pipelineId);
    else index.set(resource, new Set([output.pipelineId]));
  }
  return index;
}

// Another pipeline's running output publishes into this pipeline's input.
export function hasLocalSrtConflict(
  index: ReadonlyMap<string, ReadonlySet<number>>,
  pipelineId: number,
  streamName: string,
): boolean {
  for (const id of index.get(`live/${streamName}`) ?? []) {
    if (id !== pipelineId) return true;
  }
  return false;
}

// The media the dashboard shows: what ffprobe read from the publisher when it has, else what
// SRS reports. `probed` is null until a probe succeeded.
export function displayedMedia(
  probe: ProbeStatus | null,
  stream: SrsStream | null,
): { probed: ProbeResult | null; video: SrsStreamVideo | null } {
  const probed = probe?.ok ? probe.result : null;
  return { probed, video: probed?.video ?? stream?.video ?? null };
}

export interface PipelineReadings {
  // The live stream of the input: null while nobody publishes or the server that carries it
  // cannot be read.
  stream: LiveStream | null;
  // The SRS client that publishes the key over RTMP.
  srsPublisher: SrsClient | undefined;
  // Whether the key is live over both protocols, a mistake: one of them is not used.
  publishConflict: boolean;
  // What the input lifecycle shows (false while that server cannot be read).
  connected: boolean;
  protocol: InputProtocol | null;
  uptimeMs: number | null;
  probe: {
    status: ProbeStatus | null;
    inFlightSince: number | null;
    keyframes: KeyframeResult | null;
  };
  relay: {
    status: SrtRelayStreamStatus;
    expectedLegs: number;
    legHealth: LegObservation["legHealth"];
    recent: SrtRecentStats;
  };
  // hasLocalSrtConflict for this pipeline.
  localSrtPublisherConflict: boolean;
}

export function buildPipelineHealth(r: PipelineReadings): {
  input: InputHealth;
  srtBonding: PipelineHealth["srtBonding"];
} {
  const { stream: s, connected, probe, relay } = r;
  const isSrt = connected && r.protocol === "srt";
  const { probed, video } = displayedMedia(probe.status, s?.srs ?? null);

  const input: InputHealth = {
    connected,
    isSrt,
    mediaOk: connected ? (probe.status ? probe.status.ok : null) : null,
    mediaProbeStartedAt: connected
      ? (probe.inFlightSince ?? probe.status?.startedAt ?? null)
      : null,
    mediaCheckedAt: connected ? (probe.status?.checkedAt ?? null) : null,
    mediaError: connected ? (probe.status?.error ?? null) : null,
    mediaFailingSince: connected ? (probe.status?.failingSince ?? null) : null,
    keyframes: connected ? probe.keyframes : null,
    recvBitrateKbps: s?.recvBitrateKbps ?? null,
    sendBitrateKbps: s?.sendBitrateKbps ?? null,
    readers: s?.readers ?? 0,
    uptimeMs: connected ? r.uptimeMs : null,
    publisherIp: connected ? (s?.publisherIp ?? null) : null,
    publisherType: connected ? (s?.publisherType ?? null) : null,
    video,
    audio: probed?.audio ?? s?.srs?.audio ?? null,
    audioTracks: probed?.audioTracks ?? [],
  };

  const raw = relay.status;
  const srtBonding: PipelineHealth["srtBonding"] = {
    ...raw,
    // The pipeline's input is the relay's stream.
    acceptedBySrs: isSrt,
    publishConflict: r.publishConflict,
    srsPublisher: srsPublisherInfo(r.srsPublisher),
    localSrtPublisherConflict: r.localSrtPublisherConflict,
    input: {
      ...raw.input,
      expectedLegs: relay.expectedLegs,
      recent: relay.recent.input,
      legs: raw.input.legs.map((leg) => {
        // Health is kept per `ip:port`, the recent counters per IP: a leg's port
        // changes when its sender reconnects, its counters should not restart.
        const status = relay.legHealth.get(`${leg.ip}:${leg.port}`);
        return {
          ...leg,
          health: status?.health ?? "ok",
          healthReason: status?.reason ?? null,
          recent: relay.recent.legs.get(leg.ip) ?? null,
        };
      }),
    },
    output: { ...raw.output, recent: relay.recent.output },
  };

  return { input, srtBonding };
}

// What to tell the operator when the on-air input is down but the other one publishes: the
// pipeline has a feed that is one switch away. Null while the on-air input is live, or when
// both are down (the usual "no input" case).
export function switchHint(
  onAir: PipelineInput,
  onAirLive: boolean,
  otherReady: boolean,
): string | null {
  if (onAirLive || !otherReady) return null;
  const name = INPUT_LABELS[otherInput(onAir)];
  return `${name} is live: switch in the ${name} tab`;
}
