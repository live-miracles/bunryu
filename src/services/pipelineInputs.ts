import type { PipelineInput } from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import {
  INPUT_LABELS,
  inputStreamName,
  otherInput,
  PIPELINE_INPUTS,
} from "../utils/inputKeys.ts";
import {
  type InputShape,
  inputDifferences,
  inputFormatOf,
} from "../utils/inputShape.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import { type SrsStream, srtPublishStreamId } from "../utils/srs.ts";
import type { PollStaggers } from "./inputLifecycle.ts";
import type { InputProtocol } from "./inputState.ts";
import type { ProbeScheduler, ProbeStatus } from "./probeScheduler.ts";
import type { SrtRelayService, SrtRelayStreamStatus } from "./srtRelay.ts";

// What is known about one input of a pipeline that has backup on: whether SRS has a
// publisher on its stream name, how it publishes, what ffprobe says about it and what the
// SRT relay sees of its stream id. Kept per (pipeline, input).
//
// This is separate from InputState and the input lifecycle, which describe the pipeline's
// plain stream key: the on-air input as the Switcher republishes it, which is what outputs,
// previews, verdicts and alerts follow. Nothing here restarts an output or sets a verdict.
export interface PipelineInputStatus {
  live: boolean;
  protocol: InputProtocol | null;
  // When this input's current publisher was first seen (ms since epoch); null while not live.
  liveSinceMs: number | null;
  probe: ProbeStatus | null;
  relay: SrtRelayStreamStatus;
}

export interface PipelineInputs {
  // One call per pipeline per health poll. `liveStreams` holds the SRS streams with an
  // active publisher, by `app/name`. A pipeline with backup off holds nothing and probes
  // nothing. While SRS is unreachable the last known state stands. A probe launch moves
  // `staggers.ffprobe` on, like the plain key's.
  observe(
    pipeline: { id: number; streamKey: string; backup: boolean },
    liveStreams: ReadonlyMap<string, SrsStream>,
    srsReachable: boolean,
    staggers: Pick<PollStaggers, "ffprobe">,
  ): void;
  // Why switching to the pipeline's other input would change what the outputs read (the inputs
  // differ in protocol, or in the format the outputs' headers depend on): a sentence, or null
  // when they match, or the other one is not publishing or not yet probed. The on-air input
  // counts as it was when it last published, so the answer holds while it is down.
  mismatch(pipeline: { id: number; onAir: PipelineInput }): string | null;
  isLive(pipelineId: number, input: PipelineInput): boolean;
  // How many times the health poll has looked at SRS for this pipeline (not while SRS was
  // unreachable): a reading made before an event is older than the event while this is the
  // same number as at the event.
  observations(pipelineId: number): number;
  getProtocol(pipelineId: number, input: PipelineInput): InputProtocol | null;
  status(
    pipeline: { id: number; streamKey: string },
    input: PipelineInput,
  ): PipelineInputStatus;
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
  relay: Pick<SrtRelayService, "getStreamStatus">;
  diagnostics?: DiagnosticsLogger;
}

interface Publisher {
  cid: string | null;
  protocol: InputProtocol;
  sinceMs: number;
}

export function createPipelineInputs({
  probes,
  relay,
  diagnostics,
}: PipelineInputsDeps): PipelineInputs {
  const pipelineMaps = createPipelineMaps();
  const publishers: Record<PipelineInput, Map<number, Publisher>> = {
    main: pipelineMaps.map<Publisher>(),
    backup: pipelineMaps.map<Publisher>(),
  };
  // How each input last looked while it published, kept after it goes away: what a switch
  // away from a dead on-air input is compared with.
  const lastShapes: Record<PipelineInput, Map<number, InputShape>> = {
    main: pipelineMaps.map<InputShape>(),
    backup: pipelineMaps.map<InputShape>(),
  };

  const observed = pipelineMaps.map<number>();

  function forget(pipelineId: number, input: PipelineInput): void {
    publishers[input].delete(pipelineId);
    probes[input].clear(pipelineId);
  }

  // What the input is now, for the parts that are known now; null while it is not publishing.
  function currentShape(id: number, input: PipelineInput): InputShape | null {
    const publisher = publishers[input].get(id);
    if (!publisher) return null;
    const probe = probes[input].status(id);
    return {
      protocol: publisher.protocol,
      format: probe?.ok && probe.result ? inputFormatOf(probe.result) : null,
    };
  }

  return {
    observe(pipeline, liveStreams, srsReachable, staggers) {
      const { id } = pipeline;
      if (!pipeline.backup) {
        for (const input of PIPELINE_INPUTS) {
          lastShapes[input].delete(id);
          if (publishers[input].has(id) || probes[input].status(id)) {
            forget(id, input);
          }
        }
        return;
      }
      if (!srsReachable) return;
      observed.set(id, (observed.get(id) ?? 0) + 1);
      for (const input of PIPELINE_INPUTS) {
        const name = inputStreamName(pipeline.streamKey, input);
        const stream = liveStreams.get(`live/${name}`);
        const previous = publishers[input].get(id);
        if (!stream) {
          if (previous) {
            forget(id, input);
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
        const protocol: InputProtocol = stream.tcUrl?.startsWith("srt://")
          ? "srt"
          : "rtmp";
        const cid = stream.publish.cid ?? null;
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
            protocol,
          });
        }
        publishers[input].set(id, {
          cid: cid ?? previous?.cid ?? null,
          protocol,
          sinceMs: previous?.sinceMs ?? Date.now(),
        });
        if (probes[input].ensure(id, name, protocol, staggers.ffprobe)) {
          staggers.ffprobe++;
        }
        const shape = currentShape(id, input);
        if (shape) {
          lastShapes[input].set(id, {
            protocol: shape.protocol,
            format: shape.format ?? lastShapes[input].get(id)?.format ?? null,
          });
        }
      }
    },

    mismatch(pipeline) {
      const onAir = pipeline.onAir;
      const other = currentShape(pipeline.id, otherInput(onAir));
      if (!other) return null;
      const last = lastShapes[onAir].get(pipeline.id);
      const now = currentShape(pipeline.id, onAir);
      const reference: InputShape = {
        protocol: now?.protocol ?? last?.protocol ?? null,
        format: now?.format ?? last?.format ?? null,
      };
      const differences = inputDifferences(reference, other);
      return differences.length === 0
        ? null
        : `${INPUT_LABELS.main} and ${INPUT_LABELS.backup} differ in ${differences.join(" and ")}: switching between them restarts the outputs`;
    },

    isLive: (pipelineId, input) => publishers[input].has(pipelineId),

    observations: (pipelineId) => observed.get(pipelineId) ?? 0,

    getProtocol: (pipelineId, input) =>
      publishers[input].get(pipelineId)?.protocol ?? null,

    status(pipeline, input) {
      const publisher = publishers[input].get(pipeline.id);
      return {
        live: publisher !== undefined,
        protocol: publisher?.protocol ?? null,
        liveSinceMs: publisher?.sinceMs ?? null,
        probe: probes[input].status(pipeline.id),
        relay: relay.getStreamStatus(
          srtPublishStreamId(inputStreamName(pipeline.streamKey, input)),
        ),
      };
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
