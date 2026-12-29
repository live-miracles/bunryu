import { getMedia, showError, updatePipelineVideo } from "../core/api.ts";
import { videoChangeConfirmation } from "../core/backup-input.ts";
import { formatClock, parseStartTime, videoChoices } from "../core/media.ts";
import { state } from "../core/state.ts";
import { confirmDialog, escapeHtml } from "../core/utils.ts";
import type { MediaFile, PipelineView, VideoMode } from "../types.ts";

// The Video tab's settings card: which video of the media folder the pipeline's video input
// plays, and how. A change is saved at once (the pipeline update route); the server keeps the
// rules (backup on, no start time with Loop, a change on air restarts the Switcher).

// The media folder's files, read when the card opens; null before the first answer.
let media: MediaFile[] | null = null;
let loading = false;
// The pipeline the card shows, and whether it was shown at the last render.
let shownId: string | null = null;
// A save this page sent and has no answer to yet: the fields keep what was picked.
let saving = false;

const field = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T | null;

async function loadMedia(): Promise<void> {
  if (loading) return;
  loading = true;
  try {
    const data = await getMedia();
    if (data) media = data.files;
  } finally {
    loading = false;
  }
  const pipeline = state.pipelines.find((p) => p.id === shownId);
  if (pipeline) fillFields(pipeline);
}

function showStart(mode: string): void {
  const wrap = field("video-start-wrap");
  wrap?.classList.toggle("hidden", mode !== "once");
  wrap?.classList.toggle("flex", mode === "once");
}

function fillFields(pipeline: PipelineView): void {
  const file = field<HTMLSelectElement>("video-file");
  const mode = field<HTMLSelectElement>("video-mode");
  const start = field<HTMLInputElement>("video-start");
  if (!file || !mode || !start || saving) return;
  const choices = videoChoices(media ?? [], pipeline.video);
  const none = media === null ? "Loading the media folder…" : "No video";
  const options =
    `<option value="">${none}</option>` +
    choices
      .map(
        (c) =>
          `<option value="${escapeHtml(c.name)}">${escapeHtml(c.label)}</option>`,
      )
      .join("");
  // Rebuilt only when it changes, so an open list is not closed by a poll.
  if (file.dataset.options !== options) {
    file.innerHTML = options;
    file.dataset.options = options;
  }
  file.value = pipeline.video ?? "";
  mode.value = pipeline.videoMode;
  // Not while it is being typed in.
  if (document.activeElement !== start)
    start.value =
      pipeline.videoStartSec > 0 ? formatClock(pipeline.videoStartSec) : "";
  showStart(pipeline.videoMode);
}

// Shows the card on the Video tab of `pipeline`, and hides it elsewhere.
export function renderVideoCard(pipeline: PipelineView, shown: boolean): void {
  const card = field("video-card");
  if (!card) return;
  card.classList.toggle("hidden", !shown);
  if (!shown) {
    shownId = null;
    return;
  }
  // Opening the tab reads the folder again: a video may have been uploaded since.
  if (shownId !== pipeline.id) void loadMedia();
  shownId = pipeline.id;
  fillFields(pipeline);
}

// One of the card's fields changed: saves the three settings.
export async function saveVideoSettings(): Promise<void> {
  const pipeline = state.pipelines.find((p) => p.id === shownId);
  const file = field<HTMLSelectElement>("video-file");
  const mode = field<HTMLSelectElement>("video-mode");
  const start = field<HTMLInputElement>("video-start");
  if (!pipeline || !file || !mode || !start || saving) return;
  const videoMode: VideoMode = mode.value === "once" ? "once" : "loop";
  showStart(videoMode);
  const videoStartSec = videoMode === "once" ? parseStartTime(start.value) : 0;
  if (videoStartSec === null) {
    start.classList.add("input-error");
    showError("Write the start time as hh:mm:ss, mm:ss or seconds");
    return;
  }
  const settings = { video: file.value || null, videoMode, videoStartSec };
  saving = true;
  try {
    const answer = await updatePipelineVideo(
      pipeline.id,
      pipeline.name,
      settings,
      false,
    );
    if (
      answer === "needs-confirmation" &&
      (await confirmDialog(videoChangeConfirmation(pipeline)))
    )
      await updatePipelineVideo(pipeline.id, pipeline.name, settings, true);
  } finally {
    saving = false;
    const { refreshAfterMutation } = await import("./dashboard.ts");
    await refreshAfterMutation();
  }
}
