import type {
  Db,
  InputProtocol,
  OnAirInput,
  Pipeline,
  PipelineInput,
  PipelineStreams,
} from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { formatDuration } from "../utils/duration.ts";
import {
  onAirInputType,
  onAirLiveInput,
  PIPELINE_INPUTS,
} from "../utils/inputKeys.ts";
import { formatDifferences, inputFormatOf } from "../utils/inputShape.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import type { SrsStream, SrsStreamVideo } from "../utils/srs.ts";
import type { RaisedAlert } from "../utils/srtLinkAlerts.ts";
import type { InputState } from "./inputState.ts";
import type { InputReading } from "./liveStreams.ts";
import {
  interlacedScan,
  type KeyframeStats,
  keyframeIntervalTooLong,
  keyframeSummary,
  type ProbeResult,
} from "./mediaProbe.ts";
import type { OutputService } from "./outputs.ts";
import { type ProbeScheduler, probeSourceOf } from "./probeScheduler.ts";
import type { Recordings } from "./recordings.ts";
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
// How long "Publisher reconnected" stays an alert after the publisher changed.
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
  probes: Pick<
    ProbeScheduler,
    "ensure" | "ensureKeyframes" | "clear" | "suspect"
  >;
  // A recording starts a new file when the encoder reconnects or its input changes.
  recordings: Pick<Recordings, "restartIfOlder">;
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
  recordings,
  diagnostics,
}: InputLifecycleDeps) {
  const pipelineMaps = createPipelineMaps();
  const connected = pipelineMaps.map<boolean>();
  const liveStartMs = pipelineMaps.map<number>();
  const publisherCid = pipelineMaps.map<string>();
  const publisherChangedAt = pipelineMaps.map<number>();
  // When a new publisher connected, until its first successful probe, however late that is.
  const unprobedPublisherAt = pipelineMaps.map<number>();
  // Each pipeline's last successful probe, kept across reconnects so a different format on the
  // next publisher is noticed.
  const lastProbes = pipelineMaps.map<ProbeResult>();
  // Pipelines whose switch since the last probe went to or from the video input: those are
  // compared by formatDifferences, which a frame rate or a scan type alone also fails.
  const videoSwitchSinceProbe = pipelineMaps.map<true>();
  const lastFormatRestartAt = pipelineMaps.map<number>();
  // A format change the cooldown held back: why, and the start of the publisher that
  // brought it (outputs started since then already read it). The first poll after the
  // cooldown restarts the outputs. It outlives a disconnect, which a running output can too.
  const heldFormatRestart = pipelineMaps.map<{
    why: string;
    startedBeforeMs: number;
  }>();
  // The input each pipeline was last seen to have on air, of which type, and
  // whether a Switcher carries it.
  const followed = pipelineMaps.map<{
    onAir: OnAirInput;
    // The video file, while the video input is on air.
    video: string | null;
    type: InputProtocol;
    viaSwitcher: boolean;
  }>();
  // Pipelines switched to their other input since the last successful probe.
  const switchedSinceProbe = pipelineMaps.map<true>();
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

  // Restarts what reads the pipeline and started before `sinceMs`; returns how many
  // outputs.
  function restartStarted(id: number, why: string, sinceMs: number): number {
    recordings.restartIfOlder(id, why, sinceMs);
    return outputService.restartRunningOutputs(id, why, sinceMs);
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
    if (!followed.get(id)?.viaSwitcher) return restartStarted(id, why, sinceMs);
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
      carried.input !== followed.get(id)?.onAir
    )
      return null;
    if (carried.startedAtMs < owed.sinceMs) {
      switcher.restart(id, owed.why);
      return null;
    }
    owedRestart.delete(id);
    return restartStarted(id, owed.why, carried.startedAtMs);
  }

  const restartText = (restarted: number | null): string =>
    restarted === null
      ? "the running outputs restart once the Switcher carries it"
      : `restarting ${restarted} running ${restarted === 1 ? "output" : "outputs"}`;

  // A switch put an input of the other type on air. The Switcher restarts by itself for it,
  // so there is no older process of it to replace.
  function noteTypeChange(
    id: number,
    from: InputProtocol,
    to: InputProtocol,
  ): void {
    const why = `input type changed from ${from} to ${to}`;
    const restarted = restartReaders(id, why, 0);
    diagnostics?.event("input-protocol-changed", {
      pipelineId: id,
      from,
      to,
      outputsRestarted: restarted,
    });
    appendPipelineLogSafe(
      db,
      id,
      "format_changed",
      `On-air ${why}; ${restartText(restarted)}`,
    );
  }

  // The steps `observe` and `observeVideo` share, each written once so that a rule about
  // restarts holds for a live input and for the video alike.

  // Another input is on air. A held-back or owed restart stays: the running outputs still
  // carry the header it is for. A live input that left the air keeps its probe result, and is
  // probed once more: a quick switch away from an encoder that lost its source comes before any
  // output reports it stuck, and the input would read as good for as long as it is on standby.
  function noteSwitch(
    pipeline: PipelineStreams,
    from: { onAir: OnAirInput; type: InputProtocol },
    to: InputProtocol,
  ) {
    const id = pipeline.id;
    if (from.onAir !== "video")
      probes.suspect(probeSourceOf(pipeline, from.onAir), "left-air");
    publisherCid.delete(id);
    publisherChangedAt.delete(id);
    unprobedPublisherAt.delete(id);
    switchedSinceProbe.set(id, true);
    // The outputs read the Switcher stream over the old input's protocol, which it no
    // longer has.
    if (from.type !== to) noteTypeChange(id, from.type, to);
  }

  // The restarts that waited for this poll: a format change held back by the cooldown, and
  // one owed until the Switcher carries the changed input.
  function makeDueRestarts(id: number): void {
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
    if (settled === null) return;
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

  // The input went from offline to live: starts the outputs. `video`: the file on air, null
  // for a live input.
  function goLive(
    id: number,
    type: InputProtocol,
    video: string | null,
    staggers: PollStaggers,
  ): void {
    liveStartMs.set(id, Date.now());
    staggers.restart += outputService.restartPipelineOutputs(
      id,
      staggers.restart,
    );
    appendPipelineLogSafe(
      db,
      id,
      "online",
      `Input media detected (${video === null ? type : `video ${video}`})`,
    );
    diagnostics?.event("input-transition", {
      pipelineId: id,
      from: "offline",
      to: "live",
      protocol: type,
      ...(video !== null && { video }),
    });
  }

  // A successful probe of what is on air. A format that differs from the previous
  // publisher's restarts the outputs that were already running (never on a failed
  // probe, which proves nothing about the format).
  function noteOnAirProbe(pipelineId: number, result: ProbeResult): void {
    const format = inputFormatOf(result);
    const switched = switchedSinceProbe.delete(pipelineId);
    const videoSwitch = videoSwitchSinceProbe.delete(pipelineId);
    const previousProbe = lastProbes.get(pipelineId);
    lastProbes.set(pipelineId, result);
    const newPublisherAt = unprobedPublisherAt.get(pipelineId) ?? 0;
    unprobedPublisherAt.delete(pipelineId);
    if (!previousProbe) return;
    const previous = inputFormatOf(previousProbe);
    // A switch to or from the video also counts a frame rate or a scan type that differ
    // (the confirmation of that switch named them).
    const videoDifferences = videoSwitch
      ? formatDifferences(previousProbe, result)
      : [];
    if (previous === format && videoDifferences.length === 0) return;
    const now = Date.now();
    // Outputs that started after the new publisher connected already read the
    // new format.
    const publisherStartedAt = Math.max(
      newPublisherAt,
      liveStartMs.get(pipelineId) ?? 0,
    );
    const sinceLastRestartMs =
      now - (lastFormatRestartAt.get(pipelineId) ?? -Infinity);
    // A switch between inputs that differ was confirmed by an operator: no encoder storm to
    // hold back, and the Switcher has moved to the new input already.
    const suppressed =
      !switched && sinceLastRestartMs < INPUT_FORMAT_RESTART_COOLDOWN_MS;
    const why =
      previous === format
        ? `input format changed in ${videoDifferences.join(", ")}`
        : `input format changed from ${previous} to ${format}`;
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
        ? `${capitalized(why)}; outputs restart when the ${INPUT_FORMAT_RESTART_COOLDOWN_MS / 1000} s since the last format restart are over`
        : `${capitalized(why)}; ${restartText(restarted)}`,
    );
  }

  return {
    // Records this poll's reading of a pipeline's input (LiveStreams.input of its
    // onAirStreamName and onAirInputType). While it is not known the last state stands, so a
    // server's status that cannot be read is not a mass disconnect.
    observe(
      pipeline: PipelineStreams & Pick<Pipeline, "onAir">,
      reading: InputReading,
      staggers: PollStaggers,
    ): InputObservation {
      const id = pipeline.id;
      const input = onAirLiveInput(pipeline) ?? "main";
      const source = probeSourceOf(pipeline, input);
      const type = onAirInputType(pipeline);
      const { stream, known } = reading;
      const before = followed.get(id);
      const prevConnected = connected.get(id) ?? false;
      const prevLive = inputState.isLive(id);
      const nowConnected = known ? stream !== null : prevConnected;
      const isSrt = stream !== null && type === "srt";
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
          video: null,
          type,
          viaSwitcher: pipeline.backup,
        });
        if (switched) {
          noteSwitch(pipeline, before, type);
          // Probed again now that the restart rule goes by it (see noteProbe).
          probes.clear(id, input);
          if (before.onAir === "video") videoSwitchSinceProbe.set(id, true);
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
        probes.clear(id, input);
        publisherChangedAt.set(id, Date.now());
        unprobedPublisherAt.set(id, Date.now());
        recordings.restartIfOlder(id, "the encoder reconnected", Date.now());
        diagnostics?.event("input-publisher-transition", {
          pipelineId: id,
          fromCid: prevPublisherCid,
          toCid: nowPublisherCid,
          protocol: type,
        });
      }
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
        inputState.setPipelineState(id, nowConnected, type);
        if (probes.ensure(source, staggers.ffprobe)) {
          staggers.ffprobe++;
        }
        probes.ensureKeyframes(source);
        // An output found this input stuck: probe its media again if the last
        // probe passed (the scheduler bounds how often).
        if (outputService.takeInputFault(id)) {
          probes.suspect(source, "output-watchdog");
        }
        makeDueRestarts(id);
      } else if (!nowConnected) {
        inputState.clearPipeline(id);
      }

      if (!prevLive && nowConnected) goLive(id, type, null, staggers);

      if (prevConnected && !nowConnected) {
        const startMs = liveStartMs.get(id);
        const uptimeSec =
          startMs != null ? Math.round((Date.now() - startMs) / 1000) : null;
        disconnectsAt.set(id, [...(disconnectsAt.get(id) ?? []), Date.now()]);
        connected.delete(id);
        publisherCid.delete(id);
        inputState.clearPipeline(id);
        liveStartMs.delete(id);
        probes.clear(id, input);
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

    // Records this poll for a pipeline whose video input is on air. The file is the encoder:
    // always there, so the input is live while the video is on air, and what reads it waits for
    // the Switcher's stream (pipelineSource). The video's probe (MediaService) stands in for
    // the on-air probe, so nothing probes the Switcher stream and an output's stuck-input
    // report asks for no probe.
    observeVideo(
      pipeline: PipelineStreams & Pick<Pipeline, "onAir" | "video">,
      type: InputProtocol,
      probe: ProbeResult | null,
      staggers: PollStaggers,
    ): InputObservation {
      const id = pipeline.id;
      const before = followed.get(id);
      const prevLive = inputState.isLive(id);
      const switched =
        before !== undefined &&
        (before.onAir !== "video" || before.video !== pipeline.video);
      followed.set(id, {
        onAir: "video",
        video: pipeline.video,
        type,
        viaSwitcher: true,
      });
      if (switched) {
        noteSwitch(pipeline, before, type);
        videoSwitchSinceProbe.set(id, true);
      }
      outputService.takeInputFault(id);
      connected.set(id, true);
      inputState.setPipelineState(id, true, type);
      if (
        probe &&
        (switched || switchedSinceProbe.has(id) || !lastProbes.has(id))
      )
        noteOnAirProbe(id, probe);
      makeDueRestarts(id);
      if (!prevLive) goLive(id, type, pipeline.video, staggers);
      return { connected: true, isSrt: false };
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
          message: "Publisher reconnected; input timing may be recovering.",
        });
      } else if (changedAt) {
        publisherChangedAt.delete(pipelineId);
      }
      return alerts;
    },

    // Called with every successful probe of either input. A standby input's restarts nothing.
    // On air is what the last poll followed: until the next one a switch has not happened here,
    // and that one probes the new input again.
    noteProbe(
      pipelineId: number,
      input: PipelineInput,
      result: ProbeResult,
    ): void {
      const seen = followed.get(pipelineId);
      const onAir =
        seen && onAirLiveInput({ backup: seen.viaSwitcher, onAir: seen.onAir });
      if (input === onAir) noteOnAirProbe(pipelineId, result);
    },

    // How long the pipeline's input has been live; 0 when it is not known to be.
    uptimeMs(pipelineId: number): number {
      return Date.now() - (liveStartMs.get(pipelineId) ?? Date.now());
    },

    // The pipeline reads another stream from now on, with no output in use: nothing known
    // about the old one holds. The input is live again when the next poll sees it.
    forget(pipelineId: number): void {
      pipelineMaps.forget(pipelineId);
      inputState.clearPipeline(pipelineId);
      // Both: a result left standing would not be reported again when that input is on air.
      for (const input of PIPELINE_INPUTS) probes.clear(pipelineId, input);
    },

    keepOnly: pipelineMaps.keepOnly,
  };
}

const capitalized = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1);

export type InputLifecycle = ReturnType<typeof createInputLifecycle>;
