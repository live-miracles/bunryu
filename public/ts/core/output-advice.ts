import type {
  InputProtocol,
  OutputView,
  PipelineInput,
  PipelineView,
} from "../types.ts";
import { parseSingleTrack, splitAudioBitrate } from "./audio-encoding.ts";
import {
  inputLabel,
  inputStreamName,
  inputTypeOf,
  inputTypesOf,
  onAirInputType,
} from "./backup-input.ts";
import { parseSrtUrl } from "./srt.ts";
import { lastErrorLine } from "./status.ts";

// Advice about how an output or pipeline is configured, as opposed to what is happening to
// it: a destination another output also uses, audio
// settings that do not suit the input. It is worked out here, in the browser, because only
// the dashboard shows it and its wording is the dashboard's to change; what is happening
// (the verdict) is the server's. None of it changes a status dot, and Key Vault never sees it.
//
// It is one yellow line on the output's card. The Status view and the Overview mark the
// output with a yellow outline round its dot and list the lines in its tooltip and Issues
// cell. It does not tint the card, colour the dot, or count in the pipeline list, the Status
// view, the Overview or the Problems filter. An operator may do these on purpose (a backup
// pipeline with the same destination as the primary), so they must not turn amber.

// outputId lets an output leave itself out of its own duplicate list.
export type DupRef = {
  pipelineName: string;
  outputName?: string;
  outputId?: string;
};

// "Pipeline → Output", or just the pipeline's name when there is no output to name.
export function refLabel(ref: DupRef): string {
  return ref.outputName
    ? `${ref.pipelineName} → ${ref.outputName}`
    : ref.pipelineName;
}

// Destination URL → every output that pushes to it, for the URLs more than one output
// uses, across all pipelines (shared encodes are not listed: their rows are the server's).
export function duplicateDestinations(
  pipelines: readonly PipelineView[],
): Map<string, DupRef[]> {
  const byUrl = new Map<string, DupRef[]>();
  for (const p of pipelines) {
    for (const o of p.outs) {
      if (!o.url) continue;
      const list = byUrl.get(o.url) ?? [];
      list.push({ pipelineName: p.name, outputName: o.name, outputId: o.id });
      byUrl.set(o.url, list);
    }
  }
  for (const [url, refs] of byUrl) if (refs.length < 2) byUrl.delete(url);
  return byUrl;
}

// What the audio advice reads of a pipeline: the inputs' types and what was probed.
type AdvicePipeline = Pick<
  PipelineView,
  "input" | "mainType" | "backupType" | "backup" | "onAir"
>;

// Audio settings that do not suit the input and the output's protocol. Those that follow from
// an input's type check every input, so a switch holds no surprise, and show with no encoder
// connected; those about tracks and channels need the on-air input's probe.
function encodingAdvice(
  output: OutputView,
  pipeline: AdvicePipeline,
): string[] {
  if (!output.url) return [];
  const type = onAirInputType(pipeline);
  const types = inputTypesOf(pipeline);
  const hasRtmp = types.includes("rtmp");
  const hasSrt = types.includes("srt");
  // The input of a type, for a line about one of two inputs that differ.
  const named = (of: InputProtocol) =>
    inputLabel(pipeline.mainType === of ? "main" : "backup");
  const { connected, audioTracks } = pipeline.input;
  const tracks = connected ? audioTracks : [];
  const advice: string[] = [];
  const outIsSrt = output.url.startsWith("srt://");
  const single = parseSingleTrack(output.audioEncoding);

  if (hasRtmp && output.audioEncoding !== "copy" && single?.track !== 0) {
    const input = hasSrt
      ? `${named("rtmp")} input is RTMP, which has only one audio track`
      : "RTMP input only has one audio track";
    advice.push(
      `${input} — use copy or Track 1, not a different track selection.`,
    );
  }
  // One channel of the track needs the re-encode, so only the plain track is advised against.
  if (!hasSrt && !outIsSrt && single?.track === 0 && single.channel === null) {
    advice.push(
      "Track 1 re-encodes the audio, which costs extra CPU — use copy unless the audio must be re-encoded.",
    );
  }
  if (hasSrt && !outIsSrt && output.audioEncoding === "copy") {
    const subject = hasRtmp
      ? `${named("srt")} input is SRT, so this RTMP output`
      : "SRT-to-RTMP output";
    advice.push(
      `${subject} should not use copy audio — it can cause audio jitter; select a track instead.`,
    );
  }
  // The probe reports sample rate 0 for a track the input declares but sends no data on.
  // Copy to SRT sends every track, and FFmpeg exits on one it knows nothing about.
  if (outIsSrt && output.audioEncoding === "copy") {
    const empty = tracks.flatMap((track, i) =>
      track.sampleRate === 0 ? [i + 1] : [],
    );
    if (empty.length > 0) {
      advice.push(
        `Input audio track${empty.length === 1 ? "" : "s"} ${empty.join(", ")} ${empty.length === 1 ? "has" : "have"} no data, so copy cannot start: fix it on the encoder or select a track instead.`,
      );
    }
  }
  if (type === "srt" && tracks.length > 0) {
    const outOfRange = (
      single
        ? String(single.track)
        : splitAudioBitrate(output.audioEncoding).selection
    )
      .split(",")
      .map((value) => value.trim())
      .filter((value) => /^\d+$/.test(value))
      .map(Number)
      .filter((index) => index >= tracks.length);
    if (outOfRange.length > 0) {
      const trackLabel = outOfRange.map((index) => index + 1).join(", ");
      const count = tracks.length;
      advice.push(
        `Output selects track ${trackLabel}, but the input only has ${count} audio track${count === 1 ? "" : "s"}.`,
      );
    }
  }
  // FFmpeg sends silence for a channel the track doesn't have, without an error. A track
  // whose channel count is not known (0) gets no line.
  if (single && single.channel !== null) {
    const count = tracks[single.track]?.channels;
    if (count && single.channel >= count) {
      advice.push(
        `Output selects channel ${single.channel + 1}, but Track ${single.track + 1} only has ${count} channel${count === 1 ? "" : "s"}, so its audio is silent.`,
      );
    }
  }
  return advice;
}

const STOPPED_NEXT_STEP =
  "Check the link and stream key, update the output, then start it again.";

// An output the server stopped after repeated failed attempts keeps its last error ("Stopped
// after 5 failed attempts. Last error: ..."). A stopped output shows no error line, so this
// one yellow line carries all of it: the count, what to do, then the last error last, since
// the card cuts a long line at its end. A plain stop has no error, so it gets none.
export function stoppedAdvice(output: OutputView): string[] {
  if (output.desiredState !== "stopped" || output.lastErrorAt === null)
    return [];
  const line = lastErrorLine(output);
  if (!line) return [];
  const parts =
    /^(Stopped after \d+ failed attempts)(?:\. Last error: (.*))?$/.exec(line);
  const lastError = parts ? parts[2] : line;
  return [
    `${parts?.[1] ?? "Stopped after repeated failures"}. ${STOPPED_NEXT_STEP}${lastError ? ` Last error: ${lastError}` : ""}`,
  ];
}

// The protocol, host, port and stream key of a destination that publishes to a pipeline
// key: RTMP `.../live/<key>`, or SRT with the key as its stream id.
const RTMP_INGEST = /^rtmps?:\/\/([^/:?#]+)(?::(\d+))?\/live\/([^/?#]+)/;
const SRT_INGEST = /^srt:\/\/([^/:?#]+)(?::(\d+))?/;

function ingestParts(
  url: string,
): { proto: InputProtocol; host: string; port: string; key: string } | null {
  const rtmp = RTMP_INGEST.exec(url);
  if (rtmp)
    return {
      proto: "rtmp",
      host: rtmp[1],
      port: rtmp[2] ?? "1935",
      key: rtmp[3],
    };
  const srt = SRT_INGEST.exec(url);
  if (!srt) return null;
  const key = parseSrtUrl(url).streamId;
  return key ? { proto: "srt", host: srt[1], port: srt[2] ?? "", key } : null;
}

type IngestName = PipelineInput | "switcher";

interface IngestTarget {
  pipeline: PipelineView;
  name: IngestName;
  proto: InputProtocol;
}

// `proto:host:port` of this server's RTMP and SRT ports, as the pipelines' publish URLs show
// them: the public host or the loopback one, `localhost` and `127.0.0.1` alike.
function ownEndpoints(pipelines: readonly PipelineView[]): Set<string> {
  const endpoints = new Set<string>();
  for (const p of pipelines) {
    for (const url of [
      p.rtmpPublishUrl,
      p.srtPublishUrl,
      p.rtmpPublishUrlLocal,
      p.srtPublishUrlLocal,
    ]) {
      const parts = url ? ingestParts(url) : null;
      if (!parts) continue;
      for (const host of [parts.host, "localhost", "127.0.0.1"]) {
        endpoints.add(`${parts.proto}:${host}:${parts.port}`);
      }
    }
  }
  return endpoints;
}

// Where a destination publishes on this server: the pipeline whose key it names and which of
// its names it is (the plain key is the main input). The server refuses
// nothing here, and another spelling of the address (a decimal IP, a name of this machine) is
// not recognised. The destination is read as the form and a copied output write it:
// one of ownEndpoints and a stream name.
function ingestResolver(
  pipelines: readonly PipelineView[],
): (url: string) => IngestTarget | undefined {
  const endpoints = ownEndpoints(pipelines);
  const byName = new Map<string, Omit<IngestTarget, "proto">>();
  for (const p of pipelines) {
    byName.set(p.streamKey, { pipeline: p, name: "main" });
    if (p.backup) {
      byName.set(inputStreamName(p.streamKey, "backup"), {
        pipeline: p,
        name: "backup",
      });
      // The Switcher stream (the server's name for what a backup pipeline's outputs read).
      byName.set(`swch_${p.streamKey}`, { pipeline: p, name: "switcher" });
    }
  }
  return (url) => {
    const parts = ingestParts(url);
    if (!parts || !endpoints.has(`${parts.proto}:${parts.host}:${parts.port}`))
      return undefined;
    const found = byName.get(parts.key);
    return found && { ...found, proto: parts.proto };
  };
}

// Whether the pipeline reads what a destination publishes to it: an input is read over its
// type only, the Switcher stream over either protocol.
const isRead = ({ pipeline, name, proto }: IngestTarget): boolean =>
  name === "switcher" || inputTypeOf(pipeline, name) === proto;

// The scheme, host, port and path of any destination. The host starts after the last "@" of
// the authority, as FFmpeg reads it, and may be empty.
const DESTINATION =
  /^(rtmps?|srt):\/\/(?:[^/?#]*@)?(\[[^\]]*\]|[^:/?#]*)(?::(\d+))?([^?#]*)/;
// Hosts that FFmpeg connects to this machine for; an empty one is read the same way.
const THIS_MACHINE = /^(localhost|127\.[\d.]+|0\.0\.0\.0|\[::1?\]|)$/;
const LINK_LOCAL = /^(169\.254\.|\[fe80:)/i;
const DEFAULT_PORTS: Record<string, string> = { rtmp: "1935", rtmps: "443" };

// The advice line for an address that is unlikely to be meant: the app that this server's
// shared encodes use, another port of this machine, or a link-local address. Only the address
// as typed is read, as a browser cannot resolve a name. An SRT listener connects nowhere.
function addressAdvice(
  url: string,
  endpoints: ReadonlySet<string>,
): string | undefined {
  const m = DESTINATION.exec(url);
  if (!m || (m[1] === "srt" && parseSrtUrl(url).mode === "listener"))
    return undefined;
  const [, scheme, host, port = DEFAULT_PORTS[scheme] ?? "", path] = m;
  const proto = scheme === "srt" ? "srt" : "rtmp";
  const here = THIS_MACHINE.test(host);
  const ownPort = endpoints.has(
    `${proto}:${here ? "127.0.0.1" : host}:${port}`,
  );
  if (ownPort && proto === "rtmp" && path.startsWith("/internal/"))
    return "Publishes to this server's internal app, which its shared encodes use: it fails, or takes the place of a shared encode. Change this destination.";
  if (here && !ownPort)
    return `Points to this server itself, but not to its ${proto.toUpperCase()} input port, so it probably cannot work: check the address.`;
  if (LINK_LOCAL.test(host))
    return `${host} is a link-local address, which is rarely a streaming server: check the address.`;
  return undefined;
}

// Output id → the advice line for each output whose address is unlikely to be meant
// (addressAdvice), or that restreams into a pipeline of this server in a way that may not arrive. Onto a pipeline's Switcher stream: that name takes one
// publisher, so the output and that pipeline's Switcher compete for it. Into an input over the
// protocol that is not its type: nothing reads it. Both are allowed, as they may be
// deliberate. Into its own pipeline, what is read is a loop (restreamLoops).
export function restreamAdvice(
  pipelines: readonly PipelineView[],
): Map<string, string> {
  const resolve = ingestResolver(pipelines);
  const endpoints = ownEndpoints(pipelines);
  const advice = new Map<string, string>();
  for (const p of pipelines) {
    for (const o of p.outs) {
      const target = resolve(o.url);
      if (!target) {
        const line = addressAdvice(o.url, endpoints);
        if (line) advice.set(o.id, line);
        continue;
      }
      if (target.pipeline.id === p.id && isRead(target)) continue;
      const { pipeline, name, proto } = target;
      if (name === "switcher") {
        advice.set(
          o.id,
          `Publishes to the swch_ stream name of "${pipeline.name}", which its Switcher uses: the output competes for it (the first to connect wins, the other retries). Use its Main or Backup input unless this is deliberate.`,
        );
        continue;
      }
      if (isRead(target)) continue;
      const type = inputTypeOf(pipeline, name);
      const input = pipeline.backup ? `${inputLabel(name)} input` : "input";
      advice.set(
        o.id,
        `Publishes over ${proto.toUpperCase()}, but the ${input} of "${pipeline.name}" is set to ${type.toUpperCase()}, so it is ignored there: change this destination or the input type.`,
      );
    }
  }
  return advice;
}

// Output id → the advice line for each output that publishes into this server's own
// ingest and so back into its own pipeline's input, directly or through other pipelines'
// outputs.
export function restreamLoops(
  pipelines: readonly PipelineView[],
): Map<string, string> {
  const resolve = ingestResolver(pipelines);
  // The pipeline that reads what a destination publishes, or undefined.
  const targetPipeline = (url: string): PipelineView | undefined => {
    const target = resolve(url);
    return target && isRead(target) ? target.pipeline : undefined;
  };

  const loops = new Map<string, string>();
  for (const p of pipelines) {
    for (const o of p.outs) {
      const first = targetPipeline(o.url);
      if (first === undefined) continue;
      if (first.id === p.id) {
        loops.set(
          o.id,
          "Loops back into this pipeline's own input, so it cannot work",
        );
        continue;
      }
      // This pipeline's own outputs never need following: reaching it is the loop.
      const seen = new Set([first.id]);
      const queue = [first];
      for (let hop = queue.shift(); hop !== undefined; hop = queue.shift()) {
        for (const out of hop.outs) {
          const next = targetPipeline(out.url);
          if (next === undefined) continue;
          if (next.id === p.id) {
            loops.set(
              o.id,
              `Loops back into this pipeline's input through "${hop.name}", so it cannot work`,
            );
            queue.length = 0;
            break;
          }
          if (!seen.has(next.id)) {
            seen.add(next.id);
            queue.push(next);
          }
        }
      }
    }
  }
  return loops;
}

// The advice for one output, one line each: a loop back into its own pipeline (`loops` is
// restreamLoops), an unlikely address or a restream that may not arrive (`restreams` is
// restreamAdvice), the other outputs with the same destination (`dupUrls` is
// duplicateDestinations), what to do about a stop after repeated failures, then the audio
// settings.
export function outputAdvice(
  output: OutputView,
  pipeline: AdvicePipeline,
  dupUrls: Map<string, DupRef[]>,
  loops: ReadonlyMap<string, string> = new Map(),
  restreams: ReadonlyMap<string, string> = new Map(),
): string[] {
  const others = (output.url ? (dupUrls.get(output.url) ?? []) : []).filter(
    (ref) => ref.outputId !== output.id,
  );
  const loop = loops.get(output.id);
  const restream = restreams.get(output.id);
  return [
    ...(loop ? [loop] : []),
    ...(restream ? [restream] : []),
    ...(others.length > 0
      ? [`Same destination as ${others.map(refLabel).join(", ")}`]
      : []),
    ...stoppedAdvice(output),
    ...encodingAdvice(output, pipeline),
  ];
}

// Output id → its advice lines, for the outputs that have any: what the Status view and the
// Overview mark with a yellow outline and list in their tooltip and issues line.
export function adviceByOutput(
  pipelines: readonly PipelineView[],
): Map<string, string[]> {
  const dupUrls = duplicateDestinations(pipelines);
  const loops = restreamLoops(pipelines);
  const restreams = restreamAdvice(pipelines);
  const byOutput = new Map<string, string[]>();
  for (const p of pipelines) {
    for (const o of p.outs) {
      const lines = outputAdvice(o, p, dupUrls, loops, restreams);
      if (lines.length > 0) byOutput.set(o.id, lines);
    }
  }
  return byOutput;
}
