import type { InputProtocol } from "../types.ts";
import { adjustedAudioEncoding, isAudioEncoding } from "./audio-encoding.ts";
import { isDestinationUrl } from "./destination.ts";
import { nameProblem } from "./name.ts";
import { isWatchUrl } from "./output-form.ts";

// What the Copy / Paste buttons put on the clipboard and read back. Copy writes JSON: a list
// of a pipeline's outputs, or one object for the open output form. Paste also takes what is
// written by hand: only the destination is required, and plain text is read as destination
// URLs. Each parser takes the video encodings the server has (/api/config) and returns the
// outputs or the message to show the operator.
//
// Key Vault writes this JSON too: test/fixtures/key-vault-clipboard-vectors.json holds what it
// copies, and is the same file as its frontend/src/bunryu-clipboard-vectors.json.

export interface OutputPayloadFields {
  name: string;
  videoEncoding: string;
  url: string;
  audioEncoding: string;
  watchUrl: string;
}

// An output as read from the clipboard: what it left out is absent.
export type PastedOutput = Partial<OutputPayloadFields> & { url: string };

// What a paste creates from the outputs it read. An unnamed one is numbered on from the
// outputs the pipeline has, as Add Output names a new one.
export function completeOutputs(
  pasted: readonly PastedOutput[],
  existingCount: number,
): OutputPayloadFields[] {
  return pasted.map((output, i) => ({
    name: output.name ?? `Output ${existingCount + i + 1}`,
    videoEncoding: output.videoEncoding ?? "copy",
    url: output.url,
    audioEncoding: output.audioEncoding ?? "copy",
    watchUrl: output.watchUrl ?? "",
  }));
}

// A pasted list's outputs with their audio made to suit the input and the destination
// (adjustedAudioEncoding).
export function withPastedAudio(
  outputs: readonly OutputPayloadFields[],
  inputTypes: readonly InputProtocol[],
): OutputPayloadFields[] {
  return outputs.map((output) => ({
    ...output,
    audioEncoding: adjustedAudioEncoding(
      output.audioEncoding,
      !output.url.startsWith("srt://"),
      inputTypes,
      false,
    ),
  }));
}

// The outputs Copy puts on the clipboard: the operator's own (a shared encode is not an
// output; the server makes it again by itself).
export function outputsToCopy<T extends OutputPayloadFields>(
  outputs: readonly T[],
): OutputPayloadFields[] {
  return outputs.map(
    ({ name, videoEncoding, url, audioEncoding, watchUrl }) => ({
      name,
      videoEncoding,
      url,
      audioEncoding,
      watchUrl,
    }),
  );
}

// Which of several pasted items a message is about.
const itemLabel = (index: number, count: number) =>
  count > 1 ? `Pasted item ${index + 1}` : "Pasted output";

const quoted = (value: string) =>
  `"${value.length > 60 ? `${value.slice(0, 60)}…` : value}"`;

const isPastedUrl = (url: string) =>
  isDestinationUrl(url) && !/[\s<>"]/.test(url);

const PASTED_FIELDS = [
  "name",
  "videoEncoding",
  "url",
  "audioEncoding",
  "watchUrl",
] as const;

// One output: an object, or just its destination URL. A field that is missing, null or blank
// is left out; one with a wrong value refuses the paste, so a typo never becomes a default.
function parseOutputItem(
  item: unknown,
  encodings: readonly string[],
): PastedOutput | { error: string } {
  const raw = typeof item === "string" ? { url: item } : item;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { error: "not an output or a destination URL." };
  const fields: Partial<OutputPayloadFields> = {};
  for (const field of PASTED_FIELDS) {
    const value = (raw as Record<string, unknown>)[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return { error: `${field} must be text.` };
    if (value.trim()) fields[field] = value.trim();
  }
  const { name, videoEncoding, url, audioEncoding, watchUrl } = fields;
  const problem = name === undefined ? null : nameProblem(name);
  if (problem) return { error: `name ${problem}.` };
  if (url === undefined) return { error: "no url." };
  if (!isPastedUrl(url)) {
    return {
      error: `${quoted(url)} is not an rtmp://, rtmps:// or srt:// URL.`,
    };
  }
  if (videoEncoding !== undefined && !encodings.includes(videoEncoding))
    return { error: `${quoted(videoEncoding)} is not a video encoding.` };
  if (audioEncoding !== undefined && !isAudioEncoding(audioEncoding))
    return { error: `${quoted(audioEncoding)} is not an audio setting.` };
  if (watchUrl !== undefined && !isWatchUrl(watchUrl))
    return { error: "watchUrl must be an http:// or https:// link." };
  return { ...fields, url };
}

// A list of outputs, which may be empty (a pipeline of a configuration may have none).
export function parseOutputItems(
  items: readonly unknown[],
  encodings: readonly string[],
): { outputs: PastedOutput[] } | { error: string } {
  const outputs: PastedOutput[] = [];
  for (const [i, item] of items.entries()) {
    const output = parseOutputItem(item, encodings);
    if ("error" in output)
      return { error: `${itemLabel(i, items.length)}: ${output.error}` };
    outputs.push(output);
  }
  return { outputs };
}

// The destination URLs in plain text. Whitespace separates them, as a URL has none; a comma
// or semicolon only before another URL, as an SRT stream ID holds commas.
function splitUrls(text: string): string[] {
  return text
    .split(/\s+|[,;]+(?=(?:rtmps?|srt):\/\/)/i)
    .map((part) => part.replace(/[,;]+$/, ""))
    .filter(Boolean);
}

// The pipeline's Paste, any number of outputs: JSON (a list or one object), otherwise URLs.
export function parseOutputsPayload(
  text: string,
  encodings: readonly string[],
): { outputs: PastedOutput[] } | { error: string } {
  const trimmed = text.trim();
  let items: unknown[];
  if (/^[[{]/.test(trimmed)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { error: "Clipboard content is not valid JSON." };
    }
    items = Array.isArray(parsed) ? parsed : [parsed];
  } else {
    const parts = splitUrls(trimmed);
    if (parts.length > 0 && !parts.some(isDestinationUrl)) {
      return {
        error: "The clipboard has no destination URL or copied output.",
      };
    }
    items = parts;
  }
  if (items.length === 0) return { error: "No outputs found in clipboard." };
  return parseOutputItems(items, encodings);
}

// The output form's Paste: exactly one output.
export function parseSingleOutputPayload(
  text: string,
  encodings: readonly string[],
): { output: PastedOutput } | { error: string } {
  const parsed = parseOutputsPayload(text, encodings);
  if ("error" in parsed) return parsed;
  const [output, ...more] = parsed.outputs;
  if (more.length > 0) {
    return {
      error: "Paste one output here; the pipeline's Paste adds several.",
    };
  }
  return { output: output! };
}

// Pasting appends to the pipeline's outputs. An output whose destination one of them already
// has is left out, and so is a later pasted output with the same destination as an earlier
// one, so a paste never creates a duplicate.
export function splitNewOutputs<T extends { url: string }>(
  existingUrls: Iterable<string>,
  pasted: readonly T[],
): { fresh: T[]; skipped: T[] } {
  const seen = new Set([...existingUrls].map((url) => url.trim()));
  const fresh: T[] = [];
  const skipped: T[] = [];
  for (const output of pasted) {
    const url = output.url.trim();
    if (seen.has(url)) {
      skipped.push(output);
    } else {
      seen.add(url);
      fresh.push(output);
    }
  }
  return { fresh, skipped };
}

// What the operator is told once a paste is done.
export function pasteResultMessage(added: number, skipped: number): string {
  const outputs = (n: number) => `${n} output${n === 1 ? "" : "s"}`;
  if (added === 0) {
    return skipped === 1
      ? "Nothing pasted: the output has a destination this pipeline already uses."
      : `Nothing pasted: all ${skipped} outputs have a destination this pipeline already uses.`;
  }
  return skipped === 0
    ? `Pasted ${outputs(added)}.`
    : `Pasted ${outputs(added)}, skipped ${skipped} with a destination this pipeline already uses.`;
}
