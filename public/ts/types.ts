import type { StatusIssue } from "./core/status.ts";

// The two inputs of a pipeline with backup on (src/types.ts PipelineInput).
export type PipelineInput = "main" | "backup";

// What the Switcher can put on air: a live input or the pipeline's video (src/types.ts
// OnAirInput).
export type OnAirInput = PipelineInput | "video";

// How the video input plays (src/types.ts VideoMode).
export type VideoMode = "loop" | "once";

// A pipeline's video input (src/types.ts VideoSettings): the file in the media folder, null
// when none is chosen, how it plays, and where it starts (a loop's first pass only).
export interface VideoSettings {
  video: string | null;
  videoMode: VideoMode;
  videoStartSec: number;
}

// The protocol an input is read over (src/types.ts InputProtocol).
export type InputProtocol = "srt" | "rtmp";

// A pipeline's input settings (see GLOSSARY.md), set only while no output is in use. Which
// input is on air is not one of them: it is changed by switching, and a copied configuration
// starts on the main input.
export interface InputSettings {
  mainType: InputProtocol;
  backup: boolean;
  // The same as `mainType` while backup is off.
  backupType: InputProtocol;
  autoSwitch: boolean;
}

// Where an encoder publishes one input of a pipeline with backup on.
export interface InputPublishUrls {
  rtmpPublishUrl: string;
  srtPublishUrl: string;
  // The same over localhost, for an output that restreams into the input.
  rtmpPublishUrlLocal: string;
  srtPublishUrlLocal: string;
}

// As /api/config sends it; the views use a PipelineView, whose id is a string.
export interface Pipeline extends InputSettings, VideoSettings {
  id: number;
  name: string;
  streamKey: string;
  groupId: number | null;
  // Always "main" while backup is off.
  onAir: OnAirInput;
  // The saved Record setting, and how often a recording starts a new file (0: never).
  record: boolean;
  recordSplitMinutes: number;
  rtmpPublishUrl: string;
  srtPublishUrl: string;
  rtmpPublishUrlLocal: string;
  srtPublishUrlLocal: string;
  // The publish URLs of the main and backup inputs; the server refuses them while backup is off.
  inputs: Record<PipelineInput, InputPublishUrls>;
}

// A collapsible section pipelines can be assigned to (see the pipeline edit
// form). Ordered by `position`; managed as a whole in Settings — see
// registerSettingsApi's normalizePipelineGroups for the write-side contract.
export interface PipelineGroup {
  id: number;
  name: string;
  position: number;
}

// As /api/config sends it; the views use an OutputView, whose ids are strings.
export interface Output {
  id: number;
  pipelineId: number;
  name: string;
  desiredState: "running" | "stopped";
  videoEncoding: string;
  url: string;
  audioEncoding: string;
  // Where viewers watch what the output sends; '' when none.
  watchUrl: string;
  lastError: string | null;
  hasErrorHistory: boolean;
  // The shared encode it uses by the saved configuration; null when it reads the input directly.
  sharedEncodeId: string | null;
}

// The order a drag saves: every pipeline with its outputs (src/types.ts LayoutOrderEntry). The
// server lists both in it.
export interface LayoutOrderEntry {
  id: number;
  outs: number[];
}

export interface OutputPayload {
  name: string;
  videoEncoding: string;
  url: string;
  audioEncoding: string;
  watchUrl: string;
}

export interface VideoInfo {
  codec: string;
  profile: string;
  level: string;
  width: number;
  height: number;
  fps?: number | null;
  fieldOrder?: string | null;
}

export interface AudioInfo {
  codec: string;
  sample_rate: number;
  channel: number;
  profile: string;
}

export interface AudioTrackInfo {
  index: number;
  codec: string;
  sampleRate: number;
  channels: number;
  profile: string;
  language: string | null;
  title: string | null;
  pid: number | null;
}

export interface OutputStatus {
  status: "running" | "stopped" | "failed";
  pid: number | null;
  bitrateKbps: number | null;
  startedAtMs: number | null;
  failures: number;
  // When the pending retry after a failure is due (server clock), else null.
  nextRetryAtMs: number | null;
  warningReason: string | null;
  // When the warning in warningReason began (ms since epoch).
  warningSinceMs: number | null;
  lastError: string | null;
  hasErrorHistory: boolean;
  memoryUsageBytes: number | null;
  memoryLimitBytes: number | null;
  cpuPercent: number | null;
  // Media seconds produced per wall second over the last 30 s window (1 is
  // realtime), else null (not measured yet, e.g. in the first 60 s after a start).
  speed: number | null;
  // The shared encode a running output pulls, else null.
  renditionId?: string | null;
}

// A shared encode of a pipeline (health.pipelines[id].sharedEncodes): the output fields
// plus what the encode is, whether it is writing data and how many clients read it.
export interface SharedEncodeHealth extends OutputStatus {
  name: string;
  videoEncoding: string;
  audioEncoding: string;
  // Wanted: an output wants it or the idle grace has not run out.
  wanted: boolean;
  ready: boolean;
  readers: number;
}

export interface SrtRelayStatus {
  status: "running" | "stopping" | "stopped" | "failed";
  pid: number | null;
  startedAtMs: number | null;
  lastError: string | null;
  port: number;
}

// How much a link's cumulative counters grew over the last `spanMs` (up to ten
// minutes; less right after it connected). A counter the relay does not report
// for the link is null.
export interface SrtRecent {
  spanMs: number;
  packets: number | null;
  loss: number | null;
  retrans: number | null;
  drop: number | null;
}

export type SrtBondingLegState = "pending" | "idle" | "running" | "unknown";

export interface SrtBondingLeg {
  ip: string;
  port: number;
  state: SrtBondingLegState;
  rttMs: number | null;
  latencyMs: number | null;
  recvPacketsTotal: number | null;
  recvUniquePacketsTotal: number | null;
  recvLossTotal: number | null;
  recvDropTotal: number | null;
  retransTotal: number | null;
  bandwidthMbps: number | null;
  recvRateMbps: number | null;
  belatedTotal: number | null;
  belatedAvgMs: number | null;
  undecryptTotal: number | null;
  reorderDistance: number | null;
  rcvBufMs: number | null;
  health: "ok" | "warn" | "error";
  healthReason: string | null;
  recent: SrtRecent | null;
}

export interface SrtBondingInputStatus {
  // False for a plain single-link SRT input. Its encoder address is `peer`, and
  // it is also presented as the one entry of `legs`; a bonded group has no
  // `peer` and carries the addresses in `legs`.
  bonded: boolean;
  peer: { ip: string; port: number } | null;
  recvPacketsTotal: number | null;
  recvUniquePacketsTotal: number;
  recvLossTotal: number | null;
  recvDropTotal: number | null;
  retransTotal: number | null;
  rttMs: number | null;
  latencyMs: number | null;
  bandwidthMbps: number | null;
  recvRateMbps: number | null;
  belatedTotal: number | null;
  belatedAvgMs: number | null;
  undecryptTotal: number | null;
  reorderDistance: number | null;
  rcvBufMs: number | null;
  legs: SrtBondingLeg[];
  recent: SrtRecent | null;
  // The most legs this bonded input has had since it connected. A failed leg
  // leaves `legs`, so `expectedLegs - legs.length` is the number that are down.
  expectedLegs: number;
}

export interface SrtBondingStatus {
  inputActive: boolean;
  lastInputPacketAt: number | null;
  input: SrtBondingInputStatus;
}

export interface SrsLogEvent {
  ts: number;
  source: "srs" | "relay" | "host";
  type: "problem" | "recovered";
  message: string;
}

// One line of the Logs page's Events table (GET /api/events).
export interface ActivityEvent {
  ts: number;
  source: "input" | "output" | "server";
  severity: "error" | "warning" | "ok" | "info";
  pipelineId: number | null;
  pipelineName: string | null;
  outputName: string | null;
  label: string;
  message: string;
}

export interface ServerLogTail {
  lines: string[];
  source: "journal" | "none";
}

export interface SrsLogsData {
  events: SrsLogEvent[];
  srs: ServerLogTail;
  dashboard: ServerLogTail;
  relay: ServerLogTail;
  // Connections the RTMP per-source limit refused; `error` says why they could not be read.
  refused: ServerLogTail & { error?: string };
}

export interface PipelineLog {
  id: number;
  pipelineId: number;
  ts: number;
  event: string;
  message: string;
  severity: ActivityEvent["severity"];
}

export type OutputErrorKind = "crash" | "stopped" | "warning" | "started";

export interface OutputErrorRecord {
  ts: number;
  message: string;
  kind: OutputErrorKind;
  // A crash repeated with the same signature is one record: `ts` is the first
  // of `count` crashes, `lastTs` the latest; `recoveredTs` is when the output
  // had run steadily again.
  count?: number;
  lastTs?: number;
  recoveredTs?: number;
}

// The keyframe check, made about a minute after the publisher connected (see mediaProbe.ts).
export interface KeyframeStats {
  windowSec: number;
  spanSec: number;
  keyframes: number;
  meanGapSec: number | null;
  maxGapSec: number;
  checkedAt: number;
}

export interface InputHealth {
  connected: boolean;
  isSrt: boolean;
  mediaOk: boolean | null;
  mediaProbeStartedAt: number | null;
  mediaCheckedAt: number | null;
  mediaError: string | null;
  mediaFailingSince: number | null;
  keyframes: KeyframeStats | null;
  recvBitrateKbps: number | null;
  sendBitrateKbps: number | null;
  readers: number;
  uptimeMs: number | null;
  publisherIp: string | null;
  publisherType: string | null;
  video: VideoInfo | null;
  audio: AudioInfo | null;
  audioTracks: AudioTrackInfo[];
  // Alerts about the input itself (see isLinkAlert in core/pipeline.ts).
  alerts?: PipelineAlert[];
  // An encoder connected over the protocol that is not the input's type: it is not read.
  ignoredPublisher: {
    protocol: InputProtocol;
    ip: string | null;
    inputLive: boolean;
  } | null;
}

// The Switcher of a pipeline with backup on (src/services/switcher.ts SwitcherStatus).
export interface SwitcherStatus {
  // running: a process on the on-air input. switching: a swap is under way. retrying:
  // failed, waiting out the back-off. idle: the on-air input is not publishing.
  state: "running" | "switching" | "retrying" | "idle";
  onAir: OnAirInput;
  // The input the process reads; null while there is none.
  input: OnAirInput | null;
  pid: number | null;
  startedAtMs: number | null;
  // Processes started since the server did.
  starts: number;
  // Failures in a row.
  failures: number;
  nextRetryAtMs: number | null;
  lastError: string | null;
  // The process's figures and watchdog concern, as an output's.
  bitrateKbps: number | null;
  cpuPercent: number | null;
  memoryUsageBytes: number | null;
  memoryLimitBytes: number | null;
  warningReason: string | null;
  warningSinceMs: number | null;
  // Whether its History (stored like an output's) has any record.
  hasHistory: boolean;
  // The server's verdict on the process (src/utils/healthVerdicts.ts switcherVerdict).
  verdict: Verdict;
}

// The Switcher as the views hold it: its verdict with the issues' hints added.
export type SwitcherView = Omit<SwitcherStatus, "verdict"> & {
  verdict: StatusVerdict;
};

// waiting: nothing to record yet. retrying: failed, waiting out the back-off.
export type RecordingState = "recording" | "waiting" | "retrying" | "disk-full";

// The recording of a pipeline with Record on (src/services/recordings.ts RecordingStatus).
export interface RecordingStatus {
  state: RecordingState;
  // When the running process started; null unless recording.
  startedAtMs: number | null;
  failures: number;
  nextRetryAtMs: number | null;
  lastError: string | null;
  pid: number | null;
  cpuPercent: number | null;
  memoryUsageBytes: number | null;
  memoryLimitBytes: number | null;
  warningReason: string | null;
  warningSinceMs: number | null;
  hasHistory: boolean;
  // The server's verdict (src/utils/healthVerdicts.ts recordingVerdict).
  verdict: Verdict;
}

export type RecordingView = Omit<RecordingStatus, "verdict"> & {
  verdict: StatusVerdict;
};

// One input of a pipeline with backup on, as its tab shows it: the same blocks as the
// pipeline's own `input` and `srtBonding`, for that input's own stream.
export interface PipelineInputHealth {
  input: InputHealth;
  srtBonding: SrtBondingStatus;
}

export interface PipelineHealth {
  input: InputHealth;
  outputs: Record<string, OutputStatus>;
  sharedEncodes: Record<string, SharedEncodeHealth>;
  alerts: PipelineAlert[];
  srtBonding: SrtBondingStatus;
  // The pipeline's Switcher; null with backup off.
  switcher: SwitcherStatus | null;
  // The pipeline's recording; null with Record off.
  recording: RecordingStatus | null;
  // Advice from the server: Main and Backup both publish and differ, so switching restarts
  // the outputs. Never a Problem.
  inputMismatch: string | null;
  // Per input, for the Main and Backup tabs; null with backup off.
  inputs: Record<PipelineInput, PipelineInputHealth> | null;
  // "Backup is live: switch in the Backup tab" while the on-air input is down and the
  // other one publishes; else null.
  switchHint: string | null;
  // The video input is chosen but its file is not in the media folder.
  videoMissing: boolean;
  // Advice: how the video differs from the live input it replaces, so a switch to or from it
  // restarts the running outputs; else null.
  videoMismatch: string | null;
  // The chosen video's format as the media folder last probed it; null with no video, a
  // missing one, or no probe yet (src/services/health.ts).
  videoProbe: VideoProbe | null;
}

export interface PipelineAlert {
  severity: "warning" | "error";
  code: string;
  message: string;
  sinceMs: number;
}

export interface LegHistorySample {
  ts: number;
  lossTotal: number | null;
  dropTotal: number | null;
}

export interface LegHistorySeries {
  // The input the leg belongs to; always "main" with backup off.
  input: PipelineInput;
  ip: string;
  port: number;
  // Which of the legs from this IP: 1 unless two share it.
  link: number;
  samples: LegHistorySample[];
}

export interface LegHistoryData {
  pipelineId: number;
  legs: LegHistorySeries[];
}

// The server's verdict on an input or an output: its status and the problems behind it
// (src/utils/healthVerdicts.ts). The dashboard shows it; it works out nothing itself.
export type StatusLevel = "good" | "warn" | "error" | "off";

export interface VerdictIssue {
  severity: "warning" | "error";
  message: string;
  // An input alert's code and start; the dashboard adds the hint for the code.
  code?: string;
  sinceMs?: number;
}

export interface Verdict {
  status: StatusLevel;
  issues: VerdictIssue[];
}

// A shared encode also has `withoutInput`: its own state without "the input is not live",
// which its two-half status dot shows on the input's side.
export type OutputVerdict = Verdict & { withoutInput?: Verdict };

export interface HealthVerdicts {
  // By pipeline id.
  inputs: Record<string, Verdict>;
  // By output id, shared encodes included.
  outputs: Record<string, OutputVerdict>;
  // By pipeline id, with backup on: the verdict on each of the two inputs, for its tab.
  backupInputs: Record<string, Record<PipelineInput, Verdict>>;
}

// A verdict as the views hold it, with the hints added to its issues (see toStatusVerdict).
export interface StatusVerdict {
  status: StatusLevel;
  issues: StatusIssue[];
}

export type OutputStatusVerdict = StatusVerdict & {
  withoutInput?: StatusVerdict;
};

export interface HostAlert {
  kind: "cpu" | "memory" | "disk";
  severity: "warning" | "error";
  // One sentence with the latest reading.
  message: string;
  sinceMs: number;
}

export interface HealthData {
  generatedAt: string;
  srsReachable: boolean;
  srtRelay: SrtRelayStatus;
  // Host resource alerts open right now (the server's rules, src/services/hostMonitor.ts).
  hostAlerts?: HostAlert[];
  configRev: number;
  pipelines: Record<string, PipelineHealth>;
  verdicts: HealthVerdicts;
}

export interface RejectedPublish {
  label: string;
  kind: "publish" | "play";
  reason: "assigned" | "unknown" | "unrecognized" | "backup-off" | "switcher";
  protocol: "rtmp" | "srt";
  ip: string | null;
  attempts: number;
  lastAttemptAgoMs: number;
}

export interface RejectedPublishesData {
  rejected: RejectedPublish[];
  // Entries beyond the API's row cap that are not included.
  omitted: number;
}

export interface ConfigData {
  configRev: number;
  pipelines: Pipeline[];
  outputs: Output[];
  groups: PipelineGroup[];
  encodings: string[];
  serverName: string;
  srtPassphrase: string | null;
  // A passphrase reset is waiting for the server or container to restart.
  srtPassphrasePending: boolean;
  publicHost: string;
  // Temporary: whether the dashboard offers backup input, recording and Media.
  backupInputOption: boolean;
  // The Key Vault link without its secret; null while it is off.
  keyVault: { url: string; secretSet: boolean } | null;
}

// Whether the reports reach Key Vault (GET /api/settings/key-vault/status). The server words
// the problem; the dashboard only shows it.
export interface KeyVaultStatus {
  state: "waiting" | "ok" | "failing";
  lastReportAtMs: number | null;
  problem: string | null;
  failingSinceMs: number | null;
  // Entries Key Vault left out of the last accepted report; null when it did not say.
  skipped: number | null;
}

export interface KeyVaultStatusData {
  // null while the reports are off.
  status: KeyVaultStatus | null;
  // The server's clock, for "N s ago".
  nowMs: number;
}

export interface ProcUsage {
  cpuPercent: number | null;
  ramBytes: number | null;
}

export interface SystemMetrics {
  cpu: { cores: number; percent: number };
  ram: { usedBytes: number; totalBytes: number };
  disk: { totalBytes: number; usedBytes: number } | null;
  net: { rxBytesPerSec: number; txBytesPerSec: number };
  uptimeSeconds?: number;
  node: ProcUsage;
  srs: ProcUsage;
  relay: ProcUsage;
}

export interface MetricSample {
  ts: number;
  cpu: number;
  ramUsed: number;
  ramTotal: number;
  rxBps: number;
  txBps: number;
}

// The ids are strings, as the DOM and the URLs use them (see parsePipelines).
export interface PipelineView extends InputSettings, VideoSettings {
  id: string;
  name: string;
  streamKey: string;
  groupId: number | null;
  onAir: OnAirInput;
  srtBonding: SrtBondingStatus;
  rtmpPublishUrl: string;
  srtPublishUrl: string;
  rtmpPublishUrlLocal: string;
  srtPublishUrlLocal: string;
  inputs: Record<PipelineInput, InputPublishUrls>;
  input: InputHealth & { verdict: StatusVerdict };
  alerts: PipelineAlert[];
  // With backup on: each input as its tab shows it, with the server's verdict on it. null
  // otherwise (and before the first poll that sees the pipeline).
  inputTabs: Record<PipelineInput, InputTab> | null;
  switcher: SwitcherView | null;
  record: boolean;
  recordSplitMinutes: number;
  recording: RecordingView | null;
  inputMismatch: string | null;
  switchHint: string | null;
  videoMissing: boolean;
  videoMismatch: string | null;
  videoProbe: VideoProbe | null;
  // Your outputs. The shared encodes the server runs for them are kept apart in
  // `renditions` (built from the health snapshot, not from stored outputs) so every
  // count, status and list built from `outs` ignores them.
  outs: OutputView[];
  renditions: OutputView[];
}

export interface InputTab {
  input: InputHealth & { verdict: StatusVerdict };
  srtBonding: SrtBondingStatus;
}

export interface OutputView
  extends Omit<Output, "id" | "pipelineId">,
    OutputStatus {
  // The output's id, or a shared encode's `<pipeline>:<recipe>`.
  id: string;
  pipelineId: string;
  lastErrorAt: number | null;
  // The shared encode this output is reading right now (health), else null.
  renditionId: string | null;
  // Shared encodes: whether the encode is writing data, and the outputs reading it.
  ready: boolean | null;
  readers: number | null;
  // true for a shared encode (a process of the pipeline), false for an output.
  isSharedEncode: boolean;
  dependents: { id: string; name: string }[];
  // Your outputs: the shared encode this one pulls, if any.
  sharedEncode: OutputView | null;
  // The server's verdict on this output (the dot's colour and Issues).
  verdict: OutputStatusVerdict;
}

// GET /api/media (src/services/media.ts).
export interface MediaProbe {
  video: VideoInfo | null;
  audio: AudioInfo | null;
  audioTracks: AudioTrackInfo[];
}

// A video's probe (src/services/media.ts VideoProbe).
export interface VideoProbe {
  probe: MediaProbe | null;
  durationSec: number | null;
  // Set for a video that cannot be read.
  probeError: string | null;
}

export interface MediaFile extends VideoProbe {
  name: string;
  size: number;
  modifiedAt: number;
  // False: "not a video".
  video: boolean;
  recording: boolean;
  pipelines: { id: number; name: string }[];
}

export interface MediaData {
  files: MediaFile[];
  diskUsedPercent: number | null;
  uploadsRefused: boolean;
}
