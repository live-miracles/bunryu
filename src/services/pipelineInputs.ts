import type {
  InputProtocol,
  Pipeline,
  PipelineInput,
  PipelineStreams,
} from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import {
  INPUT_LABELS,
  inputStreamName,
  inputTypeOf,
  otherInput,
  PIPELINE_INPUTS,
} from "../utils/inputKeys.ts";
import { inputDifferences, inputFormatOf } from "../utils/inputShape.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import type { PollStaggers } from "./inputLifecycle.ts";
import type { LiveStreams } from "./liveStreams.ts";
import type { ProbeResult } from "./mediaProbe.ts";
import {
  createProbeScheduler,
  type ProbeScheduler,
  type ProbeStatus,
} from "./probeScheduler.ts";

const formatOf = (probe: ProbeResult | null): string | null =>
  probe ? inputFormatOf(probe) : null;

// What is known about one input of a pipeline that has backup on: whether it has a
// publisher on its stream name, how it publishes and what ffprobe says about it (its SRT link
// is in srtLinks.ts). Kept per (pipeline, input).
//
// This is separate from InputState and the input lifecycle, which follow only the input that
// is on air and are what restarts, verdicts and alerts go by. Nothing here restarts an output or sets a verdict.
export interface PipelineInputStatus {
  live: boolean;
  // False while the server that carries it cannot be read: `live` is the last known state.
  known: boolean;
  protocol: InputProtocol | null;
  // When this input's current publisher was first seen (ms since epoch); null while not live.
  liveSinceMs: number | null;
  // When it stopped publishing; null while it is live, and for one that never was.
  droppedAtMs: number | null;
  probe: ProbeStatus | null;
}

export interface PipelineInputs {
  // One call per pipeline per health poll. A pipeline with backup off holds
  // nothing and probes nothing. While the server that carries an input cannot be read, that
  // input's last known state stands. A probe launch moves
  // `staggers.ffprobe` on, like the lifecycle's.
  observe(
    pipeline: PipelineStreams,
    streams: Pick<LiveStreams, "input">,
    staggers: Pick<PollStaggers, "ffprobe">,
  ): void;
  // Why switching to the pipeline's other input would change what the outputs read (the inputs
  // differ in type, or in the format the outputs' headers depend on): a sentence, or null
  // when they match, or the other one is not publishing or not yet probed. The on-air input
  // counts as it was when it last published, so the answer holds while it is down.
  mismatch(
    pipeline: Pick<Pipeline, "id" | "onAir" | "mainType" | "backupType">,
  ): string | null;
  // What the input was last probed as while it published: its probe now, or the last one when
  // it went away; null when it was never probed. What a switch to or from the video input is
  // compared with.
  probeOf(pipelineId: number, input: PipelineInput): ProbeResult | null;
  // Whether the format of what the input publishes now is known: probeOf may be an earlier
  // publisher's until then.
  isProbed(pipelineId: number, input: PipelineInput): boolean;
  isLive(pipelineId: number, input: PipelineInput): boolean;
  // Live, and the server that carries it can be read: it can be pulled now.
  isReady(pipelineId: number, input: PipelineInput): boolean;
  status(
    pipeline: Pick<Pipeline, "id" | "streamKey" | "mainType" | "backupType">,
    input: PipelineInput,
  ): PipelineInputStatus;
  // The input's type was changed: it is not live until a poll sees it on the new one.
  forgetInput(pipelineId: number, input: PipelineInput): void;
  // Forgets every pipeline that is not in the set (the ones that were deleted).
  keepOnly(activePipelineIds: Set<number>): void;
  // Stops the probes; results stay readable.
  shutdown(): void;
}

export type InputProbes = Pick<
  ProbeScheduler,
  "ensure" | "clear" | "keepOnly" | "status" | "shutdown"
>;

export interface PipelineInputsDeps {
  // One scheduler per input: each keys its results by pipeline id.
  probes: Record<PipelineInput, InputProbes>;
  diagnostics?: DiagnosticsLogger;
}

// The probes of the main and backup inputs. They only say whether an input is usable: they write
// no pipeline log line, run no keyframe check and feed no restart rule, which stay with the
// health poll's probes of the on-air input.
export function createStandbyProbes(
  diagnostics?: DiagnosticsLogger,
): PipelineInputsDeps["probes"] {
  const probesOf = (input: PipelineInput) =>
    createProbeScheduler({
      db: { appendPipelineLog: () => 0 },
      diagnostics: diagnostics && {
        event: (event, fields = {}) =>
          diagnostics.event(event, { ...fields, input }),
        close: () => diagnostics.close(),
      },
      onUsableProbe: () => {},
      keyframeChecks: false,
    });
  return { main: probesOf("main"), backup: probesOf("backup") };
}

interface Publisher {
  cid: string | null;
  protocol: InputProtocol;
  sinceMs: number;
}

export function createPipelineInputs({
  probes,
  diagnostics,
}: PipelineInputsDeps): PipelineInputs {
  const pipelineMaps = createPipelineMaps();
  const publishers: Record<PipelineInput, Map<number, Publisher>> = {
    main: pipelineMaps.map<Publisher>(),
    backup: pipelineMaps.map<Publisher>(),
  };
  // Whether each input's state was known at the last poll (InputReading.known).
  const known: Record<PipelineInput, Map<number, boolean>> = {
    main: pipelineMaps.map<boolean>(),
    backup: pipelineMaps.map<boolean>(),
  };
  // What each input was last probed as while it published, kept after it goes away: what a
  // switch away from a dead on-air input is compared with.
  const lastProbes: Record<PipelineInput, Map<number, ProbeResult>> = {
    main: pipelineMaps.map<ProbeResult>(),
    backup: pipelineMaps.map<ProbeResult>(),
  };

  // When each input stopped publishing; absent while it publishes, for one that never did, and
  // for one that went away because its settings were changed here.
  const droppedAt: Record<PipelineInput, Map<number, number>> = {
    main: pipelineMaps.map<number>(),
    backup: pipelineMaps.map<number>(),
  };

  function forget(pipelineId: number, input: PipelineInput): void {
    publishers[input].delete(pipelineId);
    probes[input].clear(pipelineId);
  }

  // The input's probe now; null while it is not publishing or not probed.
  function currentProbe(id: number, input: PipelineInput): ProbeResult | null {
    const probe = publishers[input].has(id) ? probes[input].status(id) : null;
    return probe?.ok && probe.result ? probe.result : null;
  }

  function currentFormat(id: number, input: PipelineInput): string | null {
    const probe = currentProbe(id, input);
    return probe ? inputFormatOf(probe) : null;
  }

  return {
    observe(pipeline, streams, staggers) {
      const { id } = pipeline;
      if (!pipeline.backup) {
        for (const input of PIPELINE_INPUTS) {
          lastProbes[input].delete(id);
          known[input].delete(id);
          droppedAt[input].delete(id);
          if (publishers[input].has(id) || probes[input].status(id)) {
            forget(id, input);
          }
        }
        return;
      }
      for (const input of PIPELINE_INPUTS) {
        const name = inputStreamName(pipeline.streamKey, input);
        const type = inputTypeOf(pipeline, input);
        const reading = streams.input(name, type);
        known[input].set(id, reading.known);
        const previous = publishers[input].get(id);
        // The last known state stands.
        if (!reading.known) continue;
        const { stream } = reading;
        if (!stream) {
          if (previous) {
            forget(id, input);
            droppedAt[input].set(id, Date.now());
            diagnostics?.event("pipeline-input-transition", {
              pipelineId: id,
              input,
              from: "live",
              to: "offline",
              protocol: previous.protocol,
            });
          }
          continue;
        }
        const { publisherId: cid } = stream;
        // A different publisher on the stream name: what was probed belongs to the old one.
        const publisherChanged =
          previous !== undefined &&
          cid !== null &&
          previous.cid !== null &&
          cid !== previous.cid;
        if (publisherChanged) probes[input].clear(id);
        if (!previous) {
          diagnostics?.event("pipeline-input-transition", {
            pipelineId: id,
            input,
            from: "offline",
            to: "live",
            protocol: type,
          });
        }
        droppedAt[input].delete(id);
        publishers[input].set(id, {
          cid: cid ?? previous?.cid ?? null,
          protocol: type,
          sinceMs: previous?.sinceMs ?? Date.now(),
        });
        if (probes[input].ensure(id, name, type, staggers.ffprobe)) {
          staggers.ffprobe++;
        }
        const probe = currentProbe(id, input);
        if (probe) lastProbes[input].set(id, probe);
      }
    },

    mismatch(pipeline) {
      // A switch from the video is compared with the video's probe by the Switcher.
      if (pipeline.onAir === "video") return null;
      const onAir = pipeline.onAir;
      const other = otherInput(onAir);
      if (!publishers[other].has(pipeline.id)) return null;
      const differences = inputDifferences(
        {
          protocol: inputTypeOf(pipeline, onAir),
          format: formatOf(
            currentProbe(pipeline.id, onAir) ??
              lastProbes[onAir].get(pipeline.id) ??
              null,
          ),
        },
        {
          protocol: inputTypeOf(pipeline, other),
          format: currentFormat(pipeline.id, other),
        },
      );
      return differences.length === 0
        ? null
        : `${INPUT_LABELS.main} and ${INPUT_LABELS.backup} differ in ${differences.join(" and ")}: switching between them restarts the outputs`;
    },

    probeOf: (pipelineId, input) =>
      currentProbe(pipelineId, input) ??
      lastProbes[input].get(pipelineId) ??
      null,

    isProbed: (pipelineId, input) => currentProbe(pipelineId, input) !== null,

    isLive: (pipelineId, input) => publishers[input].has(pipelineId),

    isReady: (pipelineId, input) =>
      publishers[input].has(pipelineId) &&
      known[input].get(pipelineId) === true,

    status(pipeline, input) {
      const publisher = publishers[input].get(pipeline.id);
      return {
        live: publisher !== undefined,
        known: known[input].get(pipeline.id) ?? false,
        protocol: publisher?.protocol ?? null,
        liveSinceMs: publisher?.sinceMs ?? null,
        droppedAtMs: droppedAt[input].get(pipeline.id) ?? null,
        probe: probes[input].status(pipeline.id),
      };
    },

    forgetInput(pipelineId, input) {
      forget(pipelineId, input);
      lastProbes[input].delete(pipelineId);
      droppedAt[input].delete(pipelineId);
    },

    keepOnly(activePipelineIds) {
      pipelineMaps.keepOnly(activePipelineIds);
      for (const input of PIPELINE_INPUTS) {
        probes[input].keepOnly(activePipelineIds);
      }
    },

    shutdown() {
      for (const input of PIPELINE_INPUTS) probes[input].shutdown();
    },
  };
}
