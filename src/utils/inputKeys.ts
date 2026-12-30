import type {
  InputProtocol,
  OnAirInput,
  Pipeline,
  PipelineInput,
  VideoMode,
} from "../types.ts";

// The SRS app inputs are published, read and probed under.
export const INPUT_APP = "live";

export const PIPELINE_INPUTS: readonly PipelineInput[] = ["main", "backup"];

// What the Switcher can put on air: one of the two live inputs, or a video from the media
// folder (ADR 0012).
export const ON_AIR_INPUTS: readonly OnAirInput[] = ["main", "backup", "video"];

export const isOnAirInput = (value: unknown): value is OnAirInput =>
  value === "main" || value === "backup" || value === "video";

// How the video input plays: over and over, or once and then back to a live input. Either
// starts at its start time; a loop goes on from the beginning after its first pass.
export const isVideoMode = (value: unknown): value is VideoMode =>
  value === "loop" || value === "once";

// The longest start time of a video: 99:59:59, what the dashboard's hh:mm:ss shows.
export const MAX_VIDEO_START_SEC = 359_999;

// A place in a video as the dashboard writes a start time: 3725 as "01:02:05".
export const clockOf = (sec: number): string =>
  [Math.floor(sec / 3600), Math.floor(sec / 60) % 60, Math.floor(sec) % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");

// The input's name in the dashboard and in the sentences the server writes.
export const INPUT_LABELS: Record<OnAirInput, string> = {
  main: "Main",
  backup: "Backup",
  video: "Video",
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

// The live input on air: main without backup, and none while the Switcher plays a video.
export function onAirLiveInput(
  pipeline: Pick<Pipeline, "backup" | "onAir">,
): PipelineInput | null {
  if (!pipeline.backup) return "main";
  return pipeline.onAir === "video" ? null : pipeline.onAir;
}

// The live input that goes back on air in place of the video, and that the video is compared
// with while on air: main, or backup when only it publishes.
export function videoFallbackInput(
  isLive: (input: PipelineInput) => boolean,
): PipelineInput {
  return !isLive("main") && isLive("backup") ? "backup" : "main";
}

// The stream of what is on air: the main input's, with backup on the on-air input's, and the
// Switcher's own stream while it plays a video. The pipeline's input figures, probes and
// recovery follow it.
export function onAirStreamName(
  pipeline: Pick<Pipeline, "streamKey" | "backup" | "onAir">,
): string {
  const live = onAirLiveInput(pipeline);
  return live === null
    ? switcherStreamName(pipeline.streamKey)
    : inputStreamName(pipeline.streamKey, live);
}

// The type of one input: the protocol it is read over (ADR 0015).
export function inputTypeOf(
  pipeline: Pick<Pipeline, "mainType" | "backupType">,
  input: PipelineInput,
): InputProtocol {
  return input === "main" ? pipeline.mainType : pipeline.backupType;
}

// The type of the input `onAirStreamName` names; for a video, the main input's, the protocol
// the Switcher falls back to when nothing tells it which one its stream carries.
export function onAirInputType(
  pipeline: Pick<Pipeline, "mainType" | "backupType" | "backup" | "onAir">,
): InputProtocol {
  return inputTypeOf(pipeline, onAirLiveInput(pipeline) ?? "main");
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
