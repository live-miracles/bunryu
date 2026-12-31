import { ansiLineToHtml } from "../core/ansi.ts";
import * as api from "../core/api.ts";
import {
  AUDIO_BITRATES,
  adjustedAudioEncoding,
  channelChoices,
  joinAudioEncoding,
  splitAudioEncoding,
  takesChannel,
  trackChoices,
} from "../core/audio-encoding.ts";
import {
  backupFormState,
  inputTabView,
  inputTitle,
  inputTypesNote,
  inputTypesOf,
  restartConfirmation,
  switchConfirmation,
} from "../core/backup-input.ts";
import { inputSettingsOf } from "../core/config-payload.ts";
import {
  detectServer,
  isDestinationUrl,
  isRestreamServer,
  isSrtServer,
  restreamChoices,
  restreamOptions,
  SERVERS,
  type ServerId,
  serverById,
} from "../core/destination.ts";
import { eventsForDisplay, summarizeEventMessage } from "../core/events.ts";
import {
  addOutputForm,
  submitOutputForm as buildOutputSubmission,
  editOutputForm,
  type OutputFormInit,
  type OutputFormValues,
  saveLabel,
} from "../core/output-form.ts";
import {
  completeOutputs,
  outputsToCopy,
  parseOutputsPayload,
  parseSingleOutputPayload,
  pasteResultMessage,
  splitNewOutputs,
  withPastedAudio,
} from "../core/output-payload.ts";
import { pipelineBusyHint } from "../core/pipeline.ts";
import { pipelineSections } from "../core/pipeline-sections.ts";
import { parseSplitMinutes } from "../core/recording.ts";
import { parseSrtUrl, type SrtFormValues } from "../core/srt.ts";
import { state, videoEncodings } from "../core/state.ts";
import {
  confirmDialog,
  copyText,
  dialogCloser,
  escapeHtml,
  flashSaveSuccess,
  formatBytes,
  formatLocalDateTime,
  getUrlParam,
  readClipboard,
  showNotice,
  withBusy,
} from "../core/utils.ts";
import type {
  ActivityEvent,
  InputProtocol,
  InputSettings,
  OnAirInput,
  OutputView,
  PipelineLog,
  PipelineView,
  ServerLogTail,
  SrsLogsData,
} from "../types.ts";
import { refreshAfterMutation } from "./dashboard.ts";
import { refreshKeyVaultStatus } from "./key-vault-status.ts";
import { showPage } from "./navigation.ts";
import { ICON_COPY } from "./output-badges.ts";
import { renderPipelines, renderSrtPassphraseReset } from "./render.ts";
import { noteRestart, switcherRestartKey } from "./restart-lock.ts";
import {
  fillVideoFields,
  readVideoFields,
  saveVideoSettings,
  showVideoFields,
} from "./video-input.ts";

export { showSrtBondingDetails } from "./srt-bonding-details.ts";

// ── Settings ──────────────────────────────────────────

export function openSettings(): void {
  const current = state.config.serverName ?? "Bunryu";
  (
    document.getElementById("settings-server-name-input") as HTMLInputElement
  ).value = current;
  (
    document.getElementById("settings-public-host-input") as HTMLInputElement
  ).value = state.config.publicHost ?? "";
  (
    document.getElementById("settings-backup-input-option") as HTMLInputElement
  ).checked = state.config.backupInputOption !== false;
  renderKeyVaultForm();
  void refreshKeyVaultStatus();
  (
    document.getElementById("current-password-input") as HTMLInputElement
  ).value = "";
  (document.getElementById("new-password-input") as HTMLInputElement).value =
    "";
  (
    document.getElementById("confirm-password-input") as HTMLInputElement
  ).value = "";
  (
    document.getElementById("confirm-password-input") as HTMLInputElement
  ).classList.remove("input-error");
  renderSrtPassphraseReset();
  void api.getVersion().then((v) => {
    if (!v) return;
    (document.getElementById("v-app") as HTMLElement).textContent = `v${v.app}`;
    // "<date> <time> <id> <subject>": the date and id on one line, the subject (which can
    // be long) on a second line that ends in an ellipsis; the tooltip has it all.
    const commit = /^(?:(\d{4}-\d\d-\d\d \d\d:\d\d) )?(\S+)(?: (.+))?$/.exec(
      v.commit,
    );
    (document.getElementById("v-commit") as HTMLElement).textContent = commit
      ? [commit[1], commit[2]].filter(Boolean).join(" ")
      : v.commit;
    (document.getElementById("v-commit-message") as HTMLElement).textContent =
      commit?.[3] ?? "";
    (document.getElementById("v-commit-cell") as HTMLElement).title = v.commit;
    (document.getElementById("v-srs") as HTMLElement).textContent = v.srs;
    (document.getElementById("v-relay") as HTMLElement).textContent =
      v.srtRelay;
    (document.getElementById("v-ffmpeg") as HTMLElement).textContent = v.ffmpeg;
    (document.getElementById("v-node") as HTMLElement).textContent = v.node;
    (document.getElementById("v-os") as HTMLElement).textContent = v.os;
    (document.getElementById("v-kernel") as HTMLElement).textContent = v.kernel;
    const cap = (bytes: number | null) =>
      bytes == null ? "—" : formatBytes(bytes);
    (document.getElementById("v-udp-cap") as HTMLElement).textContent =
      v.rmemMaxBytes === v.wmemMaxBytes
        ? cap(v.rmemMaxBytes)
        : `${cap(v.rmemMaxBytes)} recv · ${cap(v.wmemMaxBytes)} send`;
    // Shown after the core count; omitted when the platform doesn't report a model.
    (document.getElementById("v-cpu-model") as HTMLElement).textContent =
      v.cpuModel && v.cpuModel !== "unknown" ? ` · ${v.cpuModel}` : "";
  });
}

// Saves the toggle as it is flipped, and flips it back when the save fails.
export async function saveBackupInputOption(
  box: HTMLInputElement,
): Promise<void> {
  box.disabled = true;
  const result = await api.updateBackupInputOption(box.checked);
  box.disabled = false;
  if (!result) {
    box.checked = !box.checked;
    return;
  }
  state.config.backupInputOption = result.backupInputOption;
  await refreshAfterMutation();
}

export async function submitGeneralSettingsForm(
  btn?: HTMLButtonElement,
): Promise<void> {
  const name = (
    document.getElementById("settings-server-name-input") as HTMLInputElement
  ).value.trim();
  const publicHost = (
    document.getElementById("settings-public-host-input") as HTMLInputElement
  ).value.trim();
  const nameEl = document.getElementById(
    "settings-server-name-input",
  ) as HTMLInputElement;
  nameEl.classList.toggle("input-error", !name);
  if (!name) {
    api.showError("Server name is required.");
    return;
  }

  await withBusy(btn, async () => {
    const result = await api.updateGeneralSettings(name, publicHost);
    if (!result) return;

    const el = document.getElementById("server-name-display");
    if (el) el.textContent = name;
    document.title = name;
    await refreshAfterMutation();
    flashSaveSuccess("settings-general-save-success");
  });
}

// The Key Vault fields as saved. The secret is never sent back, so its box only says
// whether one is saved.
function renderKeyVaultForm(): void {
  const saved = state.config.keyVault ?? null;
  const input = (id: string) => document.getElementById(id) as HTMLInputElement;
  input("settings-key-vault-url-input").value = saved?.url ?? "";
  const secret = input("settings-key-vault-secret-input");
  secret.value = "";
  secret.placeholder = saved?.secretSet
    ? "•••••••• saved (type a new one to replace it)"
    : "";
  setKeyVaultResult("");
}

function setKeyVaultResult(message: string, isError = false): void {
  const el = document.getElementById("settings-key-vault-result");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("text-error", isError);
}

export async function submitKeyVaultForm(
  btn?: HTMLButtonElement,
): Promise<void> {
  const input = (id: string) => document.getElementById(id) as HTMLInputElement;
  const url = input("settings-key-vault-url-input").value.trim();
  const secret = input("settings-key-vault-secret-input").value.trim();
  for (const id of [
    "settings-key-vault-url-input",
    "settings-key-vault-secret-input",
  ]) {
    input(id).classList.remove("input-error");
  }

  await withBusy(btn, async () => {
    const result = await api.updateKeyVaultSettings({ url, secret });
    if (!result) return;
    await refreshAfterMutation();
    renderKeyVaultForm();
    setKeyVaultResult(
      result.keyVault
        ? "Saved. A report is sent now."
        : "Saved. Reports are off.",
    );
    flashSaveSuccess("settings-key-vault-save-success");
  });
}

export async function submitPasswordForm(
  btn?: HTMLButtonElement,
): Promise<void> {
  const currentPw = (
    document.getElementById("current-password-input") as HTMLInputElement
  ).value;
  const newPw = (
    document.getElementById("new-password-input") as HTMLInputElement
  ).value;
  const confirmPw = (
    document.getElementById("confirm-password-input") as HTMLInputElement
  ).value;
  const confirmEl = document.getElementById(
    "confirm-password-input",
  ) as HTMLInputElement;

  const currentEl = document.getElementById(
    "current-password-input",
  ) as HTMLInputElement;
  const newEl = document.getElementById(
    "new-password-input",
  ) as HTMLInputElement;
  for (const el of [currentEl, newEl, confirmEl])
    el.classList.remove("input-error");
  const problem = !currentPw
    ? { el: currentEl, message: "Enter your current password." }
    : !newPw
      ? { el: newEl, message: "Enter a new password." }
      : newPw !== confirmPw
        ? { el: confirmEl, message: "The new passwords do not match." }
        : null;
  if (problem) {
    problem.el.classList.add("input-error");
    api.showError(problem.message);
    return;
  }

  await withBusy(btn, async () => {
    const result = await api.changePassword(currentPw, newPw);
    if (!result) return;
    (
      document.getElementById("current-password-input") as HTMLInputElement
    ).value = "";
    (document.getElementById("new-password-input") as HTMLInputElement).value =
      "";
    (
      document.getElementById("confirm-password-input") as HTMLInputElement
    ).value = "";
    flashSaveSuccess("settings-password-save-success");
  });
}

export async function logoutUser(): Promise<void> {
  const confirmed = await confirmDialog({
    title: "Log out?",
    message:
      "You will be signed out of this dashboard. Pipelines and outputs keep running.",
    confirmLabel: "Log out",
  });
  if (!confirmed) return;
  await api.logout();
  window.location.href = "/login";
}

export async function resetSrtPassphraseBtn(
  btn?: HTMLButtonElement,
): Promise<void> {
  const confirmed = await confirmDialog({
    title: "Reset the SRT passphrase?",
    message:
      "A new random passphrase is written to Goryu's config file. It applies only after a restart, so reboot the server (or restart the container) afterwards, then update the SRT URL in every encoder. Until then the dashboard and Goryu keep the old one.",
    confirmLabel: "Reset",
    danger: true,
  });
  if (!confirmed) return;
  await withBusy(btn, async () => {
    const result = await api.resetSrtPassphrase();
    if (!result) return;
    await refreshAfterMutation();
  });
}

// ── Pipeline ──────────────────────────────────────────

function pipeModal(): HTMLDialogElement {
  return document.getElementById("edit-pipe-modal") as HTMLDialogElement;
}

function populateGroupSelect(currentGroupId: number | null): void {
  const select = document.getElementById(
    "pipe-group-select",
  ) as HTMLSelectElement;
  const groups = [...(state.config.groups ?? [])].sort(
    (a, b) => a.position - b.position,
  );
  const options = [
    `<option value=""${currentGroupId === null ? " selected" : ""}>— No Group —</option>`,
    ...groups.map(
      (g) =>
        `<option value="${g.id}"${g.id === currentGroupId ? " selected" : ""}>${escapeHtml(g.name)}</option>`,
    ),
  ];
  select.innerHTML = options.join("");
}

const BACKUP_HINT =
  "A second encoder on a back_ key, and a video from the media folder.";

function inputFields(): {
  mainType: HTMLSelectElement;
  backup: HTMLInputElement;
  backupType: HTMLSelectElement;
  autoSwitch: HTMLInputElement;
} {
  const field = (id: string) => document.getElementById(id);
  return {
    mainType: field("pipe-main-type-select") as HTMLSelectElement,
    backup: field("pipe-backup-input") as HTMLInputElement,
    backupType: field("pipe-backup-type-select") as HTMLSelectElement,
    autoSwitch: field("pipe-auto-switch-input") as HTMLInputElement,
  };
}

// Fills the input settings and disables them as the rules say (core/backup-input.ts).
function showInputSettings(
  settings: InputSettings,
  busyReason: string | null,
): void {
  const fields = inputFields();
  for (const field of [fields.mainType, fields.backupType])
    field.classList.remove("select-error");
  fields.mainType.value = settings.mainType;
  fields.backup.checked = settings.backup;
  fields.backupType.value = settings.backupType;
  fields.autoSwitch.checked = settings.backup && settings.autoSwitch;
  // With the option off in Settings, only a pipeline that has backup on still shows the
  // Backup input box, so that it can be turned off.
  const hideBackup =
    state.config.backupInputOption === false && !settings.backup;
  document
    .getElementById("pipe-backup-box")
    ?.classList.toggle("hidden", hideBackup);
  syncInputFields(busyReason);
}

function syncInputFields(busyReason: string | null): void {
  const fields = inputFields();
  if (!fields.backup.checked) fields.autoSwitch.checked = false;
  const form = backupFormState(fields.backup.checked, busyReason);
  for (const field of [fields.mainType, fields.backup, fields.backupType])
    field.disabled = form.backupDisabled;
  fields.autoSwitch.disabled = form.autoSwitchDisabled;
  const row = document.getElementById("pipe-backup-fields");
  row?.classList.toggle("hidden", !fields.backup.checked);
  row?.classList.toggle("flex", fields.backup.checked);
  // The video can change while outputs run: a change on air asks first when it restarts them.
  showVideoFields(fields.backup.checked);
  const hint = document.getElementById("pipe-backup-hint");
  if (hint) {
    hint.textContent = form.reason ?? BACKUP_HINT;
    // With backup on the fields speak for themselves; the reason they are disabled stays.
    hint.classList.toggle("hidden", fields.backup.checked && !form.reason);
  }
  for (const field of Object.values(fields)) field.title = form.reason ?? "";
  const note = document.getElementById("pipe-input-types-note");
  // Not before a new pipeline's type is chosen.
  const text = fields.mainType.value
    ? inputTypesNote(readInputSettings())
    : null;
  if (note) note.textContent = text ?? "";
  note?.classList.toggle("hidden", text === null);
}

function editedPipelineBusyReason(): string | null {
  const id = (
    document.getElementById("pipe-id-input") as HTMLInputElement
  ).value.trim();
  const pipeline = state.pipelines.find((p) => p.id === id);
  return pipeline ? inputsBusyReason(pipeline) : null;
}

// The Backup input box was ticked or cleared: a backup input starts with the main one's type.
// Outputs in use disable the fields already, so the reason is read again from the pipeline
// being edited.
export function onBackupToggle(): void {
  const { mainType, backup, backupType } = inputFields();
  if (backup.checked) backupType.value = mainType.value;
  syncInputFields(editedPipelineBusyReason());
}

export function onInputTypeChange(): void {
  const { mainType, backupType } = inputFields();
  // Backup was ticked before the main input's type was chosen.
  if (!backupType.value) backupType.value = mainType.value;
  syncInputFields(editedPipelineBusyReason());
}

function inputsBusyReason(pipeline: PipelineView): string | null {
  return pipelineBusyHint(
    pipeline,
    "Stop all outputs before changing the input types or backup",
  );
}

function readInputSettings(): InputSettings {
  const { mainType, backup, backupType, autoSwitch } = inputFields();
  return inputSettingsOf({
    mainType: mainType.value as InputProtocol,
    backup: backup.checked,
    backupType: backupType.value as InputProtocol,
    autoSwitch: autoSwitch.checked,
  });
}

// The pipeline header's record button: turns Record on or off, asking first. It stays on across
// restarts until turned off.
export async function toggleRecord(
  id: string,
  btn: HTMLButtonElement,
): Promise<void> {
  const pipeline = state.pipelines.find((p) => p.id === id);
  if (!pipeline) return;
  const split =
    pipeline.recordSplitMinutes > 0
      ? ` A new file starts every ${pipeline.recordSplitMinutes} min.`
      : "";
  const confirmed = await confirmDialog(
    pipeline.record
      ? {
          title: "Stop recording?",
          message: `Recording of "${pipeline.name}" will stop. What is already recorded stays in the media folder.`,
          confirmLabel: "Stop recording",
          danger: true,
        }
      : {
          title: "Start recording?",
          message: `"${pipeline.name}" will be recorded into the media folder until you stop it.${split}`,
          confirmLabel: "Start recording",
        },
  );
  if (!confirmed) return;
  let saved = false;
  await withBusy(btn, async () => {
    saved = Boolean(await api.updatePipeline(id, { record: !pipeline.record }));
  });
  // After withBusy has put the old label back, so the refresh draws the new one.
  if (saved) await refreshAfterMutation();
}

const recordingModal = () =>
  document.getElementById("recording-modal") as HTMLDialogElement;
const recordingPipeIdField = () =>
  document.getElementById("recording-pipe-id-input") as HTMLInputElement;
const splitField = () =>
  document.getElementById("recording-split-input") as HTMLInputElement;

// The Save button reads "Save & restart" while the edit would end the file being recorded.
function refreshRecordingSaveLabel(): void {
  const id = recordingPipeIdField().value;
  const saved = state.pipelines.find((p) => p.id === id);
  const minutes = parseSplitMinutes(splitField().value);
  const restarts =
    saved?.recording?.state === "recording" &&
    minutes !== null &&
    minutes !== saved.recordSplitMinutes;
  (
    document.getElementById("recording-save-btn") as HTMLButtonElement
  ).textContent = restarts ? "Save & restart" : "Save";
}

export function openRecordingSettings(id: string): void {
  const pipeline = state.pipelines.find((p) => p.id === id);
  if (!pipeline) return;
  recordingPipeIdField().value = id;
  const field = splitField();
  field.classList.remove("input-error");
  field.value =
    pipeline.recordSplitMinutes > 0 ? String(pipeline.recordSplitMinutes) : "";
  document
    .getElementById("recording-history-btn")
    ?.classList.toggle("hidden", !pipeline.recording?.hasHistory);
  const modal = recordingModal();
  modal.oninput = refreshRecordingSaveLabel;
  refreshRecordingSaveLabel();
  modal.showModal();
}

export async function submitRecordingSettings(
  btn?: HTMLButtonElement,
): Promise<void> {
  const id = recordingPipeIdField().value;
  const pipeline = state.pipelines.find((p) => p.id === id);
  if (!pipeline) {
    api.showError("The pipeline no longer exists");
    return;
  }
  const recordSplitMinutes = parseSplitMinutes(splitField().value);
  if (recordSplitMinutes === null) {
    splitField().classList.add("input-error");
    api.showError(
      "Write the split as whole minutes, up to 1440, or leave it empty",
    );
    return;
  }
  const closeDialog = dialogCloser(recordingModal());
  await withBusy(btn, async () => {
    const saved = await api.updatePipeline(id, { recordSplitMinutes });
    if (!saved) return;
    closeDialog();
    await refreshAfterMutation();
  });
}

// The "+" opens the same dialog as Edit, empty.
export function openAddPipeline(): void {
  const nameEl = document.getElementById("pipe-name-input") as HTMLInputElement;
  nameEl.value = "";
  nameEl.classList.remove("input-error");
  (document.getElementById("pipe-id-input") as HTMLInputElement).value = "";
  (document.getElementById("pipe-modal-title") as HTMLElement).textContent =
    "Add Pipeline";
  populateGroupSelect(null);
  showInputSettings(
    { mainType: "srt", backup: false, backupType: "srt", autoSwitch: false },
    null,
  );
  fillVideoFields(null);
  // No type is chosen for the operator, who would miss that it can be RTMP.
  const { mainType, backupType } = inputFields();
  mainType.value = backupType.value = "";
  pipeModal().showModal();
  nameEl.focus();
}

export function openEditPipeline(id: string): void {
  const pipeline = state.pipelines.find((p) => p.id === id);
  if (!pipeline) return;
  const modal = pipeModal();
  const nameEl = document.getElementById("pipe-name-input") as HTMLInputElement;
  nameEl.value = pipeline.name;
  nameEl.classList.remove("input-error");
  (document.getElementById("pipe-id-input") as HTMLInputElement).value = id;
  (document.getElementById("pipe-modal-title") as HTMLElement).textContent =
    "Edit Pipeline";
  populateGroupSelect(pipeline.groupId);
  showInputSettings(pipeline, inputsBusyReason(pipeline));
  fillVideoFields(pipeline);
  modal.showModal();
}

export async function submitPipelineForm(
  btn?: HTMLButtonElement,
): Promise<void> {
  const id = (
    document.getElementById("pipe-id-input") as HTMLInputElement
  ).value.trim();
  const nameEl = document.getElementById("pipe-name-input") as HTMLInputElement;
  const name = nameEl.value.trim();
  nameEl.classList.toggle("input-error", !name);
  const { mainType } = inputFields();
  mainType.classList.toggle("select-error", !mainType.value);
  if (!mainType.value) api.showError("Choose an input type: SRT or RTMP.");
  if (!name || !mainType.value) return;
  const groupRaw = (
    document.getElementById("pipe-group-select") as HTMLSelectElement
  ).value;
  const groupId = groupRaw === "" ? null : parseInt(groupRaw, 10);
  const inputs = readInputSettings();
  // The video input needs backup on; turning backup off clears it on the server.
  const video = inputs.backup ? readVideoFields() : undefined;
  if (video === null) return;
  const closeDialog = dialogCloser(pipeModal());
  await withBusy(btn, async () => {
    if (id === "") {
      const created = await api.createPipeline({ name, groupId, inputs });
      if (!created) return;
      showPage({ pipeline: String(created.id) });
      // The pipeline is saved: a refused video leaves it without one, and the dialog closes.
      if (video) await saveVideoSettings(String(created.id), video);
    } else {
      const saved = await api.updatePipeline(id, { name, groupId, ...inputs });
      if (!saved) return;
      const count = saved.audioUpdatedOutputs ?? 0;
      if (count > 0)
        showNotice(
          `Audio updated on ${count} output${count === 1 ? "" : "s"} to suit the input type.`,
          "success",
        );
      if (video && !(await saveVideoSettings(id, video))) {
        await refreshAfterMutation();
        return;
      }
    }
    closeDialog();
    await refreshAfterMutation();
  });
}

// What becomes of an encoder on a deleted pipeline's key.
const DELETED_KEY_ENCODERS =
  "An encoder still using it stays connected until it is stopped, but its stream is not used.";

export async function confirmDeletePipeline(
  id: string,
  btn?: HTMLButtonElement,
): Promise<void> {
  const pipeline = (state.config.pipelines ?? []).find(
    (p) => String(p.id) === String(id),
  );
  const confirmed = await confirmDialog({
    title: "Delete pipeline?",
    message: pipeline
      ? `Pipeline "${pipeline.name}" and all its outputs will be deleted, and its stream key stops working. ${DELETED_KEY_ENCODERS}`
      : `This pipeline and all its outputs will be deleted, and its stream key stops working. ${DELETED_KEY_ENCODERS}`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!confirmed) return;
  await withBusy(btn, async () => {
    const ok = await api.deletePipeline(id);
    if (ok) {
      if (getUrlParam("p") === String(id)) showPage(null);
      await refreshAfterMutation();
    }
  });
}

// ── Output modal ──────────────────────────────────────

function restreamTargets() {
  return state.config.pipelines ?? [];
}

function serverOptionsHtml(selected: ServerId): string {
  return SERVERS.map(
    (s) =>
      `<option value="${s.id}"${s.id === selected ? " selected" : ""}>${s.label}</option>`,
  ).join("");
}

export function syncSrtHostVisibility(): void {
  const modeEl = document.querySelector(
    ".js-srt-mode",
  ) as HTMLSelectElement | null;
  const hostEl = document.querySelector(
    ".js-srt-host",
  ) as HTMLInputElement | null;
  const hostFieldset = hostEl?.closest("fieldset");
  if (!modeEl || !hostFieldset) return;
  hostFieldset.classList.toggle("hidden", modeEl.value === "listener");
}

// The options of a dropdown that lists pipelines, in the sidebar's order. Once any group has
// a pipeline in it they sit under a heading per group, the ones in no group last under "No
// Group"; with no groups in use the list stays flat.
export function pipelineOptionsHtml<T extends { groupId: number | null }>(
  pipelines: readonly T[],
  optionHtml: (pipeline: T) => string,
): string {
  const { groups, ungrouped } = pipelineSections(
    pipelines,
    state.config.groups ?? [],
  );
  const filled = groups.filter((section) => section.pipelines.length > 0);
  if (filled.length === 0) return ungrouped.map(optionHtml).join("");
  const section = (label: string, list: readonly T[]) =>
    list.length === 0
      ? ""
      : `<optgroup label="${escapeHtml(label)}">${list.map(optionHtml).join("")}</optgroup>`;
  return (
    filled.map((s) => section(s.group.name, s.pipelines)).join("") +
    section("No Group", ungrouped)
  );
}

function restreamPipelineOpts(selectedId: string): string {
  const ownPipelineId = (
    document.getElementById("out-pipe-id-input") as HTMLInputElement
  ).value;
  const pipelines = restreamChoices(state.pipelines, ownPipelineId);
  if (!pipelines.length)
    return '<option value="" disabled>No other pipelines</option>';
  // The placeholder stays selected when the saved destination is a pipeline that is not
  // offered (a loop saved earlier), so the form does not show another pipeline instead.
  const known = pipelines.some((p) =>
    restreamOptions(p).some((o) => o.value === selectedId),
  );
  const header = `<option value="" disabled${known ? "" : " selected"}>Pipeline</option>`;
  return (
    header +
    pipelineOptionsHtml(pipelines, (p) =>
      restreamOptions(p)
        .map(
          (o) =>
            `<option value="${escapeHtml(o.value)}"${o.value === selectedId ? " selected" : ""}>${escapeHtml(o.label)}</option>`,
        )
        .join(""),
    )
  );
}

function fieldsetHtml(
  label: string,
  sizeClass: string,
  inputHtml: string,
): string {
  return `<fieldset class="fieldset max-sm:w-full ${sizeClass}">
        <legend class="fieldset-legend">${label}</legend>
        ${inputHtml}
    </fieldset>`;
}

function sinkKeyFieldHtml(server: ServerId, key: string): string {
  if (isRestreamServer(server)) {
    return fieldsetHtml(
      "Pipeline",
      "flex-1",
      `<select id="out-sink-key-input" name="sinkKey" class="select w-full js-sink-key" data-clear-error="select-error">${restreamPipelineOpts(key)}</select>`,
    );
  }
  if (server === "custom-srt") {
    const srt = parseSrtUrl(key);
    return [
      fieldsetHtml(
        "Type",
        "",
        `<select id="out-srt-mode-input" name="srtMode" class="select w-28 max-sm:w-full js-srt-mode" data-change="srt-mode">
                    <option value="caller"${srt.mode === "caller" ? " selected" : ""}>Caller</option>
                    <option value="listener"${srt.mode === "listener" ? " selected" : ""}>Listener</option>
                </select>`,
      ),
      fieldsetHtml(
        "Hostname",
        "",
        `<input type="text" id="out-srt-host-input" autocomplete="off" name="srtHost" class="input w-40 max-sm:w-full font-mono text-xs js-srt-host" placeholder="xxx.xxx.xxx.xxx" value="${escapeHtml(srt.host)}" data-clear-error="input-error" />`,
      ),
      fieldsetHtml(
        "Port",
        "",
        `<input type="number" min="1" max="65535" id="out-srt-port-input" autocomplete="off" name="srtPort" class="input w-20 max-sm:w-full font-mono text-xs js-srt-port" placeholder="10000" value="${srt.port ?? ""}" data-clear-error="input-error" />`,
      ),
      fieldsetHtml(
        "Latency (ms)",
        "",
        `<input type="number" min="1" step="1" id="out-srt-latency-input" autocomplete="off" name="srtLatency" class="input w-28 max-sm:w-full font-mono text-xs js-srt-latency" placeholder="240" value="${srt.latencyMs ?? ""}" data-clear-error="input-error" />`,
      ),
      fieldsetHtml(
        "Passphrase",
        "",
        `<input type="text" id="out-srt-passphrase-input" autocomplete="off" name="srtPassphrase" class="input w-56 max-sm:w-full font-mono text-xs js-srt-passphrase" placeholder="Passphrase" pattern=".{10,79}" title="10 to 79 characters, or empty for none" value="${escapeHtml(srt.passphrase)}" data-clear-error="input-error" />`,
      ),
      fieldsetHtml(
        "Key Length",
        "",
        `<select id="out-srt-keylen-input" name="srtKeylen" class="select w-24 max-sm:w-full js-srt-keylen" title="Key length">
                    <option value="" disabled${srt.pbKeyLen === null ? " selected" : ""}>—</option>
                    <option value="16"${srt.pbKeyLen === 16 ? " selected" : ""}>16</option>
                    <option value="24"${srt.pbKeyLen === 24 ? " selected" : ""}>24</option>
                    <option value="32"${srt.pbKeyLen === 32 ? " selected" : ""}>32</option>
                </select>`,
      ),
      fieldsetHtml(
        "Stream ID",
        "",
        `<input type="text" id="out-srt-streamid-input" autocomplete="off" name="srtStreamId" class="input w-80 max-sm:w-full font-mono text-xs js-srt-streamid" placeholder="Stream ID" value="${escapeHtml(srt.streamId)}" data-clear-error="input-error" />`,
      ),
    ].join("");
  }
  const s = serverById(server);
  return fieldsetHtml(
    s.keyLabel,
    "flex-1",
    `<input type="text" id="out-sink-key-input" autocomplete="off" name="sinkKey" class="input w-full font-mono text-xs js-sink-key"
               placeholder="${s.placeholder}" value="${escapeHtml(key)}"${server === "custom-rtmp" ? ' pattern="rtmps?://.+" title="Starts with rtmp:// or rtmps://"' : ""}
               data-clear-error="input-error" data-paste="sink-key" />`,
  );
}

function outModal(): HTMLDialogElement {
  return document.getElementById("edit-out-modal") as HTMLDialogElement;
}

function outVideoEncodingOptions(selected: string): string {
  return videoEncodings()
    .map(
      (e) =>
        `<option value="${e}" ${e === selected ? "selected" : ""}>${e}</option>`,
    )
    .join("");
}

// The tracks to re-encode from. Which are offered is trackChoices' rule; those we have probe
// data for are named with it. A saved track list is kept as its own option, so editing
// doesn't lose it.
function audioTrackOptionsHtml(
  pipeline: PipelineView | undefined,
  selected: string,
): string {
  const tracks = pipeline?.input.audioTracks ?? [];
  const byIndex = new Map(tracks.map((t) => [t.index, t] as const));
  const options: string[] = [];
  let matched = false;
  for (const i of trackChoices(tracks, selected)) {
    const val = String(i);
    if (val === selected) matched = true;
    const t = byIndex.get(i);
    const parts = [`Track ${i + 1}`];
    if (t) {
      if (t.language) parts.push(`(${t.language})`);
      if (t.title) parts.push(`— ${t.title}`);
      parts.push(`· ${t.codec} ${t.channels}ch`);
    }
    options.push(
      `<option value="${val}"${val === selected ? " selected" : ""}>${escapeHtml(parts.join(" "))}</option>`,
    );
  }
  if (!matched) {
    options.push(
      `<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)}</option>`,
    );
  }
  return options.join("");
}

function audioBitrateOptionsHtml(selected: number): string {
  return AUDIO_BITRATES.map(
    (kbps) =>
      `<option value="${kbps}"${kbps === selected ? " selected" : ""}>${kbps} kbps</option>`,
  ).join("");
}

function sinkRowHtmlForServer(server: ServerId, key = ""): string {
  const serverField = fieldsetHtml(
    "Server",
    "",
    `<select class="select w-40 max-sm:w-full" id="out-server-input" data-change="out-server">${serverOptionsHtml(server)}</select>`,
  );
  return `<div class="js-sink-row flex flex-wrap items-end gap-3">${serverField}${sinkKeyFieldHtml(server, key)}</div>`;
}

// "" keeps every channel (mixed to stereo by the re-encode); a channel is sent on both sides. In a stereo or surround
// track the first two channels are the left and right.
function audioChannelOptionsHtml(
  probed: number | undefined,
  selected: string,
): string {
  const options = [`<option value="">All channels</option>`];
  for (const i of channelChoices(probed, selected)) {
    const side = ["L", "R"][i];
    options.push(
      `<option value="${i}"${String(i) === selected ? " selected" : ""}>Ch ${i + 1}${side ? ` (${side})` : ""} to both</option>`,
    );
  }
  return options.join("");
}

function audioFields(): {
  reencode: HTMLInputElement;
  track: HTMLSelectElement;
  channel: HTMLSelectElement;
  bitrate: HTMLSelectElement;
} {
  const field = (id: string) => document.getElementById(id);
  return {
    reencode: field("out-audio-reencode-input") as HTMLInputElement,
    track: field("out-audio-track-input") as HTMLSelectElement,
    channel: field("out-audio-channel-input") as HTMLSelectElement,
    bitrate: field("out-audio-bitrate-input") as HTMLSelectElement,
  };
}

// Offers the channels of the selected track; a track list takes none.
function fillChannelSelect(pipelineId: string, selected: string): void {
  const { track, channel } = audioFields();
  const probed = state.pipelines
    .find((p) => p.id === pipelineId)
    ?.input.audioTracks.find((t) => String(t.index) === track.value)?.channels;
  channel.disabled = !takesChannel(track.value);
  channel.innerHTML = audioChannelOptionsHtml(
    probed,
    channel.disabled ? "" : selected,
  );
}

// The settings show only while the audio is re-encoded: copied audio has none.
function showAudioFields(): void {
  const { checked } = audioFields().reencode;
  const fields = document.getElementById("out-audio-fields");
  fields?.classList.toggle("hidden", !checked);
  fields?.classList.toggle("flex", checked);
  document
    .getElementById("out-audio-copy-note")
    ?.classList.toggle("hidden", checked);
}

function fillAudioFields(pipelineId: string, audioEncoding: string): void {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  const shown = splitAudioEncoding(audioEncoding);
  const { reencode, track, bitrate } = audioFields();
  reencode.checked = shown.reencode;
  track.innerHTML = audioTrackOptionsHtml(pipeline, shown.track);
  fillChannelSelect(pipelineId, shown.channel);
  bitrate.innerHTML = audioBitrateOptionsHtml(shown.bitrate);
  showAudioFields();
}

function readAudioEncoding(): string {
  const { reencode, track, channel, bitrate } = audioFields();
  return reencode.checked
    ? joinAudioEncoding(track.value, channel.value, Number(bitrate.value))
    : "copy";
}

// The ids the open output form is for; outId is "" for a new output.
function formIds(): { pipelineId: string; outId: string } {
  const value = (id: string) =>
    (document.getElementById(id) as HTMLInputElement).value.trim();
  return {
    pipelineId: value("out-pipe-id-input"),
    outId: value("out-id-input"),
  };
}

// The destination row and its value field, when the form has them.
function destinationFields() {
  const row = document.querySelector("#out-sinks-container .js-sink-row");
  const keyEl = row?.querySelector(".js-sink-key") as
    | HTMLInputElement
    | HTMLSelectElement
    | null
    | undefined;
  return { row, keyEl };
}

// The destination the form's audio was last set for.
let formServer: ServerId = "custom-rtmp";

function showDestinationRow(server: ServerId, key: string): void {
  formServer = server;
  const container = document.getElementById("out-sinks-container");
  if (container) container.innerHTML = sinkRowHtmlForServer(server, key);
  syncSrtHostVisibility();
}

// Makes the form's audio suit the input and the destination (adjustedAudioEncoding).
function adjustAudio(pipelineId: string, switchedToSrt: boolean): void {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  const shown = readAudioEncoding();
  const next = adjustedAudioEncoding(
    shown,
    !isSrtServer(formServer),
    pipeline ? inputTypesOf(pipeline) : [],
    switchedToSrt,
  );
  if (next !== shown) fillAudioFields(pipelineId, next);
}

// The destination was changed in the form.
function chooseServer(server: ServerId, key: string): void {
  const switchedToSrt = !isSrtServer(formServer) && isSrtServer(server);
  showDestinationRow(server, key);
  adjustAudio(formIds().pipelineId, switchedToSrt);
  refreshSaveLabel();
}

export function onOutAudioChange(): void {
  fillChannelSelect(formIds().pipelineId, audioFields().channel.value);
}

export function onOutAudioReencodeToggle(): void {
  showAudioFields();
}

function populateDestination(
  pipelineId: string,
  server: ServerId,
  key: string,
  audioEncoding: string,
): void {
  showDestinationRow(server, key);
  fillAudioFields(pipelineId, audioEncoding);
}

export function onOutServerChange(select: HTMLSelectElement): void {
  chooseServer(select.value as ServerId, "");
}

// If a full RTMP/RTMPS/SRT URL is pasted into the key field, split it into
// server preset + key (e.g. a full YouTube RTMP URL switches the preset to
// "YT RTMP" and leaves just the stream key behind) instead of dumping the
// whole URL into the field. Falls back to the default paste behavior when
// the URL doesn't resolve to anything more specific than Custom RTMP, since
// that preset's field is meant to hold the full URL anyway.
export function onSinkKeyPaste(event: ClipboardEvent): void {
  const text = event.clipboardData?.getData("text").trim();
  if (!text || !isDestinationUrl(text)) return;
  const { server, key } = detectServer(text, restreamTargets());
  if (server === "custom-rtmp" && key === text) return;
  event.preventDefault();
  chooseServer(server, key);
}

// Fills the output modal from what the model says it opens with, and opens it.
function showOutputForm(
  pipelineId: string,
  outId: string,
  init: OutputFormInit,
): void {
  (document.getElementById("out-pipe-id-input") as HTMLInputElement).value =
    pipelineId;
  (document.getElementById("out-id-input") as HTMLInputElement).value = outId;
  const nameEl = document.getElementById("out-name-input") as HTMLInputElement;
  nameEl.value = init.name;
  nameEl.classList.remove("input-error");
  const watchEl = document.getElementById(
    "out-watch-url-input",
  ) as HTMLInputElement;
  watchEl.value = init.watchUrl;
  watchEl.classList.remove("input-error");
  (
    document.getElementById("out-video-encoding-input") as HTMLSelectElement
  ).innerHTML = outVideoEncodingOptions(init.videoEncoding);
  populateDestination(
    pipelineId,
    init.destination.server,
    init.destination.key,
    init.audioEncoding,
  );
  if (init.mode === "add") adjustAudio(pipelineId, false);
  (document.getElementById("out-modal-title") as HTMLElement).textContent =
    init.mode === "add" ? "Add Output" : "Edit Output";
  (document.getElementById("out-save-btn") as HTMLButtonElement).disabled =
    false;
  const copyBtn = document.getElementById("out-copy-btn") as HTMLButtonElement;
  copyBtn.disabled = !init.canCopy;
  copyBtn.classList.toggle("btn-disabled", !init.canCopy);
  copyBtn.classList.toggle("opacity-40", !init.canCopy);
  copyBtn.title = init.canCopy
    ? "Copy output to clipboard"
    : "Save the output before copying it";
  // Assignment, not addEventListener: the modal persists between openings.
  outModal().oninput = refreshSaveLabel;
  outModal().onchange = refreshSaveLabel;
  refreshSaveLabel();
  outModal().showModal();
}

export function openAddOutput(pipelineId: string): void {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  showOutputForm(
    pipelineId,
    "",
    addOutputForm(pipeline?.outs ?? [], restreamTargets()),
  );
}

// The output being edited, as the last poll saw it (the in-use rule reads its status).
function savedOutput(
  pipelineId: string,
  outId: string,
): OutputView | undefined {
  return state.pipelines
    .find((p) => p.id === pipelineId)
    ?.outs.find((o) => o.id === outId);
}

export function openEditOutput(pipelineId: string, outId: string): void {
  const output = savedOutput(pipelineId, outId);
  if (!output) return;
  showOutputForm(pipelineId, outId, editOutputForm(output, restreamTargets()));
}

// The Custom SRT fields of the destination row, or null when one is missing.
function readSrtFields(row: Element): SrtFormValues | null {
  const field = (cls: string) =>
    row.querySelector(cls) as HTMLInputElement | HTMLSelectElement | null;
  const els = {
    host: field(".js-srt-host"),
    port: field(".js-srt-port"),
    latency: field(".js-srt-latency"),
    passphrase: field(".js-srt-passphrase"),
    mode: field(".js-srt-mode"),
    keyLen: field(".js-srt-keylen"),
    streamId: field(".js-srt-streamid"),
  };
  if (Object.values(els).some((el) => !el)) return null;
  return {
    mode: els.mode!.value,
    host: els.host!.value,
    port: els.port!.value,
    latency: els.latency!.value,
    passphrase: els.passphrase!.value,
    keyLen: els.keyLen!.value,
    streamId: els.streamId!.value,
  };
}

const SRT_FIELD_CLASS = {
  host: ".js-srt-host",
  port: ".js-srt-port",
  latency: ".js-srt-latency",
  passphrase: ".js-srt-passphrase",
  keyLen: ".js-srt-keylen",
} as const;

// What the open output form holds right now.
function readOutputFormValues(): OutputFormValues {
  const server = (
    document.getElementById("out-server-input") as HTMLSelectElement | null
  )?.value as ServerId;
  const { row, keyEl } = destinationFields();
  return {
    name: (document.getElementById("out-name-input") as HTMLInputElement).value,
    watchUrl: (
      document.getElementById("out-watch-url-input") as HTMLInputElement
    ).value,
    videoEncoding: (
      document.getElementById("out-video-encoding-input") as HTMLSelectElement
    ).value,
    audioEncoding: readAudioEncoding(),
    server,
    destination: row
      ? {
          key: keyEl?.value ?? "",
          srt: server === "custom-srt" ? readSrtFields(row) : null,
        }
      : null,
  };
}

// The Save button reads "Save & restart" while the edit changes what the running output
// sends or how it is encoded.
function refreshSaveLabel(): void {
  const { pipelineId, outId } = formIds();
  const saved = outId ? savedOutput(pipelineId, outId) : undefined;
  (document.getElementById("out-save-btn") as HTMLButtonElement).textContent =
    saveLabel(readOutputFormValues(), saved, restreamTargets());
}

export async function submitOutputForm(btn?: HTMLButtonElement): Promise<void> {
  const { pipelineId, outId } = formIds();
  const nameEl = document.getElementById("out-name-input") as HTMLInputElement;
  const watchEl = document.getElementById(
    "out-watch-url-input",
  ) as HTMLInputElement;
  const { row, keyEl } = destinationFields();
  const values = readOutputFormValues();
  const saved = outId ? savedOutput(pipelineId, outId) : undefined;

  const submission = buildOutputSubmission(values, saved, restreamTargets());
  const invalid = submission.ok ? null : submission.invalid;
  nameEl.classList.toggle("input-error", invalid?.name ?? false);
  watchEl.classList.toggle("input-error", invalid?.watchUrl ?? false);
  keyEl?.classList.toggle(
    isRestreamServer(values.server) ? "select-error" : "input-error",
    invalid?.key ?? false,
  );
  for (const [name, cls] of Object.entries(SRT_FIELD_CLASS)) {
    row
      ?.querySelector(cls)
      ?.classList.toggle(
        "input-error",
        invalid?.srt.includes(name as keyof typeof SRT_FIELD_CLASS) ?? false,
      );
  }
  if (!submission.ok) return;

  const { body } = submission;
  const closeDialog = dialogCloser(outModal());
  await withBusy(btn, async () => {
    const result = outId
      ? await api.updateOutput(pipelineId, outId, body)
      : await api.createOutput(pipelineId, body);
    if (result) {
      closeDialog();
      await refreshAfterMutation();
    }
  });
}

export async function confirmDeleteOutput(
  pipelineId: string,
  outId: string,
): Promise<void> {
  const output = state.config.outputs?.find(
    (o) =>
      String(o.pipelineId) === String(pipelineId) &&
      String(o.id) === String(outId),
  );
  const confirmed = await confirmDialog({
    title: "Delete output?",
    message: output
      ? `Output "${output.name}" will be deleted.`
      : "This output will be deleted.",
    confirmLabel: "Delete",
    danger: true,
  });
  if (!confirmed) return;
  const ok = await api.deleteOutput(pipelineId, outId);
  if (ok) await refreshAfterMutation();
}

export async function confirmRestartSharedEncode(
  pipelineId: string,
  outId: string,
): Promise<void> {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  const rendition = pipeline?.renditions.find((o) => o.id === outId);
  if (!rendition) return;
  const count = rendition.dependents.length;
  const confirmed = await confirmDialog({
    title: "Restart shared encode?",
    message: `Restart ${rendition.name}? Its ${count} output${count === 1 ? "" : "s"} will reconnect.`,
    confirmLabel: "Restart",
    danger: true,
  });
  if (!confirmed) return;
  noteRestart(outId);
  const result = await api.restartOutput(pipelineId, outId);
  if (result) await refreshAfterMutation();
}

// "Switch to Main/Backup/Video" on a tab: asks first, then puts the input on air. When the two
// inputs differ the server wants the restart confirmed; that is asked once, here or after its
// "needs-confirmation".
export async function switchToInput(
  pipelineId: string,
  to: OnAirInput,
): Promise<void> {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  if (!pipeline || state.switching.has(pipelineId)) return;
  const first = switchConfirmation(pipeline, to);
  if (!(await confirmDialog(first))) return;
  state.switching.add(pipelineId);
  renderPipelines();
  try {
    // The first dialog already said the outputs restart: no second question.
    let answer = await api.switchInput(pipelineId, to, first.danger);
    if (answer === "needs-confirmation") {
      answer = (await confirmDialog(restartConfirmation(pipeline, to)))
        ? await api.switchInput(pipelineId, to, true)
        : "refused";
    }
  } finally {
    state.switching.delete(pipelineId);
    await refreshAfterMutation();
  }
}

export async function confirmRestartSwitcher(
  pipelineId: string,
): Promise<void> {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  if (!pipeline) return;
  const confirmed = await confirmDialog({
    title: "Restart the Switcher?",
    message:
      "No output restarts and they stay connected; viewers see a short freeze while the Switcher comes back.",
    confirmLabel: "Restart",
  });
  if (!confirmed) return;
  noteRestart(switcherRestartKey(pipelineId));
  if (await api.restartSwitcher(pipelineId)) await refreshAfterMutation();
}

// Opens the shared Log/History window under `title`, and returns where to draw.
function openLogsModal(title: string): HTMLElement | null {
  const modal = document.getElementById(
    "logs-modal",
  ) as HTMLDialogElement | null;
  const titleEl = document.getElementById("logs-modal-title");
  const contentEl = document.getElementById("logs-modal-content");
  if (!modal || !contentEl) return null;
  resetLogsModalLayout(modal);
  if (titleEl) titleEl.textContent = title;
  modal.showModal();
  return contentEl;
}

// Fills the window with what `load` answers, unless it was opened again meanwhile.
async function loadIntoLogsModal<T>(
  title: string,
  subject: "history" | "log",
  load: () => Promise<T | null>,
  draw: (contentEl: HTMLElement, data: T) => void,
): Promise<void> {
  const contentEl = openLogsModal(title);
  if (!contentEl) return;
  contentEl.textContent = "Loading…";
  // Whatever writes the window next, the SRT details too, replaces this node.
  const loading = contentEl.firstChild;
  const data = await load();
  if (contentEl.firstChild !== loading) return;
  if (!data) {
    contentEl.innerHTML = `<p class="text-muted text-sm">Could not load the ${subject}.</p>`;
    return;
  }
  draw(contentEl, data);
}

export async function showRecordingHistory(pipelineId: string): Promise<void> {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  await loadIntoLogsModal(
    `History — ${pipeline?.name ?? pipelineId} Recording`,
    "history",
    () => api.getRecordingHistory(pipelineId),
    (contentEl, { history }) => renderOutputErrorHistory(contentEl, history),
  );
}

// The Switcher's History, stored and drawn like an output's.
export async function showSwitcherHistory(pipelineId: string): Promise<void> {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  await loadIntoLogsModal(
    `History — ${pipeline?.name ?? pipelineId} Switcher`,
    "history",
    () => api.getSwitcherHistory(pipelineId),
    (contentEl, { history }) => renderOutputErrorHistory(contentEl, history),
  );
}

export async function startOutput(
  pipelineId: string,
  outId: string,
): Promise<void> {
  await api.startOutput(pipelineId, outId);
  // desiredState lives in config, so refetch it (not just health) to flip the
  // Start/Stop label. The card's pending button is released when this returns,
  // whether or not the start worked.
  await refreshAfterMutation();
}

export async function stopOutput(
  pipelineId: string,
  outId: string,
): Promise<void> {
  await api.stopOutput(pipelineId, outId);
  await refreshAfterMutation();
}

export async function showPipelineLogs(pipelineId: string): Promise<void> {
  const pipelineName =
    state.pipelines.find((p) => p.id === pipelineId)?.name ?? pipelineId;
  await loadIntoLogsModal(
    `Log — ${pipelineName}`,
    "log",
    () => api.getPipelineLogs(pipelineId),
    renderPipelineLog,
  );
}

function renderPipelineLog(contentEl: HTMLElement, logs: PipelineLog[]): void {
  if (logs.length === 0) {
    contentEl.innerHTML =
      '<p class="text-muted text-sm">Nothing logged yet.</p>';
    return;
  }

  // The API returns the newest first; show them oldest first, scrolled to the
  // newest, like the logs.
  contentEl.innerHTML = [...logs]
    .reverse()
    .map(
      (
        l,
      ) => `<div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-base-200 py-1.5 last:border-0">
                <span class="badge badge-xs leading-none ${EVENT_BADGE[l.severity]} shrink-0 uppercase">${escapeHtml(l.event)}</span>
                <span class="text-xs opacity-70 shrink-0">${formatLocalDateTime(l.ts)}</span>
                <span class="min-w-0 basis-full break-words text-xs opacity-80 sm:basis-auto">${escapeHtml(l.message)}</span>
            </div>`,
    )
    .join("");
  contentEl.scrollTop = contentEl.scrollHeight;
}

function renderOutputErrorHistory(
  contentEl: HTMLElement,
  history: import("../types.ts").OutputErrorRecord[],
): void {
  if (history.length === 0) {
    contentEl.innerHTML =
      '<p class="text-muted text-sm">No history recorded yet.</p>';
    return;
  }

  // Oldest first, scrolled to the newest, like the logs.
  contentEl.innerHTML = history
    .map((entry, idx) => {
      const fmt = (t: number): string =>
        new Date(t).toLocaleString(undefined, { hour12: false });
      // A repeated crash is one record: first and latest time, and how many.
      const ts = entry.ts
        ? entry.lastTs && entry.lastTs !== entry.ts
          ? `${fmt(entry.ts)} → ${fmt(entry.lastTs)}`
          : fmt(entry.ts)
        : "";
      const countBadge =
        entry.count && entry.count > 1
          ? `<span class="badge badge-xs badge-outline">×${entry.count}</span>`
          : "";
      const recovered = entry.recoveredTs
        ? `<span class="badge badge-xs badge-success uppercase">recovered</span>
                    <span class="text-xs text-muted">${fmt(entry.recoveredTs)}</span>`
        : "";
      // 'stopped' entries mark a deliberate stop, not a failure — badge
      // and text stay neutral so they read as diagnostic info rather
      // than an error. They're written on every stop, so the message
      // is often empty (nothing to add beyond "stopped here").
      // 'warning' entries are FFmpeg warning bursts on an output that kept
      // running — informational, shown in the warning colour.
      // 'started' entries mark a person pressing Start.
      const isCrash = entry.kind === "crash";
      const isWarning = entry.kind === "warning";
      const isStart = entry.kind === "started";
      const badgeClass = isCrash
        ? "badge-error"
        : isWarning
          ? "badge-warning"
          : isStart
            ? "badge-info"
            : "badge-neutral";
      const badgeLabel = isCrash
        ? idx === history.length - 1 && !entry.recoveredTs
          ? "latest crash"
          : "crash"
        : isWarning
          ? "warning"
          : isStart
            ? "started"
            : entry.message
              ? "stopped (stderr)"
              : "stopped";
      const textClass = isCrash
        ? "text-error opacity-80"
        : isWarning
          ? "text-warning opacity-80"
          : "text-muted";
      // A record is often a long ffmpeg log. Show its error line, the last line,
      // as the card does, with the whole log behind a toggle.
      const lines = entry.message.split("\n").filter((line) => line.trim());
      const full = `<pre class="text-xs ${textClass} whitespace-pre-wrap [overflow-wrap:anywhere]">${escapeHtml(entry.message)}</pre>`;
      const body =
        lines.length <= 1
          ? entry.message
            ? full
            : ""
          : `<details class="group">
                <summary class="flex cursor-pointer list-none flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span class="min-w-0 break-words text-xs ${textClass} group-open:hidden">${escapeHtml(lines[lines.length - 1])}</span>
                    <span class="shrink-0 text-xs underline opacity-70">
                        <span class="group-open:hidden">Show full log</span><span class="hidden group-open:inline">Hide full log</span>
                    </span>
                </summary>
                ${full}
            </details>`;
      const copyBtn = entry.message
        ? `<button type="button" class="btn btn-ghost btn-xs btn-square ml-auto" data-copy-entry="${idx}" title="Copy" aria-label="Copy">${ICON_COPY}</button>`
        : "";
      return `<div class="${idx === 0 ? "" : "mt-3 pt-3 border-t border-base-200 sm:mt-4 sm:pt-4"}">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1 mb-2">
                    <span class="badge badge-xs ${badgeClass} uppercase">${badgeLabel}</span>${countBadge}
                    <span class="text-xs text-muted">${ts}</span>
                    ${recovered}
                    ${copyBtn}
                </div>
                ${body}
            </div>`;
    })
    .join("");
  contentEl.onclick = (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-copy-entry]",
    );
    const message = btn
      ? history[Number(btn.dataset.copyEntry)]?.message
      : undefined;
    if (message) void copyText(message);
  };
  contentEl.scrollTop = contentEl.scrollHeight;
}

export async function showOutputError(
  pipelineId: string,
  outId: string,
): Promise<void> {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  // A shared encode is an output row too, but lives apart from `outs`.
  const output = [
    ...(pipeline?.outs ?? []),
    ...(pipeline?.renditions ?? []),
  ].find((o) => o.id === outId);
  await loadIntoLogsModal(
    `History — ${output?.name ?? outId}`,
    "history",
    () => api.getOutputErrorHistory(pipelineId, outId),
    renderOutputErrorHistory,
  );
}

// Unlike output errors, the relay only ever carries one lastError/lastErrorAt
// pair (no persisted history), so this reads straight from the already-loaded
// health snapshot instead of calling out to an API.
export function showRelayError(pipelineId: string, input: OnAirInput): void {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  const relay = pipeline && inputTabView(pipeline, input).srtBonding;
  const contentEl = openLogsModal(
    `History — ${pipeline ? inputTitle(pipeline, input) : pipelineId} SRT input`,
  );
  if (!contentEl) return;

  const message = relay?.lastError;
  if (!message) {
    contentEl.innerHTML =
      '<p class="text-muted text-sm">No error recorded.</p>';
    return;
  }

  const ts = relay?.lastErrorAt
    ? new Date(relay.lastErrorAt).toLocaleString(undefined, {
        hour12: false,
      })
    : "";
  contentEl.innerHTML = `
        <div class="text-xs text-muted mb-2">${ts}</div>
        <pre class="text-xs text-error opacity-80 whitespace-pre-wrap break-all overflow-x-auto">${escapeHtml(message)}</pre>
    `;
}

function resetLogsModalLayout(modal: HTMLDialogElement): void {
  modal.classList.remove("srt-details-modal");
  // The SRT details poll refreshes only while this names its pipeline.
  delete modal.dataset.srtPipelineId;
  const box = modal.querySelector(".modal-box") as HTMLElement | null;
  box?.style.removeProperty("width");
  box?.style.removeProperty("max-width");
}

const LOG_TERMINALS: {
  label: string;
  elId: string;
  key: "srs" | "dashboard" | "relay";
}[] = [
  { label: "Dashboard", elId: "dashboard-log-tail", key: "dashboard" },
  { label: "SRS", elId: "srs-log-tail", key: "srs" },
  { label: "Goryu", elId: "relay-log-tail", key: "relay" },
];

// The Events table: what happened across every pipeline (GET /api/events), oldest at the
// top and scrolled to the newest, like the log tails below it.
// Kept between refreshes so the pipeline filter survives a Refresh.
let recentEvents: ActivityEvent[] | null = null;
let eventsFilter = "all";

// An event's badge colour, in the Events table and a pipeline's log.
const EVENT_BADGE: Record<ActivityEvent["severity"], string> = {
  error: "badge-error",
  warning: "badge-warning",
  ok: "badge-success",
  info: "badge-neutral",
};

function eventRowsHtml(events: ActivityEvent[]): string {
  const shown = eventsForDisplay(events, eventsFilter);
  if (shown.length === 0) {
    return events.length === 0
      ? '<p class="text-sm text-muted">No events recorded yet.</p>'
      : '<p class="text-sm text-muted">None of the latest events match this filter.</p>';
  }
  return shown
    .map((e) => {
      const where =
        e.pipelineId === null
          ? ""
          : `<a class="link font-semibold shrink-0" data-pipeline-id="${e.pipelineId}" title="Open the pipeline">${escapeHtml(e.pipelineName ?? "")}${e.outputName ? ` · ${escapeHtml(e.outputName)}` : ""}</a>`;
      // A long message (an FFmpeg stderr tail) shows its first line; the rest opens.
      const { summary, expandable } = summarizeEventMessage(e.message);
      const message = expandable
        ? `<details class="group min-w-0 basis-full sm:basis-0 sm:flex-1">
                    <summary class="flex cursor-pointer list-none flex-wrap items-baseline gap-x-3 gap-y-1">
                        <span class="min-w-0 break-words opacity-80 group-open:hidden">${escapeHtml(summary)}</span>
                        <span class="shrink-0 underline opacity-70">
                            <span class="group-open:hidden">Show full log</span><span class="hidden group-open:inline">Hide full log</span>
                        </span>
                    </summary>
                    <pre class="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap opacity-80 [overflow-wrap:anywhere]">${escapeHtml(e.message)}</pre>
                </details>`
        : `<span class="min-w-0 basis-full break-words opacity-80 sm:basis-0 sm:flex-1">${escapeHtml(summary)}</span>`;
      return `<div class="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-base-200 py-1.5 last:border-0 sm:gap-x-3">
                <span class="badge badge-xs leading-none shrink-0 uppercase ${EVENT_BADGE[e.severity]}">${escapeHtml(e.label)}</span>
                <span class="opacity-70 shrink-0">${formatLocalDateTime(e.ts)}</span>
                ${where}
                ${message}
            </div>`;
    })
    .join("");
}

function eventsSectionHtml(): string {
  const head =
    '<p class="text-xs font-semibold uppercase text-muted mb-2">Events</p>';
  if (recentEvents === null) {
    return `${head}<p class="text-sm text-muted mb-4">Could not load the events.</p>`;
  }
  const pipelineOptions = pipelineOptionsHtml(
    state.pipelines,
    (p) =>
      `<option value="p:${escapeHtml(p.id)}"${eventsFilter === `p:${p.id}` ? " selected" : ""}>${escapeHtml(p.name)}</option>`,
  );
  if (
    eventsFilter.startsWith("p:") &&
    !state.pipelines.some((p) => `p:${p.id}` === eventsFilter)
  ) {
    eventsFilter = "all";
  }
  return `${head}
        <div class="mb-2 flex items-center gap-2">
            <select id="events-filter" class="select select-xs w-48" aria-label="Filter events">
                <option value="all"${eventsFilter === "all" ? " selected" : ""}>All pipelines</option>
                <option value="server"${eventsFilter === "server" ? " selected" : ""}>Server only</option>
                ${pipelineOptions}
            </select>
            <span class="text-muted">the latest ${recentEvents.length} across every pipeline</span>
        </div>
        <div id="events-list" class="mb-4 max-h-96 overflow-y-auto rounded-xl border border-base-content/10 px-3">${eventRowsHtml(recentEvents)}</div>`;
}

function wireEventsSection(contentEl: HTMLElement): void {
  const filter = document.getElementById(
    "events-filter",
  ) as HTMLSelectElement | null;
  const list = document.getElementById("events-list");
  if (!filter || !list || recentEvents === null) return;
  list.scrollTop = list.scrollHeight;
  filter.onchange = () => {
    eventsFilter = filter.value;
    list.innerHTML = eventRowsHtml(recentEvents ?? []);
    list.scrollTop = list.scrollHeight;
  };
  // Assignment, not addEventListener: contentEl persists across refreshes.
  contentEl.onclick = (e) => {
    const link = (e.target as Element).closest(
      "[data-pipeline-id]",
    ) as HTMLElement | null;
    if (link?.dataset.pipelineId)
      window.selectPipeline(link.dataset.pipelineId);
  };
}

export async function showSrsLogs(): Promise<void> {
  const contentEl = document.getElementById("srs-logs-content");
  if (!contentEl) return;

  contentEl.textContent = "Loading…";

  const [data, events] = await Promise.all([api.getSrsLogs(), api.getEvents()]);
  if (!data) {
    contentEl.innerHTML =
      '<p class="text-sm text-muted">Could not load the logs.</p>';
    return;
  }
  recentEvents = events;

  const renderTerminal = (
    label: string,
    elId: string,
    tail: ServerLogTail,
  ): string => {
    let section = `<p class="text-xs font-semibold uppercase text-muted mb-2">${label} (last 200 lines)</p>`;
    if (tail.lines.length === 0) {
      const msg =
        tail.source === "none"
          ? `No ${label} log output found — it may not have started yet. In Docker this viewer is always empty; use \`docker compose logs\`.`
          : `${label} log output is empty — no log output yet.`;
      section += `<p class="text-sm text-muted mb-4">${msg}</p>`;
    } else {
      section += terminalBox(elId, tail.lines);
    }
    return section;
  };

  const terminalBox = (elId: string, lines: string[]): string =>
    `<div id="${elId}" class="h-72 overflow-y-auto rounded-xl border border-white/10 bg-black p-2 sm:p-3">
                <pre class="text-gray-300 whitespace-pre-wrap break-all">${lines.map((l) => ansiLineToHtml(l)).join("\n")}</pre>
            </div>`;

  // Not one of LOG_TERMINALS: an empty list is the normal state here, not a service
  // that has not started.
  const REFUSED_TAIL_ID = "refused-log-tail";
  const renderRefused = ({ lines, error }: SrsLogsData["refused"]): string => {
    const head =
      '<p class="text-xs font-semibold uppercase text-muted mb-2">Refused RTMP connections (last 200 lines)</p>';
    if (error) {
      return `${head}<p class="text-sm text-muted mb-4">Could not read the kernel journal: ${escapeHtml(error)}. In Docker there is no connection limit and no journal.</p>`;
    }
    if (lines.length === 0) {
      return `${head}<p class="text-sm text-muted mb-4">No refused connections logged since the server booted. In Docker there is no connection limit.</p>`;
    }
    return head + terminalBox(REFUSED_TAIL_ID, lines);
  };

  let html = eventsSectionHtml();
  for (const { label, elId, key } of LOG_TERMINALS) {
    html += renderTerminal(label, elId, data[key]);
  }
  html += renderRefused(data.refused);

  contentEl.innerHTML = html;
  wireEventsSection(contentEl);
  for (const elId of [...LOG_TERMINALS.map((t) => t.elId), REFUSED_TAIL_ID]) {
    const tailEl = document.getElementById(elId);
    if (tailEl) tailEl.scrollTop = tailEl.scrollHeight;
  }
}

// ── Output copy / paste ───────────────────────────────

export async function copyOutput(): Promise<void> {
  const { pipelineId, outId } = formIds();
  const output = state.config.outputs?.find(
    (o) => String(o.id) === outId && String(o.pipelineId) === pipelineId,
  );
  if (!output) {
    api.showError("Save the output before copying it.");
    return;
  }
  await copyText(JSON.stringify(outputsToCopy([output])[0], null, 2));
}

export async function pasteOutputIntoForm(): Promise<void> {
  const { pipelineId } = formIds();

  const text = await readClipboard();
  if (text === null) return;

  const parsed = parseSingleOutputPayload(text, videoEncodings());
  if ("error" in parsed) {
    api.showError(parsed.error);
    return;
  }
  const payload = parsed.output;

  if (payload.name) {
    const nameEl = document.getElementById(
      "out-name-input",
    ) as HTMLInputElement;
    nameEl.value = payload.name;
    nameEl.classList.remove("input-error");
  }
  if (payload.watchUrl) {
    const watchEl = document.getElementById(
      "out-watch-url-input",
    ) as HTMLInputElement;
    watchEl.value = payload.watchUrl;
    watchEl.classList.remove("input-error");
  }
  if (payload.videoEncoding) {
    (
      document.getElementById("out-video-encoding-input") as HTMLSelectElement
    ).innerHTML = outVideoEncodingOptions(payload.videoEncoding);
  }
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  // A paste that names no audio keeps the form's, and for an SRT destination counts as
  // switching to it when the form had an RTMP one.
  const toRtmp = !payload.url.startsWith("srt://");
  const audioEncoding = adjustedAudioEncoding(
    payload.audioEncoding ?? readAudioEncoding(),
    toRtmp,
    pipeline ? inputTypesOf(pipeline) : [],
    payload.audioEncoding === undefined && !isSrtServer(formServer) && !toRtmp,
  );
  const { server, key } = detectServer(payload.url, restreamTargets());
  populateDestination(pipelineId, server, key, audioEncoding);
  refreshSaveLabel();
}

export async function startAllOutputs(
  pipelineId: string,
  btn: HTMLButtonElement,
): Promise<void> {
  const confirmed = await confirmDialog({
    title: "Start all outputs?",
    message:
      "All outputs for this pipeline will be started. They start staggered to avoid overloading the server.",
    confirmLabel: "Start All",
  });
  if (!confirmed) return;
  let ok = false;
  await withBusy(btn, async () => {
    ok = Boolean(await api.startAllOutputs(pipelineId));
  });
  if (ok) await refreshAfterMutation();
}

export async function stopAllOutputs(
  pipelineId: string,
  btn: HTMLButtonElement,
): Promise<void> {
  const confirmed = await confirmDialog({
    title: "Stop all outputs?",
    message: "All outputs for this pipeline will be stopped.",
    confirmLabel: "Stop All",
    danger: true,
  });
  if (!confirmed) return;
  let ok = false;
  await withBusy(btn, async () => {
    ok = Boolean(await api.stopAllOutputs(pipelineId));
  });
  if (ok) await refreshAfterMutation();
}

export async function copyOutputs(pipelineId: string): Promise<void> {
  const outputs = outputsToCopy(
    (state.config.outputs ?? []).filter(
      (o) => String(o.pipelineId) === pipelineId,
    ),
  );
  await copyText(JSON.stringify(outputs, null, 2));
}

// Adds the clipboard's outputs to the end of the pipeline's list, as new (stopped) outputs.
// Nothing that exists is touched, so it works while outputs run; one whose destination the
// pipeline already has is skipped.
export async function pasteOutputs(
  pipelineId: string,
  btn: HTMLButtonElement,
): Promise<void> {
  const text = await readClipboard();
  if (text === null) return;

  const parsed = parseOutputsPayload(text, videoEncodings());
  if ("error" in parsed) {
    api.showError(parsed.error);
    return;
  }

  const existingUrls = (state.config.outputs ?? [])
    .filter((o) => String(o.pipelineId) === pipelineId)
    .map((o) => o.url);
  const { fresh, skipped } = splitNewOutputs(existingUrls, parsed.outputs);
  if (fresh.length === 0) {
    showNotice(pasteResultMessage(0, skipped.length), "warning");
    return;
  }

  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  const outputs = withPastedAudio(
    completeOutputs(fresh, existingUrls.length),
    pipeline ? inputTypesOf(pipeline) : [],
  );
  await withBusy(btn, async () => {
    const created = await api.createOutputsBulk(pipelineId, outputs);
    if (!created) return;
    await refreshAfterMutation();
    showNotice(
      pasteResultMessage(fresh.length, skipped.length),
      skipped.length > 0 ? "warning" : "success",
    );
  });
}
