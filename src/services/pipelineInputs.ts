import type { PipelineInput } from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { inputStreamName, PIPELINE_INPUTS } from "../utils/inputKeys.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import { type SrsStream, srtPublishStreamId } from "../utils/srs.ts";
import { inputFormatOf, type PollStaggers } from "./inputLifecycle.ts";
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
  // Why the on-air switch between the inputs would change what the outputs read (the inputs
  // differ in protocol, or in the format the outputs' headers depend on): a sentence, or null
  // when both publish and match, or one is not publishing or not yet probed.
  mismatch(pipeline: { id: number; streamKey: string }): string | null;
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

  const observed = pipelineMaps.map<number>();

  function forget(pipelineId: number, input: PipelineInput): void {
    publishers[input].delete(pipelineId);
    probes[input].clear(pipelineId);
  }

  return {
    observe(pipeline, liveStreams, srsReachable, staggers) {
      const { id } = pipeline;
      if (!pipeline.backup) {
        for (const input of PIPELINE_INPUTS) {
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
      }
    },

    mismatch(pipeline) {
      const main = publishers.main.get(pipeline.id);
      const backup = publishers.backup.get(pipeline.id);
      if (!main || !backup) return null;
      const differences: string[] = [];
      if (main.protocol !== backup.protocol) {
        differences.push(`protocol (${main.protocol} vs ${backup.protocol})`);
      }
      // The same comparison the format-change rule makes (inputLifecycle.ts), on probes that
      // succeeded: an input that is not probed yet is not known to differ.
      const mainProbe = probes.main.status(pipeline.id);
      const backupProbe = probes.backup.status(pipeline.id);
      if (
        mainProbe?.result &&
        backupProbe?.result &&
        mainProbe.ok &&
        backupProbe.ok
      ) {
        const mainFormat = inputFormatOf(mainProbe.result);
        const backupFormat = inputFormatOf(backupProbe.result);
        if (mainFormat !== backupFormat) {
          differences.push(`format (${mainFormat} vs ${backupFormat})`);
        }
      }
      return differences.length === 0
        ? null
        : `Main and Backup differ in ${differences.join(" and ")}: switching between them restarts the outputs`;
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
