import type {
  Db,
  InputProtocol,
  OnAirInput,
  OutputErrorRecord,
  Pipeline,
  PipelineInput,
  PipelineLogEvent,
  SwitchRefusal,
  VideoLeft,
} from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { shortError } from "../utils/errors.ts";
import {
  buildSwitcherArgs,
  buildSwitcherFileArgs,
  switcherOffsetSec,
} from "../utils/ffmpeg.ts";
import {
  clockOf,
  INPUT_LABELS,
  inputStreamName,
  inputTypeOf,
  switcherStreamName,
  videoFallbackInput,
} from "../utils/inputKeys.ts";
import { formatDifferences } from "../utils/inputShape.ts";
import {
  SWITCHER_JOB_PREFIX,
  switcherJobId,
  switcherPipelineIdOf,
} from "../utils/jobId.ts";
import { currentCrashRecord } from "../utils/lastError.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { readRelayConfig } from "../utils/relayConfig.ts";
import {
  rtmpPublishUrl,
  rtmpPullUrl,
  srtPublishUrl,
  srtPullUrl,
} from "../utils/srs.ts";
import type { RaisedAlert } from "../utils/srtLinkAlerts.ts";
import { AUTO_SWITCH_ALERT_MS } from "./autoSwitch.ts";
import type {
  JobDecl,
  JobOwner,
  JobPlan,
  JobRunner,
  JobSource,
} from "./jobs.ts";
import type { MediaService, VideoProbe } from "./media.ts";
import type { PipelineInputs } from "./pipelineInputs.ts";

// The Switcher of a pipeline with backup on: one copy-mode FFmpeg that reads the on-air input
// (`<key>` or `back_<key>`) from the server that carries it, SRS or Goryu, and publishes it to
// the same one onto the Switcher stream, `swch_<key>`. Outputs, shared encodes and the default
// preview read that stream whichever input is on air (services/pipelineSource.ts), so a switch
// is, to them, an encoder reconnecting (ADR 0012).
//
// It is not an output: no row, no desired state. It is a Job of the Job module (ADR 0010),
// `switcher:<pipelineId>`, and this owner only says what should run: backup on and the on-air
// input publishing, whether or not outputs run. The spec is the input and its type, so a
// switch is a spec change, which the runner carries out as stop, wait for the exit, start:
// never two publishers on the stream (both servers refuse a second one). Retries with back-off, the
// stall, socket and memory watchdogs, History and the stats are the Job module's.
//
// The Switcher's third source is the pipeline's video input, a file from the media folder
// (ADR 0012, ADR 0016). It is published like a live input, over the protocol the Switcher stream
// carries, and wanted whatever the live inputs do. A video played once ends with exit 0: the
// Job module asks `onOwnExit`, which puts a live input back on air, so it is no crash. A
// looping video with a start time plays its first pass from there as a run of its own (`-ss`
// does not go with `-stream_loop`); its clean end restarts the Switcher looping from 0. A video
// that crashes resumes where it stopped, in the same way. One that keeps failing gives way to
// a live input, or with none plays again from its start time.

// The timestamp offset counts from the pipeline's epoch, the start of its first process. The
// timestamps after it follow the encoder's clock, not this server's: when the last process
// ended ahead of the server's clock, the next one starts from that end. With
// no process for this long the readers of the stream have had a gap longer than any swap, so a
// new epoch starts: the offset must not grow for ever (FLV timestamps wrap at 49 days).
const EPOCH_IDLE_RESET_MS = 60_000;
// Drift is seconds a day, and the burst an RTMP reader starts with adds a GOP per switch. An
// end further ahead than this is an input's broken timestamps, which the next process must not
// carry on: it returns to the clock.
const MAX_AHEAD_SEC = 60;
// When a video is no longer resumed: after this many failures in a row (a damaged file fails
// again at the same place), and this long after the first of them. The health poll looks at the
// inputs every 5 s: by then it has seen whether a server that failed the video took them too.
const VIDEO_FAILURES_TO_LEAVE = 3;
const VIDEO_FAILING_MS_TO_LEAVE = 6_000;
// A video played once that ends this much before its length was cut short; less is the
// rounding of a container's length and of the last progress report.
const VIDEO_EARLY_END_SEC = 5;
export const VIDEO_FAILED_ALERT_CODE = "video-failed";
// The start on a live input after the video on air was found gone as its process started.
const MISSING_VIDEO_RETRY_MS = 1000;
const VIDEO_MISSING = "is not in the media folder any more";
// Probes before a switch when the chosen video changes during each one.
const VIDEO_CHECK_ATTEMPTS = 3;

// running: a process on the on-air input. switching: a swap is under way (old one stopping,
// new one starting). retrying: failed, waiting out the back-off. idle: nothing to run
// (the on-air input is not publishing).
export type SwitcherState = "running" | "switching" | "retrying" | "idle";

export interface SwitcherStatus {
  state: SwitcherState;
  onAir: OnAirInput;
  // The input the process reads; null while there is none.
  input: OnAirInput | null;
  pid: number | null;
  startedAtMs: number | null;
  // Processes started since the server did.
  starts: number;
  // Failures in a row (a stable run ends the streak).
  failures: number;
  nextRetryAtMs: number | null;
  lastError: string | null;
  // The Job module's measurements and warning, as an output's.
  bitrateKbps: number | null;
  cpuPercent: number | null;
  memoryUsageBytes: number | null;
  memoryLimitBytes: number | null;
  warningReason: string | null;
  warningSinceMs: number | null;
  // Whether the Switcher has a stored History.
  hasHistory: boolean;
}

export type SwitchResult =
  | {
      ok: true;
      // False when the input asked for was on air already.
      switched: boolean;
      from: OnAirInput;
      to: OnAirInput;
      // The running outputs restart once, because the two inputs differ.
      outputsRestart: boolean;
    }
  | {
      ok: false;
      reason: SwitchRefusal;
      error: string;
      outputsRestart: boolean;
    };

export interface SwitcherUrls {
  // Where a process reads the stream `name` from, and publishes it to, over `protocol`.
  pull(name: string, protocol: InputProtocol): string;
  publish(name: string, protocol: InputProtocol): string;
}

export interface SwitcherDeps {
  db: Pick<
    Db,
    | "getPipeline"
    | "listPipelines"
    | "setPipelineOnAir"
    | "listOutputsForPipeline"
    | "appendPipelineLog"
    | "getJobHistory"
  >;
  inputs: Pick<
    PipelineInputs,
    "isLive" | "isReady" | "isProbed" | "mismatch" | "probeOf"
  >;
  // The media folder, for the video input: its path, its probe before a switch, and its length.
  media: Pick<MediaService, "pathOf" | "probe" | "peek">;
  urls: SwitcherUrls;
  jobs: JobRunner;
  diagnostics?: DiagnosticsLogger;
}

// The Switcher stream as its readers find it. SRS keeps the first publisher's protocol in its
// stream stats while a stream has readers, so the protocol is known here, not read from SRS.
export interface SwitcherStream {
  // What the latest process was started on; null before the first.
  input: OnAirInput | null;
  protocol: InputProtocol | null;
  // When the running process started; null while there is none.
  startedAtMs: number | null;
  // The process runs on the on-air input as its type is now, is not being stopped and has
  // published data.
  ready: boolean;
}

export interface Switcher {
  // Puts `to` on air. `confirmRestart` says the caller knows that inputs which differ restart
  // the running outputs once: without it that switch is refused. A switch to or from the video
  // input probes its file first (MediaService.probe), so it is compared as it is now.
  requestSwitch(
    pipelineId: number,
    to: OnAirInput,
    confirmRestart: boolean,
  ): Promise<SwitchResult>;
  // The switch the auto-switch decides on (services/autoSwitch.ts): the same, confirmed (inputs
  // that differ restart the running outputs once) and marked in the History, the pipeline log
  // and the diagnostics as automatic, with `reason`.
  requestAutoSwitch(
    pipelineId: number,
    to: PipelineInput,
    reason: string,
  ): SwitchResult;
  // Replaces the process by a new one on the same input: nothing downstream restarts. False
  // when the pipeline has no Switcher (no such pipeline, or backup off).
  restart(pipelineId: number, why: string): boolean;
  // The video on air is no longer in the media folder (the health poll found it gone): a live
  // input goes back on air, as at the end of a video played once. False when the video is not
  // on air.
  leaveMissingVideo(pipelineId: number): boolean;
  // The warning for a pipeline whose video lately gave way to a live input because it kept
  // failing; empty otherwise.
  alerts(pipelineId: number, now: number): RaisedAlert[];
  // What the Switcher stream carries now; null when the pipeline has no Switcher (backup off).
  stream(pipelineId: number): SwitcherStream | null;
  // Stops the Switcher and waits for its process to exit, and keeps it stopped until
  // `resume`: the caller deletes the pipeline next, and a stop that came after the delete
  // would leave a History row for a pipeline that no longer exists.
  retire(pipelineId: number): Promise<void>;
  resume(pipelineId: number): void;
  // Null when the pipeline has no Switcher (backup off).
  status(
    pipeline: Pick<Pipeline, "id" | "backup" | "onAir">,
  ): SwitcherStatus | null;
  // The stored History of the Switcher, as an output's.
  history(pipelineId: number): OutputErrorRecord[];
}

// What the latest process was planned on, for the status and `stream`: its spec.
interface Planned {
  input: OnAirInput;
  protocol: InputProtocol;
  spec: SwitcherSpec;
  starts: number;
  // How much media the process had written when it ended; null while it runs, or when it never
  // reported any.
  writtenSec: number | null;
}

// What the Switcher runs on: a live input and its type, or the video input as it is set.
type SwitcherSpec =
  | { input: PipelineInput; protocol: InputProtocol }
  | {
      input: "video";
      protocol: InputProtocol;
      video: string | null;
      loop: boolean;
      startSec: number;
    };

// A spec back from a JobDecl, where the Job module keeps it as plain values; null for one
// this owner did not make.
function readSpec(spec: JobDecl["spec"]): SwitcherSpec | null {
  const { input, protocol } = spec;
  if (protocol !== "rtmp" && protocol !== "srt") return null;
  if (input === "main" || input === "backup") return { input, protocol };
  const { video, loop, startSec } = spec;
  if (
    input !== "video" ||
    (video !== null && typeof video !== "string") ||
    typeof loop !== "boolean" ||
    typeof startSec !== "number"
  )
    return null;
  return { input, protocol, video, loop, startSec };
}

const sameSpec = (a: JobDecl["spec"], b: JobDecl["spec"]): boolean =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.keys(a).every((key) => a[key] === b[key]);

// The video file as a switch found it: `name` is the file probed; `probe` is null when it is not
// in the media folder, and `error` says why it could not be looked at.
interface VideoCheck {
  name: string;
  probe: VideoProbe | null;
  error: string | null;
}

// What leaving the video writes to the pipeline log, by why it was left.
const VIDEO_LEFT_EVENTS: Record<VideoLeft, PipelineLogEvent> = {
  ended: "video_ended",
  missing: "video_missing",
  failed: "video_failed",
};

interface Playing {
  settings: string;
  // 0 also once a looping video has played its first pass.
  nextSec: number;
  failures: number;
  firstFailureAtMs: number;
}

// Where the Switcher stream's timestamps had got to, and when.
interface TimelineEnd {
  sec: number;
  atMs: number;
}

export function createSwitcher({
  db,
  inputs,
  media,
  urls,
  jobs,
  diagnostics,
}: SwitcherDeps): Switcher {
  const planned = new Map<number, Planned>();
  const epochMs = new Map<number, number>();
  const ends = new Map<number, TimelineEnd>();
  const lastRunningAt = new Map<number, number>();
  // Pipelines being deleted: nothing is wanted of them (see Switcher.retire).
  const retiring = new Set<number>();
  // Pipelines whose current streak of failures has its pipeline log line already.
  const failureLogged = new Set<number>();
  // The video on air once a process of it has ended: where the next one starts, and its
  // failures in a row. Kept with the settings it was for, so another choice starts over.
  const playing = new Map<number, Playing>();
  const settingsOf = (pipeline: Pipeline) =>
    `${pipeline.video}\n${pipeline.videoMode}\n${pipeline.videoStartSec}`;
  // Videos that kept failing and gave way to a live input: the warning, and since when.
  const gaveWay = new Map<number, { atMs: number; message: string }>();

  const labelOf = (input: OnAirInput) => `Switcher (${INPUT_LABELS[input]})`;

  // The protocol the Switcher stream carries: the latest process's, else the main input's.
  // A video is published over it, so its readers see no change of protocol.
  const streamProtocol = (pipeline: Pipeline): InputProtocol =>
    planned.get(pipeline.id)?.protocol ?? pipeline.mainType;

  function specOf(pipeline: Pipeline): SwitcherSpec {
    const loop = pipeline.videoMode === "loop";
    if (pipeline.onAir !== "video") {
      playing.delete(pipeline.id);
      return {
        input: pipeline.onAir,
        protocol: inputTypeOf(pipeline, pipeline.onAir),
      };
    }
    const next = playing.get(pipeline.id);
    return {
      input: "video",
      protocol: streamProtocol(pipeline),
      video: pipeline.video,
      loop,
      startSec:
        next?.settings === settingsOf(pipeline)
          ? next.nextSec
          : pipeline.videoStartSec,
    };
  }

  const liveFallback = (pipelineId: number): PipelineInput =>
    videoFallbackInput((input) => inputs.isLive(pipelineId, input));

  // Puts a live input back on air in place of the video; the caller restarts the Job, or the
  // Job module starts it. Returns the sentence the pipeline log and History get.
  function leaveVideo(
    pipeline: Pipeline,
    why: VideoLeft,
    // What happened to it: "played to its end".
    how: string,
    to = liveFallback(pipeline.id),
  ): string {
    db.setPipelineOnAir(pipeline.id, to);
    const text = `Video ${pipeline.video} ${how}; switched to ${to}`;
    diagnostics?.event("switcher-video-left", {
      pipelineId: pipeline.id,
      video: pipeline.video,
      why,
      to,
    });
    appendPipelineLogSafe(db, pipeline.id, VIDEO_LEFT_EVENTS[why], text);
    return text;
  }

  // The place in the file the ended process had got to, `writtenSec` after its start. A
  // looping one has wrapped at the file's length; unknown, it counts from the beginning.
  function placeOf(
    spec: { video: string | null; loop: boolean; startSec: number },
    writtenSec: number,
    lengthSec: number | null,
  ): number {
    const reached = spec.startSec + Math.max(0, writtenSec);
    const wraps = spec.loop && spec.startSec === 0;
    const place = !wraps ? reached : lengthSec ? reached % lengthSec : 0;
    return Math.round(place * 1000) / 1000;
  }

  // A video on air whose process failed at `place`: it is resumed there, and once it keeps
  // failing a live input takes over (the note for the History), or with none to read it plays
  // again from its start time. Null: it is retried.
  function videoFailed(
    pipeline: Pipeline,
    place: number,
    stable: boolean,
  ): string | null {
    const { id, video } = pipeline;
    const now = Date.now();
    const settings = settingsOf(pipeline);
    const before = playing.get(id);
    const streak =
      before?.settings === settings && before.failures > 0 && !stable
        ? before
        : { failures: 0, firstFailureAtMs: now };
    const failures = streak.failures + 1;
    const { firstFailureAtMs } = streak;
    const keepsFailing =
      failures >= VIDEO_FAILURES_TO_LEAVE &&
      now - firstFailureAtMs >= VIDEO_FAILING_MS_TO_LEAVE;
    const to = videoFallbackInput((input) => inputs.isReady(id, input));
    if (keepsFailing && inputs.isReady(id, to)) {
      const text = leaveVideo(
        pipeline,
        "failed",
        `kept failing at ${clockOf(place)}`,
        to,
      );
      gaveWay.set(id, { atMs: now, message: text });
      return text;
    }
    const nextSec = keepsFailing ? pipeline.videoStartSec : place;
    playing.set(id, { settings, nextSec, failures, firstFailureAtMs });
    diagnostics?.event("switcher-video-retried", {
      pipelineId: id,
      video,
      failures,
      failedAtSec: place,
      fromSec: nextSec,
    });
    return null;
  }

  function currentError(
    jobId: string,
    wanted: boolean,
  ): OutputErrorRecord | null {
    return currentCrashRecord(
      db.getJobHistory(jobId),
      wanted ? "running" : "stopped",
    );
  }

  // What should run for a pipeline: its on-air input, while it publishes; its video, while
  // one is chosen.
  function declOf(pipeline: Pipeline): JobDecl {
    const id = switcherJobId(pipeline.id);
    const input = pipeline.onAir;
    const wanted =
      pipeline.backup &&
      !retiring.has(pipeline.id) &&
      (input === "video"
        ? pipeline.video !== null
        : inputs.isLive(pipeline.id, input));
    const error = currentError(id, wanted);
    return {
      id,
      label: labelOf(input),
      pipelineId: pipeline.id,
      spec: specOf(pipeline),
      wanted,
      currentErrorAtMs: error ? (error.lastTs ?? error.ts) : null,
    };
  }

  // Nothing waits for the runner's next pass after a switch or a restart: a Job that is
  // not running starts now, a retrying one does not wait out its back-off, nor one that
  // waits for its old input's server the re-check. The runner still starts one process.
  function nudge(pipelineId: number): void {
    const id = switcherJobId(pipelineId);
    const state = jobs.state(id);
    if (state === "retrying" || state === "waiting") jobs.kick(id, 0);
    else if (state === null) jobs.reconcile();
  }

  // The path of the video a start plays. Gone since it was put on air (removed over SSH: the
  // dashboard refuses to delete it): a live input goes back on air, and the Job starts on it
  // in a second, once this failed start is over.
  function videoFile(
    pipeline: Pipeline,
    jobId: string,
    name: string | null,
  ): string {
    try {
      if (name !== null) return media.pathOf(name);
    } catch {
      // Not in the media folder: below.
    }
    leaveVideo(pipeline, "missing", VIDEO_MISSING);
    jobs.kick(jobId, MISSING_VIDEO_RETRY_MS);
    throw new Error(`Video ${name} is not in the media folder`);
  }

  const owner: JobOwner = {
    prefix: SWITCHER_JOB_PREFIX,
    name: "switcher",
    eventKeys: { subject: "pipelineId", label: "switcherName" },
    list(): JobDecl[] {
      const pipelines = db.listPipelines();
      const present = new Set(pipelines.map((p) => p.id));
      for (const map of [
        planned,
        epochMs,
        ends,
        lastRunningAt,
        playing,
        gaveWay,
      ]) {
        for (const id of map.keys()) if (!present.has(id)) map.delete(id);
      }
      for (const id of retiring) if (!present.has(id)) retiring.delete(id);
      for (const id of failureLogged)
        if (!present.has(id)) failureLogged.delete(id);
      const decls: JobDecl[] = [];
      for (const pipeline of pipelines) {
        if (!pipeline.backup) continue;
        const id = switcherJobId(pipeline.id);
        if (jobs.isRunning(id)) lastRunningAt.set(pipeline.id, Date.now());
        if (
          failureLogged.has(pipeline.id) &&
          jobs.isRunning(id) &&
          jobs.stats(id).failures === 0
        ) {
          recovered(pipeline.id);
        }
        const decl = declOf(pipeline);
        if (decl.wanted) decls.push(decl);
      }
      return decls;
    },
    get(id: string): JobDecl | null {
      const pipeline = db.getPipeline(switcherPipelineIdOf(id));
      return pipeline?.backup ? declOf(pipeline) : null;
    },
    source(decl: JobDecl): JobSource {
      const spec = readSpec(decl.spec);
      if (!spec) return { kind: "direct", ready: false };
      // A file can always be read.
      if (spec.input === "video") return { kind: "direct", ready: true };
      return {
        kind: "direct",
        ready: inputs.isReady(decl.pipelineId, spec.input),
      };
    },
    plan(decl: JobDecl): JobPlan {
      const pipeline = db.getPipeline(decl.pipelineId);
      if (!pipeline) throw new Error("Pipeline not found");
      const spec = readSpec(decl.spec);
      if (!spec) throw new Error("Not a Switcher spec");
      const { protocol } = spec;
      // Before anything is set for this start: a video gone throws.
      const reads =
        spec.input === "video"
          ? {
              kind: "file" as const,
              file: videoFile(pipeline, decl.id, spec.video),
              loop: spec.loop,
              startSec: spec.startSec,
            }
          : { kind: "live" as const, input: spec.input };
      const at = Date.now();
      const last = lastRunningAt.get(pipeline.id);
      let epoch = epochMs.get(pipeline.id);
      if (
        epoch === undefined ||
        (last !== undefined && at - last > EPOCH_IDLE_RESET_MS)
      ) {
        epoch = at;
        epochMs.set(pipeline.id, epoch);
        ends.delete(pipeline.id);
      }
      lastRunningAt.set(pipeline.id, at);
      // The time since the last report is added: that far the old process may have got
      // without saying so, and the gap stays in the timeline.
      const end = ends.get(pipeline.id);
      const clockSec = (at - epoch) / 1000;
      const endSec = end ? end.sec + (at - end.atMs) / 1000 : 0;
      const broken = endSec - clockSec > MAX_AHEAD_SEC;
      if (broken) {
        ends.delete(pipeline.id);
        diagnostics?.event("switcher-timeline-reset", {
          pipelineId: pipeline.id,
          aheadSec: Math.round(endSec - clockSec),
          maxAheadSec: MAX_AHEAD_SEC,
        });
      }
      const offsetSec = broken ? clockSec : Math.max(clockSec, endSec);
      const destination = urls.publish(
        switcherStreamName(pipeline.streamKey),
        protocol,
      );
      planned.set(pipeline.id, {
        input: spec.input,
        protocol,
        spec,
        starts: (planned.get(pipeline.id)?.starts ?? 0) + 1,
        writtenSec: null,
      });
      if (reads.kind === "file") {
        // A crash needs the video's length (onOwnExit), which nothing has read yet after a
        // restart of this server. Cached, and logged by the media service when it fails;
        // without it a looping video that crashes starts from the beginning.
        if (spec.input === "video" && spec.video !== null)
          media.probe(spec.video).catch(() => {});
        return {
          args: buildSwitcherFileArgs(reads, destination, offsetSec),
          inputUrl: `file:${reads.file}`,
          destination,
          upstream: null,
          stream: null,
          memoryEncoding: "copy",
          logInputInfo: false,
        };
      }
      const streamName = inputStreamName(pipeline.streamKey, reads.input);
      const inputUrl = urls.pull(streamName, protocol);
      return {
        args: buildSwitcherArgs(inputUrl, destination, offsetSec),
        inputUrl,
        destination,
        upstream: null,
        stream: { app: "live", name: streamName },
        memoryEncoding: "copy",
        logInputInfo: false,
      };
    },
    eventFields: () => ({}),
    onExit(id, args, reached): void {
      const pipelineId = switcherPipelineIdOf(id);
      const writtenSec = reached.outTimeUs / 1_000_000;
      ends.set(pipelineId, {
        sec: switcherOffsetSec(args) + writtenSec,
        atMs: reached.atMs,
      });
      const plan = planned.get(pipelineId);
      if (plan) plan.writtenSec = writtenSec;
    },
    // A video played once ends with exit 0: a live input goes back on air, and the Job module
    // starts the Switcher on it (or nothing, while neither publishes). The first pass of a
    // looping video from its start time ends the same way, and the Switcher loops it from 0.
    // Any other exit of a video is a failure (videoFailed), and any exit of a live input.
    onOwnExit(id, { clean, stable }): string | null {
      const pipelineId = switcherPipelineIdOf(id);
      const pipeline = db.getPipeline(pipelineId);
      const plan = planned.get(pipelineId);
      if (
        !pipeline?.backup ||
        pipeline.onAir !== "video" ||
        plan?.spec.input !== "video" ||
        !sameSpec(plan.spec, specOf(pipeline))
      )
        return null;
      const { spec, writtenSec } = plan;
      const lengthSec =
        (spec.video === null ? null : media.peek(spec.video).probe)
          ?.durationSec ?? null;
      const place = placeOf(spec, writtenSec ?? 0, lengthSec);
      if (!clean || (spec.loop && spec.startSec === 0))
        return videoFailed(pipeline, place, stable);
      if (!spec.loop) {
        const early =
          writtenSec !== null &&
          lengthSec !== null &&
          lengthSec - place > VIDEO_EARLY_END_SEC;
        return leaveVideo(
          pipeline,
          "ended",
          early
            ? `ended early, at ${clockOf(place)} of ${clockOf(lengthSec)}`
            : "played to its end",
        );
      }
      playing.set(pipelineId, {
        settings: settingsOf(pipeline),
        nextSec: 0,
        failures: 0,
        firstFailureAtMs: 0,
      });
      diagnostics?.event("switcher-video-looped", {
        pipelineId,
        video: pipeline.video,
        fromSec: spec.startSec,
      });
      return `Video ${pipeline.video} played from ${clockOf(spec.startSec)} to its end; looping it from the beginning`;
    },
    onFailed(id: string, reason: string): void {
      const pipelineId = switcherPipelineIdOf(id);
      if (failureLogged.has(pipelineId)) return;
      failureLogged.add(pipelineId);
      appendPipelineLogSafe(
        db,
        pipelineId,
        "switcher_failed",
        `Switcher stopped unexpectedly (${shortError(reason)}); restarting with back-off`,
      );
    },
  };
  jobs.register(owner);

  function recovered(pipelineId: number): void {
    failureLogged.delete(pipelineId);
    diagnostics?.event("switcher-recovered", { pipelineId });
    appendPipelineLogSafe(
      db,
      pipelineId,
      "switcher_recovered",
      "Switcher running again",
    );
  }

  // How the outputs' stream would change with a switch to or from the video, one phrase for
  // each difference; empty when nothing known differs. `video` is its probe, fresh.
  function videoDifferences(
    pipeline: Pipeline,
    to: OnAirInput,
    video: VideoProbe | null,
  ): string | null {
    const probe = video?.probe ?? null;
    if (to === "video") {
      const from = pipeline.onAir;
      if (from === "video") return null;
      const live = inputs.probeOf(pipeline.id, from);
      const differences = live && probe ? formatDifferences(live, probe) : [];
      return differences.length === 0
        ? null
        : `The video differs from ${INPUT_LABELS[from]} in ${differences.join(", ")}`;
    }
    const live = inputs.probeOf(pipeline.id, to);
    const differences = live && probe ? formatDifferences(probe, live) : [];
    const carried = planned.get(pipeline.id)?.protocol;
    const type = inputTypeOf(pipeline, to);
    if (carried && carried !== type)
      differences.unshift(`protocol (${carried} vs ${type})`);
    return differences.length === 0
      ? null
      : `${INPUT_LABELS[to]} differs from the video in ${differences.join(", ")}`;
  }

  // Which side of a switch has a format that is not known, as a sentence, else null: a live input
  // whose publisher was not probed yet, or a video on air that cannot be read any more. The video
  // a switch goes to was probed for it.
  function unknownFormat(
    pipelineId: number,
    from: OnAirInput,
    to: OnAirInput,
    video: VideoProbe | null,
  ): string | null {
    if (to !== "video" && !inputs.isProbed(pipelineId, to))
      return `The format of ${INPUT_LABELS[to]} is not known yet`;
    if (from === "video" && !video?.probe)
      return "The format of the video on air is not known";
    return null;
  }

  const described = (pipeline: Pipeline, input: OnAirInput): string =>
    input === "video" ? `the video ${pipeline.video}` : input;

  function switchTo(
    pipelineId: number,
    to: OnAirInput,
    confirmRestart: boolean,
    automaticReason: string | null,
    // The video's file as it is now, for a switch to or from it.
    check: VideoCheck | null = null,
  ): SwitchResult {
    const pipeline = db.getPipeline(pipelineId);
    const refuse = (
      reason: SwitchRefusal,
      error: string,
      outputsRestart = false,
    ): SwitchResult => ({ ok: false, reason, error, outputsRestart });
    if (!pipeline) return refuse("not-found", "Pipeline not found");
    if (!pipeline.backup)
      return refuse("backup-off", "Backup input is off for this pipeline");
    const from = pipeline.onAir;
    if (to === from) {
      return {
        ok: true,
        switched: false,
        from,
        to,
        outputsRestart: false,
      };
    }
    const videoInvolved = to === "video" || from === "video";
    if (videoInvolved && check !== null && check.name !== pipeline.video) {
      return refuse(
        "video-changed",
        "The video was changed while its file was checked: try again",
      );
    }
    const video = check?.probe ?? null;
    if (to === "video") {
      if (pipeline.video === null)
        return refuse("no-video", "No video is chosen for this pipeline");
      if (check?.error) {
        return refuse(
          "video-unreadable",
          `The video ${pipeline.video} cannot be read: ${check.error}`,
        );
      }
      if (video === null) {
        return refuse(
          "video-missing",
          `The video ${pipeline.video} is not in the media folder`,
        );
      }
      if (video.probe === null) {
        return refuse(
          "video-unreadable",
          `The video ${pipeline.video} cannot be read: ${video.probeError ?? "unknown error"}`,
        );
      }
    } else {
      if (!inputs.isLive(pipelineId, to)) {
        return refuse("not-publishing", `The ${to} input is not publishing`);
      }
      // The Switcher would leave the input it reads and could not start on the other one.
      if (!inputs.isReady(pipelineId, to)) {
        return refuse(
          "not-publishing",
          `The server that carries the ${to} input cannot be read now`,
        );
      }
    }
    const differ = videoInvolved
      ? videoDifferences(pipeline, to, video)
      : inputs.mismatch(pipeline);
    const running = db
      .listOutputsForPipeline(pipelineId)
      .some((o) => o.desiredState === "running");
    const outputsRestart = differ !== null && running;
    if (outputsRestart && !confirmRestart) {
      return refuse(
        "needs-confirmation",
        `${differ}. Switching restarts the running outputs: confirm to switch`,
        true,
      );
    }
    // A format that is not known yet may turn out to differ, which restarts the outputs then
    // (InputLifecycle.noteProbe).
    const unknown =
      differ === null && running
        ? unknownFormat(pipelineId, from, to, video)
        : null;
    if (unknown !== null && !confirmRestart) {
      return refuse(
        "needs-confirmation",
        `${unknown}. Switching may restart the running outputs: confirm to switch`,
        true,
      );
    }
    // A video put on air plays from its start time again.
    if (to === "video") playing.delete(pipelineId);
    gaveWay.delete(pipelineId);
    db.setPipelineOnAir(pipelineId, to);
    const how =
      automaticReason === null ? "" : ` automatically: ${automaticReason}`;
    const restartNote = outputsRestart
      ? `; the running outputs restart. ${differ}`
      : unknown !== null
        ? `; the running outputs may restart. ${unknown}`
        : "";
    const text = `Switched from ${described(pipeline, from)} to ${described(pipeline, to)}${how}${restartNote}`;
    diagnostics?.event("switcher-switched", {
      pipelineId,
      from,
      to,
      outputsRestart,
      ...(outputsRestart ? { differences: differ } : {}),
      automatic: automaticReason !== null,
      ...(automaticReason === null ? {} : { reason: automaticReason }),
    });
    appendPipelineLogSafe(
      db,
      pipelineId,
      automaticReason === null ? "switched" : "switched_auto",
      text,
    );
    // The new input is a new spec: the process on the old one is stopped, its exit waited
    // for, and the next one started. The restart's note is the History record of the switch.
    if (!jobs.restart(switcherJobId(pipelineId), text, "switch")) {
      nudge(pipelineId);
    }
    return { ok: true, switched: true, from, to, outputsRestart };
  }

  // The video's file as it is now, for a switch to or from it.
  async function checkVideo(
    pipelineId: number,
    name: string,
  ): Promise<VideoCheck> {
    try {
      return { name, probe: await media.probe(name), error: null };
    } catch (err) {
      // Not a missing file (that is a null probe): a bad name, or a stat that failed.
      const error = err instanceof Error ? err.message : String(err);
      console.error(`[switcher] cannot check video ${name}:`, err);
      diagnostics?.event("switcher-video-check-failed", {
        pipelineId,
        video: name,
        error,
      });
      return { name, probe: null, error };
    }
  }

  // The video a switch to `to` must check: the chosen one when it goes on or off air.
  function videoToCheck(pipelineId: number, to: OnAirInput): string | null {
    const pipeline = db.getPipeline(pipelineId);
    if (!pipeline?.backup || pipeline.video === null) return null;
    return to === "video" || pipeline.onAir === "video" ? pipeline.video : null;
  }

  return {
    async requestSwitch(pipelineId, to, confirmRestart) {
      // The pipeline may change while the file is probed: the switch is checked against the
      // video chosen when it is made, probed again when it changed (switchTo refuses when it
      // kept changing).
      let name = videoToCheck(pipelineId, to);
      let check: VideoCheck | null = null;
      for (let attempt = 0; attempt < VIDEO_CHECK_ATTEMPTS; attempt++) {
        check = name === null ? null : await checkVideo(pipelineId, name);
        const now = videoToCheck(pipelineId, to);
        if (now === name) break;
        name = now;
      }
      return switchTo(pipelineId, to, confirmRestart, null, check);
    },

    requestAutoSwitch: (pipelineId, to, reason) =>
      switchTo(pipelineId, to, true, reason),

    restart(pipelineId, why) {
      const pipeline = db.getPipeline(pipelineId);
      if (!pipeline?.backup) return false;
      playing.delete(pipelineId);
      diagnostics?.event("switcher-restarted", {
        pipelineId,
        input: pipeline.onAir,
        why,
      });
      appendPipelineLogSafe(
        db,
        pipelineId,
        "switcher_restarted",
        `Switcher restarted: ${why}`,
      );
      if (!jobs.restart(switcherJobId(pipelineId), `Restarted: ${why}`, why)) {
        nudge(pipelineId);
      }
      return true;
    },

    leaveMissingVideo(pipelineId) {
      const pipeline = db.getPipeline(pipelineId);
      if (!pipeline?.backup || pipeline.onAir !== "video") return false;
      const text = leaveVideo(pipeline, "missing", VIDEO_MISSING);
      if (!jobs.restart(switcherJobId(pipelineId), text, "video missing")) {
        nudge(pipelineId);
      }
      return true;
    },

    alerts(pipelineId, now) {
      const left = gaveWay.get(pipelineId);
      if (!left) return [];
      if (now - left.atMs >= AUTO_SWITCH_ALERT_MS) {
        gaveWay.delete(pipelineId);
        return [];
      }
      return [
        {
          severity: "warning",
          code: VIDEO_FAILED_ALERT_CODE,
          message: left.message,
        },
      ];
    },

    async retire(pipelineId) {
      retiring.add(pipelineId);
      await jobs.retire(switcherJobId(pipelineId));
    },

    resume(pipelineId) {
      retiring.delete(pipelineId);
      // The runner's pass would not start it: it never saw the Switcher unwanted.
      jobs.kick(switcherJobId(pipelineId), 0);
    },

    stream(pipelineId) {
      const pipeline = db.getPipeline(pipelineId);
      if (!pipeline?.backup) return null;
      const id = switcherJobId(pipelineId);
      const plan = planned.get(pipelineId);
      return {
        input: plan?.input ?? null,
        protocol: plan?.protocol ?? null,
        startedAtMs: jobs.startedAtMs(id),
        ready:
          jobs.state(id) === "running" &&
          jobs.isReady(id) &&
          plan !== undefined &&
          sameSpec(plan.spec, specOf(pipeline)),
      };
    },

    status(pipeline) {
      if (!pipeline.backup) return null;
      const id = switcherJobId(pipeline.id);
      const decl = owner.get(id);
      const wanted = decl?.wanted === true;
      const jobState = jobs.state(id);
      const alive = jobs.isRunning(id) || jobState === "stopping";
      const plan = planned.get(pipeline.id);
      let state: SwitcherState;
      if (!wanted) state = alive ? "switching" : "idle";
      else if (jobState === "running" && plan?.input === pipeline.onAir)
        state = "running";
      else if (jobState === "retrying") state = "retrying";
      else state = "switching";
      const stats = jobs.stats(id);
      const history = db.getJobHistory(id);
      // An input that went away is not a failure to show: only a wanted Switcher has one.
      const error = wanted ? currentCrashRecord(history, "running") : null;
      return {
        state,
        onAir: pipeline.onAir,
        input: alive ? (plan?.input ?? null) : null,
        pid: stats.pid,
        startedAtMs: stats.startedAtMs,
        starts: plan?.starts ?? 0,
        failures: stats.failures,
        nextRetryAtMs: stats.nextRetryAtMs,
        lastError: error ? shortError(error.message) : null,
        bitrateKbps: stats.bitrateKbps,
        cpuPercent: stats.cpuPercent,
        memoryUsageBytes: stats.memoryUsageBytes,
        memoryLimitBytes: stats.memoryLimitBytes,
        warningReason: stats.warningReason,
        warningSinceMs: stats.warningSinceMs,
        hasHistory: history.length > 0,
      };
    },

    history: (pipelineId) => db.getJobHistory(switcherJobId(pipelineId)),
  };
}

// The Switcher with this host's servers: SRS for RTMP, Goryu for SRT.
export const localSwitcherUrls: SwitcherUrls = {
  pull: (name, protocol) =>
    protocol === "srt" ? srtPullUrl(name) : rtmpPullUrl(name),
  publish: (name, protocol) =>
    protocol === "srt"
      ? srtPublishUrl(name, "127.0.0.1", readRelayConfig().passphrase)
      : rtmpPublishUrl(name, "127.0.0.1"),
};
