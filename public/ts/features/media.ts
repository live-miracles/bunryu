import {
  cancelMediaUpload,
  deleteMedia,
  getMedia,
  putMediaChunk,
  renameMedia,
  showError,
} from "../core/api.ts";
import {
  formatLength,
  formatLines,
  mediaFilePath,
  middleEllipsisHtml,
  uploadStep,
} from "../core/media.ts";
import {
  confirmDialog,
  dialogCloser,
  escapeHtml,
  formatBytes,
  formatLocalDateTime,
  setHtmlKeepScroll,
} from "../core/utils.ts";
import type { MediaData, MediaFile } from "../types.ts";
import {
  ICON_DOWNLOAD,
  ICON_PENCIL,
  ICON_PLAY,
  ICON_TRASH,
} from "./output-badges.ts";
import { setPreviewFile } from "./preview.ts";

// The server's largest chunk (src/utils/mediaFolder.ts).
const CHUNK_BYTES = 32 * 1024 * 1024;
const CHUNK_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2000;
// How old the list may be while the view is open: files also arrive over SSH.
const REFRESH_MS = 15_000;

let data: MediaData | null = null;
let loadedAt = 0;
let loading: Promise<void> | null = null;
let tableHtml = "";
let upload: AbortController | null = null;

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function load(): Promise<void> {
  loading ??= getMedia()
    .then((result) => {
      loadedAt = Date.now();
      if (result) data = result;
      draw();
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

// After a change: a listing already on its way may be from before it.
async function reload(): Promise<void> {
  await loading;
  await load();
}

// The view is being opened: its next render fetches.
export function withMediaView(): void {
  loadedAt = 0;
}

// Called by every render of the dashboard while the view is open.
export function renderMediaView(): void {
  draw();
  if (Date.now() - loadedAt > REFRESH_MS) void load();
}

function summaryCell(file: MediaFile): string {
  if (!file.video) return '<span class="text-muted">not a video</span>';
  if (!file.probe) {
    return `<span class="badge badge-sm badge-warning" title="${escapeHtml(file.probeError ?? "")}">unreadable</span>`;
  }
  return formatLines(file.probe)
    .map((line) => `<div>${escapeHtml(line)}</div>`)
    .join("");
}

// Square icon buttons, as on the Overview and the output cards; the name goes in the label.
function iconButton(
  action: string,
  icon: string,
  label: string,
  name: string,
  extra = "",
): string {
  return `<button type="button" class="btn btn-xs btn-square btn-ghost ${extra}" data-click="${action}" data-name="${escapeHtml(name)}" title="${label}" aria-label="${label} ${escapeHtml(name)}">${icon}</button>`;
}

// Holds the place of an action a file does not have, so the icons line up from row to row.
const NO_ACTION =
  '<span class="btn btn-xs btn-square btn-ghost invisible" aria-hidden="true"></span>';

function actions(file: MediaFile): string {
  const { name } = file;
  return [
    file.probe
      ? iconButton("media-preview", ICON_PLAY, "Preview", name)
      : NO_ACTION,
    file.recording
      ? NO_ACTION
      : `<a class="btn btn-xs btn-square btn-ghost" href="${escapeHtml(mediaFilePath(name))}" download title="Download" aria-label="Download ${escapeHtml(name)}">${ICON_DOWNLOAD}</a>`,
    iconButton("media-rename", ICON_PENCIL, "Rename", name),
    iconButton("media-delete", ICON_TRASH, "Delete", name, "text-error"),
  ].join("");
}

function recordingBadge(file: MediaFile): string {
  return file.recording
    ? '<span class="badge badge-xs badge-error shrink-0">Recording</span>'
    : "";
}

function pipelineNames(file: MediaFile): string {
  return file.pipelines.map((p) => escapeHtml(p.name)).join(", ");
}

function row(file: MediaFile): string {
  return `<tr>
    <td class="w-full max-w-0 min-w-48 font-medium"><div class="flex items-center gap-1.5">${middleEllipsisHtml(file.name)}${recordingBadge(file)}</div></td>
    <td class="text-right whitespace-nowrap tabular-nums">${formatBytes(file.size)}</td>
    <td class="text-right tabular-nums">${file.video ? formatLength(file.durationSec) : "—"}</td>
    <td class="whitespace-nowrap">${summaryCell(file)}</td>
    <td class="text-muted whitespace-nowrap">${escapeHtml(formatLocalDateTime(file.modifiedAt))}</td>
    <td>${pipelineNames(file)}</td>
    <td><div class="flex items-center justify-end gap-0.5">${actions(file)}</div></td>
  </tr>`;
}

// On a phone, where the table's columns do not fit: one card per file.
function card(file: MediaFile): string {
  const facts = [
    formatBytes(file.size),
    file.video ? formatLength(file.durationSec) : "",
    escapeHtml(formatLocalDateTime(file.modifiedAt)),
  ].filter(Boolean);
  const used = file.pipelines.length
    ? `<div class="text-muted text-xs">Used by ${pipelineNames(file)}</div>`
    : "";
  return `<li class="border-base-content/10 flex flex-col gap-0.5 border-b py-2 last:border-b-0">
    <div class="flex items-start gap-2">
      <div class="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-medium">${middleEllipsisHtml(file.name)}${recordingBadge(file)}</div>
      <div class="-my-0.5 flex shrink-0 items-center gap-0.5">${actions(file)}</div>
    </div>
    <div class="text-muted text-xs tabular-nums">${facts.join(" · ")}</div>
    <div class="text-xs">${summaryCell(file)}</div>
    ${used}
  </li>`;
}

function draw(): void {
  const button = element<HTMLButtonElement>("media-upload-btn");
  button.disabled = upload !== null || !!data?.uploadsRefused;
  if (!data) return;
  const disk =
    data.diskUsedPercent === null
      ? ""
      : `Disk ${Math.floor(data.diskUsedPercent)}% used`;
  element("media-note").textContent = data.uploadsRefused
    ? `${disk}: uploads are refused until space is freed`
    : disk;
  const html = data.files.length
    ? `<table class="table table-sm max-lg:hidden">
        <thead><tr><th>Name</th><th class="text-right">Size</th><th class="text-right">Length</th><th>Format</th><th>Date</th><th>Pipelines</th><th><span class="sr-only">Actions</span></th></tr></thead>
        <tbody>${data.files.map(row).join("")}</tbody>
      </table>
      <ul class="lg:hidden">${data.files.map(card).join("")}</ul>`
    : '<p class="text-muted text-sm">No videos yet. Upload a .ts, .mp4, .mov or .mkv file.</p>';
  // Only on a change, so a poll does not pull a button from under the pointer.
  if (html === tableHtml) return;
  tableHtml = html;
  setHtmlKeepScroll(element("media-table"), html);
}

// ── Upload ────────────────────────────────────────────

export function pickMediaFile(): void {
  element<HTMLInputElement>("media-file-input").click();
}

export function cancelUpload(): void {
  upload?.abort();
}

function showProgress(file: File | null, sent: number): void {
  const row = element("media-upload-row");
  row.classList.toggle("hidden", !file);
  row.classList.toggle("flex", !!file);
  if (!file) return;
  const share = Math.min(1, sent / file.size);
  element("media-upload-name").textContent = file.name;
  element<HTMLProgressElement>("media-upload-progress").value = share;
  element("media-upload-percent").textContent =
    `${Math.floor(share * 100)}% of ${formatBytes(file.size)}`;
}

// Leaving the page ends the upload, so the browser asks first.
function warnOnLeave(event: BeforeUnloadEvent): void {
  event.preventDefault();
}

// The reason the upload failed, or null when it is complete or was cancelled.
async function sendChunks(
  file: File,
  signal: AbortSignal,
): Promise<string | null> {
  let offset = 0;
  while (offset < file.size) {
    const chunk = file.slice(offset, offset + CHUNK_BYTES);
    for (let attempt = 1; ; attempt++) {
      const answer = await putMediaChunk(
        file.name,
        offset,
        file.size,
        chunk,
        (sent) => showProgress(file, offset + sent),
        signal,
      );
      if (signal.aborted) return null;
      const step = uploadStep(answer.status, answer.have, offset, chunk.size);
      if (step === "next") break;
      if (step === "retry" && attempt < CHUNK_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        continue;
      }
      // The last chunk's answer got lost: the file is there under its name.
      if (attempt > 1 && offset + chunk.size === file.size) {
        const listed = await getMedia();
        if (
          listed?.files.some(
            (f) => f.name === file.name && f.size === file.size,
          )
        ) {
          return null;
        }
      }
      return answer.error ?? `HTTP ${answer.status || "no answer"}`;
    }
    offset += chunk.size;
  }
  return null;
}

export async function uploadPickedFile(input: HTMLInputElement): Promise<void> {
  const file = input.files?.[0];
  // So picking the same file again is a change too.
  input.value = "";
  if (!file || upload) return;
  // Said before the first chunk is sent; the server checks again.
  if (data?.files.some((f) => f.name === file.name)) {
    showError(`${file.name} is already on the server`);
    return;
  }
  if (file.size === 0) {
    showError(`${file.name} is empty`);
    return;
  }
  const controller = new AbortController();
  upload = controller;
  window.addEventListener("beforeunload", warnOnLeave);
  showProgress(file, 0);
  draw();
  try {
    const error = await sendChunks(file, controller.signal);
    if (error || controller.signal.aborted) {
      // Removes the server's partial copy, when there is one.
      await cancelMediaUpload(file.name);
    }
    if (error) showError(`Upload failed: ${error}`);
  } finally {
    upload = null;
    window.removeEventListener("beforeunload", warnOnLeave);
    showProgress(null, 0);
    await reload();
  }
}

// ── Rename, delete, preview ───────────────────────────

let renaming = "";

export function openRenameMedia(name: string): void {
  renaming = name;
  const input = element<HTMLInputElement>("media-rename-input");
  input.value = name;
  element<HTMLDialogElement>("media-rename-modal").showModal();
  // The name without its extension, ready to type over.
  const dot = name.lastIndexOf(".");
  input.setSelectionRange(0, dot > 0 ? dot : name.length);
  input.focus();
}

export async function saveMediaRename(): Promise<void> {
  const name = element<HTMLInputElement>("media-rename-input").value;
  const closeDialog = dialogCloser(element("media-rename-modal"));
  if (name !== renaming && !(await renameMedia(renaming, name))) return;
  closeDialog();
  await reload();
}

export async function askDeleteMedia(name: string): Promise<void> {
  const users = data?.files.find((f) => f.name === name)?.pipelines ?? [];
  const used = users.length
    ? `\n\nUsed by ${users.map((p) => p.name).join(", ")}, which will show "video missing".`
    : "";
  const confirmed = await confirmDialog({
    title: "Delete video?",
    message: `${name} is removed from the server.${used}`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!confirmed) return;
  await deleteMedia(name);
  await reload();
}

export function openMediaPreview(name: string): void {
  const file = data?.files.find((f) => f.name === name);
  const section = element("preview-section");
  const home = section.parentElement;
  const next = section.nextSibling;
  const dialog = element<HTMLDialogElement>("media-preview-modal");
  if (!file?.probe || !home || dialog.open) return;

  element("media-preview-title").textContent = name;
  element<HTMLInputElement>("media-preview-start").value = "";
  // The one player of the dashboard: its audio graph is tied to its video element.
  element("media-preview-host").append(section);
  section.classList.remove("hidden");
  setPreviewFile({ name, audioTracks: file.probe.audioTracks });
  dialog.addEventListener(
    "close",
    () => {
      setPreviewFile(null);
      section.classList.add("hidden");
      home.insertBefore(section, next);
    },
    { once: true },
  );
  dialog.showModal();
  void import("./preview.ts").then(({ togglePreview }) => togglePreview());
}
