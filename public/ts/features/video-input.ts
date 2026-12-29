import { getMedia, showError, updatePipelineVideo } from "../core/api.ts";
import { videoChangeConfirmation } from "../core/backup-input.ts";
import {
  formatClock,
  parseStartTime,
  videoChoices,
  videoFormatHtml,
} from "../core/media.ts";
import { state } from "../core/state.ts";
import { confirmDialog, escapeHtml } from "../core/utils.ts";
import type { MediaFile, PipelineView, VideoMode } from "../types.ts";

// The video input: chosen in the Add and Edit Pipeline dialog, under "Backup and video input",
// and shown on the pipeline's Video tab. The server keeps the rules (backup on, a change on air
// restarts the Switcher).

type VideoSettings = Pick<
  PipelineView,
  "video" | "videoMode" | "videoStartSec"
>;

const field = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

// "slate.mp4, played once from 00:01:05": a pipeline's video settings in words. A loop
// starts there too, then goes on from the beginning.
function describe(pipeline: PipelineView): string {
  if (pipeline.video === null) return "";
  const how = pipeline.videoMode === "loop" ? "looped" : "played once";
  const from =
    pipeline.videoStartSec > 0
      ? ` from ${formatClock(pipeline.videoStartSec)}`
      : "";
  return `${pipeline.video}, ${how}${from}`;
}

// The videos a listing was asked for, to probe them: a chosen video has no probe yet after
// a restart of the server, until a listing, a choice or a switch takes one.
const listedFor = new Set<string>();

// Shows the card on the Video tab of `pipeline`, and hides it elsewhere, with the video's
// format whenever one is chosen.
export function renderVideoCard(pipeline: PipelineView, shown: boolean): void {
  const card = document.getElementById("video-card");
  if (!card) return;
  card.classList.toggle("hidden", !shown);
  if (!shown) return;
  const summary = field("video-summary");
  const text = describe(pipeline);
  summary.textContent = text || "No video chosen. Choose one in Edit Pipeline.";
  summary.classList.toggle("text-muted", !text);
  const format = field("video-format");
  const html =
    pipeline.video === null ? "" : videoFormatHtml(pipeline.videoProbe);
  format.innerHTML = html;
  format.classList.toggle("hidden", !html);
  const video = pipeline.video;
  if (
    video &&
    !pipeline.videoProbe &&
    !pipeline.videoMissing &&
    !listedFor.has(video)
  ) {
    listedFor.add(video);
    void getMedia();
  }
}

// ── The dialog's fields ───────────────────────────────

// The media folder as last listed into the video field.
let listed: readonly MediaFile[] = [];

// The chosen video's format below the field, when the dialog opens and on every choice.
export function showChosenVideoFormat(): void {
  const name = field<HTMLSelectElement>("pipe-video-file").value;
  const html = videoFormatHtml(listed.find((f) => f.name === name) ?? null);
  const format = field("pipe-video-format");
  format.innerHTML = html;
  format.classList.toggle("hidden", !html);
  field("pipe-video-file").title = name;
}

function fillVideoOptions(
  files: readonly MediaFile[] | null,
  chosen: string | null,
): void {
  const select = field<HTMLSelectElement>("pipe-video-file");
  const none = files === null ? "Loading the media folder…" : "No video";
  select.innerHTML =
    `<option value="">${none}</option>` +
    videoChoices(files ?? [], chosen)
      .map(
        (c) =>
          `<option value="${escapeHtml(c.name)}">${escapeHtml(c.label)}</option>`,
      )
      .join("");
  select.value = chosen ?? "";
  listed = files ?? [];
  showChosenVideoFormat();
}

// Fills the fields with a pipeline's settings (none for a new pipeline), then lists the media
// folder into the video field: a video may have been uploaded since the last time.
export function fillVideoFields(pipeline: PipelineView | null): void {
  const chosen = pipeline?.video ?? null;
  const mode = pipeline?.videoMode ?? "loop";
  field<HTMLSelectElement>("pipe-video-mode").value = mode;
  const start = field<HTMLInputElement>("pipe-video-start");
  start.classList.remove("input-error");
  start.value =
    pipeline && pipeline.videoStartSec > 0
      ? formatClock(pipeline.videoStartSec)
      : "";
  fillVideoOptions(null, chosen);
  const select = field<HTMLSelectElement>("pipe-video-file");
  void getMedia().then((data) => {
    // Not over a choice made while the folder was being read.
    if (data && select.value === (chosen ?? ""))
      fillVideoOptions(data.files, chosen);
  });
}

// The fields show with the Backup and video input toggle.
export function showVideoFields(shown: boolean): void {
  const fields = field("pipe-video-fields");
  fields.classList.toggle("hidden", !shown);
  fields.classList.toggle("flex", shown);
}

// The fields' settings, or null (with the field marked) when the start time is not one.
export function readVideoFields(): VideoSettings | null {
  const videoMode: VideoMode =
    field<HTMLSelectElement>("pipe-video-mode").value === "once"
      ? "once"
      : "loop";
  const start = field<HTMLInputElement>("pipe-video-start");
  const videoStartSec = parseStartTime(start.value);
  if (videoStartSec === null) {
    start.classList.add("input-error");
    showError("Write the start time as hh:mm:ss, mm:ss or seconds");
    return null;
  }
  const video = field<HTMLSelectElement>("pipe-video-file").value || null;
  return { video, videoMode, videoStartSec };
}

// Saves the video settings of a saved pipeline (`name`: its name now, after a rename) when
// they changed, asking first when the change restarts the outputs (a video of another format
// on air). False when it was refused or not confirmed: the dialog stays open.
export async function saveVideoSettings(
  id: string,
  name: string,
  settings: VideoSettings,
): Promise<boolean> {
  const pipeline = state.pipelines.find((p) => p.id === id);
  const before = pipeline ?? {
    video: null,
    videoMode: "loop",
    videoStartSec: 0,
  };
  if (
    before.video === settings.video &&
    before.videoMode === settings.videoMode &&
    before.videoStartSec === settings.videoStartSec
  )
    return true;
  const answer = await updatePipelineVideo(id, name, settings, false);
  if (answer === "switched") return true;
  if (
    answer === "needs-confirmation" &&
    pipeline &&
    (await confirmDialog(videoChangeConfirmation(pipeline)))
  )
    return (await updatePipelineVideo(id, name, settings, true)) === "switched";
  return false;
}
