import type { PipelineView } from "../types.ts";
import { inputTypeOf, onAirBadge } from "./backup-input.ts";
import { formatUptime } from "./utils.ts";

// The line under a pipeline's name: whether its on-air input is live and for how long, its type and
// its readers. The format and the bitrate are in the input's card below. Plain text, for the caller to escape. The severity is not in it: it is the server's
// verdict, drawn as the mark in front.
export function pipelineSummary(pipeline: PipelineView): string[] {
  const { input } = pipeline;
  const onAir = onAirBadge(pipeline)?.text;
  const type =
    pipeline.onAir === "video"
      ? null
      : inputTypeOf(pipeline, pipeline.onAir).toUpperCase();
  const parts: (string | null | undefined)[] = input.connected
    ? [
        input.uptimeMs === null
          ? "Live"
          : `Live · ${formatUptime(input.uptimeMs)}`,
        onAir,
        type,
        `${input.readers} ${input.readers === 1 ? "reader" : "readers"}`,
      ]
    : ["Offline", onAir, type];
  return parts.filter((part): part is string => !!part);
}
