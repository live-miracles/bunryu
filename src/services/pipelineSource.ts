import type { Pipeline } from "../types.ts";
import {
  inputStreamName,
  onAirInputType,
  switcherStreamName,
} from "../utils/inputKeys.ts";
import {
  type InputProtocol,
  type InputState,
  inputPullUrl,
} from "./inputState.ts";
import type { Switcher } from "./switcher.ts";

// What a pipeline's outputs, shared encodes and default preview read, and whether it can be
// read now: the one place that knows (ADR 0012). With backup off it is the main input's own
// stream; with backup on it is the Switcher stream, which is ready once the on-air input is
// live and the Switcher's process has published data. Nothing that reads a pipeline looks at
// its backup setting.
export interface PipelineSource {
  // The stream (in the `live` app) and how to pull it: by the on-air input's type, whether
  // or not it is live. The Switcher stream goes by what its process publishes now.
  stream(
    pipeline: Pick<
      Pipeline,
      "id" | "streamKey" | "backup" | "onAir" | "mainType" | "backupType"
    >,
  ): SourceStream;
  isReady(pipelineId: number): boolean;
  // The same for a shared encode and the outputs that copy it: whatever the input's protocol,
  // the encode publishes to SRS and they read it there.
  isReadyForSharedEncode(pipelineId: number): boolean;
  // Not ready, and only because the Switcher is not carrying the live on-air input yet: it is
  // starting, switching or failing, a local matter of a second or two.
  waitsForSwitcher(pipelineId: number): boolean;
  isHighRes(pipelineId: number): boolean;
}

export interface SourceStream {
  name: string;
  protocol: InputProtocol;
  url: string;
}

export function createPipelineSource(
  inputState: Pick<InputState, "isReady" | "isReadable" | "isHighRes">,
  // Null for a pipeline with backup off.
  switcherStream: Switcher["stream"],
): PipelineSource {
  const isReady = (pipelineId: number): boolean =>
    inputState.isReady(pipelineId) &&
    (switcherStream(pipelineId)?.ready ?? true);

  return {
    stream(pipeline) {
      const name = pipeline.backup
        ? switcherStreamName(pipeline.streamKey)
        : inputStreamName(pipeline.streamKey, "main");
      const protocol =
        (pipeline.backup ? switcherStream(pipeline.id)?.protocol : null) ??
        onAirInputType(pipeline);
      return { name, protocol, url: inputPullUrl(name, protocol) };
    },

    isReady,

    isReadyForSharedEncode: (pipelineId) =>
      isReady(pipelineId) && inputState.isReadable("rtmp"),

    waitsForSwitcher: (pipelineId) =>
      inputState.isReady(pipelineId) &&
      switcherStream(pipelineId)?.ready === false,

    isHighRes: (pipelineId) => inputState.isHighRes(pipelineId),
  };
}
