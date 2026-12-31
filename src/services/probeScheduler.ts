import type { ChildProcess } from "node:child_process";
import type {
  Db,
  InputProtocol,
  Pipeline,
  PipelineInput,
  PipelineLogEvent,
} from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import {
  INPUT_LABELS,
  inputStreamName,
  inputTypeOf,
  PIPELINE_INPUTS,
} from "../utils/inputKeys.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { inputPullUrl } from "./inputState.ts";
import {
  isProbeUsable,
  type KeyframeStats,
  keyframeIntervalTooLong,
  keyframeSummary,
  type ProbeFailure,
  type ProbeResult,
  probeError,
  runFfprobe,
  runKeyframeProbe,
} from "./mediaProbe.ts";

const FFPROBE_FAILED_REFRESH_MS = 30000;
// Stagger concurrent ffprobe launches instead of capping concurrency with a
// semaphore. The real risk is the thundering-herd burst (all N pipelines firing
// at the same millisecond after a mass reconnect), not the sustained overlap —
// probes read different streams so there is no shared bottleneck. Stagger is
// simpler and mirrors the output restart pattern; a semaphore would be needed
// only if memory pressure from simultaneous ffprobe processes became a concern.
const FFPROBE_STAGGER_MS = 200;
// Each keyframe check holds an ffprobe (about 12 MB of private memory) for the
// whole of its ~12 s window, so after a mass reconnect they queue instead of all
// running at once.
const KEYFRAME_MAX_CONCURRENT = 4;
// The check starts this long after the publisher's first successful probe, not
// right away: the first seconds of a publisher (above all one fed by another
// pipeline's output that is still recovering) are not representative, and the
// result is shown until the publisher changes. Measured once, so a bad first
// window cannot be corrected later.
const KEYFRAME_DELAY_MS = 60_000;
// An output's watchdog found its input stuck while the input's one probe still says it is
// fine: an encoder whose source is gone keeps sending at the same bitrate with nothing
// decodable in it, which only a new probe shows. A destination that hangs (not the input)
// gets the same watchdog, so this is bounded: at most one such probe per input per window,
// however many of its outputs retry.
const SUSPECT_REPROBE_COOLDOWN_MS = 5 * 60_000;

export interface ProbeStatus {
  result: ProbeResult | null;
  startedAt: number;
  checkedAt: number;
  ok: boolean;
  error: string | null;
  // Consecutive failed probes for this publisher; reset by a success.
  failedAttempts: number;
  // When the first of those failed probes finished; null while the probe succeeds.
  failingSince: number | null;
}

export type SuspectReason = "output-watchdog" | "left-air";

export type KeyframeResult = KeyframeStats & { checkedAt: number };

// An input to probe: whose it is, and how to read it.
export interface ProbeSource {
  pipelineId: number;
  input: PipelineInput;
  streamName: string;
  protocol: InputProtocol;
  // Put before the input's pipeline log lines: its name with backup on, else empty.
  logPrefix: string;
}

export function probeSourceOf(
  pipeline: Pick<
    Pipeline,
    "id" | "streamKey" | "backup" | "mainType" | "backupType"
  >,
  input: PipelineInput,
): ProbeSource {
  return {
    pipelineId: pipeline.id,
    input,
    streamName: inputStreamName(pipeline.streamKey, input),
    protocol: inputTypeOf(pipeline, input),
    logPrefix: pipeline.backup ? `${INPUT_LABELS[input]} input: ` : "",
  };
}

export type UsableProbeListener = (
  pipelineId: number,
  input: PipelineInput,
  result: ProbeResult,
) => void;

// The ffprobe results of every input, one per (pipeline, input), whichever of them is on air:
// the input lifecycle and PipelineInputs both ask for probes here and read the same result.
export interface ProbeScheduler {
  // Called every poll for a connected input. Probes the publisher once; if that
  // probe fails, retries every FFPROBE_FAILED_REFRESH_MS until it succeeds, then
  // stops (avoids repeated SRT play/teardown cycles once the input is known
  // healthy). `stagger` spaces the launches of one poll apart; the result says
  // whether this call scheduled an ffprobe, so the caller advances the stagger only
  // then. Asking again for the same input does nothing.
  ensure(source: ProbeSource, stagger: number): boolean;
  // Called every poll for a connected input that is on air: queues its keyframe check once,
  // KEYFRAME_DELAY_MS after the first successful probe.
  ensureKeyframes(source: ProbeSource): void;
  // A user asked for a fresh ffprobe of the connected publisher. Starts it now
  // (no stagger) and keeps the last result on show until the new one lands. False
  // when one is already queued or running, which will refresh the result anyway,
  // or after shutdown. The keyframe check is not repeated: it runs once per publisher.
  reprobe(source: ProbeSource): boolean;
  // An output's watchdog found its input stuck, or the input left the air in a switch, which can
  // be because it is stuck and no output has said so yet. Probes the publisher again now when its
  // last probe passed, at most once per SUSPECT_REPROBE_COOLDOWN_MS; a failing result
  // then shows on the input, and the 30 s retry above watches for its recovery. Does
  // nothing (false) when the input is not probed yet or is already failing (the retry
  // covers it), when a probe is running, or inside the cooldown.
  suspect(source: ProbeSource, reason: SuspectReason): boolean;
  // The publisher changed, the input went away or the pipeline was removed:
  // cancels its timers and kills its ffprobe children, drops its results, and
  // makes anything still in flight discard its result when it lands.
  clear(pipelineId: number, input: PipelineInput): void;
  // Clears every pipeline that is not in the set.
  keepOnly(activePipelineIds: Set<number>): void;
  status(pipelineId: number, input: PipelineInput): ProbeStatus | null;
  keyframes(pipelineId: number, input: PipelineInput): KeyframeResult | null;
  // When the probe running now started, else null.
  inFlightSince(pipelineId: number, input: PipelineInput): number | null;
  // Sets who is told of every successful probe, of an input on air or not, before its outcome
  // is recorded.
  onUsableProbe(listener: UsableProbeListener): void;
  // No new probe starts after this; kills the running ones. Results stay readable.
  shutdown(): void;
}

export interface ProbeSchedulerDeps {
  db: Pick<Db, "appendPipelineLog">;
  diagnostics?: DiagnosticsLogger;
  // The ffprobe runners; tests script them instead of spawning ffprobe.
  runners?: {
    runFfprobe: typeof runFfprobe;
    runKeyframeProbe: typeof runKeyframeProbe;
  };
}

function killIfRunning(child: ChildProcess | undefined): void {
  if (child && child.exitCode == null && child.signalCode == null)
    child.kill("SIGKILL");
}

export function createProbeScheduler({
  db,
  diagnostics,
  runners = { runFfprobe, runKeyframeProbe },
}: ProbeSchedulerDeps): ProbeScheduler {
  let usableProbe: UsableProbeListener = () => {};
  // Everything below is kept per input, under this key.
  const keyOf = (pipelineId: number, input: PipelineInput): string =>
    `${pipelineId}:${input}`;
  const sourceKey = (source: ProbeSource): string =>
    keyOf(source.pipelineId, source.input);
  const results = new Map<string, ProbeStatus>();
  const timers = new Map<string, NodeJS.Timeout>();
  const inFlight = new Set<string>();
  const startedAt = new Map<string, number>();
  const children = new Map<string, ChildProcess>();
  // Bumped by clear(): a probe or queued keyframe check that started under an
  // older generation belongs to a publisher that is gone and drops its result.
  const generations = new Map<string, number>();
  // When each input's last suspect() probe was requested, for its cooldown.
  const suspectedAt = new Map<string, number>();
  // Keyframe check per input: once per publisher, KEYFRAME_DELAY_MS after its first successful probe.
  const keyframeResults = new Map<string, KeyframeResult>();
  // Inputs whose current publisher has had its check queued (it runs once, so
  // this stays set after it finishes, or fails, until the publisher changes).
  const keyframeScheduled = new Set<string>();
  const keyframeChildren = new Map<string, ChildProcess>();
  interface KeyframeJob {
    source: ProbeSource;
    generation: number;
  }
  const keyframeQueue: KeyframeJob[] = [];
  let keyframeRunning = 0;
  // Set by shutdown(): a probe still in flight must not start a keyframe check.
  let stopped = false;

  const generationOf = (key: string): number => generations.get(key) ?? 0;

  function clearKey(key: string): void {
    if (
      !timers.has(key) &&
      !inFlight.has(key) &&
      !results.has(key) &&
      !keyframeScheduled.has(key) &&
      !keyframeResults.has(key)
    ) {
      return;
    }
    const timer = timers.get(key);
    if (timer) clearTimeout(timer);
    timers.delete(key);
    inFlight.delete(key);
    startedAt.delete(key);
    killIfRunning(children.get(key));
    children.delete(key);
    results.delete(key);
    killIfRunning(keyframeChildren.get(key));
    keyframeChildren.delete(key);
    keyframeScheduled.delete(key);
    keyframeResults.delete(key);
    suspectedAt.delete(key);
    generations.set(key, generationOf(key) + 1);
  }

  // Failed probes leave the dashboard error as the only trace unless they are
  // recorded. Every failure goes to diagnostics (bounded by the 30 s retry
  // cadence and the diagnostics size caps); the pipeline log only gets the
  // first failure and the recovery per publisher so a persistently bad input
  // cannot flood it.
  function recordProbeOutcome(
    source: ProbeSource,
    outcome: {
      ok: boolean;
      previousFailures: number;
      error: string | null;
      failure: ProbeFailure | null;
      elapsedMs: number;
    },
  ): void {
    const { pipelineId, input, protocol, logPrefix } = source;
    const { ok, previousFailures, error, failure, elapsedMs } = outcome;
    if (ok && previousFailures === 0) return;
    let pipelineLogEvent: PipelineLogEvent | null = null;
    let pipelineLogMessage = "";
    if (ok) {
      pipelineLogEvent = "probe_recovered";
      pipelineLogMessage = `ffprobe validated the input after ${previousFailures} failed ${previousFailures === 1 ? "attempt" : "attempts"}`;
      diagnostics?.event("media-probe-recovered", {
        pipelineId,
        input,
        protocol,
        failedAttempts: previousFailures,
        elapsedMs,
      });
    } else {
      const reason = failure?.reason ?? "unusable";
      if (previousFailures === 0) {
        pipelineLogEvent = "probe_failed";
        pipelineLogMessage =
          reason === "timeout"
            ? `ffprobe timed out after ${Math.round(elapsedMs / 1000)}s without media data`
            : `ffprobe failed (${reason}): ${error ?? "no usable video stream"}`;
      }
      diagnostics?.event("media-probe-failed", {
        pipelineId,
        input,
        protocol,
        reason,
        attempt: previousFailures + 1,
        elapsedMs,
        exitCode: failure?.exitCode ?? null,
        signal: failure?.signal ?? null,
        error,
        stderrTail: failure?.stderrTail ?? "",
      });
      console.warn(
        `[probe] pipeline ${pipelineId} ${input} (${protocol}) attempt ${previousFailures + 1} failed: ${reason} after ${elapsedMs}ms`,
      );
    }
    if (pipelineLogEvent) {
      appendPipelineLogSafe(
        db,
        pipelineId,
        pipelineLogEvent,
        `${logPrefix}${pipelineLogMessage}`,
      );
    }
  }

  // Measures the keyframe gaps once per publisher, KEYFRAME_DELAY_MS after its first successful
  // probe. Reporting only: a failed check is a diagnostics event, not a retry
  // loop and not a media error, and the result is dropped with the publisher.
  function queueKeyframeProbe(job: KeyframeJob): void {
    keyframeScheduled.add(sourceKey(job.source));
    keyframeQueue.push(job);
    pumpKeyframeQueue();
  }

  function pumpKeyframeQueue(): void {
    while (
      !stopped &&
      keyframeRunning < KEYFRAME_MAX_CONCURRENT &&
      keyframeQueue.length > 0
    ) {
      const job = keyframeQueue.shift()!;
      // The publisher changed or the pipeline went away while it waited.
      if (generationOf(sourceKey(job.source)) !== job.generation) continue;
      keyframeRunning++;
      void runKeyframeProbeJob(job).finally(() => {
        keyframeRunning--;
        pumpKeyframeQueue();
      });
    }
  }

  async function runKeyframeProbeJob(job: KeyframeJob): Promise<void> {
    const { source, generation } = job;
    const { pipelineId, input, protocol } = source;
    const key = sourceKey(source);
    const current = (): boolean => !stopped && generationOf(key) === generation;
    const jobStartedAt = Date.now();
    try {
      let failure: ProbeFailure | null = null;
      const stats = await runners.runKeyframeProbe(
        inputPullUrl(source.streamName, protocol),
        (child) => {
          keyframeChildren.set(key, child);
        },
        (info) => {
          failure = info;
        },
      );
      if (!current()) return;
      const elapsedMs = Date.now() - jobStartedAt;
      if (!stats) {
        const info = failure as ProbeFailure | null;
        diagnostics?.event("keyframe-probe-failed", {
          pipelineId,
          input,
          protocol,
          reason: info?.reason ?? "unknown",
          elapsedMs,
          exitCode: info?.exitCode ?? null,
          signal: info?.signal ?? null,
          stderrTail: info?.stderrTail ?? "",
        });
        console.warn(
          `[probe] pipeline ${pipelineId} ${input} (${protocol}) keyframe check failed: ${info?.reason ?? "unknown"} after ${elapsedMs}ms; no keyframe interval for this publisher`,
        );
        return;
      }
      keyframeResults.set(key, { ...stats, checkedAt: Date.now() });
      const tooLong = keyframeIntervalTooLong(stats);
      diagnostics?.event("keyframe-interval", {
        pipelineId,
        input,
        protocol,
        keyframes: stats.keyframes,
        meanGapSec: stats.meanGapSec,
        maxGapSec: stats.maxGapSec,
        spanSec: stats.spanSec,
        windowSec: stats.windowSec,
        tooLong,
        elapsedMs,
      });
      if (tooLong) {
        appendPipelineLogSafe(
          db,
          pipelineId,
          "keyframe_interval",
          `${source.logPrefix}Keyframes are too far apart: ${keyframeSummary(stats)}`,
        );
      }
    } catch (err) {
      // This runs detached, so a rejection would have no handler.
      console.error(
        `[probe] pipeline ${pipelineId} ${input} (${protocol}) keyframe check handling failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      // Only this publisher's child: a new publisher may already have its own.
      if (current()) keyframeChildren.delete(key);
    }
  }

  async function runScheduledFfprobe(
    source: ProbeSource,
    generation: number,
  ): Promise<void> {
    const { pipelineId, input, protocol } = source;
    const key = sourceKey(source);
    timers.delete(key);
    inFlight.add(key);
    const probeStartedAt = Date.now();
    startedAt.set(key, probeStartedAt);
    try {
      let failure: ProbeFailure | null = null;
      const result = await runners.runFfprobe(
        inputPullUrl(source.streamName, protocol),
        (child) => {
          children.set(key, child);
        },
        (info) => {
          failure = info;
        },
      );
      if (generationOf(key) !== generation) return;
      const ok = isProbeUsable(result);
      const checkedAt = Date.now();
      const previous = results.get(key);
      const previousFailures = previous?.failedAttempts ?? 0;
      const error = ok ? null : probeError(result);
      results.set(key, {
        result,
        startedAt: probeStartedAt,
        checkedAt,
        ok,
        error,
        failedAttempts: ok ? 0 : previousFailures + 1,
        failingSince: ok ? null : (previous?.failingSince ?? checkedAt),
      });
      if (ok && result) usableProbe(pipelineId, input, result);
      recordProbeOutcome(source, {
        ok,
        previousFailures,
        error,
        failure,
        elapsedMs: checkedAt - probeStartedAt,
      });
    } catch (err) {
      // This runs from a timer, so a rejection would have no handler
      // and would crash the process.
      console.error(
        `[probe] pipeline ${pipelineId} ${input} (${protocol}) probe handling failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      // A probe that clear() replaced must leave the new one's entries alone.
      if (generationOf(key) === generation) {
        inFlight.delete(key);
        startedAt.delete(key);
        children.delete(key);
      }
    }
  }

  function scheduleFfprobe(source: ProbeSource, delayMs: number): void {
    const key = sourceKey(source);
    const generation = generationOf(key);
    const timer = setTimeout(
      () => void runScheduledFfprobe(source, generation),
      delayMs,
    );
    timers.set(key, timer);
    timer.unref?.();
  }

  return {
    ensure(source, stagger) {
      const key = sourceKey(source);
      const status = results.get(key);
      if (
        stopped ||
        timers.has(key) ||
        inFlight.has(key) ||
        status?.ok ||
        (status && Date.now() - status.checkedAt < FFPROBE_FAILED_REFRESH_MS)
      )
        return false;
      scheduleFfprobe(source, stagger * FFPROBE_STAGGER_MS);
      return true;
    },

    ensureKeyframes(source) {
      const key = sourceKey(source);
      const status = results.get(key);
      if (
        !stopped &&
        !keyframeScheduled.has(key) &&
        status?.ok &&
        Date.now() - status.checkedAt >= KEYFRAME_DELAY_MS
      )
        queueKeyframeProbe({ source, generation: generationOf(key) });
    },

    reprobe(source) {
      const key = sourceKey(source);
      if (stopped || timers.has(key) || inFlight.has(key)) return false;
      const { pipelineId, input, protocol } = source;
      diagnostics?.event("media-probe-requested", {
        pipelineId,
        input,
        protocol,
      });
      scheduleFfprobe(source, 0);
      return true;
    },

    suspect(source, reason) {
      const key = sourceKey(source);
      if (stopped || timers.has(key) || inFlight.has(key)) return false;
      if (!results.get(key)?.ok) return false;
      const last = suspectedAt.get(key);
      if (last !== undefined && Date.now() - last < SUSPECT_REPROBE_COOLDOWN_MS)
        return false;
      suspectedAt.set(key, Date.now());
      const { pipelineId, input, protocol } = source;
      diagnostics?.event("media-probe-requested", {
        pipelineId,
        input,
        protocol,
        reason,
      });
      scheduleFfprobe(source, 0);
      return true;
    },

    clear: (pipelineId, input) => clearKey(keyOf(pipelineId, input)),

    keepOnly(activePipelineIds) {
      const active = new Set(
        [...activePipelineIds].flatMap((id) =>
          PIPELINE_INPUTS.map((input) => keyOf(id, input)),
        ),
      );
      const known = new Set([
        ...results.keys(),
        ...timers.keys(),
        ...inFlight,
        ...keyframeScheduled,
        ...keyframeResults.keys(),
      ]);
      for (const key of known) if (!active.has(key)) clearKey(key);
    },

    status: (pipelineId, input) =>
      results.get(keyOf(pipelineId, input)) ?? null,

    keyframes: (pipelineId, input) =>
      keyframeResults.get(keyOf(pipelineId, input)) ?? null,

    inFlightSince(pipelineId, input) {
      const key = keyOf(pipelineId, input);
      return inFlight.has(key) ? (startedAt.get(key) ?? null) : null;
    },

    onUsableProbe(listener) {
      usableProbe = listener;
    },

    shutdown() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      inFlight.clear();
      startedAt.clear();
      for (const child of children.values()) killIfRunning(child);
      children.clear();
      for (const child of keyframeChildren.values()) killIfRunning(child);
      keyframeChildren.clear();
      keyframeScheduled.clear();
      keyframeQueue.length = 0;
    },
  };
}
