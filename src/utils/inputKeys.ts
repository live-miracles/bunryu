import type { InputProtocol } from "../services/inputState.ts";
import type { Pipeline, PipelineInput } from "../types.ts";

// The SRS app inputs are published, read and probed under.
export const INPUT_APP = "live";

export const PIPELINE_INPUTS: readonly PipelineInput[] = ["main", "backup"];

// The input's name in the dashboard and in the sentences the server writes.
export const INPUT_LABELS: Record<PipelineInput, string> = {
  main: "Main",
  backup: "Backup",
};

export function otherInput(input: PipelineInput): PipelineInput {
  return input === "main" ? "backup" : "main";
}

export const otherProtocol = (protocol: InputProtocol): InputProtocol =>
  protocol === "srt" ? "rtmp" : "srt";

// The SRS stream names of a pipeline, all in the `live` app. The main input is published to
// the pipeline's plain `<streamKey>`, backup on or off. With backup on the backup input is
// published to `back_<streamKey>`, and the Switcher publishes the on-air one of the two to
// `swch_<streamKey>` (ADR 0012). A key is hex, so it never contains `_` and the names cannot
// be confused.
const NAME_PREFIXES: Record<StreamNameForm, string> = {
  main: "",
  backup: "back_",
  switcher: "swch_",
};

// Which of a pipeline's stream names a name is.
export type StreamNameForm = PipelineInput | "switcher";

// The SRS stream name an encoder publishes a pipeline's main or backup input to.
export function inputStreamName(
  streamKey: string,
  input: PipelineInput,
): string {
  return `${NAME_PREFIXES[input]}${streamKey}`;
}

// The Switcher stream: what the outputs of a pipeline with backup on read.
export function switcherStreamName(streamKey: string): string {
  return `${NAME_PREFIXES.switcher}${streamKey}`;
}

// Every name a publisher may hold for a pipeline's key.
export function allStreamNames(streamKey: string): string[] {
  return Object.values(NAME_PREFIXES).map((prefix) => `${prefix}${streamKey}`);
}

// The stream of the encoder that is on air: the main input's, or with backup on the on-air
// input's. The pipeline's input figures, probes and recovery follow it.
export function onAirStreamName(pipeline: {
  streamKey: string;
  backup: boolean;
  onAir: PipelineInput;
}): string {
  return inputStreamName(
    pipeline.streamKey,
    pipeline.backup ? pipeline.onAir : "main",
  );
}

// The type of one input: the protocol it is read over (ADR 0015).
export function inputTypeOf(
  pipeline: Pick<Pipeline, "mainType" | "backupType">,
  input: PipelineInput,
): InputProtocol {
  return input === "main" ? pipeline.mainType : pipeline.backupType;
}

// The type of the input `onAirStreamName` names.
export function onAirInputType(
  pipeline: Pick<Pipeline, "mainType" | "backupType" | "backup" | "onAir">,
): InputProtocol {
  return inputTypeOf(pipeline, pipeline.backup ? pipeline.onAir : "main");
}

export interface StreamNameMatch<T> {
  pipeline: T;
  form: StreamNameForm;
}

// The pipeline a stream name belongs to, and which of its names it is; undefined when it is
// none. The whole name must match: a key, or a key with exactly `back_` or `swch_` in front.
export function matchStreamName<T extends { streamKey: string }>(
  pipelines: readonly T[],
  name: string,
): StreamNameMatch<T> | undefined {
  for (const form of ["main", "backup", "switcher"] as const) {
    const prefix = NAME_PREFIXES[form];
    if (!name.startsWith(prefix)) continue;
    const key = name.slice(prefix.length);
    const pipeline = pipelines.find((p) => p.streamKey === key);
    if (pipeline) return { pipeline, form };
  }
  return undefined;
}
