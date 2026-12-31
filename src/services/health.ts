import path from "node:path";
import type { Express } from "express";
import type { Db, Pipeline, PipelineInput } from "../types.ts";
import { createAlertEpisodes } from "../utils/alertEpisodes.ts";
import { readAppConfig } from "../utils/appConfig.ts";
import {
  createLoopFailureReporter,
  type DiagnosticsLogger,
} from "../utils/diagnostics.ts";
import {
  buildHealthVerdicts,
  type HealthVerdicts,
  type InputVerdict,
  recordingVerdict,
  switcherVerdict,
} from "../utils/healthVerdicts.ts";
import {
  INPUT_LABELS,
  inputStreamName,
  inputTypeOf,
  onAirInputType,
  onAirLiveInput,
  onAirStreamName,
  otherInput,
  PIPELINE_INPUTS,
  videoFallbackInput,
} from "../utils/inputKeys.ts";
import { formatDifferences } from "../utils/inputShape.ts";
import { createLogThrottle } from "../utils/logThrottle.ts";
import {
  MEDIA_DISK_FULL_PERCENT,
  MEDIA_DISK_RESUME_PERCENT,
} from "../utils/mediaFolder.ts";
import { parseId } from "../utils/parseId.ts";
import {
  buildPipelineHealth,
  displayedMedia,
  switchHint,
} from "../utils/pipelineHealth.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import {
  readCpuPressure,
  readDiskUsage,
  readHostMemory,
  readUdpStats,
} from "../utils/procStats.ts";
import { describePublisherSource } from "../utils/publisherLog.ts";
import { readRelayConfig } from "../utils/relayConfig.ts";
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
import type { PipelineAlert, RaisedAlert } from "../utils/srtLinkAlerts.ts";
import type { SrtRecent } from "../utils/srtRecent.ts";
import { standbyAlerts } from "../utils/standbyInput.ts";
import { createAutoSwitch } from "./autoSwitch.ts";
import { pipelineDiagnosticsOf } from "./healthDiagnostics.ts";
import { createHostMonitor, type HostAlert } from "./hostMonitor.ts";
import {
  createIgnoredPublishers,
  type IgnoredPublisher,
  type ShownIgnoredPublisher,
  shownIgnoredPublisher,
} from "./ignoredPublishers.ts";
import { createInputLifecycle, type PollStaggers } from "./inputLifecycle.ts";
import type { InputState } from "./inputState.ts";
import { createLiveStreams } from "./liveStreams.ts";
import type { MediaService, VideoProbe } from "./media.ts";
import {
  isProbeUsable,
  type KeyframeStats,
  type ProbeResult,
} from "./mediaProbe.ts";
import type { OutputService, OutputStats } from "./outputs.ts";
import type { PipelineInputs } from "./pipelineInputs.ts";
import {
  type ProbeScheduler,
  type ProbeStatus,
  probeSourceOf,
} from "./probeScheduler.ts";
import type { RecordingStatus, Recordings } from "./recordings.ts";
import type { SharedEncodes } from "./renditions.ts";
import type { ProcessUsages } from "./resourceUsage.ts";
import { createSrtLinks, type SrtLink } from "./srtLinks.ts";
import {
  IDLE_STREAM_STATUS,
  inputStreamStatus,
  type SrtRelayService,
  type SrtRelayStats,
  type SrtRelayStreamStatus,
} from "./srtRelay.ts";
import type { Switcher, SwitcherStatus } from "./switcher.ts";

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
  ignoredPublisher: ShownIgnoredPublisher | null;
}

// Per-output entry in the health snapshot: live process stats (OutputStats from
// the output service) merged with the persisted lastError read from the DB.
// lastError is not part of the runtime stats — it's joined in here so the UI can
// show the last failure alongside live status.
interface OutputHealth extends OutputStats {
  lastError: string | null;
  hasErrorHistory: boolean;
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
  | "stream"
  | "status"
  | "restart"
  | "requestAutoSwitch"
  | "leaveMissingVideo"
  | "alerts"
>;

// The relay block of the video input: a file has no SRT link.
const NO_SRT_LINK: SrtLink = {
  status: IDLE_STREAM_STATUS,
  expectedLegs: 0,
  legHealth: new Map(),
  recent: { input: null, legs: new Map() },
  intervalAlerts: [],
  legAlerts: [],
};

// The video's probe as the on-air probe of the input block.
function videoProbeStatus(video: VideoProbe | null): ProbeStatus | null {
  if (!video) return null;
  return {
    result: video.probe,
    startedAt: 0,
    checkedAt: 0,
    ok: video.probe !== null,
    error: video.probeError,
    failedAttempts: video.probe === null ? 1 : 0,
    failingSince: null,
  };
}

// The pipeline alert for a Switcher that fails while its input is live, else none: it waits
// for a retry or could not be started, has failed twice in a row (it can be running again each
// time a poll looks, where a single crash that is over is in its History only), or runs but
// has written no data for this long (a start takes about 3 s, over SRT the longest).
export const SWITCHER_FAILING_CODE = "switcher-failing";
const SWITCHER_FAILURES_TO_ALERT = 2;
const SWITCHER_SILENT_MS = 20_000;

// The alert of a pipeline whose part of the poll failed (doPoll).
const PIPELINE_UNCHECKED_CODE = "pipeline-unchecked";

// How a pipeline's video differs from the live input `input` (VideoMismatch in the snapshot).
function videoMismatch(
  input: PipelineInput,
  video: ProbeResult | null,
  live: ProbeResult | null,
): string | null {
  const differences = video && live ? formatDifferences(live, video) : [];
  return differences.length === 0
    ? null
    : `The video differs from ${INPUT_LABELS[input]} in ${differences.join(", ")}: a switch to or from it restarts the running outputs`;
}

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

// The pipeline alerts of a recording: stopped for the disk, or failing (the Switcher's rule:
// waiting for a retry or unable to start, or failed twice in a row).
const RECORDING_FAILURES_TO_ALERT = 2;

function recordingAlerts(status: RecordingStatus | null): RaisedAlert[] {
  if (!status) return [];
  if (status.state === "disk-full") {
    return [
      {
        severity: "error",
        code: "recording-disk-full",
        message: `Recording is stopped: the disk is ${MEDIA_DISK_FULL_PERCENT}% full. It resumes by itself below ${MEDIA_DISK_RESUME_PERCENT}%`,
      },
    ];
  }
  const failing =
    (status.state !== "recording" && status.lastError !== null) ||
    status.failures >= RECORDING_FAILURES_TO_ALERT;
  if (!failing) return [];
  return [
    {
      severity: "error",
      code: "recording-failing",
      message: `The recording is failing and is being restarted: ${status.lastError ?? "no error recorded"}`,
    },
  ];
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
  // The pipeline's recording with the server's verdict on it; null with Record off.
  recording: (RecordingStatus & { verdict: InputVerdict }) | null;
  // Advice, never a Problem and in no verdict: with both inputs publishing and differing in
  // protocol or format, what switching between them does (see PipelineInputs.mismatch).
  inputMismatch: string | null;
  // What each input is doing, as the dashboard's Main and Backup tabs show it; null with backup
  // off. The on-air input's blocks are the pipeline's own `input` and `srtBonding`; the standby
  // input's are read from its own stream. With the video on air both are standby.
  inputs: Record<PipelineInput, PipelineInputHealth> | null;
  // "Backup is live: switch in the Backup tab" while the on-air input is down and the other
  // one publishes (switchHint); else null.
  switchHint: string | null;
  // The pipeline's video input is chosen but its file is not in the media folder.
  videoMissing: boolean;
  // Advice like inputMismatch: how the video differs from the live input it replaces (the
  // on-air one, or main while the video is on air), which restarts the running outputs at a
  // switch to or from it; null when nothing known differs.
  videoMismatch: string | null;
  // The chosen video's format and length as the media folder last probed it (a listing, the
  // choice, a switch; a poll never starts a probe), for the Video tab; null with no video, a
  // missing one, or no probe yet.
  videoProbe: VideoProbe | null;
  srtBonding: SrtRelayStreamStatus & {
    input: {
      expectedLegs: number;
      recent: SrtRecent | null;
      legs: Array<{ recent: SrtRecent | null }>;
    };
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

export interface HealthServiceDeps {
  db: Db;
  outputService: OutputService;
  srtRelayService: SrtRelayService;
  inputState: InputState;
  // The ffprobe checks of every input; `pipelineInputs` is made with the same one.
  probes: ProbeScheduler;
  // The poll is its only writer.
  pipelineInputs: PipelineInputs;
  diagnostics?: DiagnosticsLogger;
  getProcessUsage?: () => ProcessUsages;
  srs?: SrsApi;
  switcher: HealthSwitcher;
  sharedEncodes: Pick<SharedEncodes, "list" | "getStats">;
  recordings: Pick<Recordings, "status" | "checkDisk" | "restartIfOlder">;
  media: Pick<MediaService, "peek">;
}

export function createHealthService({
  db,
  outputService,
  srtRelayService,
  inputState,
  probes,
  pipelineInputs,
  diagnostics,
  getProcessUsage,
  srs = httpSrsApi,
  switcher,
  sharedEncodes,
  recordings,
  media,
}: HealthServiceDeps) {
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
  // Only 'failed' is worth a "down" event: 'stopped' is the moment after a start of the app
  // in which Goryu is not up yet.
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
  const srtLinks = createSrtLinks({
    db,
    historyMs: LEG_HISTORY_MS,
    healthWindowMs: LEG_HEALTH_WINDOW_MS,
    diagnostics,
  });
  // The pipelines whose part of the poll throws, and since when.
  const pipelineFailures = pipelineMaps.map<{
    sinceMs: number;
    reporter: ReturnType<typeof createLoopFailureReporter>;
  }>();
  // The publisher whose source address was logged last. See utils/publisherLog.ts.
  const loggedPublishers = pipelineMaps.map<string>();
  const inputLifecycle = createInputLifecycle({
    db,
    outputService,
    inputState,
    switcher,
    probes,
    recordings,
    diagnostics,
  });
  probes.onUsableProbe(inputLifecycle.noteProbe);
  const ignoredPublishers = createIgnoredPublishers({ db, diagnostics });
  const autoSwitch = createAutoSwitch({
    db,
    inputs: pipelineInputs,
    switcher,
    now: () => Date.now(),
    diagnostics,
  });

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
    await settledWithin([readSrs(), srtRelayService.refresh()], STATUS_WAIT_MS);
    // Read after the wait: from here on the poll runs in one go, so it never goes by settings
    // that were changed meanwhile.
    const pipelines = db.listPipelines();
    const activePipelineIds = new Set(pipelines.map((pipeline) => pipeline.id));
    alertEpisodes.keepOnly(activePipelineIds);
    pipelineMaps.keepOnly(activePipelineIds);
    inputLifecycle.keepOnly(activePipelineIds);
    srtLinks.keepOnly(pipelines);
    inputState.keepOnly(activePipelineIds);
    probes.keepOnly(activePipelineIds);
    pipelineInputs.keepOnly(activePipelineIds);
    autoSwitch.keepOnly(activePipelineIds);
    ignoredPublishers.keepOnly(activePipelineIds);

    const outputRows = db.listOutputs();
    const encodes = sharedEncodes.list();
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
    const clients =
      answer?.clients.status === "fulfilled" ? answer.clients.value : [];
    if (answer?.clients.status === "fulfilled") {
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
    // The diagnostics event of each transition is the relay service's.
    if (relayFailed && !prevRelayFailed) {
      const msg = `Unreachable: ${relayStats.lastError ?? "unknown error"}`;
      pushSrsEvent("relay", "problem", msg);
      console.warn(`[relay] ${msg}`);
    } else if (
      !relayFailed &&
      prevRelayFailed &&
      relayStats.status === "running"
    ) {
      pushSrsEvent("relay", "recovered", "Reachable again");
      console.log("[relay] reachable again");
    }
    prevRelayFailed = relayFailed;
    hostMonitor.check();
    recordings.checkDisk();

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
    // The SRT link of one input, as Goryu has its stream; nothing for an RTMP input.
    const srtLinkOf = (
      pipeline: Pipeline,
      which: PipelineInput,
      known: boolean,
      now: number,
    ): SrtLink => {
      const name = inputStreamName(pipeline.streamKey, which);
      const type = inputTypeOf(pipeline, which);
      const publisher = srtRelayService.getPublisher(name);
      return srtLinks.observe(
        pipeline,
        which,
        {
          status: inputStreamStatus(srtRelayService, name, type),
          publisherId: publisher?.id ?? null,
          known: known || type === "rtmp",
        },
        now,
      );
    };
    // The standby input of a pipeline with backup on, from its own stream (`<key>` or
    // `back_<key>`). The keyframe check runs for the on-air input only, whose block is the
    // pipeline's own.
    const standbyInputHealth = (
      pipeline: Pipeline,
      which: PipelineInput,
      ignoredPublisher: IgnoredPublisher | null,
      relay: SrtLink,
      now: number,
    ): PipelineInputHealth => {
      const status = pipelineInputs.status(pipeline, which);
      const streamName = inputStreamName(pipeline.streamKey, which);
      const type = inputTypeOf(pipeline, which);
      return buildPipelineHealth({
        stream: liveStreams.input(streamName, type).stream,
        ignoredPublisher: shownIgnoredPublisher(ignoredPublisher, {
          known: status.known,
          live: status.live,
        }),
        connected: status.live && status.known,
        type,
        uptimeMs: status.liveSinceMs === null ? null : now - status.liveSinceMs,
        probe: {
          status: status.probe,
          inFlightSince: null,
          keyframes: null,
        },
        relay,
      });
    };
    // What the pipeline's own processes are doing.
    const processesOf = (
      pipelineId: number,
    ): Pick<PipelineHealth, "outputs" | "sharedEncodes"> => {
      const outputsHealth: Record<string, OutputHealth> = {};
      for (const outId of outputsByPipeline.get(pipelineId) ?? []) {
        outputsHealth[outId] = {
          ...outputService.getStats(outId),
          lastError: lastErrorById.get(outId) ?? null,
          hasErrorHistory: hasErrorHistoryById.get(outId) ?? false,
        };
      }
      const sharedEncodesHealth: Record<string, SharedEncodeHealth> = {};
      for (const encode of encodesByPipeline.get(pipelineId) ?? []) {
        const stats = sharedEncodes.getStats(encode.id);
        // Internal streams never feed pipeline liveness (that looks up the
        // on-air input only); they are read here, for the encode's readers.
        const stream = liveByPath.get(`${RENDITION_APP}/${encode.streamName}`);
        sharedEncodesHealth[encode.id] = {
          ...stats,
          name: encode.name,
          videoEncoding: encode.videoEncoding,
          audioEncoding: encode.audioEncoding,
          wanted: encode.wanted,
          readers: Math.max(0, (stream?.clients ?? 1) - 1),
        };
      }
      return { outputs: outputsHealth, sharedEncodes: sharedEncodesHealth };
    };
    const staggers: PollStaggers = { ffprobe: 0, restart: 0 };
    // Follows one pipeline's inputs for this poll and says how it is.
    const pollPipeline = (listed: Pipeline): PipelineHealth => {
      pipelineInputs.observe(listed, liveStreams, staggers);
      // Before the input lifecycle: a switch puts the other input on air, which the rest of
      // this poll then follows.
      let pipeline = autoSwitch.evaluate(listed)
        ? (db.getPipeline(listed.id) ?? listed)
        : listed;
      // The video input as the media folder has it now. A video on air that is gone puts a
      // live input back on air, which the rest of this poll follows.
      const video =
        pipeline.backup && pipeline.video !== null
          ? media.peek(pipeline.video)
          : null;
      if (
        video &&
        !video.exists &&
        pipeline.onAir === "video" &&
        switcher.leaveMissingVideo(pipeline.id)
      ) {
        pipeline = db.getPipeline(pipeline.id) ?? pipeline;
      }
      // While the video is on air the input block is the Switcher stream's, and both live
      // inputs are on standby.
      const videoOnAir = pipeline.backup && pipeline.onAir === "video";
      const inputName = onAirStreamName(pipeline);
      const inputType = videoOnAir
        ? (switcher.stream(pipeline.id)?.protocol ?? onAirInputType(pipeline))
        : onAirInputType(pipeline);
      const reading = liveStreams.input(inputName, inputType);
      const live = reading.stream;
      const { connected: displayConnected, isSrt: nowSrtInput } = videoOnAir
        ? inputLifecycle.observeVideo(
            pipeline,
            inputType,
            video?.probe?.probe ?? null,
            staggers,
          )
        : inputLifecycle.observe(pipeline, reading, staggers);
      const ignored = ignoredPublishers.observe(pipeline, liveStreams);

      const srtStream = displayConnected && nowSrtInput;
      const onAirInput = onAirLiveInput(pipeline);
      const mediaProbe =
        onAirInput === null
          ? videoProbeStatus(video?.probe ?? null)
          : probes.status(pipeline.id, onAirInput);
      const { probed: probedMedia, video: displayVideo } = displayedMedia(
        mediaProbe,
        live?.srs ?? null,
      );
      inputState.setInputResolution(
        pipeline.id,
        displayConnected ? (displayVideo?.width ?? null) : null,
        displayConnected ? (displayVideo?.height ?? null) : null,
      );
      const now = Date.now();
      // The live input the video replaces: the one on air, or while the video is on air the
      // one it would give way to.
      const videoComparedWith =
        onAirInput ??
        videoFallbackInput((input) =>
          pipelineInputs.isLive(pipeline.id, input),
        );
      const srtLink =
        onAirInput === null
          ? NO_SRT_LINK
          : srtLinkOf(pipeline, onAirInput, reading.known, now);
      const keyframes = onAirInput && probes.keyframes(pipeline.id, onAirInput);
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
      const switcherStatus = switcher.status(pipeline);
      const recordingStatus = recordings.status(pipeline);
      alerts.push(
        ...srtLink.intervalAlerts,
        ...srtLink.legAlerts,
        ...autoSwitch.alerts(pipeline.id, now),
        ...switcher.alerts(pipeline.id, now),
        ...recordingAlerts(recordingStatus),
        ...(reading.known
          ? switcherAlerts(
              switcherStatus,
              switcher.stream(pipeline.id)?.ready ?? false,
              now,
            )
          : []),
      );
      if (reading.known && !live) loggedPublishers.delete(pipeline.id);
      if (live?.publisherId && !videoOnAir) {
        const source = describePublisherSource(live, srtLink.status.input.peer);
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
      const { input, srtBonding } = buildPipelineHealth({
        stream: live,
        ignoredPublisher:
          onAirInput === null
            ? null
            : shownIgnoredPublisher(ignored[onAirInput], {
                known: reading.known,
                live: inputState.isLive(pipeline.id),
              }),
        connected: displayConnected,
        type: inputType,
        uptimeMs: displayConnected
          ? inputLifecycle.uptimeMs(pipeline.id)
          : null,
        probe: {
          status: mediaProbe,
          inFlightSince:
            onAirInput && probes.inFlightSince(pipeline.id, onAirInput),
          keyframes,
        },
        relay: srtLink,
      });
      let inputs: PipelineHealth["inputs"] = null;
      if (videoOnAir) {
        const standby = (which: PipelineInput) => {
          const { known } = pipelineInputs.status(pipeline, which);
          return standbyInputHealth(
            pipeline,
            which,
            ignored[which],
            srtLinkOf(pipeline, which, known, now),
            now,
          );
        };
        inputs = { main: standby("main"), backup: standby("backup") };
      } else if (pipeline.backup && onAirInput !== null) {
        const which = otherInput(onAirInput);
        const onAir = { input, srtBonding };
        const { droppedAtMs, known } = pipelineInputs.status(pipeline, which);
        const standbyLink = srtLinkOf(pipeline, which, known, now);
        const standby = standbyInputHealth(
          pipeline,
          which,
          ignored[which],
          standbyLink,
          now,
        );
        inputs =
          which === "backup"
            ? { main: onAir, backup: standby }
            : { main: standby, backup: onAir };
        if (displayConnected) {
          alerts.push(
            ...standbyAlerts(
              which,
              standby.input,
              standbyLink.legAlerts,
              droppedAtMs,
              now,
            ),
          );
        }
      }
      return {
        input,
        ...processesOf(pipeline.id),
        alerts: alertEpisodes.track(pipeline.id, alerts, now),
        switcher: switcherStatus && {
          ...switcherStatus,
          verdict: switcherVerdict(switcherStatus),
        },
        recording: recordingStatus && {
          ...recordingStatus,
          verdict: recordingVerdict(recordingStatus),
        },
        inputMismatch: pipeline.backup
          ? pipelineInputs.mismatch(pipeline)
          : null,
        inputs,
        switchHint:
          pipeline.backup && onAirInput !== null
            ? switchHint(
                onAirInput,
                pipelineInputs.isLive(pipeline.id, onAirInput),
                pipelineInputs.isReady(pipeline.id, otherInput(onAirInput)),
              )
            : null,
        videoMissing: video !== null && !video.exists,
        videoMismatch: videoMismatch(
          videoComparedWith,
          video?.probe?.probe ?? null,
          pipelineInputs.probeOf(pipeline.id, videoComparedWith),
        ),
        videoProbe: video?.probe ?? null,
        srtBonding,
      };
    };
    const pipelinesHealth: Record<string, PipelineHealth> = {};
    for (const listed of pipelines) {
      const { id } = listed;
      try {
        pipelinesHealth[id] = pollPipeline(listed);
        pipelineFailures.get(id)?.reporter.succeeded();
        pipelineFailures.delete(id);
      } catch (err) {
        // The other pipelines go on. This one keeps its last known input, marked as such.
        const failure = pipelineFailures.get(id) ?? {
          sinceMs: Date.now(),
          reporter: createLoopFailureReporter("pipeline-poll", diagnostics, {
            pipelineId: id,
          }),
        };
        pipelineFailures.set(id, failure);
        failure.reporter.failed(err);
        const last = snapshot.pipelines[id];
        if (!last) continue;
        pipelinesHealth[id] = {
          ...last,
          ...processesOf(id),
          alerts: [
            ...last.alerts.filter((a) => a.code !== PIPELINE_UNCHECKED_CODE),
            {
              severity: "error",
              code: PIPELINE_UNCHECKED_CODE,
              message:
                "The server could not check this input: what is shown is out of date. See the server log",
              sinceMs: failure.sinceMs,
            },
          ],
        };
      }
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
      // Kernel-side evidence for the SRT ingest socket (the UDP buffer ceiling
      // decision in the design docs): a rising rcvbufErrorsDelta or any socket
      // drops means datagrams were lost before SRT saw them.
      const udp = readUdpStats([readRelayConfig().input_port]);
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

  // The operator changed a pipeline's input settings, which takes no output in use. What is
  // known about a stream it no longer reads is forgotten at once, so nothing started before
  // the next poll goes by it.
  function inputsChanged(before: Pipeline, after: Pipeline): void {
    for (const input of PIPELINE_INPUTS) {
      if (inputTypeOf(before, input) !== inputTypeOf(after, input))
        pipelineInputs.forgetInput(after.id, input);
    }
    if (
      onAirStreamName(before) !== onAirStreamName(after) ||
      onAirInputType(before) !== onAirInputType(after)
    )
      inputLifecycle.forget(after.id);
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
      const input = onAirLiveInput(pipeline);
      if (input === null) {
        // The video's probe is the media folder's, read again when its file changes.
        res.status(409).json({ error: "The video is on air" });
        return;
      }
      if (!inputState.isLive(pipelineId)) {
        res.status(409).json({ error: "Input is not connected" });
        return;
      }
      if (!probes.reprobe(probeSourceOf(pipeline, input))) {
        res
          .status(409)
          .json({ error: "An ffprobe is already running for this input" });
        return;
      }
      console.log(
        `[probe] user reprobe requested: pipeline ${pipelineId} ${input}`,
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
      const legs = srtLinks.history(pipelineId);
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
  }

  return {
    inputsChanged,
    start,
    registerRoutes,
    shutdown,
    getSrsEvents: (): SrsEvent[] => [...srsEvents],
    getHealth,
    getLegHistory: srtLinks.history,
    getSnapshot: (): HealthSnapshot => snapshot,
    onSnapshot: (listener: (snapshot: HealthSnapshot) => void): void => {
      snapshotListeners.push(listener);
    },
  };
}

export type HealthService = ReturnType<typeof createHealthService>;
