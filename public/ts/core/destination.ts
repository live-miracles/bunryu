import type { InputPublishUrls, PipelineInput } from "../types.ts";
import { stripSrtStreamId } from "./srt.ts";

// An output's destination as the edit form shows it: a server preset and the one
// value the preset needs (a stream key, an SRT URL, a pipeline id). These are the
// rules between that pair and the stored URL, in both directions. No DOM.

export const SERVERS = [
  {
    id: "custom-rtmp",
    label: "Custom RTMP",
    prefix: "",
    keyLabel: "RTMP URL",
    placeholder: "rtmp://...",
  },
  {
    id: "custom-srt",
    label: "Custom SRT",
    prefix: "",
    keyLabel: "SRT Settings",
    placeholder: "",
  },
  {
    id: "youtube",
    label: "YT RTMP",
    prefix: "rtmp://a.rtmp.youtube.com/live2/",
    keyLabel: "Stream Key",
    placeholder: "xxxx-xxxx-xxxx-xxxx",
  },
  {
    id: "youtube-backup",
    label: "YT RTMP (Backup)",
    prefix: "rtmp://b.rtmp.youtube.com/live2?backup=1/",
    keyLabel: "Stream Key",
    placeholder: "xxxx-xxxx-xxxx-xxxx",
  },
  {
    id: "facebook",
    label: "Facebook RTMP",
    prefix: "rtmps://live-api-s.facebook.com:443/rtmp/",
    keyLabel: "Stream Key",
    placeholder: "xxxx-xxxx-xxxx-xxxx",
  },
  {
    id: "instagram",
    label: "Instagram RTMPS",
    prefix: "",
    keyLabel: "Stream Key",
    placeholder: "1234567890?s_bl=1&s_prp=xxx-1&...",
  },
  {
    id: "restream-rtmp",
    label: "Restream RTMP",
    prefix: "",
    keyLabel: "Pipeline",
    placeholder: "",
  },
  {
    id: "restream-srt",
    label: "Restream SRT",
    prefix: "",
    keyLabel: "Pipeline",
    placeholder: "",
  },
] as const;

export type ServerId = (typeof SERVERS)[number]["id"];

export function serverById(id: ServerId): (typeof SERVERS)[number] {
  return SERVERS.find((s) => s.id === id)!;
}

// The pipelines a Restream destination can point at (their local publish URLs). With backup
// on, the plain key belongs to the Switcher, so the inputs are the targets instead.
export interface RestreamTarget {
  id: string | number;
  name: string;
  backup: boolean;
  rtmpPublishUrlLocal: string;
  srtPublishUrlLocal: string;
  inputs: Record<
    PipelineInput,
    Pick<InputPublishUrls, "rtmpPublishUrlLocal" | "srtPublishUrlLocal">
  >;
}

export interface DestinationChoice {
  server: ServerId;
  key: string;
}

// The pipelines an output of `ownPipelineId` can restream into, as the form's Pipeline
// dropdown lists them: all but the pipeline itself, which would loop. The form does not
// stop a custom URL or a pasted output from looping: that is saved and flagged by the server.
export function restreamChoices<T extends { id: string | number }>(
  pipelines: readonly T[],
  ownPipelineId: string,
): T[] {
  return pipelines.filter((p) => String(p.id) !== ownPipelineId);
}

export interface RestreamOption {
  // The Pipeline field's value: the pipeline id, or `<id>:main` / `<id>:backup`.
  value: string;
  label: string;
}

const INPUT_LABELS: Record<PipelineInput, string> = {
  main: "Main",
  backup: "Backup",
};

// What the Pipeline dropdown offers for one pipeline: itself, or with backup on its Main and
// Backup inputs (the plain key is the Switcher's). A destination saved on the plain key of a
// backup pipeline (before backup was turned on, or pasted) is shown as it is while it is
// selected, so the form still reads it back; the output's advice says it is probably a mistake.
export function restreamOptions(
  pipeline: Pick<RestreamTarget, "id" | "name" | "backup">,
  selected: string,
): RestreamOption[] {
  const id = String(pipeline.id);
  if (!pipeline.backup) return [{ value: id, label: pipeline.name }];
  const options: RestreamOption[] = (["main", "backup"] as const).map(
    (input) => ({
      value: `${id}:${input}`,
      label: `${pipeline.name} · ${INPUT_LABELS[input]}`,
    }),
  );
  if (selected === id)
    options.push({ value: id, label: `${pipeline.name} · plain key` });
  return options;
}

// A Pipeline field value: the pipeline and the input it names (null: the plain key).
function parseRestreamKey(
  key: string,
  pipelines: readonly RestreamTarget[],
): { pipeline: RestreamTarget; input: PipelineInput | null } | null {
  const m = /^(.*):(main|backup)$/.exec(key);
  const input = m ? (m[2] as PipelineInput) : null;
  const id = m ? m[1] : key;
  const pipeline = pipelines.find((p) => String(p.id) === id);
  if (!pipeline || (input && !pipeline.backup)) return null;
  return { pipeline, input };
}

// The Pipeline field's value and protocol a stored URL is a restream destination for, or null.
export function detectRestream(
  url: string,
  pipelines: readonly RestreamTarget[],
): { server: "restream-rtmp" | "restream-srt"; key: string } | null {
  for (const p of pipelines) {
    const id = String(p.id);
    const targets: [string | null, string, string, string][] = [
      [null, id, p.rtmpPublishUrlLocal, p.srtPublishUrlLocal],
      ...(["main", "backup"] as const).map(
        (input): [string, string, string, string] => [
          input,
          `${id}:${input}`,
          p.inputs[input].rtmpPublishUrlLocal,
          p.inputs[input].srtPublishUrlLocal,
        ],
      ),
    ];
    for (const [, key, rtmp, srt] of targets) {
      if (url === rtmp) return { server: "restream-rtmp", key };
      if (url === srt) return { server: "restream-srt", key };
    }
  }
  return null;
}

// What an output card calls a restream destination: "Pipeline" or "Pipeline · Main".
export function restreamLabel(
  url: string,
  pipelines: readonly RestreamTarget[],
): string | null {
  const found = detectRestream(url, pipelines);
  if (!found) return null;
  const parsed = parseRestreamKey(found.key, pipelines);
  if (!parsed) return null;
  const scheme = found.server === "restream-rtmp" ? "rtmp" : "srt";
  const { pipeline, input } = parsed;
  return `${scheme}:// ${pipeline.name}${input ? ` · ${INPUT_LABELS[input]}` : ""}`;
}

export function isRestreamServer(server: ServerId): boolean {
  return server === "restream-rtmp" || server === "restream-srt";
}

export function buildInstagramUrl(key: string): string {
  const m = key.match(/[?&]s_prp=([^&]+)/);
  const sPrp = m ? m[1] : "";
  return `rtmps://edgetee-upload-${sPrp}.xx.fbcdn.net:443/rtmp/${key}`;
}

function detectInstagramKey(url: string): string | null {
  const m = url.match(
    /^rtmps:\/\/edgetee-upload-[^.]+\.xx\.fbcdn\.net:443\/rtmp\/(.+)$/,
  );
  return m ? m[1] : null;
}

// The preset and value that produce a stored URL.
export function detectServer(
  url: string,
  pipelines: RestreamTarget[],
): DestinationChoice {
  const restream = detectRestream(url, pipelines);
  if (restream) return restream;
  const instagramKey = detectInstagramKey(url);
  if (instagramKey !== null) return { server: "instagram", key: instagramKey };
  for (const { id, prefix } of SERVERS) {
    if (prefix && url.startsWith(prefix))
      return { server: id, key: url.slice(prefix.length) };
  }
  return {
    server: url.startsWith("srt://") ? "custom-srt" : "custom-rtmp",
    key: url,
  };
}

// The URL a preset and its (trimmed) value produce, or an error when the value is
// empty, names no pipeline, or is not a URL of the preset's scheme. Custom SRT is
// built from its own fields (srtUrlFromForm), not here.
export function buildDestinationUrl(
  server: ServerId,
  key: string,
  pipelines: RestreamTarget[],
): { url: string } | { error: true } {
  if (isRestreamServer(server)) {
    const parsed = parseRestreamKey(key, pipelines);
    if (!parsed) return { error: true };
    const urls = parsed.input
      ? parsed.pipeline.inputs[parsed.input]
      : parsed.pipeline;
    return {
      url:
        server === "restream-rtmp"
          ? urls.rtmpPublishUrlLocal
          : urls.srtPublishUrlLocal,
    };
  }
  if (!key) return { error: true };
  if (server === "instagram") return { url: buildInstagramUrl(key) };
  const url = serverById(server).prefix + key;
  if (server === "custom-rtmp" && !/^rtmps?:\/\//.test(url))
    return { error: true };
  if (server === "custom-srt" && !url.startsWith("srt://"))
    return { error: true };
  return { url };
}

export function isDestinationUrl(text: string): boolean {
  return /^(rtmps?|srt):\/\//i.test(text);
}

// Drops the trailing path segment (the stream key) from a custom RTMP URL,
// keeping only the server/app portion so it can be prefilled without leaking
// the previous output's key. Leaves the URL untouched if it has no path
// segment to strip (e.g. bare "rtmp://host").
function stripRtmpStreamKey(url: string): string {
  const m = url.match(/^([a-z]+:\/\/)(.*)$/i);
  if (!m) return url;
  const [, scheme, rest] = m;
  const slashIdx = rest.lastIndexOf("/");
  if (slashIdx === -1) return url;
  return scheme + rest.slice(0, slashIdx + 1);
}

// Sanitizes a previous output's server/key for prefill so the unique-per-stream
// identifier isn't silently reused: RTMP stream keys, SRT stream IDs, and the
// selected Restream target pipeline are all dropped (blank), while the
// server/connection settings around them are kept.
export function sanitizedDestinationFor(
  previousUrl: string,
  pipelines: RestreamTarget[],
): DestinationChoice {
  const { server, key } = detectServer(previousUrl, pipelines);
  if (server === "custom-srt") return { server, key: stripSrtStreamId(key) };
  if (server === "custom-rtmp") return { server, key: stripRtmpStreamKey(key) };
  return { server, key: "" };
}
