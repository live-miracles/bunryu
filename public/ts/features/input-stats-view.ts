import { audioSpecLines, keyframeSpec, videoSpec } from "../core/media-spec.ts";
import { healthNowMs } from "../core/state.ts";
import { displayInputBitrateKbps } from "../core/status.ts";
import {
  escapeHtml,
  formatAgo,
  formatBitrate,
  formatLocalDateTime,
  formatLocalTime,
  LOW_BITRATE_KBPS,
} from "../core/utils.ts";
import type { InputHealth, PipelineView } from "../types.ts";
import { ICON_RESTART } from "./output-badges.ts";
import { issueLinesHtml } from "./status-tooltip.ts";

type InputStatsOptions = {
  // Overrides the publisher IP when SRS only sees the relay (loopback).
  sourceIp?: string | null;
  // Plain SRT sent straight to SRS (not through the relay): SRS exposes no
  // loss/retransmit counters for it, so the card says so and where to get them.
  directSrt?: boolean;
  relayPort?: number;
  // A probe was asked for and its result has not landed yet: the button is disabled
  // and spins, so the click is seen and a second one cannot land.
  reprobing?: boolean;
  // Leaves out the probe button: the server probes again only a pipeline's own stream, not the
  // main or backup input of a pipeline with backup on.
  noReprobe?: boolean;
};

function formatMediaProbeStatus(input: InputHealth): string | null {
  if (input.mediaCheckedAt) {
    return `Last ffprobe ${formatAgo(input.mediaCheckedAt, healthNowMs())}`;
  }
  if (input.mediaProbeStartedAt) {
    return `ffprobe started ${formatAgo(input.mediaProbeStartedAt, healthNowMs())}`;
  }
  return null;
}

// Asks the server for a fresh ffprobe of the connected input; render.ts handles the click.
function reprobeButton(
  reprobing: boolean | undefined,
  canReprobe: boolean,
): string {
  if (!canReprobe) return "";
  const label = reprobing ? "Probing the input…" : "Probe the input again";
  return `<button class="btn btn-xs btn-square btn-ghost shrink-0" data-action="reprobe"${reprobing ? " disabled" : ""} title="${label}" aria-label="${label}">${reprobing ? '<span class="loading loading-xs"></span>' : ICON_RESTART}</button>`;
}

function renderMediaProbeNotice(
  input: PipelineView["input"],
  canReprobe: boolean,
  reprobing?: boolean,
): string {
  // Shown only while the input is not good yet, so the verdict's first issue is why.
  const issue = input.verdict.issues[0];
  const message = issue?.message ?? "";
  const toneClass = input.mediaError
    ? "text-error"
    : input.connected
      ? "text-muted"
      : "text-warning";
  // The same "since" the status dots and the Overview show; without one, how far ffprobe got.
  const probeStatus =
    issue?.sinceMs || input.mediaError ? null : formatMediaProbeStatus(input);
  const since = issue?.sinceMs
    ? ` <span class="text-muted" title="${formatLocalDateTime(issue.sinceMs)}">since ${formatAgo(issue.sinceMs, healthNowMs())}</span>`
    : "";
  return `<div class="mt-2 flex items-start justify-between gap-2"><p class="text-xs ${toneClass}">${escapeHtml(message)}${since}${probeStatus ? ` <span class="text-muted">${escapeHtml(probeStatus)}</span>` : ""}</p>${reprobeButton(reprobing, canReprobe)}</div>`;
}

function renderDirectSrtNotice(relayPort: number | undefined): string {
  const port = relayPort ? ` (port ${relayPort})` : "";
  return `<p class="text-xs text-muted mt-2">Sent straight to SRS: no packet loss or retransmit stats or alerts. Publish with the SRT mode of the Publish card${port} to get them.</p>`;
}

export function renderInputStats(
  input: PipelineView["input"],
  options: InputStatsOptions,
): string {
  if (!input.connected) return "";
  // mediaError takes priority over the stats row below: for RTMP inputs, SRS keeps
  // reporting its own (stale) demuxed video/audio metadata even while our
  // ffprobe re-check is actively failing, so falling through to the stats
  // row below on video-truthy would silently hide a live ffprobe failure.
  // SRT inputs never populate that fallback (srt_to_rtmp is off), which is
  // why this only ever masked errors on RTMP-sourced pipelines.
  if (input.mediaError || input.mediaOk === null) {
    return renderMediaProbeNotice(input, !options.noReprobe, options.reprobing);
  }

  const v = videoSpec(input.video);
  const audioLines = audioSpecLines(input.audioTracks, input.audio);
  const bitrateKbps = displayInputBitrateKbps(input);
  const lowBitrate = bitrateKbps !== null && bitrateKbps < LOW_BITRATE_KBPS;
  const ip = options.sourceIp ?? input.publisherIp;
  const source = [
    ip ? escapeHtml(ip) : null,
    `<span class="${lowBitrate ? "text-warning" : ""}"${lowBitrate ? ` title="Below ${LOW_BITRATE_KBPS} kbps"` : ""}>${formatBitrate(bitrateKbps)}</span>`,
  ]
    .filter(Boolean)
    .join(" · ");
  const probed = input.mediaCheckedAt
    ? `<span class="text-muted shrink-0" title="When ffprobe last read the input: ${formatLocalTime(input.mediaCheckedAt)}">probed ${formatAgo(input.mediaCheckedAt, healthNowMs())}</span>`
    : "";
  const probedWithButton = `<span class="flex shrink-0 items-center gap-1">${probed}${reprobeButton(options.reprobing, !options.noReprobe)}</span>`;
  const keyframes = input.keyframes;
  const keyframesTooLong = (input.alerts ?? []).some(
    (a) => a.code === "input-keyframe-interval",
  );
  // The same issues the status dot lists on hover (no audio, a low bitrate, the input
  // alerts), each with its hint behind an info icon, so a warning is never only in a tooltip.
  const issues = input.verdict.issues;
  const issuesHtml =
    issues.length > 0
      ? `<div class="mt-2">${issueLinesHtml(issues, true)}</div>`
      : "";
  const row = (label: string, value: string) =>
    `<span class="text-muted">${label}</span><div class="min-w-0 font-mono break-words">${value}</div>`;

  // Same one-line video and audio descriptions as the Overview's Stream
  // Specification column, labelled by row.
  return `
        <div class="grid grid-cols-[4.5rem_1fr] gap-x-3 gap-y-0.5 text-xs">
            <span class="text-muted">Source</span>
            <div class="flex min-w-0 justify-between gap-2"><span class="font-mono">${source}</span>${probedWithButton}</div>
            ${row("Video", v ?? "—")}
            ${audioLines.length > 0 ? row("Audio", audioLines.join("<br>")) : ""}
            ${keyframes ? row("Keyframes", `<span class="${keyframesTooLong ? "text-warning" : ""}" title="Measured over ${keyframes.windowSec} s of video about a minute after the publisher connected. Platforms need a keyframe at least every 4 s; 2 s is recommended.">${escapeHtml(keyframeSpec(keyframes))}</span>`) : ""}
        </div>
        ${issuesHtml}
        ${v ? "" : renderMediaProbeNotice(input, !options.noReprobe)}
        ${options.directSrt ? renderDirectSrtNotice(options.relayPort) : ""}
    `;
}

export function renderCompactMetaRow(
  items: Array<{
    label: string;
    labelTitle?: string;
    value: string | number | null | undefined;
    valueClass?: string;
    valueTitle?: string;
  }>,
  className = "",
): string {
  return `<div class="input-meta-row ${className}">${items
    .map(
      (item) =>
        `<span class="input-meta-item"><span class="input-meta-label"${
          item.labelTitle ? ` title="${escapeHtml(item.labelTitle)}"` : ""
        }>${item.label}</span><span class="input-meta-value${item.valueClass ? ` ${item.valueClass}` : ""}"${
          item.valueTitle ? ` title="${escapeHtml(item.valueTitle)}"` : ""
        }>${item.value == null ? "—" : escapeHtml(String(item.value))}</span></span>`,
    )
    .join("")}</div>`;
}
