import type { Db, Pipeline, PipelineInput } from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { formatDuration } from "../utils/duration.ts";
import { onAirStreamName } from "../utils/inputKeys.ts";
import { inputFormatOf } from "../utils/inputShape.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import type { SrsStream, SrsStreamVideo } from "../utils/srs.ts";
import type { RaisedAlert } from "../utils/srtLinkAlerts.ts";
import type { InputProtocol, InputState } from "./inputState.ts";
import type { InputReading } from "./liveStreams.ts";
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

// What the health poll keeps about each pipeline's input (with backup on, the encoder on the
// on-air input) between polls: whether it is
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
export interface InputLifecycleDeps {
  db: Pick<Db, "appendPipelineLog">;
  outputService: Pick<
    OutputService,
    "restartPipelineOutputs" | "restartRunningOutputs" | "takeInputFault"
  >;
  inputState: InputState;
  // What the Switcher of a pipeline with backup on carries: the outputs read that, not the input.
  switcher: Pick<Switcher, "stream" | "restart">;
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
  // What the dashboard shows: false while the server that carries it cannot be read, even
  // though the lifecycle keeps its last known state for restart and logging decisions.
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
  // The input each pipeline was last seen to have on air, on which key, and whether a
  // Switcher carries it.
  const followed = pipelineMaps.map<{
    onAir: PipelineInput;
    streamKey: string;
    viaSwitcher: boolean;
  }>();
  // Pipelines switched to their other input since the last successful probe.
  const switchedSinceProbe = pipelineMaps.map<true>();
  // The protocol a backup pipeline's input last had, kept while it is away: outputs that
  // stayed attached to the Switcher stream still read that one.
  const lastProtocol = pipelineMaps.map<InputProtocol>();
  // A restart of the running outputs of a pipeline with backup on, waiting for its Switcher to
  // carry the changed input: outputs restarted any earlier would read the old one again.
  // `sinceMs`: a Switcher process older than this may carry the input as it was.
  const owedRestart = pipelineMaps.map<{ why: string; sinceMs: number }>();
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
    const frames = stream?.video_frames ?? 0;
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

  // The outputs of a pipeline read an input that is no longer what they started with:
  // restarts the running ones that started before `sinceMs`, the new publisher's start. With
  // backup on they read the Switcher, so it has to carry the new input first, and only the
  // outputs older than its process restart. Returns how many restart, null when that waits.
  function restartReaders(
    id: number,
    why: string,
    sinceMs: number,
  ): number | null {
    if (!followed.get(id)?.viaSwitcher)
      return outputService.restartRunningOutputs(id, why, sinceMs);
    const earlier = owedRestart.get(id);
    owedRestart.set(id, {
      why: earlier ? `${earlier.why}; ${why}` : why,
      sinceMs: Math.max(earlier?.sinceMs ?? 0, sinceMs),
    });
    return settleOwedRestart(id);
  }

  // Makes the owed restart if the Switcher carries the input as it is now, else null. A
  // Switcher that ran through an encoder's change of format still has the old headers, so it
  // is replaced first.
  function settleOwedRestart(id: number): number | null {
    const owed = owedRestart.get(id);
    if (!owed) return null;
    const carried = switcher.stream(id);
    if (!carried) {
      owedRestart.delete(id);
      return null;
    }
    if (
      !carried.ready ||
      carried.startedAtMs === null ||
      carried.input !== followed.get(id)?.onAir ||
      carried.protocol !== inputState.getProtocol(id)
    )
      return null;
    if (carried.startedAtMs < owed.sinceMs) {
      switcher.restart(id, owed.why);
      return null;
    }
    owedRestart.delete(id);
    return outputService.restartRunningOutputs(
      id,
      owed.why,
      carried.startedAtMs,
    );
  }

  const restartText = (restarted: number | null): string =>
    restarted === null
      ? "the running outputs restart once the Switcher carries it"
      : `restarting ${restarted} running ${restarted === 1 ? "output" : "outputs"}`;

  return {
    // Records this poll's reading of a pipeline's input (LiveStreams.input of its
    // onAirStreamName). While it is not known the last state stands, so a server's status that
    // cannot be read is not a mass disconnect.
    observe(
      pipeline: Pick<Pipeline, "id" | "streamKey" | "backup" | "onAir">,
      reading: InputReading,
      staggers: PollStaggers,
    ): InputObservation {
      const id = pipeline.id;
      const streamName = onAirStreamName(pipeline);
      const { stream } = reading;
      const before = followed.get(id);
      // The last known state is that of the key: once it was replaced, the input is not live
      // until it is seen on the new one.
      const known =
        reading.known ||
        (before !== undefined && before.streamKey !== pipeline.streamKey);
      const prevConnected = connected.get(id) ?? false;
      const prevLive = inputState.isLive(id);
      const nowConnected = known ? stream !== null : prevConnected;
      const isSrt = stream?.protocol === "srt";
      // A switch: the pipeline follows its other input from now on. That input's encoder has
      // been publishing all along, so it is neither a disconnect nor a reconnect, only another
      // publisher to probe.
      if (known) {
        const switched =
          pipeline.backup &&
          before !== undefined &&
          before.onAir !== pipeline.onAir;
        followed.set(id, {
          onAir: pipeline.onAir,
          streamKey: pipeline.streamKey,
          viaSwitcher: pipeline.backup,
        });
        if (switched) {
          probes.clear(id);
          publisherCid.delete(id);
          publisherChangedAt.delete(id);
          switchedSinceProbe.set(id, true);
        }
      }
      const prevPublisherCid = publisherCid.get(id) ?? null;
      const nowPublisherCid = stream?.publisherId ?? null;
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
      const nowProtocol: InputProtocol | null = stream?.protocol ?? null;
      // The dashboard reflects whether the input is currently usable. The lifecycle's own
      // state (inputState) stays as it was while the server's status cannot be read, but a
      // stale green input is not presented then.
      const observation = {
        connected: known && nowConnected,
        isSrt,
      };
      if (!known) return observation;

      connected.set(id, nowConnected);
      if (nowConnected && stream) {
        if (nowPublisherCid) publisherCid.set(id, nowPublisherCid);
        // The same live input now arriving by another protocol (a switch to an input that
        // publishes the other one): the outputs pull it by the old protocol, which the
        // stream no longer offers, so they restart on the new one.
        const prevProtocol = pipeline.backup
          ? lastProtocol.get(id)
          : prevLive
            ? inputState.getProtocol(id)
            : null;
        inputState.setPipelineState(id, nowConnected, nowProtocol);
        if (nowProtocol) lastProtocol.set(id, nowProtocol);
        if (prevProtocol && nowProtocol !== prevProtocol) {
          const why = `input protocol changed from ${prevProtocol} to ${nowProtocol}`;
          // The Switcher restarts by itself when the protocol it reads changes, so there is no
          // older process of it to replace.
          const restarted = restartReaders(
            id,
            why,
            pipeline.backup ? 0 : Date.now(),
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
            `Input ${why}; ${restartText(restarted)}`,
          );
        }
        if (nowProtocol) {
          if (probes.ensure(id, streamName, nowProtocol, staggers.ffprobe)) {
            staggers.ffprobe++;
          }
          // An output's watchdog found this input stuck: probe its media again if
          // the last probe passed (the scheduler bounds how often).
          if (outputService.takeInputFault(id)) {
            probes.suspect(id, streamName, nowProtocol);
          }
        }
        const held = heldFormatRestart.get(id);
        const sinceLastRestartMs =
          Date.now() - (lastFormatRestartAt.get(id) ?? -Infinity);
        if (held && sinceLastRestartMs >= INPUT_FORMAT_RESTART_COOLDOWN_MS) {
          heldFormatRestart.delete(id);
          lastFormatRestartAt.set(id, Date.now());
          const restarted = restartReaders(id, held.why, held.startedBeforeMs);
          diagnostics?.event("input-format-deferred-restart", {
            pipelineId: id,
            why: held.why,
            outputsRestarted: restarted,
          });
          appendPipelineLogSafe(
            db,
            id,
            "format_changed",
            `The input format change held back by the cooldown is applied; ${restartText(restarted)}`,
          );
        }
        const owedWhy = owedRestart.get(id)?.why;
        const settled = settleOwedRestart(id);
        if (settled !== null) {
          diagnostics?.event("input-change-outputs-restarted", {
            pipelineId: id,
            why: owedWhy,
            outputsRestarted: settled,
          });
          appendPipelineLogSafe(
            db,
            id,
            "format_changed",
            `The Switcher carries the changed input; ${restartText(settled)}`,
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
      const switched = switchedSinceProbe.delete(pipelineId);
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
      // A switch between inputs that differ was confirmed by an operator: no encoder storm to
      // hold back, and the Switcher has moved to the new input already.
      const suppressed =
        !switched && sinceLastRestartMs < INPUT_FORMAT_RESTART_COOLDOWN_MS;
      const why = `input format changed from ${previous} to ${format}`;
      let restarted: number | null = 0;
      if (suppressed && publisherStartedAt > 0) {
        heldFormatRestart.set(pipelineId, {
          why,
          startedBeforeMs: publisherStartedAt,
        });
      } else if (publisherStartedAt > 0) {
        heldFormatRestart.delete(pipelineId);
        lastFormatRestartAt.set(pipelineId, now);
        restarted = restartReaders(
          pipelineId,
          why,
          switched ? 0 : publisherStartedAt,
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
          : `Input format changed from ${previous} to ${format}; ${restartText(restarted)}`,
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
