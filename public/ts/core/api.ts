import type {
  ActivityEvent,
  ConfigData,
  HealthData,
  InputSettings,
  KeyVaultStatusData,
  LayoutOrderEntry,
  LegHistoryData,
  MediaData,
  MetricSample,
  OnAirInput,
  OutputErrorRecord,
  OutputPayload,
  PipelineGroup,
  PipelineInput,
  PipelineLog,
  PipelineView,
  RejectedPublishesData,
  SrsLogsData,
  SystemMetrics,
} from "../types.ts";
import { mediaFilePath, previewPath } from "./media.ts";

// Why the server's answers do not arrive, as the banner says it.
const CONNECTION_PROBLEMS = {
  unreachable: "Cannot reach server — retrying…",
  // The login in front of the server (Cloudflare Access) ended: it redirects every request to
  // its own page, which only a page load can follow.
  "signed-out": "Signed out — reload the page",
};
type ConnectionProblem = keyof typeof CONNECTION_PROBLEMS;

let loadingCount = 0;
let connectionProblem: ConnectionProblem | null = null;

export function isServerUnreachable(): boolean {
  return connectionProblem !== null;
}

function setConnectionBanner(problem: ConnectionProblem | null): void {
  if (problem === connectionProblem) return;
  connectionProblem = problem;
  const text = document.getElementById("connection-banner-text");
  if (text && problem) text.textContent = CONNECTION_PROBLEMS[problem];
  const banner = document.getElementById("connection-banner");
  banner?.classList.toggle("hidden", !problem);
  banner?.classList.toggle("flex", !!problem);
}

function setLoading(active: boolean): void {
  const el = document.getElementById("saving-badge");
  if (active) {
    loadingCount++;
    el?.classList.remove("hidden");
    el?.classList.add("flex");
  } else {
    loadingCount = Math.max(0, loadingCount - 1);
    if (loadingCount === 0) {
      el?.classList.add("hidden");
      el?.classList.remove("flex");
    }
  }
}

// A modal dialog is in the browser's top layer, above any z-index, so a message raised while
// one is open (a failed paste or save in the output form) would show under its backdrop. The
// banner is a popover, which joins the top layer later and so shows above an open dialog.
let errorTimer: ReturnType<typeof setTimeout> | undefined;
export function showError(msg: unknown): void {
  const el = document.getElementById("error-msg");
  const alert = document.getElementById("error-alert");
  if (el) el.textContent = String(msg);
  alert?.classList.remove("hidden");
  try {
    alert?.showPopover?.();
  } catch {
    /* already showing */
  }
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    try {
      alert?.hidePopover?.();
    } catch {
      /* already hidden */
    }
    alert?.classList.add("hidden");
  }, 5000);
}

const isMutating = (method: string) =>
  !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());

// A read that gets no answer (a half-open connection) is abandoned, so the refresh loop
// is not stuck behind it. A change is never abandoned: it may have been applied.
const READ_TIMEOUT_MS = 15_000;

async function apiRequest<T>(
  url: string,
  opts: {
    method?: string;
    body?: unknown;
    silent?: boolean;
    timeoutMs?: number;
    // Called with a refusal's status and body before it is shown; true means the caller deals
    // with it, so no error is shown.
    handleRefusal?: (status: number, body: unknown) => boolean;
  } = {},
): Promise<T | null> {
  const method = opts.method?.toUpperCase() || "GET";
  // The server never redirects an API request, so a redirect is the login in front of it.
  const fetchOpts: RequestInit = { method, redirect: "manual" };
  const timeoutMs =
    opts.timeoutMs ?? (isMutating(method) ? undefined : READ_TIMEOUT_MS);
  const controller = timeoutMs ? new AbortController() : undefined;
  if (controller) fetchOpts.signal = controller.signal;
  const timeout = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : undefined;
  if (opts.body !== undefined) {
    fetchOpts.headers = { "Content-Type": "application/json" };
    fetchOpts.body = JSON.stringify(opts.body);
  }
  const showLoading = isMutating(method) && !opts.silent;
  if (showLoading) setLoading(true);
  try {
    const res = await fetch(url, fetchOpts);
    if (res.type === "opaqueredirect") {
      setConnectionBanner("signed-out");
      return null;
    }
    if (res.status === 401) {
      window.location.href = "/login";
      return null;
    }
    const data = (await res.json().catch(() => undefined)) as
      | (T & { error?: string })
      | undefined;
    if (!res.ok) {
      // The server answers in JSON, also its failures: this is the error page of a proxy or
      // tunnel that cannot reach it. A change still says that it failed.
      if (res.status >= 500 && data === undefined) {
        setConnectionBanner("unreachable");
        if (!isMutating(method)) return null;
      }
      if (!opts.handleRefusal?.(res.status, data)) {
        showError(data?.error || `HTTP ${res.status}`);
      }
      return null;
    }
    if (data === undefined) throw new Error("invalid JSON response");
    setConnectionBanner(null);
    return data;
  } catch {
    setConnectionBanner("unreachable");
    return null;
  } finally {
    if (timeout) clearTimeout(timeout);
    if (showLoading) setLoading(false);
  }
}

export const getConfig = () => apiRequest<ConfigData>("/api/config");
export const getHealth = () => apiRequest<HealthData>("/api/health");
export const getKeyVaultStatus = () =>
  apiRequest<KeyVaultStatusData>("/api/settings/key-vault/status");
export const getRejectedPublishes = () =>
  apiRequest<RejectedPublishesData>("/api/rejected-publishes");
export const getSystemMetrics = () =>
  apiRequest<SystemMetrics>("/api/metrics/system");
export const getMetricsHistory = (after?: number) =>
  apiRequest<MetricSample[]>(
    after === undefined
      ? "/api/metrics/history"
      : `/api/metrics/history?after=${after}`,
  );
export const getLegHistory = (pipelineId: string, after?: number) =>
  apiRequest<LegHistoryData>(
    `/api/health/pipelines/${encodeURIComponent(pipelineId)}/legs/history${after === undefined ? "" : `?after=${after}`}`,
  );

export const updateGeneralSettings = (name: string, publicHost: string) =>
  apiRequest<{ serverName: string; publicHost: string }>(
    "/api/settings/general",
    {
      method: "POST",
      body: { name, publicHost },
    },
  );

export const updateBackupInputOption = (enabled: boolean) =>
  apiRequest<{ backupInputOption: boolean }>(
    "/api/settings/backup-input-option",
    {
      method: "POST",
      body: { enabled },
    },
  );

export interface KeyVaultSettingsInput {
  url: string;
  // Empty keeps the saved one.
  secret: string;
}

export const updateKeyVaultSettings = (input: KeyVaultSettingsInput) =>
  apiRequest<{ keyVault: ConfigData["keyVault"] }>("/api/settings/key-vault", {
    method: "POST",
    body: input,
  });

export const updateLayoutOrder = (order: LayoutOrderEntry[]) =>
  apiRequest<{ ok: true }>("/api/settings/layout-order", {
    method: "POST",
    body: { order },
  });

export const updatePipelineGroups = (groups: { id?: number; name: string }[]) =>
  apiRequest<{ groups: PipelineGroup[] }>("/api/settings/pipeline-groups", {
    method: "POST",
    body: { groups },
  });

// Deletes the group and every pipeline in it; the server refuses while one of them has an
// output that is not stopped.
export const deletePipelineGroup = (id: number) =>
  apiRequest(`/api/settings/pipeline-groups/${id}`, { method: "DELETE" });

// With no options the server picks the name. It always makes the pipeline's stream key.
export const createPipeline = (opts?: {
  name: string;
  groupId: number | null;
  inputs?: InputSettings;
}) =>
  apiRequest<{ id: string }>("/api/pipelines", {
    method: "POST",
    ...(opts
      ? {
          body: {
            name: opts.name,
            ...(opts.groupId !== null ? { groupId: opts.groupId } : {}),
            ...opts.inputs,
          },
        }
      : {}),
  });

// Saves only what is being changed: a setting left out stays, so a save cannot undo a change
// made elsewhere. The server refuses a change of the input settings while an output is in use,
// and takes the unchanged ones always.
export const updatePipeline = (
  id: string,
  change: Partial<InputSettings> & {
    name?: string;
    groupId?: number | null;
    record?: boolean;
    recordSplitMinutes?: number;
  },
) =>
  // `audioUpdatedOutputs` counts the outputs whose audio a change of input type rewrote.
  apiRequest<{ audioUpdatedOutputs?: number }>(`/api/pipelines/${id}`, {
    method: "POST",
    body: change,
  });

export type SwitchAnswer = "switched" | "needs-confirmation" | "refused";

// Asks for a change that may restart the running outputs. The server first wants that confirmed
// ("needs-confirmation", nothing shown); any other refusal is shown.
async function requestSwitchover(
  path: string,
  body: { confirmRestart: boolean } & Record<string, unknown>,
): Promise<SwitchAnswer> {
  let needsConfirmation = false;
  const answer = await apiRequest(path, {
    method: "POST",
    body,
    handleRefusal: (status, refusal) => {
      needsConfirmation =
        status === 409 &&
        typeof refusal === "object" &&
        refusal !== null &&
        "reason" in refusal &&
        refusal.reason === "needs-confirmation";
      return needsConfirmation;
    },
  });
  if (answer !== null) return "switched";
  return needsConfirmation ? "needs-confirmation" : "refused";
}

// Puts the input on air.
export const switchInput = (
  pipelineId: string,
  to: OnAirInput,
  confirmRestart: boolean,
) =>
  requestSwitchover(`/api/pipelines/${pipelineId}/switch`, {
    to,
    confirmRestart,
  });

// Sets the pipeline's video input. A change while the video is on air restarts the Switcher
// on it.
export const updatePipelineVideo = (
  id: string,
  video: Partial<Pick<PipelineView, "video" | "videoMode" | "videoStartSec">>,
  confirmRestart: boolean,
) => requestSwitchover(`/api/pipelines/${id}`, { ...video, confirmRestart });

export const restartSwitcher = (pipelineId: string) =>
  apiRequest(`/api/pipelines/${pipelineId}/switcher/restart`, {
    method: "POST",
  });

export const getRecordingHistory = (pipelineId: string) =>
  apiRequest<{ history: OutputErrorRecord[] }>(
    `/api/pipelines/${pipelineId}/recording/history`,
  );

export const getSwitcherHistory = (pipelineId: string) =>
  apiRequest<{ history: OutputErrorRecord[] }>(
    `/api/pipelines/${pipelineId}/switcher/history`,
  );

export const deletePipeline = (id: string) =>
  apiRequest(`/api/pipelines/${id}`, { method: "DELETE" });

export const createOutput = (pipelineId: string, data: OutputPayload) =>
  apiRequest(`/api/pipelines/${pipelineId}/outputs`, {
    method: "POST",
    body: data,
  });

// A changed destination or encoding restarts a running output; the response says so
// (`restarted`).
export const updateOutput = (
  pipelineId: string,
  outId: string,
  data: OutputPayload,
) =>
  apiRequest(`/api/pipelines/${pipelineId}/outputs/${outId}`, {
    method: "POST",
    body: data,
  });

export const deleteOutput = (pipelineId: string, outId: string) =>
  apiRequest(`/api/pipelines/${pipelineId}/outputs/${outId}`, {
    method: "DELETE",
  });

export const createOutputsBulk = (
  pipelineId: string,
  outputs: OutputPayload[],
) =>
  apiRequest(`/api/pipelines/${pipelineId}/outputs/bulk`, {
    method: "POST",
    body: { outputs },
  });

export const startAllOutputs = (pipelineId: string) =>
  apiRequest(`/api/pipelines/${pipelineId}/outputs/start-all`, {
    method: "POST",
  });

export const stopAllOutputs = (pipelineId: string) =>
  apiRequest(`/api/pipelines/${pipelineId}/outputs/stop-all`, {
    method: "POST",
  });

export const startOutput = (pipelineId: string, outId: string) =>
  apiRequest(`/api/pipelines/${pipelineId}/outputs/${outId}/start`, {
    method: "POST",
  });

export const stopOutput = (pipelineId: string, outId: string) =>
  apiRequest(`/api/pipelines/${pipelineId}/outputs/${outId}/stop`, {
    method: "POST",
  });

// A shared encode's id is "<pipeline>:<recipe key>" (an output's has no colon); its routes
// name it by the key alone.
const processPath = (pipelineId: string, id: string): string => {
  const colon = id.indexOf(":");
  return colon === -1
    ? `/api/pipelines/${pipelineId}/outputs/${id}`
    : `/api/pipelines/${pipelineId}/shared-encodes/${id.slice(colon + 1)}`;
};

export const restartOutput = (pipelineId: string, outId: string) =>
  apiRequest(`${processPath(pipelineId, outId)}/restart`, {
    method: "POST",
  });

export const reprobeInput = (pipelineId: string) =>
  apiRequest(`/api/pipelines/${pipelineId}/reprobe`, { method: "POST" });

export const getOutputErrorHistory = (pipelineId: string, outId: string) =>
  apiRequest<OutputErrorRecord[]>(`${processPath(pipelineId, outId)}/errors`);

// `input`: the input of a pipeline with backup on to show; null for the pipeline's own stream.
export const startPreview = (
  pipelineId: string,
  audioTrackCount: number,
  input: PipelineInput | null,
) =>
  apiRequest<{ hlsUrl: string }>(`/api/pipelines/${pipelineId}/preview/start`, {
    method: "POST",
    body: { audioTrackCount, ...(input ? { input } : {}) },
    silent: true,
  });

// `id`: a pipeline's id, or filePreviewId() of a video.
export const stopPreview = (id: string) =>
  apiRequest(`${previewPath(id)}/stop`, { method: "POST", silent: true });

export const previewKeepalive = (id: string) =>
  apiRequest<{ active: boolean }>(`${previewPath(id)}/keepalive`, {
    method: "POST",
    silent: true,
  });

export const startFilePreview = (name: string, start: number) =>
  apiRequest<{ hlsUrl: string }>(`${mediaFilePath(name)}/preview/start`, {
    method: "POST",
    body: { start },
    silent: true,
  });

// A first listing probes every video, two at a time.
const MEDIA_LIST_TIMEOUT_MS = 120_000;

export const getMedia = () =>
  apiRequest<MediaData>("/api/media", { timeoutMs: MEDIA_LIST_TIMEOUT_MS });

export const renameMedia = (name: string, newName: string) =>
  apiRequest<{ ok: boolean }>(`${mediaFilePath(name)}/rename`, {
    method: "POST",
    body: { name: newName },
  });

export const deleteMedia = (name: string) =>
  apiRequest<{ ok: boolean }>(mediaFilePath(name), { method: "DELETE" });

const uploadPath = (name: string) =>
  `/api/media/uploads/${encodeURIComponent(name)}`;

export const cancelMediaUpload = (name: string) =>
  apiRequest<{ ok: boolean }>(uploadPath(name), {
    method: "DELETE",
    silent: true,
  });

export interface ChunkAnswer {
  // 0: no answer.
  status: number;
  // The size of the server's copy, on an offset the server does not accept.
  have?: number;
  error?: string;
}

// One chunk of an upload. XMLHttpRequest, because fetch reports no upload progress.
export function putMediaChunk(
  name: string,
  offset: number,
  size: number,
  chunk: Blob,
  onProgress: (sentBytes: number) => void,
  signal: AbortSignal,
): Promise<ChunkAnswer> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open("PUT", `${uploadPath(name)}?offset=${offset}&size=${size}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onloadend = () => {
      signal.removeEventListener("abort", abort);
      if (xhr.status === 401) window.location.href = "/login";
      let body: { offset?: number; error?: string } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* a proxy's error page, or no answer: the status says enough */
      }
      resolve({
        status: xhr.status,
        have: xhr.status === 409 ? body.offset : undefined,
        error: body.error,
      });
    };
    signal.addEventListener("abort", abort);
    xhr.send(chunk);
  });
}

export const logout = () =>
  apiRequest<{ ok: boolean }>("/api/auth/logout", { method: "POST" });

export const getVersion = () =>
  apiRequest<{
    app: string;
    commit: string;
    srs: string;
    srtRelay: string;
    ffmpeg: string;
    node: string;
    os: string;
    kernel: string;
    cpuModel: string;
    // Kernel ceilings for a socket's UDP buffers; null when unreadable.
    rmemMaxBytes: number | null;
    wmemMaxBytes: number | null;
  }>("/api/version");

export const changePassword = (currentPassword: string, newPassword: string) =>
  apiRequest<{ ok: boolean }>("/api/auth/change-password", {
    method: "POST",
    body: { currentPassword, newPassword },
  });

export const resetSrtPassphrase = () =>
  apiRequest<{ ok: boolean }>("/api/settings/reset-srt-passphrase", {
    method: "POST",
  });

export const getPipelineLogs = (pipelineId: string) =>
  apiRequest<PipelineLog[]>(`/api/pipelines/${pipelineId}/logs`);

export const getSrsLogs = () => apiRequest<SrsLogsData>("/api/srs-logs");

export const getEvents = () => apiRequest<ActivityEvent[]>("/api/events");
