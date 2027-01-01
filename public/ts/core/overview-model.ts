import type {
  OutputView,
  PipelineView,
  ProcUsage,
  RecordingView,
  SrtBondingLeg,
  StatusVerdict,
  SystemMetrics,
} from "../types.ts";
import {
  type InputLine,
  inputLabel,
  inputLines,
  pipelineNotices,
} from "./backup-input.ts";
import { adviceByOutput } from "./output-advice.ts";
import { matchesName } from "./overview-filter.ts";
import {
  affectedOutputCount,
  isOffline,
  isProblem,
  type OutputProblem,
  outputHasIssue,
  outputIsActive,
  pipelineProblems,
} from "./problems.ts";
import type { RelayHealth } from "./relay-status.ts";
import { sharedEncodeLabel } from "./renditions.ts";
import type { OverviewFilter } from "./state.ts";
import type { InputStatus, OutStatus, StatusIssue } from "./status.ts";

// Everything the Overview draws that is a decision and not markup: which rows each
// table shows under the All / Active / Issues filter and the search boxes, how many
// there are in each count, the sentence an empty table shows, and the System usage
// sums. `overview-view.ts` turns the result into HTML. Pure, so a test needs no DOM.

export interface OverviewTable<Row> {
  // The rows to draw: the filter and the search applied.
  rows: Row[];
  // Counts that ignore the filter and the search, so a chip or heading keeps its figure
  // while rows are hidden.
  total: number;
  issues: number;
  active: number;
  // The rows with an issue, the filter and the search ignored.
  issueRows: Row[];
  // The sentence for a table with no rows to draw, or null when the table is left out
  // (relay and shared encodes with none at all) or has rows.
  empty: string | null;
}

export interface RelayRow {
  pipeline: PipelineView;
  relay: RelayHealth;
}

export interface InputRow {
  pipeline: PipelineView;
  status: InputStatus;
  // Outputs in trouble because this input is offline; the input is then an issue itself.
  affectedOutputs: number;
  // One table row each: the pipeline's input, or Main and Backup with backup on. The
  // pipeline's own advice (core/backup-input.ts pipelineNotices, also an issue) is on the
  // on-air line.
  lines: InputLine[];
}

export interface OutputRow {
  pipeline: PipelineView;
  output: OutputView;
  status: OutStatus;
  // Advice about the output (see core/output-advice.ts): a yellow outline and lines in the
  // issues line, never a problem.
  notices: string[];
}

// One System usage figure per column. null is "not reported", drawn as a dash.
export interface UsageRow {
  node: number | null;
  srs: number | null;
  relay: number | null;
  outs: number | null;
  // The sum of the Bunryu processes above that reported.
  app: number | null;
  system: number | null;
}

// One row of the "Pipeline processes" table: an FFmpeg process the server runs for a
// pipeline that is not one of its outputs. `kind` says which, `label` is how the row names
// it after the pipeline ("Shared encode 720p").
export interface ProcessRow {
  pipeline: PipelineView;
  kind: "shared-encode" | "switcher" | "recording";
  // Tells a pipeline's shared encodes apart, for their History.
  id: string;
  label: string;
  status: OutStatus;
  issues: StatusIssue[];
  // "stopped" for a shared encode no output wants.
  desiredState: OutputView["desiredState"];
  figures: ProcessFigures;
}

type ProcessFigures = Pick<
  OutputView,
  | "startedAtMs"
  | "bitrateKbps"
  | "cpuPercent"
  | "memoryUsageBytes"
  | "memoryLimitBytes"
  | "failures"
  | "lastError"
>;

// A Switcher the health poll has not reported yet.
const NO_FIGURES: ProcessFigures = {
  startedAtMs: null,
  bitrateKbps: null,
  cpuPercent: null,
  memoryUsageBytes: null,
  memoryLimitBytes: null,
  failures: 0,
  lastError: null,
};

export interface OverviewModel {
  relay: OverviewTable<RelayRow> & { legIpHeader: string };
  inputs: OverviewTable<InputRow>;
  outputs: OverviewTable<OutputRow>;
  processes: OverviewTable<ProcessRow>;
  // The All / Active / Issues chips.
  totals: { all: number; active: number; issues: number };
  usage: {
    uptimeSeconds: number | null;
    // Single-core relative: 100 is one full core, so the sums can pass 100.
    cpuPercent: UsageRow;
    ramBytes: UsageRow;
    downlinkKbps: UsageRow;
    uplinkKbps: UsageRow;
  };
}

export interface OverviewModelInput {
  pipelines: PipelineView[];
  metrics: Partial<SystemMetrics>;
  relayProcessRunning: boolean;
  nowMs: number;
  filter: OverviewFilter;
  inputSearch: string;
  // Filters the Outputs table and the Pipeline processes table.
  outputSearch: string;
}

// The problem of an offline input that outputs are waiting for.
export function affectedOutputsIssue(affected: number): StatusIssue {
  return {
    severity: "warning",
    message: `No publisher is connected; ${affected} output${affected === 1 ? "" : "s"} affected.`,
  };
}

// One line of "Needs attention": a row of any table that has an issue.
export interface AttentionItem {
  pipelineId: string;
  pipelineName: string;
  // What it is within the pipeline: "Input", an output's name, "Shared encode 720p".
  name: string;
  status: InputStatus | OutStatus;
  // It has advice, which is not a status (a yellow outline).
  notice: boolean;
  messages: string[];
}

const ATTENTION_ORDER: Record<InputStatus | OutStatus, number> = {
  error: 0,
  warn: 1,
  off: 2,
  good: 2,
};

// One line for a pipeline's outputs that say exactly the same: a lost input is one cause, not a
// line per output.
function groupAlike(items: AttentionItem[]): AttentionItem[] {
  const groups = new Map<string, AttentionItem[]>();
  for (const i of items) {
    const key = JSON.stringify([i.pipelineId, i.status, i.notice, i.messages]);
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  return [...groups.values()].map((alike) =>
    alike.length === 1
      ? alike[0]
      : { ...alike[0], name: `${alike.length} outputs` },
  );
}

// Everything the Issues filter keeps, in one list: errors, then warnings, then what only has
// advice, each in the tables' order.
export function attentionItems(
  model: Pick<OverviewModel, "relay" | "inputs" | "outputs" | "processes">,
): AttentionItem[] {
  const item = (
    pipeline: PipelineView,
    name: string,
    status: AttentionItem["status"],
    issues: StatusIssue[],
    notices: string[] = [],
  ): AttentionItem => ({
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    name,
    status,
    notice: notices.length > 0,
    messages: [...issues.map((i) => i.message), ...notices],
  });
  return [
    ...model.inputs.issueRows.map((r) => {
      const affected = r.affectedOutputs > 0;
      return item(
        r.pipeline,
        "Input",
        affected && r.status !== "error" ? "warn" : r.status,
        affected
          ? [affectedOutputsIssue(r.affectedOutputs)]
          : r.pipeline.input.verdict.issues,
        pipelineNotices(r.pipeline),
      );
    }),
    ...model.relay.issueRows.map((r) =>
      item(r.pipeline, "SRT link", r.relay.status, r.relay.issues),
    ),
    ...groupAlike(
      model.outputs.issueRows.map((r) =>
        item(
          r.pipeline,
          r.output.name,
          r.status,
          r.output.verdict.issues,
          r.notices,
        ),
      ),
    ),
    ...model.processes.issueRows.map((r) =>
      item(r.pipeline, r.label, r.status, r.issues),
    ),
  ].sort((a, b) => ATTENTION_ORDER[a.status] - ATTENTION_ORDER[b.status]);
}

interface Candidate<Row> {
  row: Row;
  issue: boolean;
  active: boolean;
  matches: boolean;
}

interface TableWords {
  // What the table lists, for "No <noun> match …"; absent for a table with no search box.
  noun?: string;
  noIssues: string;
  noActive: string;
  // Shown when there is nothing to list at all; null leaves the table out.
  none: string | null;
}

function buildTable<Row>(
  candidates: Candidate<Row>[],
  filter: OverviewFilter,
  search: string,
  words: TableWords,
): OverviewTable<Row> {
  const rows = candidates
    .filter(
      (c) =>
        (filter !== "issues" || c.issue) &&
        (filter !== "active" || c.active) &&
        c.matches,
    )
    .map((c) => c.row);
  const issueRows = candidates.filter((c) => c.issue).map((c) => c.row);
  let empty: string | null = null;
  if (candidates.length === 0) {
    empty = words.none;
  } else if (rows.length === 0) {
    empty =
      words.noun !== undefined && search.trim() !== ""
        ? `No ${words.noun} match “${search.trim()}”.`
        : filter === "issues"
          ? words.noIssues
          : words.noActive;
  }
  return {
    rows,
    total: candidates.length,
    issues: issueRows.length,
    issueRows,
    active: candidates.filter((c) => c.active).length,
    empty,
  };
}

// A relay pipeline is listed once the relay has seen anything of it.
function isRelayActive(p: PipelineView): boolean {
  const b = p.srtBonding;
  return (
    b.inputActive ||
    (b.input.recvPacketsTotal ?? 0) > 0 ||
    b.input.recvUniquePacketsTotal > 0 ||
    (b.input.retransTotal ?? 0) > 0 ||
    (b.input.recvLossTotal ?? 0) > 0 ||
    (b.input.recvDropTotal ?? 0) > 0
  );
}

// The Detailed stats table's wording: a bonded input's links are legs.
function legIpHeader(relayPipelines: PipelineView[]): string {
  const bonded = relayPipelines.map((p) => p.srtBonding.input.bonded);
  return !bonded.includes(true)
    ? "Source IP"
    : bonded.includes(false)
      ? "Leg / Source IP"
      : "Leg IP";
}

function sumKnown(values: Array<number | null | undefined>): number | null {
  let sum = 0;
  let known = false;
  for (const v of values) {
    if (v != null) {
      sum += v;
      known = true;
    }
  }
  return known ? sum : null;
}

// Fed locally by a chained pipeline's output, not by the network.
const isLoopbackHost = (host: string | null | undefined): boolean =>
  host === "localhost" || host === "127.0.0.1";

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

const legRateKbps = (leg: SrtBondingLeg): number | null =>
  leg.recvRateMbps == null ? null : leg.recvRateMbps * 1000;

export function buildOverviewModel(input: OverviewModelInput): OverviewModel {
  const { pipelines, metrics: m, filter } = input;

  const ctx = {
    relayProcessRunning: input.relayProcessRunning,
    nowMs: input.nowMs,
    advice: adviceByOutput(pipelines),
  };
  const rolled = pipelines.map((pipeline) => pipelineProblems(pipeline, ctx));

  const relayPipelines = pipelines.filter(isRelayActive);
  const relay = buildTable(
    rolled
      .filter(({ pipeline }) => isRelayActive(pipeline))
      .map(
        ({ pipeline, relay: health }): Candidate<RelayRow> => ({
          row: { pipeline, relay: health },
          issue: isProblem(health.status),
          active: !isOffline(health.status),
          matches: true,
        }),
      ),
    filter,
    "",
    {
      noIssues: "No SRT link issues.",
      noActive: "No active SRT links.",
      none: null,
    },
  );

  // An input nobody publishes to is "off". With outputs in trouble because of it, it is
  // also an issue, so the Issues view lists the cause beside its affected outputs.
  const inputs = buildTable(
    rolled.map(({ pipeline, active }): Candidate<InputRow> => {
      const status = pipeline.input.verdict.status;
      const affectedOutputs = affectedOutputCount(
        status,
        pipeline.outs.map((o) => o.verdict.status),
      );
      return {
        row: {
          pipeline,
          status,
          affectedOutputs,
          lines: inputLines(pipeline),
        },
        issue:
          isProblem(status) ||
          affectedOutputs > 0 ||
          pipelineNotices(pipeline).length > 0,
        // The pipeline's: an offline input whose outputs wait for it is active.
        active,
        matches: matchesName(
          input.inputSearch,
          pipeline.name,
          pipeline.streamKey,
          pipeline.rtmpPublishUrl,
          pipeline.srtPublishUrl,
        ),
      };
    }),
    filter,
    input.inputSearch,
    {
      noun: "inputs",
      noIssues: "No input issues.",
      noActive: "No active inputs.",
      none: "No pipelines yet.",
    },
  );

  // `names` are what the Outputs search box matches besides the pipeline's name.
  const outputCandidate = (
    pipeline: PipelineView,
    found: OutputProblem,
    names: string[],
    active: boolean,
  ): Candidate<OutputRow> => ({
    row: {
      pipeline,
      output: found.output,
      status: found.status,
      notices: found.notices,
    },
    issue: outputHasIssue(found),
    active,
    matches: matchesName(input.outputSearch, pipeline.name, ...names),
  });
  const processCandidate = (
    row: ProcessRow,
    issue: boolean,
    active: boolean,
  ): Candidate<ProcessRow> => ({
    row,
    issue,
    active,
    matches: matchesName(input.outputSearch, row.pipeline.name, row.label),
  });
  // The Switcher's or the recording's row; a Switcher has no verdict until the first poll
  // reports it.
  const jobCandidate = (
    pipeline: PipelineView,
    kind: "switcher" | "recording",
    label: string,
    verdict: StatusVerdict | undefined,
    figures: ProcessFigures,
    active: boolean,
  ): Candidate<ProcessRow> => {
    const status = verdict?.status ?? "off";
    return processCandidate(
      {
        pipeline,
        kind,
        id: kind,
        label,
        status,
        issues: verdict?.issues ?? [],
        desiredState: "running",
        figures,
      },
      isProblem(status),
      active,
    );
  };
  const switcherCandidate = (pipeline: PipelineView) =>
    jobCandidate(
      pipeline,
      "switcher",
      `Switcher (${inputLabel(pipeline.onAir)})`,
      pipeline.switcher?.verdict,
      pipeline.switcher ?? NO_FIGURES,
      pipeline.switcher !== null && pipeline.switcher.state !== "idle",
    );
  const recordingCandidate = (pipeline: PipelineView, rec: RecordingView) =>
    jobCandidate(
      pipeline,
      "recording",
      "Recording",
      rec.verdict,
      { ...rec, bitrateKbps: null },
      rec.state !== "waiting",
    );
  const outputs = buildTable(
    rolled.flatMap((r) =>
      r.outputs.map((o) =>
        outputCandidate(
          r.pipeline,
          o,
          [o.output.name, o.output.url ?? ""],
          outputIsActive(o),
        ),
      ),
    ),
    filter,
    input.outputSearch,
    {
      noun: "outputs",
      noIssues: "No output issues.",
      noActive: "No active outputs.",
      none: "No outputs yet.",
    },
  );

  // The server's own FFmpeg processes of a pipeline (shared encodes, the Switcher, the
  // recording): not outputs, so not counted among them, but they cost CPU and RAM like one.
  const processes = buildTable(
    rolled.flatMap((r) => [
      ...r.renditions.map((o) =>
        processCandidate(
          {
            pipeline: r.pipeline,
            kind: "shared-encode",
            id: o.output.id,
            label: `Shared encode ${sharedEncodeLabel(o.output)}`,
            status: o.status,
            issues: o.output.verdict.issues,
            desiredState: o.output.desiredState,
            figures: o.output,
          },
          outputHasIssue(o),
          !isOffline(o.status),
        ),
      ),
      ...(r.pipeline.backup ? [switcherCandidate(r.pipeline)] : []),
      ...(r.pipeline.recording
        ? [recordingCandidate(r.pipeline, r.pipeline.recording)]
        : []),
    ]),
    filter,
    input.outputSearch,
    {
      noun: "processes",
      noIssues: "No process issues.",
      noActive: "No active processes.",
      none: null,
    },
  );

  const tables = [relay, inputs, outputs, processes];
  const sum = (pick: (t: OverviewTable<unknown>) => number): number =>
    tables.reduce((s, t) => s + pick(t), 0);

  // Every tracked process's own %CPU and RSS: node, SRS, relay and every output and
  // pipeline process. Whole-system usage, so the filter does not touch it.
  const everyOutput = pipelines.flatMap((p) => [...p.outs, ...p.renditions]);
  const switchers = pipelines.flatMap((p) =>
    p.backup && p.switcher ? [p.switcher] : [],
  );
  const recordings = pipelines.flatMap((p) =>
    p.recording ? [p.recording] : [],
  );
  const everyProcess = [...everyOutput, ...switchers, ...recordings];
  const outsCpu = sumKnown(everyProcess.map((o) => o.cpuPercent));
  const outsRam = sumKnown(everyProcess.map((o) => o.memoryUsageBytes));
  const perProcess = (pick: (usage: ProcUsage) => number | null) =>
    [m.node, m.srs, m.relay].map((u) => (u ? pick(u) : null));
  const [nodeCpu, srsCpu, relayCpu] = perProcess((u) => u.cpuPercent);
  const [nodeRam, srsRam, relayRam] = perProcess((u) => u.ramBytes);

  // Downlink is what SRS receives from RTMP publishers (loopback ones are fed by a chained
  // pipeline's output) plus what the SRT server receives across all links.
  // Uplink is what the outputs push out, less those chained into another pipeline.
  const srsDown = sumKnown(
    pipelines
      .filter((p) => !p.input.isSrt && !isLoopbackHost(p.input.publisherIp))
      .map((p) => p.input.recvBitrateKbps),
  );
  const relayDown = sumKnown(
    relayPipelines.flatMap((p) => p.srtBonding.input.legs.map(legRateKbps)),
  );
  const outsUp = sumKnown(
    everyOutput
      .filter((o) => o.url && !isLoopbackHost(hostOf(o.url)))
      .map((o) => o.bitrateKbps),
  );

  return {
    relay: { ...relay, legIpHeader: legIpHeader(relayPipelines) },
    inputs,
    outputs,
    processes,
    totals: {
      all: sum((t) => t.total),
      active: sum((t) => t.active),
      issues: sum((t) => t.issues),
    },
    usage: {
      uptimeSeconds: m.uptimeSeconds ?? null,
      cpuPercent: {
        node: nodeCpu,
        srs: srsCpu,
        relay: relayCpu,
        outs: outsCpu,
        app: sumKnown([nodeCpu, srsCpu, relayCpu, outsCpu]),
        // The machine's percent is across all cores; scale it to one core's basis.
        system: m.cpu ? m.cpu.percent * m.cpu.cores : null,
      },
      ramBytes: {
        node: nodeRam,
        srs: srsRam,
        relay: relayRam,
        outs: outsRam,
        app: sumKnown([nodeRam, srsRam, relayRam, outsRam]),
        system: m.ram?.usedBytes ?? null,
      },
      downlinkKbps: {
        node: null,
        srs: srsDown,
        relay: relayDown,
        outs: null,
        app: sumKnown([srsDown, relayDown]),
        system: m.net ? (m.net.rxBytesPerSec * 8) / 1000 : null,
      },
      uplinkKbps: {
        node: null,
        srs: null,
        relay: null,
        outs: outsUp,
        app: outsUp,
        system: m.net ? (m.net.txBytesPerSec * 8) / 1000 : null,
      },
    },
  };
}
