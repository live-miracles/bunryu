import type { Db } from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { formatDuration } from "../utils/duration.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import type { SrsStream, SrsStreamVideo } from "../utils/srs.ts";
import type { RaisedAlert } from "../utils/srtLinkAlerts.ts";
import type { InputProtocol, InputState } from "./inputState.ts";
import {
  interlacedScan,
  type KeyframeStats,
  keyframeIntervalTooLong,
  keyframeSummary,
  type ProbeResult,
} from "./mediaProbe.ts";
import type { OutputService } from "./outputs.ts";
import type { ProbeScheduler } from "./probeScheduler.ts";
import type { Switcher } from "./switcher.ts";

// What the health poll keeps about each pipeline's input between polls: whether it is
// connected and since when, which publisher is on it, how often it dropped, the
// format of the last probed publisher, and the frame counter samples behind the
// frame-rate alert. One `observe` per poll per pipeline records the transitions
// (pipeline log, diagnostics, output restarts); `alerts` then reads the same state.

// An encoder that reconnects with other video or audio codec parameters (see inputFormatOf)
// leaves the running outputs with stale headers, so they are restarted. At most one such restart per
// pipeline per window, so an encoder that alternates formats cannot start a storm; a change inside
// the window is held back and restarts the outputs when the window is over.
const INPUT_FORMAT_RESTART_COOLDOWN_MS = 60 * 1000;
// An input that disconnects this many times within the window is flapping (a bad
// uplink or a crashing encoder), which one "Input disconnected" line per drop in
// the pipeline log does not make obvious.
const INPUT_FLAP_WINDOW_MS = 5 * 60 * 1000;
const INPUT_FLAP_DISCONNECTS = 3;
// SRS adds RTMP video frames to its counter in ~5 s batches (and starts
// ~20 s after the connect), so a window's rate is off by up to one batch at each
// end: ±5 s / window, about ±4 % over 2 minutes. The ±10 % band sits clear of
// that; a real encoder drops or bursts frames by far more.
const INPUT_FPS_WINDOW_MS = 2 * 60 * 1000;
const INPUT_FPS_TOLERANCE = 0.1;
// How long "SRT publisher reconnected" stays an alert after the publisher changed.
const PUBLISHER_RECONNECTED_ALERT_MS = 30_000;
// How long the input of a pipeline whose Switcher is swapping stays connected without a
// stream (ADR 0009). The Switcher's gap is 2 s at most (spike, ADR 0009); this is five times
// that, and under the 7 s after which a destination such as SRS drops an idle publisher. A
// swap that takes longer is an ordinary disconnect.
export const SWITCH_HOLD_MS = 10_000;

// The part of a probe that running outputs depend on, as one comparable string: what a
// copy output writes into its codec headers once, at start (video codec, profile, level
// and size; each audio track's codec, profile, sample rate and channels). A change in any
// of it leaves a running output with a stale header, which a receiver that trusts the
// header can fail on (an encoder switching Main to High, or to a higher level). Frame rate
// and bitrate are no part of a header (see the frame-rate alert); track tags and PIDs
// neither. Identical tracks are shown once, so ten like tracks stay one short phrase.
export function inputFormatOf(result: ProbeResult): string {
  const v = result.video;
  const video = v
    ? [v.codec, v.profile, v.level, `${v.width}x${v.height}`]
        .filter(Boolean)
        .join(" ")
    : "no video";
  const tracks = result.audioTracks.map((a) =>
    [
      a.codec,
      a.profile,
      a.sampleRate ? `${a.sampleRate} Hz` : "",
      a.channels ? `${a.channels}ch` : "",
    ]
      .filter(Boolean)
      .join(" "),
  );
  const n = tracks.length;
  const distinct = [...new Set(tracks)];
  const detail =
    n === 0
      ? ""
      : ` (${distinct.length === 1 ? distinct[0] : tracks.join("; ")})`;
  return `${video}, ${n} audio track${n === 1 ? "" : "s"}${detail}`;
}

export interface InputLifecycleDeps {
  db: Pick<Db, "appendPipelineLog">;
  outputService: Pick<
    OutputService,
    "restartPipelineOutputs" | "restartRunningOutputs" | "takeInputFault"
  >;
  inputState: InputState;
  // When the pipeline's Switcher last started a swap of its publisher (a switch, a restart,
  // a crash and its restart), null if it never did: see SWITCH_HOLD_MS.
  switcher: Pick<Switcher, "switchStartedAt" | "publishProtocol">;
  probes: Pick<ProbeScheduler, "ensure" | "clear" | "suspect">;
  diagnostics?: DiagnosticsLogger;
}

// Launch and restart spacing shared by all the pipelines of one poll: each `observe`
// that starts an ffprobe or restarts outputs moves the next one later.
export interface PollStaggers {
  ffprobe: number;
  restart: number;
}

export interface InputObservation {
  // What the dashboard shows: false while SRS is unreachable, even though the
  // lifecycle keeps its last known state for restart and logging decisions.
  connected: boolean;
  isSrt: boolean;
}

export interface InputAlertSources {
  // The stream whose RTMP frame counter to measure; none for SRT or no live input.
  fpsStream: SrsStream | undefined;
  // The frame rate ffprobe reports for the publisher.
  nominalFps: number | null;
  connected: boolean;
  keyframes: (KeyframeStats & { checkedAt: number }) | null;
  // The video ffprobe reports for the publisher (its scan type, for the interlaced alert).
  video: SrsStreamVideo | null;
}

export function createInputLifecycle({
  db,
  outputService,
  inputState,
  switcher,
  probes,
  diagnostics,
}: InputLifecycleDeps) {
  const pipelineMaps = createPipelineMaps();
  const connected = pipelineMaps.map<boolean>();
  const liveStartMs = pipelineMaps.map<number>();
  const publisherCid = pipelineMaps.map<string>();
  const publisherChangedAt = pipelineMaps.map<number>();
  // The format of each pipeline's last successfully probed input, kept across
  // reconnects so a different one on the next publisher is noticed.
  const formats = pipelineMaps.map<string>();
  const lastFormatRestartAt = pipelineMaps.map<number>();
  // A format change the cooldown held back: why, and the start of the publisher that
  // brought it (outputs started since then already read it). The first poll after the
  // cooldown restarts the outputs; an input that disconnects drops it, since going live
  // again restarts every output.
  const heldFormatRestart = pipelineMaps.map<{
    why: string;
    startedBeforeMs: number;
  }>();
  // When the input of a pipeline stopped being seen during a switch and was kept connected
  // regardless, until it came back or the hold ran out.
  const holdStartedAt = pipelineMaps.map<number>();
  // When each pipeline's input disconnected, within INPUT_FLAP_WINDOW_MS.
  const disconnectsAt = pipelineMaps.map<number[]>();
  // Per-pipeline RTMP video-frame counter samples, one per poll, covering
  // the last INPUT_FPS_WINDOW_MS.
  const frameSamples = pipelineMaps.map<{
    cid: string | undefined;
    points: { at: number; frames: number }[];
  }>();

  // Frame rate over the last full window, or null while the window is not
  // full (new publisher, counter reset, SRS not counting yet).
  function measureFps(
    pipelineId: number,
    stream: SrsStream | undefined,
    now: number,
  ): number | null {
    const frames = stream?.frames ?? 0;
    if (!stream || !frames) {
      frameSamples.delete(pipelineId);
      return null;
    }
    const cid = stream.publish?.cid;
    let entry = frameSamples.get(pipelineId);
    const last = entry?.points.at(-1);
    if (!entry || entry.cid !== cid || (last && frames < last.frames)) {
      entry = { cid, points: [] };
      frameSamples.set(pipelineId, entry);
    }
    const { points } = entry;
    points.push({ at: now, frames });
    // Keep the newest sample that is at least a window old as the baseline.
    while (points.length > 1 && now - points[1].at >= INPUT_FPS_WINDOW_MS)
      points.shift();
    const oldest = points[0];
    const elapsedMs = now - oldest.at;
    if (elapsedMs < INPUT_FPS_WINDOW_MS) return null;
    return ((frames - oldest.frames) * 1000) / elapsedMs;
  }

  return {
    // Records this poll's view of a pipeline's input. `stream` is its live SRS
    // stream, none when it is not publishing or SRS is unreachable (then the
    // last known state stands, so an API failure is not a mass disconnect).
    observe(
      pipeline: { id: number; streamKey: string },
      stream: SrsStream | undefined,
      srsReachable: boolean,
      staggers: PollStaggers,
    ): InputObservation {
      const id = pipeline.id;
      const prevConnected = connected.get(id) ?? false;
      const prevLive = inputState.isLive(id);
      const nowConnected = srsReachable ? !!stream : prevConnected;
      // A backup pipeline's stream is its Switcher's, and SRS keeps the first publisher's
      // protocol in the stream while it has readers: the Switcher knows what it publishes.
      const publishProtocol = switcher.publishProtocol(id);
      const isSrt =
        publishProtocol !== null
          ? publishProtocol === "srt"
          : !!stream?.tcUrl?.startsWith("srt://");
      // The Switcher swapping its publisher leaves the stream absent for a moment: keep the
      // input connected (nothing is logged, cleared or restarted) instead of treating the
      // swap as an input that went away and came back.
      if (srsReachable && prevConnected && !stream) {
        const switchStartedAt = switcher.switchStartedAt(id);
        const now = Date.now();
        if (
          switchStartedAt !== null &&
          now - switchStartedAt < SWITCH_HOLD_MS
        ) {
          if (!holdStartedAt.has(id)) {
            holdStartedAt.set(id, now);
            diagnostics?.event("input-hold-started", {
              pipelineId: id,
              switchStartedMs: now - switchStartedAt,
              holdMs: SWITCH_HOLD_MS,
            });
          }
          return {
            connected: true,
            isSrt: inputState.getProtocol(id) === "srt",
          };
        }
      }
      const heldSince = holdStartedAt.get(id);
      if (heldSince !== undefined && srsReachable) {
        holdStartedAt.delete(id);
        diagnostics?.event("input-hold-ended", {
          pipelineId: id,
          heldMs: Date.now() - heldSince,
          outcome: stream ? "returned" : "expired",
        });
      }
      const prevPublisherCid = publisherCid.get(id) ?? null;
      const nowPublisherCid = stream?.publish?.cid ?? null;
      const publisherChanged =
        nowConnected &&
        nowPublisherCid !== null &&
        prevPublisherCid !== null &&
        nowPublisherCid !== prevPublisherCid;
      if (publisherChanged) {
        probes.clear(id);
        publisherChangedAt.set(id, Date.now());
        diagnostics?.event("input-publisher-transition", {
          pipelineId: id,
          fromCid: prevPublisherCid,
          toCid: nowPublisherCid,
          protocol: isSrt ? "srt" : "rtmp",
        });
      }
      const nowProtocol: InputProtocol | null = nowConnected
        ? isSrt
          ? "srt"
          : "rtmp"
        : null;
      // The dashboard reflects whether the input is currently usable through SRS. The
      // lifecycle's own state (inputState) stays as it was during an SRS outage, but a stale
      // green input is not presented while SRS is down.
      const observation = {
        connected: srsReachable ? nowConnected : false,
        isSrt,
      };
      if (!srsReachable) return observation;

      connected.set(id, nowConnected);
      if (nowConnected && stream) {
        if (nowPublisherCid) publisherCid.set(id, nowPublisherCid);
        // The same live input now arriving by another protocol (a switch to an input that
        // publishes the other one): the outputs pull it by the old protocol, which the
        // stream no longer offers, so they restart on the new one.
        const prevProtocol = inputState.getProtocol(id);
        if (prevLive && prevProtocol && nowProtocol !== prevProtocol) {
          const why = `input protocol changed from ${prevProtocol} to ${nowProtocol}`;
          const restarted = outputService.restartRunningOutputs(
            id,
            why,
            Date.now(),
          );
          diagnostics?.event("input-protocol-changed", {
            pipelineId: id,
            from: prevProtocol,
            to: nowProtocol,
            outputsRestarted: restarted,
          });
          appendPipelineLogSafe(
            db,
            id,
            "format_changed",
            `Input ${why}; restarting ${restarted} running ${restarted === 1 ? "output" : "outputs"}`,
          );
        }
        inputState.setPipelineState(id, nowConnected, nowProtocol);
        if (nowProtocol) {
          if (
            probes.ensure(id, pipeline.streamKey, nowProtocol, staggers.ffprobe)
          ) {
            staggers.ffprobe++;
          }
          // An output's watchdog found this input stuck: probe its media again if
          // the last probe passed (the scheduler bounds how often).
          if (outputService.takeInputFault(id)) {
            probes.suspect(id, pipeline.streamKey, nowProtocol);
          }
        }
        const held = heldFormatRestart.get(id);
        const sinceLastRestartMs =
          Date.now() - (lastFormatRestartAt.get(id) ?? -Infinity);
        if (held && sinceLastRestartMs >= INPUT_FORMAT_RESTART_COOLDOWN_MS) {
          heldFormatRestart.delete(id);
          lastFormatRestartAt.set(id, Date.now());
          const restarted = outputService.restartRunningOutputs(
            id,
            held.why,
            held.startedBeforeMs,
          );
          diagnostics?.event("input-format-deferred-restart", {
            pipelineId: id,
            why: held.why,
            outputsRestarted: restarted,
          });
          appendPipelineLogSafe(
            db,
            id,
            "format_changed",
            `The input format change held back by the cooldown is applied; restarting ${restarted} running ${restarted === 1 ? "output" : "outputs"}`,
          );
        }
      } else if (!nowConnected) {
        inputState.clearPipeline(id);
      }

      if (!prevLive && nowConnected) {
        liveStartMs.set(id, Date.now());
        staggers.restart += outputService.restartPipelineOutputs(
          id,
          staggers.restart,
        );
        appendPipelineLogSafe(
          db,
          id,
          "online",
          `Input media detected (${inputState.getProtocol(id) ?? "unknown"})`,
        );
        diagnostics?.event("input-transition", {
          pipelineId: id,
          from: prevLive ? "live" : "offline",
          to: "live",
          protocol: inputState.getProtocol(id),
        });
      }

      if (prevConnected && !nowConnected) {
        const startMs = liveStartMs.get(id);
        const uptimeSec =
          startMs != null ? Math.round((Date.now() - startMs) / 1000) : null;
        disconnectsAt.set(id, [...(disconnectsAt.get(id) ?? []), Date.now()]);
        connected.delete(id);
        publisherCid.delete(id);
        inputState.clearPipeline(id);
        liveStartMs.delete(id);
        heldFormatRestart.delete(id);
        probes.clear(id);
        appendPipelineLogSafe(
          db,
          id,
          "offline",
          uptimeSec == null
            ? "Input disconnected"
            : `Input disconnected (was live for ${formatDuration(uptimeSec * 1000)})`,
        );
        diagnostics?.event("input-transition", {
          pipelineId: id,
          from: "connected",
          to: "disconnected",
          uptimeSec,
        });
      }
      return observation;
    },

    // The input's own alerts for this poll: a frame rate off the probed one, keyframes
    // too far apart, interlaced video, an input that keeps disconnecting, a publisher
    // that just changed.
    alerts(
      pipelineId: number,
      sources: InputAlertSources,
      now: number,
    ): RaisedAlert[] {
      const alerts: RaisedAlert[] = [];
      const inputFps = measureFps(pipelineId, sources.fpsStream, now);
      const { nominalFps, keyframes } = sources;
      if (inputFps !== null && nominalFps) {
        const low = inputFps < nominalFps * (1 - INPUT_FPS_TOLERANCE);
        if (low || inputFps > nominalFps * (1 + INPUT_FPS_TOLERANCE)) {
          alerts.push({
            severity: "warning",
            code: low ? "input-low-framerate" : "input-high-framerate",
            message: `Input is delivering ${inputFps.toFixed(1)} fps; ffprobe reports ${nominalFps} fps.`,
          });
        }
      }
      if (
        sources.connected &&
        keyframes &&
        keyframeIntervalTooLong(keyframes)
      ) {
        alerts.push({
          severity: "warning",
          code: "input-keyframe-interval",
          message: `Input keyframes are too far apart: ${keyframeSummary(keyframes)}`,
        });
      }
      // YouTube's help page calls interlaced video unsupported (artifacts).
      const scan = sources.connected ? interlacedScan(sources.video) : null;
      if (scan) {
        alerts.push({
          severity: "warning",
          code: "input-interlaced",
          message: `Input is interlaced (${scan}).`,
        });
      }
      const recentDisconnects = (disconnectsAt.get(pipelineId) ?? []).filter(
        (at) => now - at <= INPUT_FLAP_WINDOW_MS,
      );
      if (recentDisconnects.length > 0)
        disconnectsAt.set(pipelineId, recentDisconnects);
      else disconnectsAt.delete(pipelineId);
      if (recentDisconnects.length >= INPUT_FLAP_DISCONNECTS) {
        alerts.push({
          severity: "warning",
          code: "input-flapping",
          message: `Input disconnected ${recentDisconnects.length} times in the last 5 minutes.`,
        });
      }
      const changedAt = publisherChangedAt.get(pipelineId);
      if (changedAt && now - changedAt <= PUBLISHER_RECONNECTED_ALERT_MS) {
        alerts.push({
          severity: "warning",
          code: "publisher-reconnected",
          message: "SRT publisher reconnected; input timing may be recovering.",
        });
      } else if (changedAt) {
        publisherChangedAt.delete(pipelineId);
      }
      return alerts;
    },

    // Called with every successful probe. A format that differs from the previous
    // publisher's restarts the outputs that were already running (never on a failed
    // probe, which proves nothing about the format).
    noteProbe(pipelineId: number, result: ProbeResult): void {
      const format = inputFormatOf(result);
      const previous = formats.get(pipelineId);
      formats.set(pipelineId, format);
      if (previous === undefined || previous === format) return;
      const now = Date.now();
      // Outputs that started after the new publisher connected already read the
      // new format.
      const publisherStartedAt = Math.max(
        publisherChangedAt.get(pipelineId) ?? 0,
        liveStartMs.get(pipelineId) ?? 0,
      );
      const sinceLastRestartMs =
        now - (lastFormatRestartAt.get(pipelineId) ?? -Infinity);
      const suppressed = sinceLastRestartMs < INPUT_FORMAT_RESTART_COOLDOWN_MS;
      const why = `input format changed from ${previous} to ${format}`;
      let restarted = 0;
      if (suppressed && publisherStartedAt > 0) {
        heldFormatRestart.set(pipelineId, {
          why,
          startedBeforeMs: publisherStartedAt,
        });
      } else if (publisherStartedAt > 0) {
        heldFormatRestart.delete(pipelineId);
        lastFormatRestartAt.set(pipelineId, now);
        restarted = outputService.restartRunningOutputs(
          pipelineId,
          why,
          publisherStartedAt,
        );
      }
      diagnostics?.event("input-format-changed", {
        pipelineId,
        from: previous,
        to: format,
        outputsRestarted: restarted,
        suppressed,
        cooldownMs: INPUT_FORMAT_RESTART_COOLDOWN_MS,
      });
      appendPipelineLogSafe(
        db,
        pipelineId,
        "format_changed",
        suppressed
          ? `Input format changed from ${previous} to ${format}; outputs restart when the ${INPUT_FORMAT_RESTART_COOLDOWN_MS / 1000} s since the last format restart are over`
          : `Input format changed from ${previous} to ${format}; restarting ${restarted} running ${restarted === 1 ? "output" : "outputs"}`,
      );
    },

    // How long the pipeline's input has been live; 0 when it is not known to be.
    uptimeMs(pipelineId: number): number {
      return Date.now() - (liveStartMs.get(pipelineId) ?? Date.now());
    },

    keepOnly: pipelineMaps.keepOnly,
  };
}

export type InputLifecycle = ReturnType<typeof createInputLifecycle>;
