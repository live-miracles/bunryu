import type { Pipeline } from "../types.ts";
import { inputStreamName, switcherStreamName } from "../utils/inputKeys.ts";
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
  // The stream (in the `live` app) and how to pull it. RTMP until the protocol is known.
  stream(pipeline: Pick<Pipeline, "id" | "streamKey" | "backup">): SourceStream;
  isReady(pipelineId: number): boolean;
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
  inputState: Pick<InputState, "isReady" | "getProtocol" | "isHighRes">,
  // Null for a pipeline with backup off.
  switcherStream: Switcher["stream"],
): PipelineSource {
  return {
    stream(pipeline) {
      const name = pipeline.backup
        ? switcherStreamName(pipeline.streamKey)
        : inputStreamName(pipeline.streamKey, "main");
      const protocol =
        (pipeline.backup
          ? switcherStream(pipeline.id)?.protocol
          : inputState.getProtocol(pipeline.id)) ?? "rtmp";
      return { name, protocol, url: inputPullUrl(name, protocol) };
    },

    isReady: (pipelineId) =>
      inputState.isReady(pipelineId) &&
      (switcherStream(pipelineId)?.ready ?? true),

    waitsForSwitcher: (pipelineId) =>
      inputState.isReady(pipelineId) &&
      switcherStream(pipelineId)?.ready === false,

    isHighRes: (pipelineId) => inputState.isHighRes(pipelineId),
  };
}
