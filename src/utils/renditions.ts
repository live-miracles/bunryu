import type { Output } from "../types.ts";
import { isKnownEncoding, parseSingleTrack } from "./ffmpeg.ts";
import { readSrsConfigValues } from "./srsConfig.ts";

// Shared encodes (renditions): outputs of one pipeline that need the same encode (the
// same video preset plus the same single audio track and channel) share one upstream FFmpeg. It
// publishes an RTMP stream in SRS's reserved "internal" app on loopback; the sharing
// outputs pull that stream in copy mode. It is no output row: services/renditions.ts
// derives it from the outputs that want it.

export const RENDITION_APP = "internal";
// A shared encode keeps running this long after its last running dependent stops, so
// a quick stop/start (or a restart of a single output) does not restart the
// shared encode and drop its other readers.
export const RENDITION_IDLE_GRACE_MS = 15_000;

// Fewer outputs than this with one recipe read the input directly (see sharedRecipe).
export const MIN_SHARING_OUTPUTS = 2;

export interface Recipe {
  videoEncoding: string;
  audioEncoding: string;
  key: string;
}

type EncodingFields = Pick<Output, "videoEncoding" | "audioEncoding">;
type RecipeFields = EncodingFields & Pick<Output, "url">;

const RENDITION_STREAM_RE = /^r\d+_[a-z0-9_]+_a[a-z0-9]+$/;

function makeRecipe(videoEncoding: string, audioEncoding: string): Recipe {
  return {
    videoEncoding,
    audioEncoding,
    key: `${videoEncoding}_a${audioEncoding}`,
  };
}

// The recipe an output needs an encode for, or null when it never goes through
// one: plain copy, and anything that can carry several audio tracks (a multi-track
// selection, or copied audio to SRT), since the internal RTMP stream carries one.
export function encodeRecipe(output: RecipeFields): Recipe | null {
  if (output.audioEncoding === "copy" && output.url.startsWith("srt://"))
    return null;
  return recipeFor(output);
}

function recipeFor(fields: EncodingFields): Recipe | null {
  const { videoEncoding, audioEncoding } = fields;
  // An unknown preset is built as copy by buildFfmpegArgs, so it is not an encode.
  if (!isKnownEncoding(videoEncoding)) return null;
  if (audioEncoding !== "copy" && !parseSingleTrack(audioEncoding)) return null;
  if (videoEncoding === "copy" && audioEncoding === "copy") return null;
  return makeRecipe(videoEncoding, audioEncoding);
}

// The recipe an output shares with the others of its pipeline, or null when it
// stays a direct pull of the input. Sharing only pays off when at least two
// outputs are configured with the same recipe (desired state does not matter, so
// the answer depends only on the saved configuration): a single output would just
// get one more process, a few seconds of start-up and an extra hop. `pipelineOutputs`
// is every output of the output's own pipeline, the output itself included.
export function sharedRecipe(
  output: RecipeFields,
  pipelineOutputs: readonly RecipeFields[],
): Recipe | null {
  const recipe = encodeRecipe(output);
  if (!recipe) return null;
  let configured = 0;
  for (const o of pipelineOutputs)
    if (encodeRecipe(o)?.key === recipe.key) configured++;
  return configured >= MIN_SHARING_OUTPUTS ? recipe : null;
}

// A shared encode's id, the one the API and the dashboard use: `<pipelineId>:<recipe key>`.
export function sharedEncodeId(pipelineId: number, recipe: Recipe): string {
  return `${pipelineId}:${recipe.key}`;
}

// The id of the shared encode each output uses by the saved configuration (see sharedRecipe),
// by output id; an output that reads the input directly has none. `outputs` holds every output
// of each pipeline in it. The one place the views and the dashboard have the answer from.
export function sharedEncodeIds(
  outputs: readonly (RecipeFields & Pick<Output, "id" | "pipelineId">)[],
): Map<number, string> {
  const users = new Map<string, number[]>();
  for (const o of outputs) {
    const recipe = encodeRecipe(o);
    if (!recipe) continue;
    const id = sharedEncodeId(o.pipelineId, recipe);
    users.set(id, [...(users.get(id) ?? []), o.id]);
  }
  const ids = new Map<number, string>();
  for (const [id, outputIds] of users)
    if (outputIds.length >= MIN_SHARING_OUTPUTS)
      for (const outputId of outputIds) ids.set(outputId, id);
  return ids;
}

// The pipeline and recipe a shared encode id names, or null when it names none.
export function parseSharedEncodeId(
  id: string,
): { pipelineId: number; recipe: Recipe } | null {
  const m = /^(\d+):([a-z0-9_]+)_a([a-z0-9]+)$/.exec(id);
  if (!m) return null;
  const recipe = recipeFor({ videoEncoding: m[2]!, audioEncoding: m[3]! });
  return recipe ? { pipelineId: Number(m[1]), recipe } : null;
}

export function renditionStreamName(
  pipelineId: number,
  recipe: Recipe,
): string {
  const name = `r${pipelineId}_${recipe.key}`;
  if (!RENDITION_STREAM_RE.test(name))
    throw new Error(`Invalid rendition stream name: ${name}`);
  return name;
}

// Used both as the rendition's publish URL and as the sharing outputs' pull URL.
export function renditionUrl(pipelineId: number, recipe: Recipe): string {
  const { rtmpHost, rtmpPort } = readSrsConfigValues();
  return `rtmp://${rtmpHost}:${rtmpPort}/${RENDITION_APP}/${renditionStreamName(pipelineId, recipe)}`;
}

// Short, like the dashboard's output cards: only what is encoded. Video is left out
// when it is copied, audio is T<n> (T1 = track 0, as on the cards), with Ch<n> when one
// channel is sent on both sides, and left out when it is the source audio. A recipe always has at least one of the two.
export function renditionName(recipe: Recipe): string {
  const parts: string[] = [];
  if (recipe.videoEncoding !== "copy") parts.push(recipe.videoEncoding);
  const audio = parseSingleTrack(recipe.audioEncoding);
  if (audio) {
    const channel =
      audio.channel === null ? "" : ` Ch${Number(audio.channel) + 1}`;
    parts.push(`T${Number(audio.track) + 1}${channel}`);
  }
  return `Shared encode ${parts.join(" · ")}`;
}
