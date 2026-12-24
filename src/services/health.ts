import path from "node:path";
import type { Express } from "express";
import type { Db, Pipeline, PipelineInput } from "../types.ts";
import { createAlertEpisodes } from "../utils/alertEpisodes.ts";
import { type AlertHold, createAlertHold } from "../utils/alertHold.ts";
import { readAppConfig } from "../utils/appConfig.ts";
import {
  createLoopFailureReporter,
  type DiagnosticsLogger,
} from "../utils/diagnostics.ts";
import {
  buildHealthVerdicts,
  type HealthVerdicts,
  type InputVerdict,
  switcherVerdict,
} from "../utils/healthVerdicts.ts";
import {
  inputStreamName,
  onAirStreamName,
  otherInput,
  PIPELINE_INPUTS,
  switcherStreamName,
} from "../utils/inputKeys.ts";
import { createLogThrottle } from "../utils/logThrottle.ts";
import { parseId } from "../utils/parseId.ts";
import {
  buildPipelineHealth,
  displayedMedia,
  hasLocalSrtConflict,
  localSrtTargets,
  type SrsPublisherInfo,
  switchHint,
} from "../utils/pipelineHealth.ts";
import {
  appendPipelineLogSafe,
  writePipelineLog,
} from "../utils/pipelineLog.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import {
  readCpuPressure,
  readDiskUsage,
  readHostMemory,
  readUdpStats,
} from "../utils/procStats.ts";
import { describePublisherSource } from "../utils/publisherLog.ts";
import { readRelayConfig } from "../utils/relayConfig.ts";
import { createRelayErrorLog } from "../utils/relayErrorLog.ts";
import { RENDITION_APP } from "../utils/renditions.ts";
import {
  type AudioTrackInfo,
  httpSrsApi,
  type SrsApi,
  type SrsClient,
  type SrsStream,
  type SrsStreamAudio,
  type SrsStreamVideo,
} from "../utils/srs.ts";
import { readSrsConfigValues } from "../utils/srsConfig.ts";
import {
  type PipelineAlert,
  type RaisedAlert,
  type RelayInputSample,
  srtIntervalAlerts,
} from "../utils/srtLinkAlerts.ts";
import { createSrtRecentTracker, type SrtRecent } from "../utils/srtRecent.ts";
import {
  createStreamServingTracker,
  notServedAlertMessage,
  notServedLogLine,
  type ServingFinding,
  STREAM_NOT_SERVED_CODE,
} from "../utils/streamServing.ts";
import { createAutoSwitch } from "./autoSwitch.ts";
import { pipelineDiagnosticsOf } from "./healthDiagnostics.ts";
import { createHostMonitor, type HostAlert } from "./hostMonitor.ts";
import { createInputLifecycle, type PollStaggers } from "./inputLifecycle.ts";
import type { InputState } from "./inputState.ts";
import { createLegTracker } from "./legTracker.ts";
import { createLiveStreams } from "./liveStreams.ts";
import { isProbeUsable, type KeyframeStats } from "./mediaProbe.ts";
import type { OutputService } from "./outputs.ts";
import { createPipelineInputs } from "./pipelineInputs.ts";
import { createProbeScheduler } from "./probeScheduler.ts";
import type { SharedEncodes } from "./renditions.ts";
import type { ProcessUsages } from "./resourceUsage.ts";
import type {
  SrtRelayService,
  SrtRelayStats,
  SrtRelayStreamStatus,
} from "./srtRelay.ts";
import type { Switcher, SwitcherStatus } from "./switcher.ts";

export type { LegHistorySample, LegHistorySeries } from "./legTracker.ts";
export type { HealthVerdicts, PipelineAlert };

export { isProbeUsable };

const POLL_INTERVAL_MS = 5000;
// How long a poll waits for the servers' status. One that takes longer is judged by what it
// last answered, and what it answers late counts at the next poll, so a slow server does not
// delay the other one's inputs. Longer than SRS's clients list may take (1 s).
const STATUS_WAIT_MS = 1500;
const MAX_SRS_EVENTS = 200;
const LEG_HISTORY_MS = 24 * 60 * 60 * 1000;
const LEG_HEALTH_WINDOW_MS = 60 * 1000;
const DIAGNOSTICS_SNAPSHOT_INTERVAL_MS = 60 * 1000;
// A verdict that cannot be worked out is asked for again by every dashboard every 5 s;
// it is logged once a minute per input or output, with the others counted.
const VERDICT_ERROR_LOG_INTERVAL_MS = 60 * 1000;

export interface InputHealth {
  connected: boolean;
  isSrt: boolean;
  mediaOk: boolean | null;
  mediaProbeStartedAt: number | null;
  mediaCheckedAt: number | null;
  mediaError: string | null;
  // When the probe started failing (ms since epoch); null while it succeeds.
  mediaFailingSince: number | null;
  // The keyframe check of the current publisher; null until it has run (or when it failed).
  keyframes: (KeyframeStats & { checkedAt: number }) | null;
  recvBitrateKbps: number | null;
  sendBitrateKbps: number | null;
  readers: number;
  uptimeMs: number | null;
  publisherIp: string | null;
  publisherType: string | null;
  video: SrsStreamVideo | null;
  audio: SrsStreamAudio | null;
  audioTracks: AudioTrackInfo[];
}

// Per-output entry in the health snapshot: live process stats (OutputStats from
// the output service) merged with the persisted lastError read from the DB.
// lastError is not part of the runtime stats — it's joined in here so the UI can
// show the last failure alongside live status.
interface OutputHealth {
  status: string;
  pid: number | null;
  bitrateKbps: number | null;
  startedAtMs: number | null;
  failures: number;
  nextRetryAtMs: number | null;
  warningReason: string | null;
  warningSinceMs: number | null;
  lastError: string | null;
  hasErrorHistory: boolean;
  memoryUsageBytes: number | null;
  memoryLimitBytes: number | null;
  cpuPercent: number | null;
  speed: number | null;
  lastOutTimeUs: number | null;
  lastTotalSizeBytes: number | null;
  progressAgeMs: number | null;
  outputProgressAgeMs: number | null;
  // The shared encode (see utils/renditions.ts) a running output pulls, else null.
  renditionId: string | null;
}

// A shared encode's entry in the health snapshot: the process stats an output has, plus what
// the encode is, whether it is writing data and how many outputs pull its stream.
interface SharedEncodeHealth extends Omit<OutputHealth, "renditionId"> {
  name: string;
  videoEncoding: string;
  audioEncoding: string;
  wanted: boolean;
  ready: boolean;
  readers: number;
}

// What the health poll uses of the Switchers: what each one is doing and carries, and how to
// replace its process.
export type HealthSwitcher = Pick<
  Switcher,
  "stream" | "status" | "restart" | "requestAutoSwitch"
>;

// A stream the poll checks for being served: an input of a pipeline (the on-air one), its
// Switcher stream, or a shared encode's internal stream.
type ServedStream = { pipelineId: number } & (
  | { kind: "input"; input: PipelineInput }
  | { kind: "switcher" }
  | { kind: "rendition"; renditionId: string }
);

// What the serving tracker knows it by. Each input has its own: a reconnect of one encoder
// must not hold back one the other needs after a switch.
function servedStreamKey(target: ServedStream): string {
  switch (target.kind) {
    case "input":
      return `input:${target.pipelineId}:${target.input}`;
    case "switcher":
      return `switcher:${target.pipelineId}`;
    case "rendition":
      return `rendition:${target.renditionId}`;
  }
}

function servedStreamLabel(target: ServedStream): string {
  switch (target.kind) {
    case "input":
      return "Input";
    case "switcher":
      return "Switcher stream";
    case "rendition":
      return `Shared encode ${target.renditionId}`;
  }
}

// The pipeline alert for a Switcher that fails while its input is live, else none: it waits
// for a retry or could not be started, has failed twice in a row (it can be running again each
// time a poll looks, where a single crash that is over is in its History only), or runs but
// has written no data for this long (a start takes about 3 s, over SRT the longest).
export const SWITCHER_FAILING_CODE = "switcher-failing";
const SWITCHER_FAILURES_TO_ALERT = 2;
const SWITCHER_SILENT_MS = 20_000;

function switcherAlerts(
  status: SwitcherStatus | null,
  ready: boolean,
  now: number,
): RaisedAlert[] {
  if (!status) return [];
  const running = status.state === "running";
  const silent =
    running &&
    !ready &&
    status.startedAtMs !== null &&
    now - status.startedAtMs >= SWITCHER_SILENT_MS;
  const failing =
    (!running && status.lastError !== null) ||
    status.failures >= SWITCHER_FAILURES_TO_ALERT;
  if (!silent && !failing) return [];
  const message = failing
    ? `The Switcher is failing and is being restarted, so the outputs get no data: ${status.lastError ?? "no error recorded"}`
    : "The Switcher is running but passes on no data, so the outputs get none. It is restarted if that lasts";
  return [{ severity: "error", code: SWITCHER_FAILING_CODE, message }];
}

// One input of a pipeline with backup on: its `input` block and relay block.
export interface PipelineInputHealth {
  input: InputHealth;
  srtBonding: PipelineHealth["srtBonding"];
}

export interface PipelineHealth {
  input: InputHealth;
  outputs: Record<string, OutputHealth>;
  // By shared encode id (`<pipelineId>:<recipe key>`): the pipeline's shared encodes that
  // exist now. They are no outputs.
  sharedEncodes: Record<string, SharedEncodeHealth>;
  alerts: PipelineAlert[];
  // The pipeline's Switcher with the server's verdict on its process; null with backup off.
  switcher: (SwitcherStatus & { verdict: InputVerdict }) | null;
  // Advice, never a Problem and in no verdict: with both inputs publishing and differing in
  // protocol or format, what switching between them does (see PipelineInputs.mismatch).
  inputMismatch: string | null;
  // What each input is doing, as the dashboard's Main and Backup tabs show it (the same
  // blocks as `input` and `srtBonding`, for that input's own stream); null with backup off.
  // Only the on-air input's status is the pipeline's: the other one being down is not a
  // Problem and shows on its tab.
  inputs: Record<PipelineInput, PipelineInputHealth> | null;
  // "Backup is live: switch in the Backup tab" while the on-air input is down and the other
  // one publishes (switchHint); else null.
  switchHint: string | null;
  srtBonding: SrtRelayStreamStatus & {
    acceptedBySrs: boolean;
    publishConflict: boolean;
    srsPublisher: SrsPublisherInfo | null;
    localSrtPublisherConflict: boolean;
    input: {
      expectedLegs: number;
      recent: SrtRecent | null;
      legs: Array<{ recent: SrtRecent | null }>;
    };
    output: { recent: SrtRecent | null };
  };
}

export interface HealthSnapshot {
  generatedAt: string;
  srsReachable: boolean;
  srtRelay: SrtRelayStats;
  // Host resource alerts open right now (see the host alert trackers below). The
  // dashboard beeps when memory or disk joins the list.
  hostAlerts: HostAlert[];
  // Config revision at snapshot time. Clients compare this against the rev they
  // loaded /api/config at; a mismatch means the config was edited elsewhere and
  // the client should reload. Carried on the health snapshot so it reaches every
  // client on the regular 5s poll without an extra request.
  configRev: number;
  pipelines: Record<string, PipelineHealth>;
}

// One line of the dashboard's Server events table: a service becoming unreachable or
// a host resource alert starting ('problem'), and the matching recovery.
export interface SrsEvent {
  ts: number;
  source: "srs" | "relay" | "host";
  type: "problem" | "recovered";
  message: string;
}

// What SRS answered to one read; the clients list may fail on its own.
interface SrsAnswer {
  streams: PromiseSettledResult<SrsStream[]>;
  clients: PromiseSettledResult<SrsClient[]>;
}

// Resolves when all have settled, or after `ms`.
async function settledWithin(
  promises: Promise<unknown>[],
  ms: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([Promise.allSettled(promises), timeout]);
  clearTimeout(timer);
}

const NO_SHARED_ENCODES = {
  list: () => [],
  getStats: () => {
    throw new Error("no shared encodes");
  },
};

export function createHealthService(
  db: Db,
  outputService: OutputService,
  srtRelayService: SrtRelayService,
  inputState: InputState,
  diagnostics: DiagnosticsLogger | undefined,
  getProcessUsage: (() => ProcessUsages) | undefined,
  srs: SrsApi = httpSrsApi,
  switcher: HealthSwitcher,
  sharedEncodes: Pick<SharedEncodes, "list" | "getStats"> = NO_SHARED_ENCODES,
) {
  let snapshot: HealthSnapshot = {
    generatedAt: new Date().toISOString(),
    srsReachable: false,
    srtRelay: srtRelayService.getStats(),
    hostAlerts: [],
    configRev: db.getConfigRev(),
    pipelines: {},
  };

  // Called with each new snapshot (every poll). A listener must not throw; one that does is
  // recorded once per failure episode and the poll carries on.
  const snapshotListeners: Array<(snapshot: HealthSnapshot) => void> = [];
  const listenerFailures = createLoopFailureReporter(
    "health-snapshot-listener",
    diagnostics,
  );

  const srsEvents: SrsEvent[] = [];
  let prevSrsReachable: boolean | null = null;
  // Only 'failed' (was reachable, now isn't) is worth a "down" event — 'stopped'
  // also covers a relay that has simply never been started (no bonding pipeline
  // configured), which would otherwise fire a spurious down event on every boot.
  let prevRelayFailed = false;
  let lastDiagnosticsSnapshotAt = 0;
  let lastRcvbufErrors: number | null = null;
  let clientsUnavailable = false;

  function pushSrsEvent(
    source: SrsEvent["source"],
    type: SrsEvent["type"],
    message: string,
  ): void {
    srsEvents.push({ ts: Date.now(), source, type, message });
    if (srsEvents.length > MAX_SRS_EVENTS) srsEvents.shift();
  }

  // State kept per pipeline between polls that the input lifecycle does not own.
  const pipelineMaps = createPipelineMaps();
  const alertEpisodes = createAlertEpisodes(diagnostics);
  const relayInputSamples = pipelineMaps.map<RelayInputSample>();
  // The relay stream each pipeline's samples above and the leg tracker belong to.
  const relayStreamNames = pipelineMaps.map<string>();
  const srtAlertHolds = pipelineMaps.map<AlertHold>();
  const legTracker = createLegTracker({
    historyMs: LEG_HISTORY_MS,
    healthWindowMs: LEG_HEALTH_WINDOW_MS,
    appendPipelineLog: (pipelineId, event, message) =>
      db.appendPipelineLog(pipelineId, event, message),
    diagnostics,
  });
  const srtRecent = createSrtRecentTracker();
  // The same for each input of a pipeline with backup on, for its tab's relay card.
  const inputSrtRecent: Record<
    PipelineInput,
    ReturnType<typeof createSrtRecentTracker>
  > = { main: createSrtRecentTracker(), backup: createSrtRecentTracker() };
  // Goryu's latest error per stream, kept in the pipeline log and the diagnostics before
  // the relay drops it with the session. Repeats are merged: utils/relayErrorLog.ts.
  const relayErrorLog = createRelayErrorLog();
  const recordRelayError = (
    pipelineId: number,
    now: number,
    lastError: string | null,
    lastErrorAt: number | null,
  ): void => {
    const record = relayErrorLog.observe(
      pipelineId,
      now,
      lastError,
      lastErrorAt,
    );
    if (!record) return;
    if (record.diagnostics) {
      diagnostics?.event("relay-stream-error", {
        pipelineId,
        error: lastError,
        repeat: record.kind === "repeat",
        count: record.count,
        spanMs: record.spanMs,
      });
    }
    const message = `Relay error: ${record.message}`;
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
    relayErrorLog.setLogId(
      pipelineId,
      appendPipelineLogSafe(db, pipelineId, "relay_error", message),
    );
  };
  // The publisher whose source address was logged last. See utils/publisherLog.ts.
  const loggedPublishers = pipelineMaps.map<string>();
  // The ffprobe checks of each connected publisher. A format that differs from the
  // previous publisher's restarts the outputs that were already running.
  const probes = createProbeScheduler({
    db,
    diagnostics,
    onUsableProbe: (pipelineId, result) =>
      inputLifecycle.noteProbe(pipelineId, result),
    keyframeChecks: true,
  });
  const inputLifecycle = createInputLifecycle({
    db,
    outputService,
    inputState,
    switcher,
    probes,
    diagnostics,
  });
  // What each pipeline's main and backup inputs are doing (only for pipelines with backup
  // on). Their probes only say whether the input is usable: they write no pipeline log line,
  // run no keyframe check and feed no restart rule, which stay with the on-air input above.
  const standbyProbes = (input: PipelineInput) =>
    createProbeScheduler({
      db: { appendPipelineLog: () => 0 },
      diagnostics: diagnostics && {
        event: (event, fields = {}) =>
          diagnostics.event(event, { ...fields, input }),
        close: () => diagnostics.close(),
      },
      onUsableProbe: () => {},
      keyframeChecks: false,
    });
  const pipelineInputs = createPipelineInputs({
    probes: { main: standbyProbes("main"), backup: standbyProbes("backup") },
    relay: srtRelayService,
    diagnostics,
  });
  const autoSwitch = createAutoSwitch({
    db,
    inputs: pipelineInputs,
    switcher,
    now: () => Date.now(),
    diagnostics,
  });

  // Streams SRS receives but serves to no reader (see utils/streamServing.ts): a pipeline's
  // input, its Switcher stream and each shared encode's internal stream. Keyed
  // by servedStreamKey.
  const streamServing = createStreamServingTracker();

  // Records what was done about a stream that is not served. Never throws: it also runs
  // when a reconnect settles, outside the poll.
  function noteNotServed(
    target: ServedStream,
    finding: ServingFinding,
    kickError: string | null,
  ): void {
    try {
      const { notServed } = finding;
      diagnostics?.event("stream-not-served", {
        pipelineId: target.pipelineId,
        stream: servedStreamKey(target),
        renditionId: target.kind === "rendition" ? target.renditionId : null,
        action: finding.action,
        kickError,
        kicksInARow: finding.kicksInARow,
        publisherId: notServed.publisherId,
        publisherType: notServed.publisherType,
        recvKbps: notServed.recvKbps,
        starved: notServed.starved,
      });
      const line = notServedLogLine(
        finding,
        servedStreamLabel(target),
        kickError,
        target.kind === "switcher",
      );
      console.warn(`[srs] pipeline ${target.pipelineId}: ${line}`);
      db.appendPipelineLog(target.pipelineId, "stream_not_served", line);
    } catch (err) {
      console.error(
        `[srs] recording a stream that is not served failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // One poll of one watched stream. Call only when SRS's streams and clients were both read.
  // Reconnects the publisher when the tracker says so, without waiting for SRS's answer.
  function checkServing(
    target: ServedStream,
    stream: SrsStream | undefined,
    clients: SrsClient[],
    now: number,
  ): ServingFinding | null {
    const finding = streamServing.observe(
      servedStreamKey(target),
      stream,
      clients,
      now,
    );
    if (!finding) return null;
    if (finding.action === "kick") {
      const publisherId = finding.notServed.publisherId;
      // The Switcher is replaced by a new process (the same new publisher session the kick makes) rather than kicked, which
      // would end its FFmpeg as a failure.
      const reconnect =
        target.kind === "switcher"
          ? () => {
              const why =
                "its stream was not served: SRS received it but sent nothing to its readers";
              if (!switcher.restart(target.pipelineId, why)) {
                throw new Error("the pipeline has no Switcher");
              }
            }
          : () => srs.kick(publisherId);
      Promise.resolve()
        .then(reconnect)
        .then(
          () => noteNotServed(target, finding, null),
          (err: unknown) =>
            noteNotServed(
              target,
              finding,
              err instanceof Error ? err.message : String(err),
            ),
        );
    } else if (finding.raised) {
      noteNotServed(target, finding, null);
    }
    return finding;
  }

  const liveStreams = createLiveStreams(srtRelayService);
  // One read of SRS at a time; the poll uses the last one that finished.
  let srsAnswer: SrsAnswer | null = null;
  let srsRead: Promise<void> | null = null;
  function readSrs(): Promise<void> {
    srsRead ??= Promise.allSettled([srs.streams(), srs.clients()]).then(
      ([streams, clients]) => {
        srsAnswer = { streams, clients };
        srsRead = null;
      },
    );
    return srsRead;
  }

  let pollInProgress = false;

  // CPU use of the processes the server manages, largest first, from the samples
  // already taken: the previous poll's per-output FFmpeg CPU and the usage source's
  // node/srs/relay. Cheap, unlike scanning /proc, so it can name suspects on a start.
  function topCpuConsumers(
    limit: number,
  ): { name: string; cpuPercent: number }[] {
    const consumers: { name: string; cpuPercent: number }[] = [];
    const usage = getProcessUsage?.();
    if (usage) {
      for (const name of ["node", "srs", "relay"] as const) {
        const { cpuPercent } = usage[name];
        if (cpuPercent != null) consumers.push({ name, cpuPercent });
      }
    }
    for (const [pipelineId, pipeline] of Object.entries(snapshot.pipelines)) {
      for (const [outputId, output] of Object.entries(pipeline.outputs)) {
        if (output.cpuPercent != null) {
          consumers.push({
            name: `output ${outputId} (pipeline ${pipelineId})`,
            cpuPercent: output.cpuPercent,
          });
        }
      }
    }
    return consumers
      .sort((a, b) => b.cpuPercent - a.cpuPercent)
      .slice(0, limit);
  }

  const hostMonitor = createHostMonitor({
    pollIntervalMs: POLL_INTERVAL_MS,
    record: (type, message) => pushSrsEvent("host", type, message),
    topCpuConsumers,
    diagnostics,
    readers: { cpuPercent: () => getProcessUsage?.().hostCpuPercent ?? null },
  });

  const pollFailures = createLoopFailureReporter("health-poll", diagnostics);

  async function poll(): Promise<void> {
    if (pollInProgress) return;
    pollInProgress = true;
    try {
      await doPoll();
      pollFailures.succeeded();
    } catch (err) {
      pollFailures.failed(err);
    } finally {
      pollInProgress = false;
    }
  }

  async function doPoll(): Promise<void> {
    const pipelines = db.listPipelines();
    const activePipelineIds = new Set(pipelines.map((pipeline) => pipeline.id));
    alertEpisodes.keepOnly(activePipelineIds);
    pipelineMaps.keepOnly(activePipelineIds);
    inputLifecycle.keepOnly(activePipelineIds);
    legTracker.keepOnly(activePipelineIds);
    inputState.keepOnly(activePipelineIds);
    srtRecent.keepOnly(activePipelineIds);
    for (const input of PIPELINE_INPUTS) {
      inputSrtRecent[input].keepOnly(activePipelineIds);
    }
    relayErrorLog.keepOnly(activePipelineIds);
    probes.keepOnly(activePipelineIds);
    pipelineInputs.keepOnly(activePipelineIds);
    autoSwitch.keepOnly(activePipelineIds);
    liveStreams.keepOnly(
      new Set(
        pipelines.flatMap((pipeline) =>
          PIPELINE_INPUTS.map((input) =>
            inputStreamName(pipeline.streamKey, input),
          ),
        ),
      ),
    );

    const outputRows = db.listOutputs();
    const encodes = sharedEncodes.list();
    const watchedStreams = new Set<string>();
    for (const pipeline of pipelines) {
      const pipelineId = pipeline.id;
      for (const input of PIPELINE_INPUTS) {
        watchedStreams.add(
          servedStreamKey({ pipelineId, kind: "input", input }),
        );
      }
      watchedStreams.add(servedStreamKey({ pipelineId, kind: "switcher" }));
    }
    for (const { id, pipelineId } of encodes) {
      watchedStreams.add(
        servedStreamKey({ pipelineId, kind: "rendition", renditionId: id }),
      );
    }
    streamServing.keepOnly(watchedStreams);
    const encodesByPipeline = new Map<number, typeof encodes>();
    for (const e of encodes) {
      const list = encodesByPipeline.get(e.pipelineId);
      if (list) list.push(e);
      else encodesByPipeline.set(e.pipelineId, [e]);
    }
    const outputsByPipeline = new Map<number, number[]>();
    const lastErrorById = new Map<number, string | null>();
    const hasErrorHistoryById = new Map<number, boolean>();
    for (const o of outputRows) {
      const ids = outputsByPipeline.get(o.pipelineId);
      if (ids) ids.push(o.id);
      else outputsByPipeline.set(o.pipelineId, [o.id]);
      lastErrorById.set(o.id, o.lastError);
      hasErrorHistoryById.set(o.id, o.hasErrorHistory);
    }

    // Which pipelines' running outputs publish into which local SRT stream, once per poll.
    const localTargets = localSrtTargets(
      outputRows,
      (outputId) => outputService.getStats(outputId).status === "running",
      () => readSrsConfigValues().srtPort,
    );

    await settledWithin([readSrs(), srtRelayService.refresh()], STATUS_WAIT_MS);
    const answer: SrsAnswer | null = srsAnswer;
    const streams =
      answer?.streams.status === "fulfilled" ? answer.streams.value : [];
    const srsReachable = answer?.streams.status === "fulfilled";
    if (answer?.streams.status === "rejected" && prevSrsReachable !== false) {
      const reason: unknown = answer.streams.reason;
      const msg = `Unreachable: ${reason instanceof Error ? reason.message : String(reason)}`;
      pushSrsEvent("srs", "problem", msg);
      console.warn(`[srs] ${msg}`);
      diagnostics?.event("srs-transition", {
        from: "up",
        to: "down",
        message: msg,
      });
    }
    // The clients list only names publishers and readers: without it the poll goes on, and
    // records the failure once.
    const clientsKnown = answer?.clients.status === "fulfilled";
    const clients =
      answer?.clients.status === "fulfilled" ? answer.clients.value : [];
    if (clientsKnown) {
      if (clientsUnavailable) {
        clientsUnavailable = false;
        diagnostics?.event("srs-clients-available");
      }
    } else if (answer?.clients.status === "rejected" && !clientsUnavailable) {
      clientsUnavailable = true;
      const reason: unknown = answer.clients.reason;
      const message = reason instanceof Error ? reason.message : String(reason);
      console.warn(`[srs] clients list unavailable: ${message}`);
      diagnostics?.event("srs-clients-unavailable", { message });
    }
    if (srsReachable && prevSrsReachable === false) {
      pushSrsEvent("srs", "recovered", "Reachable again");
      console.log("[srs] reachable again");
      diagnostics?.event("srs-transition", { from: "down", to: "up" });
    }
    if (answer) prevSrsReachable = srsReachable;

    const relayStats = srtRelayService.getStats();
    const relayFailed = relayStats.status === "failed";
    if (relayFailed && !prevRelayFailed) {
      const msg = `Unreachable: ${relayStats.lastError ?? "unknown error"}`;
      pushSrsEvent("relay", "problem", msg);
      console.warn(`[relay] ${msg}`);
      diagnostics?.event("relay-transition", {
        from: "running",
        to: "failed",
        message: msg,
      });
    } else if (
      !relayFailed &&
      prevRelayFailed &&
      relayStats.status === "running"
    ) {
      pushSrsEvent("relay", "recovered", "Reachable again");
      console.log("[relay] reachable again");
      diagnostics?.event("relay-transition", { from: "failed", to: "running" });
    }
    prevRelayFailed = relayFailed;
    hostMonitor.check();

    liveStreams.update({ streams: srsReachable ? streams : null, clients });
    for (const protocol of ["rtmp", "srt"] as const) {
      inputState.setReadable(protocol, liveStreams.isReadable(protocol));
    }
    const liveByPath = new Map<string, SrsStream>();
    for (const s of streams) {
      if (s.publish?.active) {
        liveByPath.set(`${s.app}/${s.name}`, s);
      }
    }
    const publisherByCid = new Map<string, SrsClient>();
    for (const client of clients) {
      if (client.publish && client.id) publisherByCid.set(client.id, client);
    }
    // The SRS client that publishes a key over RTMP.
    const srsPublisherOf = (streamName: string): SrsClient | undefined =>
      publisherByCid.get(
        liveByPath.get(`live/${streamName}`)?.publish.cid ?? "",
      );
    // One input of a pipeline with backup on, from its own stream (`<key>` or
    // `back_<key>`). The keyframe check runs for the on-air input only. Leg health and relay alerts are tracked for the
    // on-air input at the pipeline level (the relay stream of `onAirStreamName`), not here.
    const backupInputHealth = (
      pipeline: Pipeline,
      which: PipelineInput,
    ): PipelineInputHealth => {
      const status = pipelineInputs.status(pipeline, which);
      const streamName = inputStreamName(pipeline.streamKey, which);
      const now = Date.now();
      const raw = status.relay;
      return buildPipelineHealth({
        stream: liveStreams.input(streamName).stream,
        srsPublisher: srsPublisherOf(streamName),
        publishConflict: liveStreams.isDoublePublished(streamName),
        connected: status.live && status.known,
        protocol: status.protocol,
        uptimeMs: status.liveSinceMs === null ? null : now - status.liveSinceMs,
        probe: {
          status: status.probe,
          inFlightSince: null,
          keyframes:
            which === pipeline.onAir ? probes.keyframes(pipeline.id) : null,
        },
        relay: {
          status: raw,
          expectedLegs: raw.input.legs.length,
          legHealth: new Map(),
          recent: inputSrtRecent[which].update(pipeline.id, now, raw),
        },
        localSrtPublisherConflict: hasLocalSrtConflict(
          localTargets,
          pipeline.id,
          streamName,
        ),
      });
    };
    const pipelinesHealth: Record<string, PipelineHealth> = {};
    const staggers: PollStaggers = { ffprobe: 0, restart: 0 };
    for (const listed of pipelines) {
      pipelineInputs.observe(listed, liveStreams, staggers);
      // Before the input lifecycle: a switch puts the other input on air, which the rest of
      // this poll then follows.
      const pipeline = autoSwitch.evaluate(listed)
        ? (db.getPipeline(listed.id) ?? listed)
        : listed;
      const inputName = onAirStreamName(pipeline);
      const reading = liveStreams.input(inputName);
      const live = reading.stream;
      const { connected: displayConnected, isSrt: nowSrtInput } =
        inputLifecycle.observe(pipeline, reading, staggers);

      const outputsHealth: Record<string, OutputHealth> = {};
      for (const outId of outputsByPipeline.get(pipeline.id) ?? []) {
        outputsHealth[outId] = {
          ...outputService.getStats(outId),
          lastError: lastErrorById.get(outId) ?? null,
          hasErrorHistory: hasErrorHistoryById.get(outId) ?? false,
        };
      }
      const sharedEncodesHealth: Record<string, SharedEncodeHealth> = {};
      for (const encode of encodesByPipeline.get(pipeline.id) ?? []) {
        const stats = sharedEncodes.getStats(encode.id);
        // Internal streams never feed pipeline liveness (that looks up the
        // on-air input only); they are read here, for the encode's readers.
        const stream = liveByPath.get(`${RENDITION_APP}/${encode.streamName}`);
        if (srsReachable && clientsKnown) {
          checkServing(
            {
              pipelineId: pipeline.id,
              kind: "rendition",
              renditionId: encode.id,
            },
            stream,
            clients,
            Date.now(),
          );
        }
        sharedEncodesHealth[encode.id] = {
          ...stats,
          name: encode.name,
          videoEncoding: encode.videoEncoding,
          audioEncoding: encode.audioEncoding,
          wanted: encode.wanted,
          readers: Math.max(0, (stream?.clients ?? 1) - 1),
        };
      }

      const srtStream = displayConnected && nowSrtInput;
      const mediaProbe = probes.status(pipeline.id);
      const { probed: probedMedia, video: displayVideo } = displayedMedia(
        mediaProbe,
        live?.srs ?? null,
      );
      inputState.setInputResolution(
        pipeline.id,
        displayConnected ? (displayVideo?.width ?? null) : null,
        displayConnected ? (displayVideo?.height ?? null) : null,
      );
      // The relay forwards the encoder's own stream: with backup on, the on-air input's.
      const rawBondingStatus = srtRelayService.getStreamStatus(inputName);
      const now = Date.now();
      // A switch makes another relay stream the pipeline's: its counters are not comparable
      // with the old one's, so the interval alerts start again from a new baseline.
      if (relayStreamNames.get(pipeline.id) !== inputName) {
        relayStreamNames.set(pipeline.id, inputName);
        relayInputSamples.delete(pipeline.id);
        srtAlertHolds.get(pipeline.id)?.clear();
      }
      const previousRelaySample = relayInputSamples.get(pipeline.id);
      const relayInput = rawBondingStatus.input;
      const currentRelaySample = {
        recvLossTotal: relayInput.recvLossTotal,
        recvDropTotal: relayInput.recvDropTotal,
        recvUniquePacketsTotal: relayInput.recvUniquePacketsTotal,
        retransTotal: relayInput.retransTotal,
        belatedTotal: relayInput.belatedTotal,
        latencyMs: relayInput.latencyMs,
        recvBitrateKbps:
          srtRelayService.getPublisher(inputName)?.recvKbps ?? null,
        forwardedPackets: rawBondingStatus.forwardedPackets,
      };
      relayInputSamples.set(pipeline.id, currentRelaySample);
      const keyframes = probes.keyframes(pipeline.id);
      // The frame rate is RTMP only: an SRT input's frames are counted in larger
      // batches, and its link quality comes from the relay's loss/drop alerts.
      const alerts = inputLifecycle.alerts(
        pipeline.id,
        {
          fpsStream:
            displayConnected && !srtStream
              ? (live?.srs ?? undefined)
              : undefined,
          nominalFps: probedMedia?.video?.fps ?? null,
          connected: displayConnected,
          keyframes,
          video: probedMedia?.video ?? null,
        },
        now,
      );
      // Held for 30 s so the status they set stays on screen (see utils/alertHold.ts).
      const intervalHold = srtAlertHolds.get(pipeline.id) ?? createAlertHold();
      srtAlertHolds.set(pipeline.id, intervalHold);
      if (rawBondingStatus.inputActive) {
        const fresh = previousRelaySample
          ? srtIntervalAlerts(previousRelaySample, currentRelaySample)
          : [];
        alerts.push(...intervalHold.apply(fresh));
      } else {
        intervalHold.clear();
      }
      const {
        expectedLegs,
        legHealth,
        alerts: legAlerts,
      } = legTracker.observe(
        pipeline.id,
        relayInput,
        rawBondingStatus.inputActive,
        now,
      );
      const switcherStatus = switcher.status(pipeline);
      alerts.push(
        ...legAlerts,
        ...autoSwitch.alerts(pipeline.id, now),
        ...(reading.known
          ? switcherAlerts(
              switcherStatus,
              switcher.stream(pipeline.id)?.ready ?? false,
              now,
            )
          : []),
      );
      if (srsReachable && clientsKnown) {
        const pipelineId = pipeline.id;
        const served: [ServedStream, SrsStream | undefined][] = [
          [
            { pipelineId, kind: "input", input: pipeline.onAir },
            live?.srs ?? undefined,
          ],
        ];
        if (pipeline.backup) {
          const name = switcherStreamName(pipeline.streamKey);
          served.push([
            { pipelineId, kind: "switcher" },
            liveByPath.get(`live/${name}`),
          ]);
        }
        for (const [target, stream] of served) {
          const finding = checkServing(target, stream, clients, now);
          if (!finding) continue;
          alerts.push({
            severity: "error",
            code: STREAM_NOT_SERVED_CODE,
            message: notServedAlertMessage(finding, target.kind === "switcher"),
          });
        }
      }
      if (reading.known && !live) loggedPublishers.delete(pipeline.id);
      if (live?.publisherId) {
        const source = describePublisherSource(live, relayInput.peer);
        if (source && loggedPublishers.get(pipeline.id) !== live.publisherId) {
          loggedPublishers.set(pipeline.id, live.publisherId);
          appendPipelineLogSafe(
            db,
            pipeline.id,
            "publisher",
            `Publisher: ${source}`,
          );
          diagnostics?.event("publisher-source", {
            pipelineId: pipeline.id,
            source,
          });
        }
      }
      const recent = srtRecent.update(pipeline.id, now, rawBondingStatus);
      recordRelayError(
        pipeline.id,
        now,
        rawBondingStatus.lastError,
        rawBondingStatus.lastErrorAt,
      );
      const { input, srtBonding } = buildPipelineHealth({
        stream: live,
        srsPublisher: srsPublisherOf(inputName),
        publishConflict: liveStreams.isDoublePublished(inputName),
        connected: displayConnected,
        protocol: inputState.getProtocol(pipeline.id),
        uptimeMs: displayConnected
          ? inputLifecycle.uptimeMs(pipeline.id)
          : null,
        probe: {
          status: mediaProbe,
          inFlightSince: probes.inFlightSince(pipeline.id),
          keyframes,
        },
        relay: { status: rawBondingStatus, expectedLegs, legHealth, recent },
        localSrtPublisherConflict: hasLocalSrtConflict(
          localTargets,
          pipeline.id,
          inputName,
        ),
      });
      pipelinesHealth[String(pipeline.id)] = {
        input,
        outputs: outputsHealth,
        sharedEncodes: sharedEncodesHealth,
        alerts: alertEpisodes.track(pipeline.id, alerts, now),
        switcher: switcherStatus && {
          ...switcherStatus,
          verdict: switcherVerdict(switcherStatus),
        },
        inputMismatch: pipeline.backup
          ? pipelineInputs.mismatch(pipeline)
          : null,
        inputs: pipeline.backup
          ? {
              main: backupInputHealth(pipeline, "main"),
              backup: backupInputHealth(pipeline, "backup"),
            }
          : null,
        switchHint: pipeline.backup
          ? switchHint(
              pipeline.onAir,
              pipelineInputs.isLive(pipeline.id, pipeline.onAir),
              pipelineInputs.isReady(pipeline.id, otherInput(pipeline.onAir)),
            )
          : null,
        srtBonding,
      };
    }

    snapshot = {
      generatedAt: new Date().toISOString(),
      srsReachable,
      srtRelay: relayStats,
      hostAlerts: hostMonitor.openAlerts(),
      configRev: db.getConfigRev(),
      pipelines: pipelinesHealth,
    };
    try {
      for (const listener of snapshotListeners) listener(snapshot);
      listenerFailures.succeeded();
    } catch (err) {
      listenerFailures.failed(err);
    }

    const snapshotAt = Date.now();
    if (
      diagnostics &&
      snapshotAt - lastDiagnosticsSnapshotAt >= DIAGNOSTICS_SNAPSHOT_INTERVAL_MS
    ) {
      const pipelineDiagnostics = pipelineDiagnosticsOf(pipelinesHealth);
      const mem = process.memoryUsage();
      const host = readHostMemory();
      const dataDir = path.dirname(readAppConfig().databasePath);
      const dataDisk = readDiskUsage(dataDir);
      // Kernel-side evidence for the SRT ingest sockets (the UDP buffer ceiling
      // decision in the design docs): a rising rcvbufErrorsDelta or any socket
      // drops means datagrams were lost before SRT saw them.
      const ingestPorts: number[] = [];
      for (const readPort of [
        () => readSrsConfigValues().srtPort,
        () => readRelayConfig().input_port,
      ]) {
        try {
          ingestPorts.push(readPort());
        } catch {
          /* config unreadable: that port is skipped */
        }
      }
      const udp = readUdpStats(ingestPorts);
      const rcvbufErrorsDelta =
        udp.rcvbufErrors != null && lastRcvbufErrors != null
          ? Math.max(0, udp.rcvbufErrors - lastRcvbufErrors)
          : null;
      lastRcvbufErrors = udp.rcvbufErrors;
      const usage = getProcessUsage?.();
      diagnostics.event("health-snapshot", {
        srsReachable,
        relay: relayStats,
        // CPU/RSS of the control plane, SRS and the relay over time (same
        // samples the dashboard shows, up to ~10s old). The per-output
        // numbers below only cover ffmpeg, so a Node heap leak or a
        // runaway SRS/relay would otherwise be invisible until the OOM
        // killer acted. Node's RSS is read fresh; heap detail is Node-only.
        processes: {
          node: {
            cpuPercent: usage?.node.cpuPercent ?? null,
            rssBytes: mem.rss,
            heapUsedBytes: mem.heapUsed,
            heapTotalBytes: mem.heapTotal,
            externalBytes: mem.external,
            arrayBuffersBytes: mem.arrayBuffers,
          },
          srs: {
            cpuPercent: usage?.srs.cpuPercent ?? null,
            rssBytes: usage?.srs.ramBytes ?? null,
          },
          relay: {
            cpuPercent: usage?.relay.cpuPercent ?? null,
            rssBytes: usage?.relay.ramBytes ?? null,
          },
        },
        host: {
          totalBytes: host?.totalBytes ?? null,
          availableBytes: host?.availableBytes ?? null,
          swapUsedBytes: host?.swapUsedBytes ?? null,
          dataDisk: dataDisk
            ? {
                path: dataDir,
                totalBytes: dataDisk.totalBytes,
                availableBytes: dataDisk.availableBytes,
              }
            : null,
          cpuPercent: usage?.hostCpuPercent ?? null,
          rxBytesPerSec: usage?.hostRxBytesPerSec ?? null,
          txBytesPerSec: usage?.hostTxBytesPerSec ?? null,
          cpuPressure: readCpuPressure(),
          udp: { ...udp, rcvbufErrorsDelta },
        },
        pipelines: pipelineDiagnostics,
      });
      lastDiagnosticsSnapshotAt = snapshotAt;
    }
  }

  let pollTimer: NodeJS.Timeout | undefined;

  function start(): void {
    void poll();
    pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS);
    pollTimer.unref();
  }

  const verdictErrorLog = createLogThrottle({
    intervalMs: VERDICT_ERROR_LOG_INTERVAL_MS,
    maxKeys: 1000,
  });

  function reportVerdictError(what: string, id: string, err: unknown): void {
    const error = err instanceof Error ? err.message : String(err);
    const { shouldLog, suppressed } = verdictErrorLog.note(
      `${what}:${id}`,
      Date.now(),
    );
    if (!shouldLog) return;
    console.error(
      `[health] the status of ${what} ${id} could not be worked out: ${error}`,
    );
    diagnostics?.event("status-verdict-failed", {
      what,
      id,
      error,
      suppressedSimilar: suppressed,
    });
  }

  // The verdicts are worked out when they are asked for, from the saved pipelines and
  // outputs as they are now and the last poll, so a change the operator just made (an
  // output started, a pipeline added) is in them before the next poll. If the database
  // cannot be read there are none, which the dashboard shows as "unknown" instead of
  // failing the whole health response.
  function currentVerdicts(): HealthVerdicts {
    try {
      return buildHealthVerdicts(
        {
          pipelines: db.listPipelines(),
          outputs: db.listOutputs(),
          health: snapshot.pipelines,
        },
        reportVerdictError,
      );
    } catch (err) {
      reportVerdictError("verdicts", "all", err);
      return { inputs: {}, outputs: {}, backupInputs: {} };
    }
  }

  // What `/api/health` answers.
  function getHealth(): HealthSnapshot & { verdicts: HealthVerdicts } {
    return { ...snapshot, verdicts: currentVerdicts() };
  }

  function registerRoutes(app: Express): void {
    app.get("/api/health", (_req, res) => {
      res.json(getHealth());
    });
    app.post("/api/pipelines/:pipelineId/reprobe", (req, res) => {
      const pipelineId = parseId(req.params.pipelineId);
      if (pipelineId === null) {
        res.status(400).json({ error: "invalid pipelineId" });
        return;
      }
      const pipeline = db.listPipelines().find((p) => p.id === pipelineId);
      if (!pipeline) {
        res.status(404).json({ error: "Pipeline not found" });
        return;
      }
      const protocol = inputState.getProtocol(pipelineId);
      if (!protocol) {
        res.status(409).json({ error: "Input is not connected" });
        return;
      }
      if (!probes.reprobe(pipelineId, onAirStreamName(pipeline), protocol)) {
        res
          .status(409)
          .json({ error: "An ffprobe is already running for this input" });
        return;
      }
      console.log(
        `[probe] user reprobe requested: pipeline ${pipelineId} (${protocol})`,
      );
      res.json({ ok: true });
    });
    app.get("/api/health/pipelines/:pipelineId/legs/history", (req, res) => {
      const pipelineId = parseId(req.params.pipelineId);
      if (pipelineId === null) {
        res.status(400).json({ error: "invalid pipelineId" });
        return;
      }
      if (!db.listPipelines().some((p) => p.id === pipelineId)) {
        res.status(404).json({ error: "Pipeline not found" });
        return;
      }
      // Like /api/metrics/history: the dashboard asks only for samples newer than its latest.
      const after =
        typeof req.query.after === "string" ? Number(req.query.after) : NaN;
      const legs = legTracker.history(pipelineId);
      res.json({
        pipelineId,
        legs: Number.isFinite(after)
          ? legs.map((leg) => ({
              ...leg,
              samples: leg.samples.filter((sample) => sample.ts > after),
            }))
          : legs,
      });
    });
  }

  function shutdown(): void {
    // No poll after the kill sweep: one could restart outputs the sweep just killed.
    clearInterval(pollTimer);
    probes.shutdown();
    pipelineInputs.shutdown();
  }

  return {
    pipelineInputs,
    liveStreams,
    start,
    registerRoutes,
    shutdown,
    getSrsEvents: (): SrsEvent[] => [...srsEvents],
    getHealth,
    getLegHistory: legTracker.history,
    getSnapshot: (): HealthSnapshot => snapshot,
    onSnapshot: (listener: (snapshot: HealthSnapshot) => void): void => {
      snapshotListeners.push(listener);
    },
  };
}

export type HealthService = ReturnType<typeof createHealthService>;
