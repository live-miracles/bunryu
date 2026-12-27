import { inputTabView, shownInput } from "../core/backup-input.ts";
import type { OutputsFilter } from "../core/outputs-filter.ts";
import { state } from "../core/state.ts";
import { getUrlParam, setUrlParam } from "../core/utils.ts";
import type { PipelineInput } from "../types.ts";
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
  openSettings,
  pasteOutputIntoForm,
  pasteOutputs,
  resetSrtPassphraseBtn,
  saveBackupInputOption,
  showSrsLogs,
  startAllOutputs,
  stopAllOutputs,
  submitGeneralSettingsForm,
  submitKeyVaultForm,
  submitOutputForm,
  submitPasswordForm,
  submitPipelineForm,
  syncSrtHostVisibility,
} from "./editor.ts";
import {
  addPipelineGroup,
  editPipelineGroup,
  removePipelineGroup,
  submitPipelineGroupForm,
} from "./pipeline-groups.ts";
import { setOutputsListFilter } from "./render.ts";
import { initSoundAlerts } from "./sound-alerts.ts";
import { downloadSupportBundle } from "./support-bundle.ts";
import { initTheme } from "./theme.ts";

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
    "srs-logs-col",
    "settings-col",
  ]
    .map((id) => document.getElementById(id))
    .find((el) => el && !el.classList.contains("hidden"));
  panel?.scrollIntoView({ block: "start" });
}

window.openSrsLogsBtn = async () => {
  void import("./preview.ts").then(({ stopCurrentPreview }) =>
    stopCurrentPreview(),
  );
  setUrlParam("p", null);
  setUrlParam("view", "logs");
  await refreshDashboard();
  await showSrsLogs();
  showContentPanel();
};
window.editPipelineGroupBtn = (id) => editPipelineGroup(id);
window.removePipelineGroupBtn = (id) => removePipelineGroup(id);
window.selectPipeline = (id) => {
  void import("./preview.ts").then(({ stopCurrentPreview }) =>
    stopCurrentPreview(),
  );
  setUrlParam("p", id);
  setUrlParam("view", null);
  void refreshDashboard().then(showContentPanel);
};

async function openStatus(): Promise<void> {
  void import("./preview.ts").then(({ stopCurrentPreview }) =>
    stopCurrentPreview(),
  );
  setUrlParam("p", null);
  setUrlParam("view", "status");
  await refreshDashboard();
  showContentPanel();
}

async function openSettingsView(): Promise<void> {
  void import("./preview.ts").then(({ stopCurrentPreview }) =>
    stopCurrentPreview(),
  );
  setUrlParam("p", null);
  setUrlParam("view", "settings");
  await refreshDashboard();
  openSettings();
  showContentPanel();
}

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

// The input of a pipeline with backup on that its open tab shows; null without backup.
function openInput(id: string): PipelineInput | null {
  const pipeline = state.pipelines.find((p) => p.id === id);
  return pipeline?.backup
    ? shownInput(pipeline, state.inputTabs.get(id))
    : null;
}

async function togglePreview(): Promise<void> {
  const {
    getPreviewPipelineId,
    stopCurrentPreview,
    attachHls,
    setPreviewStarting,
    endPreviewStarting,
    isPreviewStarting,
    syncPreviewControls,
  } = await import("./preview.ts");
  if (isPreviewStarting()) return;
  if (getPreviewPipelineId()) {
    stopCurrentPreview();
    return;
  }
  const id = getUrlParam("p");
  if (!id) return;
  setPreviewStarting();
  const { startPreview, stopPreview } = await import("../core/api.ts");
  const pipeline = state.pipelines.find((p) => p.id === id);
  // The tab open on a pipeline with backup on is the input to show; none otherwise.
  const input = openInput(id);
  // The tab's own media, not the pipeline's (which is the on-air input's).
  const shown = pipeline && input ? inputTabView(pipeline, input) : pipeline;
  // The server accepts at most 50; a publisher can advertise more.
  const audioTrackCount = Math.min(
    50,
    Math.max(1, shown?.input.audioTracks.length ?? 1),
  );
  const result = await startPreview(id, audioTrackCount, input);
  endPreviewStarting();
  if (result?.hlsUrl && (getUrlParam("p") !== id || openInput(id) !== input)) {
    // The user moved to another pipeline, or another tab, while this one was starting, and
    // stopCurrentPreview() had nothing to stop yet: stop it here instead of
    // showing its video under the other one's name.
    void stopPreview(id);
    syncPreviewControls(false);
  } else if (result?.hlsUrl) {
    attachHls(id, result.hlsUrl, input);
  } else {
    syncPreviewControls(false);
  }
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
  // From the sidebar's warning/error count badges to the overview with the "Issues"
  // filter active, so a red badge is one click from the failing rows.
  "show-issues": () => {
    state.overviewFilter = "issues";
    window.selectPipeline(null);
  },
  "open-status": () => openStatus(),
  "open-settings": () => openSettingsView(),
  "open-logs": () => window.openSrsLogsBtn(),
  "refresh-logs": () => showSrsLogs(),
  "download-support-bundle": () => downloadSupportBundle(),
  "add-pipeline": () => openAddPipeline(),
  "pipeline-form": (el) => submitPipelineForm(button(el)),
  "add-pipeline-group": () => addPipelineGroup(),
  "pipeline-group-form": (el) => submitPipelineGroupForm(button(el)),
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
  "preview-toggle": () => togglePreview(),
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
  "srt-mode": () => syncSrtHostVisibility(),
  "pipeline-backup": () => onBackupToggle(),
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

// A page load can start directly on ?view=settings or ?view=logs (bookmark,
// reload). Those views are otherwise only populated when the user clicks the
// corresponding navbar button, so without this they'd render as an empty
// column until that click happens.
void (async () => {
  const initialView = getUrlParam("view");
  if (initialView !== "settings" && initialView !== "logs") return;
  await refreshDashboard();
  if (initialView === "settings") openSettings();
  else await showSrsLogs();
})();
