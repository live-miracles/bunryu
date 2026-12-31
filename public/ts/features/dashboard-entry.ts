import type { OutputsFilter } from "../core/outputs-filter.ts";
import { state } from "../core/state.ts";
import { getUrlParam } from "../core/utils.ts";
import { copyConfig, pasteConfig } from "./config-copy.ts";
import { refreshDashboard, startDashboardRefresh } from "./dashboard.ts";
import {
  copyOutput,
  copyOutputs,
  logoutUser,
  onBackupToggle,
  onInputTypeChange,
  onOutAudioChange,
  onOutAudioReencodeToggle,
  onOutServerChange,
  onSinkKeyPaste,
  openAddOutput,
  openAddPipeline,
  openRecordingSettings,
  openSettings,
  pasteOutputIntoForm,
  pasteOutputs,
  resetSrtPassphraseBtn,
  saveBackupInputOption,
  showRecordingHistory,
  showSrsLogs,
  startAllOutputs,
  stopAllOutputs,
  submitGeneralSettingsForm,
  submitKeyVaultForm,
  submitOutputForm,
  submitPasswordForm,
  submitPipelineForm,
  submitRecordingSettings,
  syncSrtHostVisibility,
  toggleRecord,
} from "./editor.ts";
import {
  askDeleteMedia,
  cancelUpload,
  openMediaPreview,
  openRenameMedia,
  pickMediaFile,
  saveMediaRename,
  uploadPickedFile,
  withMediaView,
} from "./media.ts";
import { showPage } from "./navigation.ts";
import {
  addPipelineGroup,
  editPipelineGroup,
  removePipelineGroup,
  submitPipelineGroupForm,
} from "./pipeline-groups.ts";
import { stopCurrentPreview } from "./preview.ts";
import { setOutputsListFilter } from "./render.ts";
import { initSoundAlerts } from "./sound-alerts.ts";
import { downloadSupportBundle } from "./support-bundle.ts";
import { initTheme } from "./theme.ts";
import { showChosenVideoFormat } from "./video-input.ts";

declare global {
  interface Window {
    // Called from rendered views (status-view.ts, render.ts, editor.ts).
    openSrsLogsBtn: () => Promise<void>;
    editPipelineGroupBtn: (id: number) => void;
    removePipelineGroupBtn: (id: number) => Promise<void>;
    selectPipeline: (id: string | null) => void;
  }
}

startDashboardRefresh();

// Below xl the panels stack (under the list, or in one column beside it), so after picking a
// pipeline or a view, scroll its panel into view.
const stackedLayout = window.matchMedia("(max-width: 1279px)");
function showContentPanel(): void {
  if (!stackedLayout.matches) return;
  const panel = [
    "pipe-info-col",
    "overview-col",
    "status-col",
    "media-col",
    "srs-logs-col",
    "settings-col",
  ]
    .map((id) => document.getElementById(id))
    .find((el) => el && !el.classList.contains("hidden"));
  panel?.scrollIntoView({ block: "start" });
}

window.openSrsLogsBtn = async () => {
  showPage({ view: "logs" });
  await refreshDashboard();
  await showSrsLogs();
  showContentPanel();
};
window.editPipelineGroupBtn = (id) => editPipelineGroup(id);
window.removePipelineGroupBtn = (id) => removePipelineGroup(id);
window.selectPipeline = (id) => {
  showPage(id === null ? null : { pipeline: id });
  void refreshDashboard().then(showContentPanel);
};

// From a warning or error count to the Overview's Issues tab, at its tables: the charts above
// them fill the first screen.
async function openOverviewIssues(): Promise<void> {
  state.overviewFilter = "issues";
  showPage(null);
  await refreshDashboard();
  showContentPanel();
  document.getElementById("ov-lists")?.scrollIntoView();
}

async function openStatus(): Promise<void> {
  showPage({ view: "status" });
  await refreshDashboard();
  showContentPanel();
}

async function openMedia(): Promise<void> {
  showPage({ view: "media" });
  withMediaView();
  await refreshDashboard();
  showContentPanel();
}

async function openSettingsView(): Promise<void> {
  showPage({ view: "settings" });
  await refreshDashboard();
  openSettings();
  showContentPanel();
}

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

// Shows or masks a secret field; the button holds the two icons (shown, hidden).
function toggleSecret(input: HTMLInputElement, btn: HTMLElement): void {
  let show: boolean;
  if (input.hasAttribute("data-mask")) {
    // A text box masked by CSS (.secret-mask), so Chrome does not take it for a password.
    show = input.classList.contains("secret-mask");
    input.classList.toggle("secret-mask", !show);
  } else {
    show = input.type === "password";
    input.type = show ? "text" : "password";
  }
  btn.children[0].classList.toggle("hidden", show);
  btn.children[1].classList.toggle("hidden", !show);
}

// The static markup's controls name their action in a data attribute (data-click,
// data-input, data-change, data-paste); one listener per event type looks it up here.
// The Content-Security-Policy refuses inline handlers, so there are none.
type Handler = (el: HTMLElement, event: Event) => unknown;
const button = (el: HTMLElement) => el as HTMLButtonElement;

const CLICK: Record<string, Handler> = {
  "show-overview": () => window.selectPipeline(null),
  "show-issues": () => openOverviewIssues(),
  "open-status": () => openStatus(),
  "open-media": () => openMedia(),
  "media-upload": () => pickMediaFile(),
  "media-upload-cancel": () => cancelUpload(),
  "media-preview": (el) => openMediaPreview(el.dataset.name ?? ""),
  "media-rename": (el) => openRenameMedia(el.dataset.name ?? ""),
  "media-rename-save": () => saveMediaRename(),
  "media-delete": (el) => askDeleteMedia(el.dataset.name ?? ""),
  "open-settings": () => openSettingsView(),
  "open-logs": () => window.openSrsLogsBtn(),
  "refresh-logs": () => showSrsLogs(),
  "download-support-bundle": () => downloadSupportBundle(),
  "add-pipeline": () => openAddPipeline(),
  "pipeline-form": (el) => submitPipelineForm(button(el)),
  "add-pipeline-group": () => addPipelineGroup(),
  "pipeline-group-form": (el) => submitPipelineGroupForm(button(el)),
  "pipeline-record": (el) => {
    const id = getUrlParam("p");
    if (id) void toggleRecord(id, button(el));
  },
  "recording-settings": () => {
    const id = getUrlParam("p");
    if (id) openRecordingSettings(id);
  },
  "recording-form": (el) => submitRecordingSettings(button(el)),
  "recording-history": () => {
    const id = getUrlParam("p");
    if (id) void showRecordingHistory(id);
  },
  "add-output": () => {
    const id = getUrlParam("p");
    if (id) openAddOutput(id);
  },
  "output-form": (el) => submitOutputForm(button(el)),
  "output-copy": () => copyOutput(),
  "output-paste": () => pasteOutputIntoForm(),
  "outputs-copy": async () => {
    const id = getUrlParam("p");
    if (id) await copyOutputs(id);
  },
  "outputs-paste": async () => {
    const id = getUrlParam("p");
    const btn = byId<HTMLButtonElement>("outputs-paste-btn");
    if (id && btn) await pasteOutputs(id, btn);
  },
  "outputs-start-all": async () => {
    const id = getUrlParam("p");
    const btn = byId<HTMLButtonElement>("outputs-start-all-btn");
    if (id && btn) await startAllOutputs(id, btn);
  },
  "outputs-stop-all": async () => {
    const id = getUrlParam("p");
    const btn = byId<HTMLButtonElement>("outputs-stop-all-btn");
    if (id && btn) await stopAllOutputs(id, btn);
  },
  "outputs-filter": (el) =>
    setOutputsListFilter({
      filter: el.dataset.outputsFilter as OutputsFilter,
    }),
  "preview-toggle": () =>
    import("./preview.ts").then(({ togglePreview }) => togglePreview()),
  "preview-mute": () =>
    import("./preview.ts").then(({ togglePreviewMute }) => togglePreviewMute()),
  "preview-reload": () =>
    import("./preview.ts").then(({ reloadPreview }) => reloadPreview()),
  "preview-maximize": () =>
    import("./preview.ts").then(({ togglePreviewMaximize }) =>
      togglePreviewMaximize(),
    ),
  "settings-general-form": (el) => submitGeneralSettingsForm(button(el)),
  "settings-key-vault-form": (el) => submitKeyVaultForm(button(el)),
  "settings-password-form": (el) => submitPasswordForm(button(el)),
  "copy-config": () => copyConfig(),
  "paste-config": (el) => pasteConfig(button(el)),
  "reset-srt-passphrase": (el) => resetSrtPassphraseBtn(button(el)),
  logout: () => logoutUser(),
  "toggle-secret": (el) => {
    const input = byId<HTMLInputElement>(el.dataset.target ?? "");
    if (input) toggleSecret(input, el);
  },
};
const INPUT: Record<string, Handler> = {
  "outputs-search": (el) =>
    setOutputsListFilter({ search: (el as HTMLInputElement).value }),
};
const CHANGE: Record<string, Handler> = {
  "preview-track": () =>
    import("./preview.ts").then(({ previewTrackChange }) =>
      previewTrackChange(),
    ),
  "media-file": (el) => uploadPickedFile(el as HTMLInputElement),
  "media-preview-start": () =>
    import("./preview.ts").then(({ restartFilePreview }) =>
      restartFilePreview(),
    ),
  "srt-mode": () => syncSrtHostVisibility(),
  "pipeline-backup": () => onBackupToggle(),
  "pipeline-video": () => showChosenVideoFormat(),
  "pipeline-input-type": () => onInputTypeChange(),
  "settings-backup-input-option": (el) =>
    saveBackupInputOption(el as HTMLInputElement),
  "out-audio": () => onOutAudioChange(),
  "out-audio-reencode": () => onOutAudioReencodeToggle(),
  "out-server": (el) => onOutServerChange(el as HTMLSelectElement),
};
const PASTE: Record<string, Handler> = {
  "sink-key": (_el, event) => onSinkKeyPaste(event as ClipboardEvent),
};

function delegate(
  type: string,
  attribute: string,
  handlers: Record<string, Handler>,
): void {
  document.addEventListener(type, (event) => {
    const el = (event.target as Element | null)?.closest?.<HTMLElement>(
      `[${attribute}]`,
    );
    const name = el?.getAttribute(attribute) ?? "";
    // Own keys only: markup must not reach `constructor` or another Object.prototype member.
    if (el && Object.hasOwn(handlers, name)) void handlers[name](el, event);
  });
}
delegate("click", "data-click", CLICK);
delegate("input", "data-input", INPUT);
delegate("change", "data-change", CHANGE);
delegate("paste", "data-paste", PASTE);

// A field marked invalid is cleared as soon as it is edited (data-clear-error names the
// class; data-clear-error-also another field that goes with it, such as a confirmation).
for (const type of ["input", "change"]) {
  document.addEventListener(type, (event) => {
    const el = (event.target as Element | null)?.closest?.<HTMLElement>(
      "[data-clear-error]",
    );
    if (!el) return;
    const cls = el.dataset.clearError ?? "";
    el.classList.remove(cls);
    if (el.dataset.clearErrorAlso)
      byId(el.dataset.clearErrorAlso)?.classList.remove(cls);
  });
}
// Enter in a field marked data-enter presses the button it names.
document.addEventListener("keydown", (event) => {
  const el = (event.target as Element | null)?.closest?.<HTMLElement>(
    "[data-enter]",
  );
  if (!el || (event as KeyboardEvent).key !== "Enter") return;
  event.preventDefault();
  byId<HTMLButtonElement>(el.dataset.enter ?? "")?.click();
});
// Forms that only group fields are never submitted; their buttons act on click.
document.addEventListener("submit", (event) => {
  if ((event.target as Element).matches("form[data-no-submit]"))
    event.preventDefault();
});

initSoundAlerts();
initTheme();

// Fills the views that are filled once when opened, not on every poll. Settings and Logs would
// otherwise be an empty column on a page load that starts there (a bookmark, a reload) or when
// the browser's Back returns to one.
async function fillOpenView(): Promise<void> {
  const view = getUrlParam("view");
  if (view === "media") withMediaView();
  await refreshDashboard();
  if (view === "settings") openSettings();
  else if (view === "logs") await showSrsLogs();
}
const initialView = getUrlParam("view");
if (initialView === "settings" || initialView === "logs") void fillOpenView();

// Back and Forward. A dialog belongs to the page it was opened on, so it closes.
window.addEventListener("popstate", () => {
  void stopCurrentPreview();
  for (const dialog of document.querySelectorAll<HTMLDialogElement>(
    "dialog[open]",
  ))
    dialog.close();
  void fillOpenView().then(showContentPanel);
});
