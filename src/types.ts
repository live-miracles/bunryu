// The protocol an input is read over: its type (ADR 0015).
export type InputProtocol = "srt" | "rtmp";

// The two inputs a pipeline with backup on has: encoders publish to `<streamKey>` and
// `back_<streamKey>`, and the Switcher puts the on-air one on `swch_<streamKey>`.
export type PipelineInput = "main" | "backup";

// What can be on air for a pipeline with backup on: one of its two live inputs, or its video
// input, a video from the media folder that the Switcher plays (ADR 0012).
export type OnAirInput = PipelineInput | "video";

// How the video input plays: over and over, or once and then back to a live input.
export type VideoMode = "loop" | "once";

// Why a live input went back on air in place of the video: it played to its end, its file
// left the media folder, or it kept failing.
export type VideoLeft = "ended" | "missing" | "failed";

// Why the Switcher refuses a switch (src/services/switcher.ts requestSwitch).
export type SwitchRefusal =
  | "not-found"
  | "backup-off"
  | "not-publishing"
  | "needs-confirmation"
  // The video input: none is chosen, its file is not in the media folder, it cannot be read
  // (ffprobe fails, or the file cannot be looked at), or the choice kept changing while the
  // file was probed.
  | "no-video"
  | "video-missing"
  | "video-unreadable"
  | "video-changed";

// A pipeline's recording. recording: a process is writing. waiting: Record is on and there is
// nothing to record yet. retrying: failed, waiting out the back-off. disk-full: stopped for
// the disk.
export type RecordingState = "recording" | "waiting" | "retrying" | "disk-full";

export interface Pipeline {
  id: number;
  name: string;
  streamKey: string;
  groupId: number | null;
  // Backup input on: the pipeline has a main and a backup input (see GLOSSARY.md). Changes
  // only while no output of the pipeline is in use.
  backup: boolean;
  // The input type of each input (ADR 0015): which protocol, and so which server, it is read
  // over. With backup off `backupType` is the same as `mainType`.
  mainType: InputProtocol;
  backupType: InputProtocol;
  // Switch to the other input by itself when the on-air one is down. Only with backup on.
  autoSwitch: boolean;
  // Which input is on air: always "main" while backup is off.
  onAir: OnAirInput;
  // The video input (only with backup on): a file name in the media folder, or null; how it
  // plays; and the second it starts at (for "loop", its first pass only).
  video: string | null;
  videoMode: VideoMode;
  videoStartSec: number;
  // Record what the outputs read into the media folder: saved like an output's desired
  // state, so it stays on across restarts (services/recordings.ts).
  record: boolean;
  // A recording starts a new file this often; 0 never splits it.
  recordSplitMinutes: number;
}

// What says which streams a pipeline's inputs are and how each is read.
export type PipelineStreams = Pick<
  Pipeline,
  "id" | "streamKey" | "backup" | "mainType" | "backupType"
>;

// What the operator sets about a pipeline's inputs, changed only while no output is in use.
export type InputSettings = Pick<
  Pipeline,
  "backup" | "autoSwitch" | "mainType" | "backupType"
>;

// The video input's settings, changed whatever the outputs do.
export type VideoSettings = Pick<
  Pipeline,
  "video" | "videoMode" | "videoStartSec"
>;

export interface CreatePipelineOptions {
  name?: string;
  groupId?: number | null;
  // What is left out is as in `inputSettingsOver` (utils/inputSettings.ts).
  inputs?: Partial<InputSettings>;
  // The video input; only with backup on (the default: none).
  video?: VideoSettings;
}

// A pipeline and its outputs, by id, in the order a dashboard drag saves.
export interface LayoutOrderEntry {
  id: number;
  outs: number[];
}

export interface PipelineGroup {
  id: number;
  name: string;
  position: number;
}

// Every event a pipeline log line is written with. Each has its severity (the colour of
// its badge) in utils/activityFeed.ts, so a new event does not type-check until it has one.
export type PipelineLogEvent =
  | "online"
  | "offline"
  | "format_changed"
  | "publisher"
  | "keyframe_interval"
  | "probe_recovered"
  | "probe_failed"
  | "relay_error"
  | "legs"
  | "leg_health"
  | "leg_degraded"
  | "leg_failed"
  | "leg_recovered"
  | "switched"
  | "switched_auto"
  | "auto_switch_held"
  | "input_type"
  | "ignored_publisher"
  | "ignored_publisher_gone"
  | "switcher_restarted"
  | "switcher_failed"
  | "switcher_recovered"
  | "video_changed"
  | "video_ended"
  | "video_missing"
  | "video_failed"
  | "recording_started"
  | "recording_stopped"
  | "recording_failed"
  | "recording_recovered";

export interface PipelineLog {
  id: number;
  pipelineId: number;
  ts: number;
  // A PipelineLogEvent, or an event an older version wrote.
  event: string;
  message: string;
}

// 'crash' covers anything that forced ffmpeg to stop unexpectedly (unhandled
// exit, or the app's own watchdogs killing a stalled/stuck/OOM process) —
// these are genuine failures and drive retry/error-status logic. 'stopped' is
// recorded on every deliberate stop, even with an empty message: whatever
// ffmpeg had printed to stderr at that moment (if anything) is kept as a
// diagnostic breadcrumb, but the marker itself exists so it becomes the
// newest history entry and supersedes any earlier crash — a stop always
// clears "is there a current error", regardless of whether stderr had
// anything to say. 'warning' records an FFmpeg warning burst (timestamp or
// decode errors) on a still-running output: it is informational, never counts
// as the current error, and has its own, smaller share of the history.
// 'started' marks a person pressing Start; like 'stopped' it supersedes an
// earlier crash as the current error.
export type OutputErrorKind = "crash" | "stopped" | "warning" | "started";

export interface OutputErrorRecord {
  ts: number;
  message: string;
  kind: OutputErrorKind;
  // On a 'stopped' record: the output was stopped while it kept failing to
  // stay up (this many failed attempts in a row), so the stop stays visible as
  // an error until the output is started again.
  failedAttempts?: number;
  // A crash that repeats with the same signature (see crashSignature in db/)
  // stays one record: `ts` is the first, `lastTs` the latest of `count` crashes.
  count?: number;
  lastTs?: number;
  // When the output had run steadily again after this crash. A recovered crash
  // is no longer the current error.
  recoveredTs?: number;
}

export interface Output {
  id: number;
  pipelineId: number;
  name: string;
  desiredState: "running" | "stopped";
  videoEncoding: string;
  url: string;
  audioEncoding: string;
  // Where viewers watch what this output sends; shown as a link, '' when none.
  watchUrl: string;
  lastError: string | null;
  hasErrorHistory: boolean;
}

export interface Db {
  getConfigRev(): number;

  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;

  listPipelineGroups(): PipelineGroup[];
  // Whole-collection replace, keyed by id (not by array position) so a
  // group that survives the save keeps the same id — pipelines reference
  // groups by id via a foreign key. An item with no id is inserted as a
  // new group; an existing group id left out of the array is deleted
  // (member pipelines fall back to ungrouped via ON DELETE SET NULL).
  replacePipelineGroups(
    groups: { id?: number; name: string }[],
  ): PipelineGroup[];

  // Replaces the whole order: a pipeline or output it leaves out is listed last, by id, and an
  // id that no longer exists is ignored.
  saveLayoutOrder(order: readonly LayoutOrderEntry[]): void;

  // With no options: the name "Pipeline <id>". The pipeline always gets a new stream key of
  // its own. Throws when the name is taken.
  createPipeline(opts?: CreatePipelineOptions): Pipeline;
  // Pipeline names are unique, ignoring case; `exceptId` is a pipeline being renamed.
  isPipelineNameTaken(name: string, exceptId?: number): boolean;
  getPipeline(id: number): Pipeline | undefined;
  listPipelines(): Pipeline[];
  // groupId is tri-state: omitted leaves the pipeline's group untouched,
  // null clears it, a number reassigns it. Throws when another pipeline has the new name.
  updatePipeline(
    id: number,
    name: string,
    groupId?: number | null,
  ): Pipeline | null;
  // Turning backup off puts the main input on air and clears the video input. The caller keeps auto-switch off, and
  // `backupType` as `mainType`, while backup is off. Null when there is no such pipeline.
  setPipelineInputs(
    id: number,
    inputs: InputSettings,
    outputAudio?: readonly { id: number; audioEncoding: string }[],
  ): Pipeline | null;
  setPipelineRecording(
    id: number,
    record: boolean,
    splitMinutes: number,
  ): Pipeline | null;
  setPipelineOnAir(id: number, onAir: OnAirInput): Pipeline | null;
  setPipelineVideo(id: number, video: VideoSettings): Pipeline | null;
  // Points every pipeline whose video is `from` at `to`, after the file was renamed.
  renamePipelineVideos(from: string, to: string): void;
  deletePipeline(id: number): boolean;

  createOutput(params: {
    pipelineId: number;
    name: string;
    videoEncoding?: string;
    url: string;
    audioEncoding?: string;
    watchUrl?: string;
  }): Output;
  // All-or-nothing batch create (single transaction, single configRev bump).
  createOutputs(
    paramsList: {
      pipelineId: number;
      name: string;
      videoEncoding?: string;
      url: string;
      audioEncoding?: string;
      watchUrl?: string;
    }[],
  ): Output[];
  getOutput(id: number): Output | null;
  listOutputs(): Output[];
  listOutputsForPipeline(pipelineId: number): Output[];
  updateOutput(
    id: number,
    params: {
      name: string;
      videoEncoding: string;
      url: string;
      audioEncoding: string;
      watchUrl: string;
    },
  ): Output | null;
  setOutputDesiredState(
    id: number,
    desiredState: "running" | "stopped",
  ): Output | null;
  deleteOutput(id: number): boolean;
  deleteOutputsForPipeline(pipelineId: number): void;
  setDesiredStateForPipeline(
    pipelineId: number,
    state: "running" | "stopped",
  ): void;

  // A Job's History, keyed by Job id (`output:<outputId>`, see utils/jobId.ts) and
  // capped per Job. An output's lastError and hasErrorHistory are derived from it.
  addJobHistory(
    jobId: string,
    message: string,
    kind: OutputErrorKind,
    failedAttempts?: number,
  ): void;
  getJobHistory(jobId: string): OutputErrorRecord[];
  // Marks the latest crash as recovered when it is the current error: how many
  // times it happened, or null when there was nothing to recover from.
  markJobRecovered(jobId: string): number | null;

  // Returns the new row's id, for a line that is updated in place later.
  appendPipelineLog(
    pipelineId: number,
    event: PipelineLogEvent,
    message: string,
  ): number;
  // False when the row is gone (the log keeps only the newest 100 lines).
  updatePipelineLog(pipelineId: number, id: number, message: string): boolean;
  getPipelineLogs(pipelineId: number, limit?: number): PipelineLog[];
  // The newest lines of every pipeline together, newest first.
  listRecentPipelineLogs(limit: number): PipelineLog[];
  // The History of every output that has one.
  listOutputHistories(): {
    id: number;
    pipelineId: number;
    name: string;
    history: OutputErrorRecord[];
  }[];

  createSession(token: string): void;
  deleteSession(token: string): void;
  listSessions(): string[];
  pruneExpiredSessions(maxAgeMs: number): void;
}

// Why the media folder refuses a request; api/media.ts maps each to a status.
export type MediaErrorCode =
  | "invalid"
  | "not-found"
  | "in-use"
  | "exists"
  | "offset"
  | "disk-full";
