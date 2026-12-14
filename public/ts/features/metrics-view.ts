import { hostAlertSeverity } from "../core/host-alerts.ts";
import { state } from "../core/state.ts";
import { formatBitrate, formatBytes, setInnerText } from "../core/utils.ts";
import type { HostAlert, PipelineInput, PipelineView } from "../types.ts";
import {
  getPreviewInput,
  getPreviewPipelineId,
  isPreviewStarting,
  populatePreviewTrackSelect,
  stopCurrentPreview,
  syncPreviewControls,
} from "./preview.ts";

type MetricsViewDeps = {
  setMetricSeverity: (
    id: string,
    severity: HostAlert["severity"] | null,
  ) => void;
};

export function renderMetrics(deps: MetricsViewDeps): void {
  const metrics = state.metrics;
  const cpu = metrics.cpu ?? null;
  const ram = metrics.ram ?? null;
  const disk = metrics.disk ?? null;
  const net = metrics.net ?? null;
  // The colours come from the server's host alerts, not from a threshold of the dashboard's own.
  const hostAlerts = state.health.hostAlerts ?? [];
  const cpuPercent = cpu ? cpu.percent : null;
  const ramPercent = ram
    ? Math.round((ram.usedBytes / ram.totalBytes) * 100)
    : null;
  const diskPercent = disk
    ? Math.round((disk.usedBytes / disk.totalBytes) * 100)
    : null;

  // The navbar shows only live usage; the machine's size lives in Settings.
  setInnerText("navbar-cpu-value", cpu ? `CPU ${cpuPercent}%` : "CPU —");
  deps.setMetricSeverity(
    "navbar-cpu-value",
    hostAlertSeverity(hostAlerts, "cpu"),
  );
  setInnerText("navbar-ram-value", ram ? `RAM ${ramPercent}%` : "RAM —");
  deps.setMetricSeverity(
    "navbar-ram-value",
    hostAlertSeverity(hostAlerts, "memory"),
  );
  setInnerText("navbar-disk-value", disk ? `Disk ${diskPercent}%` : "Disk —");
  deps.setMetricSeverity(
    "navbar-disk-value",
    hostAlertSeverity(hostAlerts, "disk"),
  );
  setInnerText(
    "navbar-net-rx",
    net ? `↓ ${formatBitrate((net.rxBytesPerSec * 8) / 1000)}` : "↓ —",
  );
  setInnerText(
    "navbar-net-tx",
    net ? `↑ ${formatBitrate((net.txBytesPerSec * 8) / 1000)}` : "↑ —",
  );

  setInnerText("v-cpu", cpu ? `${cpu.cores} cores` : "—");
  setInnerText("v-ram", ram ? formatBytes(ram.totalBytes) : "—");
  setInnerText("v-disk", disk ? formatBytes(disk.totalBytes) : "—");
}

// `input`: the input of a backup pipeline the open tab shows, null for the pipeline's own
// stream. A preview of the other input is stopped when the tab changes.
export function renderPreview(
  pipeline: PipelineView,
  input: PipelineInput | null,
): void {
  const section = document.getElementById("preview-section");
  if (!section) return;

  const running = getPreviewPipelineId() === pipeline.id;
  if (!pipeline.input.connected) {
    section.classList.add("hidden");
    if (running) stopCurrentPreview();
    return;
  }

  section.classList.remove("hidden");

  const activePid = getPreviewPipelineId();
  if (activePid && (activePid !== pipeline.id || getPreviewInput() !== input)) {
    stopCurrentPreview();
  }

  populatePreviewTrackSelect(pipeline);
  if (!isPreviewStarting())
    syncPreviewControls(getPreviewPipelineId() === pipeline.id);
}
