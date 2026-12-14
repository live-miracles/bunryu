import type { OutputView } from "../types.ts";
import {
  buildDestinationUrl,
  type DestinationChoice,
  detectServer,
  type RestreamTarget,
  type ServerId,
  sanitizedDestinationFor,
} from "./destination.ts";
import { outputInUse } from "./pipeline.ts";
import {
  type SrtFormField,
  type SrtFormValues,
  srtUrlFromForm,
} from "./srt.ts";

// The output form's rules without the DOM: what it shows when it opens (an empty form
// prefilled from the pipeline's last output, or a saved output), whether a saved output can
// be edited, and what Save sends or which fields are wrong. `features/editor.ts` reads the
// fields into `OutputFormValues`, applies what comes back and does the requests.

// The part of a saved output the form reads.
export interface FormOutput {
  name: string;
  videoEncoding: string;
  url: string;
  audioEncoding: string;
  watchUrl?: string;
}

// A saved output with what the in-use rule reads.
export type SavedOutput = FormOutput &
  Pick<OutputView, "desiredState" | "status">;

export interface OutputFormInit {
  mode: "add" | "edit";
  name: string;
  videoEncoding: string;
  destination: DestinationChoice;
  audioEncoding: string;
  watchUrl: string;
  // Only a saved output can be copied.
  canCopy: boolean;
}

// A new output starts from the pipeline's most recently added one, so repeat destinations
// (same server and encoding) are not entered from scratch each time. The per-stream
// identifier (RTMP stream key, SRT stream ID, Restream target) is left blank, since it is
// almost never meant to be reused.
export function addOutputForm(
  pipelineOutputs: readonly FormOutput[],
  targets: RestreamTarget[],
): OutputFormInit {
  const previous = pipelineOutputs.at(-1) ?? null;
  return {
    mode: "add",
    name: `Output ${pipelineOutputs.length + 1}`,
    videoEncoding: previous?.videoEncoding ?? "copy",
    destination: previous
      ? sanitizedDestinationFor(previous.url, targets)
      : { server: "custom-rtmp", key: "" },
    audioEncoding: previous?.audioEncoding ?? "copy",
    // Like the stream key, the watch link belongs to one stream and is not reused.
    watchUrl: "",
    canCopy: false,
  };
}

export function editOutputForm(
  saved: SavedOutput,
  targets: RestreamTarget[],
): OutputFormInit {
  return {
    mode: "edit",
    name: saved.name,
    videoEncoding: saved.videoEncoding,
    destination: destinationOf(saved.url, targets),
    audioEncoding: saved.audioEncoding,
    watchUrl: saved.watchUrl ?? "",
    canCopy: true,
  };
}

// The preset and value the destination fields show for a URL (an empty one is a blank
// Custom RTMP).
export function destinationOf(
  url: string | null | undefined,
  targets: RestreamTarget[],
) {
  return url
    ? detectServer(url, targets)
    : { server: "custom-rtmp" as const, key: "" };
}

// What the form holds when Save is pressed: the raw text of each field.
export interface OutputFormValues {
  name: string;
  videoEncoding: string;
  audioEncoding: string;
  watchUrl: string;
  server: ServerId;
  // The destination row; null when the form has none. `srt` holds the Custom SRT fields
  // (null when they are missing from the row).
  destination: { key: string; srt: SrtFormValues | null } | null;
}

// The fields to mark as wrong. `key` is the preset's value field (a key, a URL or the
// Restream pipeline), `srt` the Custom SRT fields.
export interface OutputFormInvalid {
  name: boolean;
  watchUrl: boolean;
  key: boolean;
  srt: SrtFormField[];
}

export type OutputSubmission =
  | {
      ok: true;
      body: {
        name: string;
        videoEncoding: string;
        url: string;
        audioEncoding: string;
        watchUrl: string;
      };
    }
  | { ok: false; invalid: OutputFormInvalid };

// The optional watch link: empty, or an http(s) link (the server checks the same).
export function isWatchUrl(value: string): boolean {
  const text = value.trim();
  if (!text) return true;
  if (text.length > 2048 || /[\s<>"]/.test(text)) return false;
  try {
    const { protocol } = new URL(text);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

// `saved` is the output being edited, undefined for a new one.
export function submitOutputForm(
  values: OutputFormValues,
  saved: SavedOutput | undefined,
  targets: RestreamTarget[],
): OutputSubmission {
  const name = values.name.trim();
  const watchUrl = values.watchUrl.trim();
  const invalid: OutputFormInvalid = {
    name: !name,
    watchUrl: !isWatchUrl(watchUrl),
    key: false,
    srt: [],
  };

  const row = values.destination;
  let url: string | null = null;
  if (row) {
    if (values.server === "custom-srt") {
      if (row.srt) {
        const built = srtUrlFromForm(row.srt);
        if ("url" in built) url = built.url;
        else invalid.srt = built.invalid;
      }
    } else {
      const built = buildDestinationUrl(values.server, row.key.trim(), targets);
      if ("url" in built) url = built.url;
      else invalid.key = true;
    }
  }

  if (!name || url === null || invalid.watchUrl) return { ok: false, invalid };
  return {
    ok: true,
    body: {
      name,
      videoEncoding: values.videoEncoding,
      url,
      audioEncoding: values.audioEncoding,
      watchUrl,
    },
  };
}

// What the Save button reads. Changing the destination or an encoding of an output in use
// restarts it (the server stops its ffmpeg, waits for it to exit and starts it again); a new
// name or watch link never does. A form that cannot be saved yet reads "Save".
export function saveLabel(
  values: OutputFormValues,
  saved: SavedOutput | undefined,
  targets: RestreamTarget[],
): "Save" | "Save & restart" {
  if (saved === undefined || !outputInUse(saved)) return "Save";
  const submission = submitOutputForm(values, saved, targets);
  if (!submission.ok) return "Save";
  const { body } = submission;
  const changed =
    body.url !== saved.url ||
    body.videoEncoding !== saved.videoEncoding ||
    body.audioEncoding !== saved.audioEncoding;
  return changed ? "Save & restart" : "Save";
}
