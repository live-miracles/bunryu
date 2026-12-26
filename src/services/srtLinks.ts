import type { Db, Pipeline, PipelineInput } from "../types.ts";
import { type AlertHold, createAlertHold } from "../utils/alertHold.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { INPUT_LABELS } from "../utils/inputKeys.ts";
import {
  appendPipelineLogSafe,
  writePipelineLog,
} from "../utils/pipelineLog.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import { createRelayErrorLog } from "../utils/relayErrorLog.ts";
import {
  type RaisedAlert,
  type RelayInputSample,
  srtIntervalAlerts,
} from "../utils/srtLinkAlerts.ts";
import {
  createSrtRecentTracker,
  type SrtRecentStats,
} from "../utils/srtRecent.ts";
import {
  createLegTracker,
  type LegHistorySeries,
  type LegObservation,
} from "./legTracker.ts";
import type { SrtRelayStreamStatus } from "./srtRelay.ts";

// What is kept about the SRT link of each input between polls, and what it says now: the legs
// a bonded group has had, each leg's health and history, the counts of the last ten minutes, the
// alerts of the last interval and Goryu's last error. Kept per input, on air or not, so a switch
// only changes which link the pipeline shows: a leg the backup lost while on standby is still
// known as lost once it is on air.

// What Goryu says about an input's stream at this poll.
export interface SrtLinkReading {
  // The stream name the input is published to. Under another one (its key was replaced) the
  // counters and the legs are another connection's.
  name: string;
  status: SrtRelayStreamStatus;
  recvKbps: number | null;
  // False while Goryu cannot be read: the bonded group stands as last known.
  known: boolean;
}

export interface SrtLink {
  status: SrtRelayStreamStatus;
  expectedLegs: number;
  legHealth: LegObservation["legHealth"];
  recent: SrtRecentStats;
  // What the link did since the previous poll, each held for 30 s (utils/alertHold.ts).
  intervalAlerts: RaisedAlert[];
  // Legs that are down, silent or bad.
  legAlerts: RaisedAlert[];
}

export interface InputLegHistory extends LegHistorySeries {
  input: PipelineInput;
}

export interface SrtLinks {
  // One call per input per poll: the main input's, and with backup on the backup's too.
  observe(
    pipeline: Pick<Pipeline, "id" | "backup">,
    input: PipelineInput,
    reading: SrtLinkReading,
    now: number,
  ): SrtLink;
  // Another Goryu process serves the streams: every bonded group is formed anew.
  forgetGroups(): void;
  // The history of each leg, of the main input and then of the backup.
  history(pipelineId: number): InputLegHistory[];
  // Forgets the pipelines that are not listed, and the backup of one that has it off.
  keepOnly(pipelines: readonly Pick<Pipeline, "id" | "backup">[]): void;
}

export interface SrtLinksDeps {
  db: Pick<Db, "appendPipelineLog" | "updatePipelineLog">;
  // How far back the history of a leg goes.
  historyMs: number;
  // The window a leg's health looks at.
  healthWindowMs: number;
  diagnostics?: DiagnosticsLogger;
}

export function createSrtLinks(deps: SrtLinksDeps): SrtLinks {
  const links: Record<PipelineInput, InputLinks> = {
    main: createInputLinks("main", deps),
    backup: createInputLinks("backup", deps),
  };
  return {
    observe: (pipeline, input, reading, now) =>
      links[input].observe(pipeline, reading, now),
    forgetGroups() {
      links.main.forgetGroups();
      links.backup.forgetGroups();
    },
    history: (pipelineId) => [
      ...links.main.history(pipelineId),
      ...links.backup.history(pipelineId),
    ],
    keepOnly(pipelines) {
      links.main.keepOnly(new Set(pipelines.map((p) => p.id)));
      links.backup.keepOnly(
        new Set(pipelines.filter((p) => p.backup).map((p) => p.id)),
      );
    },
  };
}

type InputLinks = ReturnType<typeof createInputLinks>;

// The links of one of the two inputs, by pipeline.
function createInputLinks(
  input: PipelineInput,
  { db, historyMs, healthWindowMs, diagnostics }: SrtLinksDeps,
) {
  const maps = createPipelineMaps();
  const names = maps.map<string>();
  const samples = maps.map<RelayInputSample>();
  const holds = maps.map<AlertHold>();
  // What the pipeline's log lines about this input start with: only a pipeline with two inputs
  // has to say which one.
  const linePrefixes = maps.map<string>();
  const inputDiagnostics: DiagnosticsLogger | undefined = diagnostics && {
    event: (event, fields = {}) =>
      diagnostics.event(event, { ...fields, input }),
    close: () => diagnostics.close(),
  };
  const lineOf = (pipelineId: number, message: string): string =>
    `${linePrefixes.get(pipelineId) ?? ""}${message}`;

  const legs = createLegTracker({
    historyMs,
    healthWindowMs,
    appendPipelineLog: (pipelineId, logEvent, message) =>
      db.appendPipelineLog(pipelineId, logEvent, lineOf(pipelineId, message)),
    diagnostics: inputDiagnostics,
  });
  const recent = createSrtRecentTracker();
  // Goryu's latest error of the stream, kept in the pipeline log and the diagnostics before
  // Goryu drops it with the session. Repeats are merged: utils/relayErrorLog.ts.
  const errors = createRelayErrorLog();

  function recordError(
    pipelineId: number,
    now: number,
    { lastError, lastErrorAt }: SrtRelayStreamStatus,
  ): void {
    const record = errors.observe(pipelineId, now, lastError, lastErrorAt);
    if (!record) return;
    if (record.diagnostics) {
      inputDiagnostics?.event("relay-stream-error", {
        pipelineId,
        error: lastError,
        repeat: record.kind === "repeat",
        count: record.count,
        spanMs: record.spanMs,
      });
    }
    const message = lineOf(pipelineId, `SRT input error: ${record.message}`);
    const logId = record.logId;
    if (
      record.kind === "repeat" &&
      logId !== null &&
      writePipelineLog(pipelineId, "relay_error", message, () =>
        db.updatePipelineLog(pipelineId, logId, message),
      )
    ) {
      return;
    }
    errors.setLogId(
      pipelineId,
      appendPipelineLogSafe(db, pipelineId, "relay_error", message),
    );
  }

  // What the counters did since the previous poll.
  function intervalAlerts(
    pipelineId: number,
    { status, recvKbps }: SrtLinkReading,
  ): RaisedAlert[] {
    const previous = samples.get(pipelineId);
    const current: RelayInputSample = {
      recvLossTotal: status.input.recvLossTotal,
      recvDropTotal: status.input.recvDropTotal,
      recvUniquePacketsTotal: status.input.recvUniquePacketsTotal,
      retransTotal: status.input.retransTotal,
      belatedTotal: status.input.belatedTotal,
      latencyMs: status.input.latencyMs,
      recvBitrateKbps: recvKbps,
    };
    samples.set(pipelineId, current);
    const hold = holds.get(pipelineId) ?? createAlertHold();
    holds.set(pipelineId, hold);
    if (!status.inputActive) {
      hold.clear();
      return [];
    }
    return hold.apply(previous ? srtIntervalAlerts(previous, current) : []);
  }

  return {
    observe(
      { id, backup }: Pick<Pipeline, "id" | "backup">,
      reading: SrtLinkReading,
      now: number,
    ): SrtLink {
      const { name, status, known } = reading;
      linePrefixes.set(id, backup ? `${INPUT_LABELS[input]} input: ` : "");
      if (names.get(id) !== name) {
        names.set(id, name);
        samples.delete(id);
        holds.delete(id);
        legs.forgetGroup(id);
      }
      const interval = intervalAlerts(id, reading);
      const group = known
        ? legs.observe(id, status.input, status.inputActive, now)
        : legs.lastKnown(id);
      recordError(id, now, status);
      return {
        status,
        expectedLegs: group.expectedLegs,
        legHealth: group.legHealth,
        recent: recent.update(id, now, status),
        intervalAlerts: interval,
        legAlerts: group.alerts,
      };
    },

    forgetGroups(): void {
      for (const id of names.keys()) legs.forgetGroup(id);
    },

    history: (pipelineId: number): InputLegHistory[] =>
      legs.history(pipelineId).map((leg) => ({ ...leg, input })),

    keepOnly(pipelineIds: Set<number>): void {
      maps.keepOnly(pipelineIds);
      legs.keepOnly(pipelineIds);
      recent.keepOnly(pipelineIds);
      errors.keepOnly(pipelineIds);
    },
  };
}
