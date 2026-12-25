import type {
  Db,
  InputProtocol,
  PipelineInput,
  PipelineStreams,
} from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import {
  INPUT_LABELS,
  inputStreamName,
  inputTypeOf,
  otherProtocol,
  PIPELINE_INPUTS,
} from "../utils/inputKeys.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import type { LiveStreams } from "./liveStreams.ts";

// The encoders connected to an input over the protocol that is not its type (ADR 0015). They
// are only shown and recorded: nothing reads their streams, and nothing here restarts an
// output or changes what an input is.
export interface IgnoredPublisher {
  protocol: InputProtocol;
  // Null when it is not known, as for a bonded SRT group.
  ip: string | null;
}

// The ignored publisher as an input shows it: a warning beside the input's own encoder, an
// error without one.
export interface ShownIgnoredPublisher extends IgnoredPublisher {
  // The input has an encoder on its own type.
  inputLive: boolean;
}

// While the input's own server cannot be read (`known` false) its last known state stands. That
// it has no encoder can then be out of date, so nothing is said without one.
export function shownIgnoredPublisher(
  found: IgnoredPublisher | null,
  own: { known: boolean; live: boolean },
): ShownIgnoredPublisher | null {
  if (!found || (!own.known && !own.live)) return null;
  return { ...found, inputLive: own.live };
}

export interface IgnoredPublishers {
  // One call per pipeline per health poll: the ignored publisher of each input now. Null also
  // while the server of the other protocol cannot be read; an ignored publisher seen before
  // that is recorded as gone only once the server answers without it.
  observe(
    pipeline: PipelineStreams,
    streams: Pick<LiveStreams, "input">,
  ): Record<PipelineInput, IgnoredPublisher | null>;
  // Forgets every pipeline that is not in the set (the ones that were deleted).
  keepOnly(activePipelineIds: Set<number>): void;
}

export function createIgnoredPublishers({
  db,
  diagnostics,
}: {
  db: Pick<Db, "appendPipelineLog">;
  diagnostics?: DiagnosticsLogger;
}): IgnoredPublishers {
  const maps = createPipelineMaps();
  // The protocol of each input's ignored publisher whose start was recorded.
  const recorded: Record<PipelineInput, Map<number, InputProtocol>> = {
    main: maps.map<InputProtocol>(),
    backup: maps.map<InputProtocol>(),
  };

  return {
    observe(pipeline, streams) {
      const { id } = pipeline;
      const label = (input: PipelineInput) =>
        // Backup may just have been turned off: its publisher was the backup input's.
        pipeline.backup || input === "backup"
          ? `${INPUT_LABELS[input]} input`
          : "input";
      const ended = (input: PipelineInput, protocol: InputProtocol): void => {
        recorded[input].delete(id);
        diagnostics?.event("ignored-publisher-ended", {
          pipelineId: id,
          input,
          protocol,
        });
        appendPipelineLogSafe(
          db,
          id,
          "ignored_publisher_gone",
          `No ignored ${protocol.toUpperCase()} encoder on the ${label(input)} any more`,
        );
      };

      const now: Record<PipelineInput, IgnoredPublisher | null> = {
        main: null,
        backup: null,
      };
      for (const input of PIPELINE_INPUTS) {
        const type = inputTypeOf(pipeline, input);
        const protocol = otherProtocol(type);
        const before = recorded[input].get(id);
        if (input === "backup" && !pipeline.backup) {
          if (before) ended(input, before);
          continue;
        }
        // The type was changed: what was ignored is read now.
        if (before && before !== protocol) ended(input, before);
        const { known, stream } = streams.input(
          inputStreamName(pipeline.streamKey, input),
          protocol,
        );
        if (!known) continue;
        if (!stream) {
          if (before === protocol) ended(input, protocol);
          continue;
        }
        const ip = stream.publisherIp;
        now[input] = { protocol, ip };
        if (before === protocol) continue;
        recorded[input].set(id, protocol);
        diagnostics?.event("ignored-publisher-started", {
          pipelineId: id,
          input,
          protocol,
          ip,
        });
        appendPipelineLogSafe(
          db,
          id,
          "ignored_publisher",
          `An encoder is connected over ${protocol.toUpperCase()}${ip ? ` from ${ip}` : ""} and is ignored: the ${label(input)} is set to ${type.toUpperCase()}`,
        );
      }
      return now;
    },

    keepOnly: maps.keepOnly,
  };
}
