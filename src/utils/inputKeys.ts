import type { PipelineInput } from "../types.ts";

export const PIPELINE_INPUTS: readonly PipelineInput[] = ["main", "backup"];

// The SRS stream name an encoder publishes a pipeline's main or backup input to. The plain
// `<streamKey>` belongs to the pipeline itself (what its outputs read).
export function inputStreamName(
  streamKey: string,
  input: PipelineInput,
): string {
  return `${streamKey}_${input}`;
}

// Which of a pipeline's three stream names a name is.
export type StreamNameForm = "plain" | PipelineInput;

export interface StreamNameMatch<T> {
  pipeline: T;
  form: StreamNameForm;
}

// The pipeline a stream name belongs to, and which of its names it is; undefined when it is
// none. The whole name must match: a key, or a key with exactly `_main` or `_backup`.
export function matchStreamName<T extends { streamKey: string }>(
  pipelines: readonly T[],
  name: string,
): StreamNameMatch<T> | undefined {
  const plain = pipelines.find((p) => p.streamKey === name);
  if (plain) return { pipeline: plain, form: "plain" };
  for (const input of PIPELINE_INPUTS) {
    const suffix = `_${input}`;
    if (!name.endsWith(suffix)) continue;
    const key = name.slice(0, -suffix.length);
    const pipeline = pipelines.find((p) => p.streamKey === key);
    if (pipeline) return { pipeline, form: input };
  }
  return undefined;
}
