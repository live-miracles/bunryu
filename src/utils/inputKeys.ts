import type { PipelineInput } from "../types.ts";

export const PIPELINE_INPUTS: readonly PipelineInput[] = ["main", "backup"];

// The input's name in the dashboard and in the sentences the server writes.
export const INPUT_LABELS: Record<PipelineInput, string> = {
  main: "Main",
  backup: "Backup",
};

export function otherInput(input: PipelineInput): PipelineInput {
  return input === "main" ? "backup" : "main";
}

// The prefix of the SRS stream name an encoder publishes a pipeline's main or backup input
// to: `main_<streamKey>` or `back_<streamKey>`. A key is hex, so it never contains `_` and
// the names cannot be confused.
export const INPUT_PREFIXES: Record<PipelineInput, string> = {
  main: "main_",
  backup: "back_",
};

// The SRS stream name an encoder publishes a pipeline's main or backup input to. The plain
// `<streamKey>` belongs to the pipeline itself (what its outputs read).
export function inputStreamName(
  streamKey: string,
  input: PipelineInput,
): string {
  return `${INPUT_PREFIXES[input]}${streamKey}`;
}

// The stream name the SRT relay and SRS know the pipeline's own input by: its plain key, or
// with backup on the on-air input's name. An encoder publishes (and the relay forwards) the
// `main_` or `back_` name; the plain key then carries what the Switcher copied from it.
export function onAirStreamName(pipeline: {
  streamKey: string;
  backup: boolean;
  onAir: PipelineInput;
}): string {
  return pipeline.backup
    ? inputStreamName(pipeline.streamKey, pipeline.onAir)
    : pipeline.streamKey;
}

// Which of a pipeline's three stream names a name is.
export type StreamNameForm = "plain" | PipelineInput;

export interface StreamNameMatch<T> {
  pipeline: T;
  form: StreamNameForm;
}

// The pipeline a stream name belongs to, and which of its names it is; undefined when it is
// none. The whole name must match: a key, or a key with exactly `main_` or `back_` in front.
export function matchStreamName<T extends { streamKey: string }>(
  pipelines: readonly T[],
  name: string,
): StreamNameMatch<T> | undefined {
  const plain = pipelines.find((p) => p.streamKey === name);
  if (plain) return { pipeline: plain, form: "plain" };
  for (const input of PIPELINE_INPUTS) {
    const prefix = INPUT_PREFIXES[input];
    if (!name.startsWith(prefix)) continue;
    const key = name.slice(prefix.length);
    const pipeline = pipelines.find((p) => p.streamKey === key);
    if (pipeline) return { pipeline, form: input };
  }
  return undefined;
}
