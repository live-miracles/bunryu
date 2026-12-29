import type {
  ConfigData,
  HealthData,
  MetricSample,
  OnAirInput,
  PipelineView,
  RejectedPublish,
  SystemMetrics,
} from "../types.ts";
import { type ChartView, LIVE_CHART_VIEW } from "./chart-view.ts";
import type { OutputsFilter } from "./outputs-filter.ts";

export type OverviewFilter = "all" | "active" | "issues";

export interface AppState {
  config: Partial<ConfigData>;
  health: Partial<HealthData>;
  pipelines: PipelineView[];
  metrics: Partial<SystemMetrics>;
  metricsHistory: MetricSample[];
  // Recent publish/play attempts the server refused (from the hooks of SRS and Goryu).
  rejectedPublishes: RejectedPublish[];
  rejectedOmitted: number;
  // The range and position of the Overview charts. Reset on reload.
  chartView: ChartView;
  // Overview table filter: 'active' keeps the active rows (see Active in GLOSSARY.md),
  // 'issues' keeps only rows with a warning, an error or advice, so a failing
  // input/output is findable at a glance at the 50-input / 500-output scale.
  overviewFilter: OverviewFilter;
  // Overview search boxes (by name), one per table; per-browser and reset on reload.
  inputSearch: string;
  outputSearch: string;
  // The Outputs list's filter box and "Issues" button for the selected
  // pipeline; per-browser, and reset when another pipeline is selected.
  outputsListSearch: string;
  outputsListFilter: OutputsFilter;
  // Which pipeline groups are collapsed in the left-column list. Per-browser
  // only (localStorage, see saveCollapsedGroups) — intentionally not stored
  // server-side, so it doesn't sync across viewers.
  collapsedGroupIds: Set<number>;
  // The Main, Backup or Video tab each pipeline with backup on has open, by pipeline id; one
  // not here shows the on-air input (shownInput in core/backup-input.ts). Per-browser, reset
  // on reload.
  inputTabs: Map<string, OnAirInput>;
  // Pipelines whose switch this page asked for and has no answer to yet.
  switching: Set<string>;
}

const COLLAPSED_GROUPS_KEY = "bunryu.collapsedGroups";

// Group ids are never reused, so an id left behind by a deleted group is harmless.
function loadCollapsedGroups(): Set<number> {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(COLLAPSED_GROUPS_KEY) ?? "[]",
    );
    if (Array.isArray(saved)) return new Set(saved.filter(Number.isInteger));
  } catch {
    // Storage blocked or a corrupt value: start with every group expanded.
  }
  return new Set();
}

export function saveCollapsedGroups(): void {
  try {
    localStorage.setItem(
      COLLAPSED_GROUPS_KEY,
      JSON.stringify([...state.collapsedGroupIds]),
    );
  } catch {
    // Storage blocked: the collapsed groups last until the page is reloaded.
  }
}

export const state: AppState = {
  config: {},
  health: {},
  pipelines: [],
  metrics: {},
  metricsHistory: [],
  rejectedPublishes: [],
  rejectedOmitted: 0,
  chartView: LIVE_CHART_VIEW,
  overviewFilter: "all",
  inputSearch: "",
  outputSearch: "",
  outputsListSearch: "",
  outputsListFilter: "all",
  collapsedGroupIds: loadCollapsedGroups(),
  inputTabs: new Map(),
  switching: new Set(),
};

// The video encodings the server has, or the common ones until its config has loaded.
export function videoEncodings(): readonly string[] {
  return state.config.encodings ?? ["copy", "720p", "1080p"];
}

// "Now" on the server's clock: the health snapshot's own generatedAt rather than
// the browser's Date.now(). Comparing a server-issued timestamp against the
// client's wall clock makes staleness detection sensitive to client/server
// clock skew — a client clock running fast enough looks permanently "stalled"
// even when the relay is flowing normally.
export function healthNowMs(): number {
  const generatedAt = state.health.generatedAt;
  const parsed = generatedAt ? new Date(generatedAt).getTime() : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}
