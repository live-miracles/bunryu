import type { InputHealth, PipelineHealth } from "../services/health.ts";
import type { IgnoredPublisher } from "../services/ignoredPublishers.ts";
import type { InputProtocol } from "../services/inputState.ts";
import type { LegObservation } from "../services/legTracker.ts";
import type { LiveStream } from "../services/liveStreams.ts";
import type { ProbeResult } from "../services/mediaProbe.ts";
import type {
  KeyframeResult,
  ProbeStatus,
} from "../services/probeScheduler.ts";
import type { SrtRelayStreamStatus } from "../services/srtRelay.ts";
import type { PipelineInput } from "../types.ts";
import { INPUT_LABELS, otherInput } from "./inputKeys.ts";
import type { SrsStream, SrsStreamVideo } from "./srs.ts";
import type { SrtRecentStats } from "./srtRecent.ts";

// One pipeline's input and relay blocks of the health snapshot, put together from what the
// poll read: its live stream, what the probes and the relay report, and an encoder on the
// protocol the input does not read. Pure, with the config, the clock and the
// trackers outside, so the rules here are tested with plain objects and the poll
// (services/health.ts) keeps the order of every call that has a side effect.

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
  ignoredPublisher: IgnoredPublisher | null;
  // What the input lifecycle shows (false while that server cannot be read).
  connected: boolean;
  type: InputProtocol;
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
}

export function buildPipelineHealth(r: PipelineReadings): {
  input: InputHealth;
  srtBonding: PipelineHealth["srtBonding"];
} {
  const { stream: s, connected, probe, relay } = r;
  const isSrt = connected && r.type === "srt";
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
    ignoredPublisher: r.ignoredPublisher,
  };

  const raw = relay.status;
  const srtBonding: PipelineHealth["srtBonding"] = {
    ...raw,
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
