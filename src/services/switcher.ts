import childProcess from "node:child_process";
import type { Db, Pipeline, PipelineInput } from "../types.ts";
import { readAppConfig } from "../utils/appConfig.ts";
import {
  createLoopFailureReporter,
  type DiagnosticsLogger,
} from "../utils/diagnostics.ts";
import {
  buildSwitcherArgs,
  ffmpegEnv,
  isSwitcherFfmpegArgs,
} from "../utils/ffmpeg.ts";
import { inputStreamName } from "../utils/inputKeys.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { findPidsByExecutable } from "../utils/procStats.ts";
import {
  rtmpPublishUrl,
  rtmpPullUrl,
  srtPublishUrl,
  srtPullUrl,
} from "../utils/srs.ts";
import { readSrsConfigValues } from "../utils/srsConfig.ts";
import type { InputProtocol } from "./inputState.ts";
import type { PipelineInputs } from "./pipelineInputs.ts";

// The Switcher of a pipeline with backup on: one copy-mode FFmpeg that reads the on-air input
// (`<key>_main` or `<key>_backup`) from SRS and publishes it onto the pipeline's own stream
// key, over the same protocol. Outputs, shared encodes, the preview and the probes read that
// key as they always did, so a switch is, to them, an encoder reconnecting (ADR 0009).
//
// It is not an output: no row, no desired state, nothing stored. What should run is derived
// at every pass: backup on and the on-air input publishing, whether or not outputs run. Each
// pipeline's work is serial (one process at a time, and the old one has exited before the next
// starts: SRS refuses a second publisher on a key that has one), and a failed process comes
// back after a bounded back-off. It is kept much simpler than outputs.ts on purpose.

const RECONCILE_INTERVAL_MS = 1000;
// After the Nth failure in a row the next start waits the Nth step (the last for ever
// after). A run of STABLE_RUN_MS ends the streak.
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
const STABLE_RUN_MS = 60_000;
const SIGKILL_DELAY_MS = 5000;
// The timestamp offset counts from the pipeline's epoch, the start of its first process. With
// no process for this long the readers of the key have had a gap longer than any swap, so a
// new epoch starts: the offset must not grow for ever (FLV timestamps wrap at 49 days).
const EPOCH_IDLE_RESET_MS = 60_000;
const HISTORY_LIMIT = 20;
const STDERR_TAIL_CHARS = 2000;
const HISTORY_STDERR_CHARS = 500;

export type SwitcherEventKind =
  | "started"
  | "switched"
  | "restarted"
  | "stopped"
  | "exited"
  | "start-failed";

// One entry of a Switcher's History, kept in memory (ADR 0009): the pipeline log has the
// switches and failures that outlive a restart of the server.
export interface SwitcherEvent {
  ts: number;
  kind: SwitcherEventKind;
  input: PipelineInput | null;
  message: string;
}

// running: a process on the on-air input. switching: a swap is under way (old one stopping,
// new one starting). retrying: failed, waiting out the back-off. idle: nothing to run
// (the on-air input is not publishing).
export type SwitcherState = "running" | "switching" | "retrying" | "idle";

export interface SwitcherStatus {
  state: SwitcherState;
  onAir: PipelineInput;
  // The input the process reads; null while there is none.
  input: PipelineInput | null;
  pid: number | null;
  startedAtMs: number | null;
  // Processes started since the server did.
  starts: number;
  // Failures in a row (a stable run ends the streak).
  failures: number;
  nextRetryAtMs: number | null;
  lastError: string | null;
}

export type SwitchRefusal =
  | "not-found"
  | "backup-off"
  | "not-publishing"
  | "needs-confirmation";

export type SwitchResult =
  | {
      ok: true;
      // False when the input asked for was on air already.
      switched: boolean;
      from: PipelineInput;
      to: PipelineInput;
      // The running outputs restart once, because the two inputs differ.
      outputsRestart: boolean;
    }
  | {
      ok: false;
      reason: SwitchRefusal;
      error: string;
      outputsRestart: boolean;
    };

export interface SwitcherProcess {
  readonly pid?: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal: NodeJS.Signals): boolean;
  on(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  on(event: "error", listener: (error: Error) => void): this;
}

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
  >;
  inputs: Pick<
    PipelineInputs,
    "isLive" | "getProtocol" | "mismatch" | "observations"
  >;
  urls: SwitcherUrls;
  spawn: (args: string[]) => SwitcherProcess;
  now: () => number;
  diagnostics?: DiagnosticsLogger;
}

// An exit nobody asked for, until the next look at SRS says why (see reconcilePipeline).
interface UnexplainedExit {
  at: number;
  input: PipelineInput;
  // PipelineInputs.observations when it happened.
  observed: number;
  pid: number | null;
  code: number | null;
  signal: NodeJS.Signals | null;
  ranMs: number;
  stderr: string;
}

// The running FFmpeg and the memory a pipeline's Switcher keeps.
interface Slot {
  child: SwitcherProcess | null;
  // The input `child` reads.
  input: PipelineInput | null;
  // The protocol of the latest process, which is the one the plain key is published with.
  protocol: InputProtocol | null;
  // Resolves when `child` has closed.
  closed: Promise<void> | null;
  // Why the process was asked to stop; null while it was not (an exit then is a failure).
  stopWhy: string | null;
  killTimer: NodeJS.Timeout | null;
  startedAtMs: number | null;
  stderrTail: string;
  starts: number;
  failures: number;
  retryAtMs: number | null;
  lastError: string | null;
  // Replace the running process by a new one on the same input.
  restartRequested: boolean;
  // The process ended by itself and SRS has not been looked at since: whether the on-air
  // input went away (FFmpeg reads its end and exits) or FFmpeg crashed is not known yet.
  unexplainedExit: UnexplainedExit | null;
  // When a swap of the publisher of the plain key last began (a switch Bunryu made, a
  // restart it asked for, a crash): see SWITCH_HOLD_MS.
  switchStartedAt: number | null;
  epochMs: number | null;
  stoppedAtMs: number | null;
  // Whether this streak of failures has its pipeline log line already.
  failureLogged: boolean;
  working: boolean;
  history: SwitcherEvent[];
}

function newSlot(): Slot {
  return {
    child: null,
    input: null,
    protocol: null,
    closed: null,
    stopWhy: null,
    killTimer: null,
    startedAtMs: null,
    stderrTail: "",
    starts: 0,
    failures: 0,
    retryAtMs: null,
    lastError: null,
    restartRequested: false,
    unexplainedExit: null,
    switchStartedAt: null,
    epochMs: null,
    stoppedAtMs: null,
    failureLogged: false,
    working: false,
    history: [],
  };
}

// FFmpeg's own output names the URLs it reads and writes: never the key or the passphrase.
function redact(text: string): string {
  return text
    .replace(/(key\d+)_[0-9a-f]{8,}/g, "$1_<redacted>")
    .replace(/passphrase=[^&\s'"]+/g, "passphrase=<redacted>");
}

function lastLine(text: string): string {
  const line = text.trim().split("\n").pop() ?? "";
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

function isNoSuchProcess(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ESRCH";
}

function describeExit(
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  return signal ? `signal ${signal}` : `code ${code}`;
}

export interface Switcher {
  // Starts the pass that runs, replaces and stops processes as the pipelines call for.
  start(): void;
  // Kills every process without waiting and starts no other.
  shutdown(): void;
  // One pass over all pipelines. Resolves when each has done what it could do at once (a
  // process that is still stopping is waited for by the next pass).
  reconcile(): Promise<void>;
  // Puts `to` on air. `confirmRestart` says the caller knows that inputs which differ restart
  // the running outputs once: without it that switch is refused.
  requestSwitch(
    pipelineId: number,
    to: PipelineInput,
    confirmRestart: boolean,
  ): SwitchResult;
  // The switch the auto-switch decides on (services/autoSwitch.ts): the same, marked in the
  // History, the pipeline log and the diagnostics as automatic, with `reason`. It never
  // confirms a restart of the outputs: a switch that needs one is refused.
  requestAutoSwitch(
    pipelineId: number,
    to: PipelineInput,
    reason: string,
  ): SwitchResult;
  // Replaces the process by a new one on the same input: nothing downstream restarts. False
  // when the pipeline has no Switcher (no such pipeline, or backup off).
  restart(pipelineId: number, why: string): boolean;
  // How long ago the pipeline's publisher began to be swapped (a switch or restart Bunryu
  // made, or a crash of the process while its input still publishes), for the input
  // lifecycle's hold rule; null if never. An exit caused by the input going away is no swap.
  swapAgeMs(pipelineId: number): number | null;
  // The protocol the pipeline's plain key is published with: its latest process's, kept while
  // there is none, null with backup off or before the first. SRS keeps the first publisher's
  // protocol in its stream stats while the key has readers, so after a swap to an input of
  // the other protocol its own report is stale (ADR 0009).
  publishProtocol(pipelineId: number): InputProtocol | null;
  // Null when the pipeline has no Switcher (backup off).
  status(
    pipeline: Pick<Pipeline, "id" | "backup" | "onAir">,
  ): SwitcherStatus | null;
  history(pipelineId: number): SwitcherEvent[];
}

export function createSwitcher({
  db,
  inputs,
  urls,
  spawn,
  now,
  diagnostics,
}: SwitcherDeps): Switcher {
  const slots = new Map<number, Slot>();
  const failures = createLoopFailureReporter("switcher", diagnostics);
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  function slotOf(pipelineId: number): Slot {
    let slot = slots.get(pipelineId);
    if (!slot) {
      slot = newSlot();
      slots.set(pipelineId, slot);
    }
    return slot;
  }

  function record(
    slot: Slot,
    kind: SwitcherEventKind,
    input: PipelineInput | null,
    message: string,
  ): void {
    slot.history.push({ ts: now(), kind, input, message: redact(message) });
    if (slot.history.length > HISTORY_LIMIT) slot.history.shift();
  }

  // The input that should be read now, or null for none.
  function wanted(
    pipeline: Pick<Pipeline, "id" | "backup" | "onAir">,
  ): PipelineInput | null {
    return pipeline.backup && inputs.isLive(pipeline.id, pipeline.onAir)
      ? pipeline.onAir
      : null;
  }

  // Why nothing should run on the input a process had.
  function whyNotRunning(pipeline: Pipeline | undefined): string {
    if (!pipeline) return "the pipeline was deleted";
    if (!pipeline.backup) return "backup is off";
    const input = wanted(pipeline);
    return input === null
      ? "the on-air input is not publishing"
      : `switch to the ${input} input`;
  }

  function onClose(
    pipelineId: number,
    slot: Slot,
    child: SwitcherProcess,
    resolve: () => void,
    exit: { code: number | null; signal: NodeJS.Signals | null },
  ): void {
    if (slot.child !== child) {
      resolve();
      return;
    }
    if (slot.killTimer) clearTimeout(slot.killTimer);
    const at = now();
    const input = slot.input;
    const ranMs = at - (slot.startedAtMs ?? at);
    const why = slot.stopWhy;
    const pid = child.pid ?? null;
    slot.child = null;
    slot.input = null;
    slot.startedAtMs = null;
    slot.stopWhy = null;
    slot.killTimer = null;
    slot.stoppedAtMs = at;
    if (why !== null) {
      recordStopped(pipelineId, slot, input, why, {
        pid,
        ranMs,
        ...exit,
      });
    } else if (input !== null) {
      // The process ended by itself: a crash, or the input it read went away. Which one is
      // for reconcilePipeline to say, from what SRS shows after this moment.
      if (ranMs >= STABLE_RUN_MS) endStreak(pipelineId, slot, false);
      slot.unexplainedExit = {
        at,
        input,
        observed: inputs.observations(pipelineId),
        pid,
        ...exit,
        ranMs,
        stderr: redact(slot.stderrTail.trim()),
      };
    }
    resolve();
    if (why === null) void reconcilePipeline(pipelineId);
  }

  function recordStopped(
    pipelineId: number,
    slot: Slot,
    input: PipelineInput | null,
    why: string,
    fields: Record<string, unknown>,
  ): void {
    record(slot, "stopped", input, `Stopped: ${why}`);
    diagnostics?.event("switcher-stopped", {
      pipelineId,
      input,
      why,
      ...fields,
    });
  }

  // An exit nobody asked for is explained by SRS: the input it read still publishes, so
  // FFmpeg failed (a failure, back-off); or it does not, so FFmpeg ended with its input and
  // the Switcher is idle until the input publishes again. SRS is seen through the health poll,
  // so an input that went away just before the exit still seems to publish until the next
  // look: that look is waited for (the plain key stays held meanwhile, see swapAgeMs).
  // Returns false while it is.
  function explainExit(
    pipelineId: number,
    slot: Slot,
    pipeline: Pipeline | undefined,
  ): boolean {
    const exit = slot.unexplainedExit;
    if (exit === null) return true;
    const inputStillPublishes =
      pipeline?.backup === true &&
      pipeline.onAir === exit.input &&
      inputs.isLive(pipelineId, exit.input);
    if (
      inputStillPublishes &&
      inputs.observations(pipelineId) === exit.observed
    ) {
      return false;
    }
    slot.unexplainedExit = null;
    const how = describeExit(exit.code, exit.signal);
    if (inputStillPublishes) {
      slot.switchStartedAt = exit.at;
      const detail = exit.stderr.slice(-HISTORY_STDERR_CHARS);
      fail(pipelineId, slot, {
        kind: "exited",
        input: exit.input,
        message: `ffmpeg exited (${how}) after ${Math.round(exit.ranMs / 1000)} s${detail ? `: ${detail}` : ""}`,
        shortMessage: lastLine(exit.stderr) || how,
        fields: {
          pid: exit.pid,
          code: exit.code,
          signal: exit.signal,
          ranMs: exit.ranMs,
          stderrTail: exit.stderr || null,
        },
      });
    } else {
      recordStopped(
        pipelineId,
        slot,
        exit.input,
        `${whyNotRunning(pipeline)} (ffmpeg ended with ${how})`,
        {
          pid: exit.pid,
          ranMs: exit.ranMs,
          code: exit.code,
          signal: exit.signal,
          endedByItself: true,
        },
      );
    }
    return true;
  }

  // A failure of the process or of starting it: the streak, the back-off, the evidence.
  function fail(
    pipelineId: number,
    slot: Slot,
    failure: {
      kind: "exited" | "start-failed";
      input: PipelineInput | null;
      message: string;
      shortMessage: string;
      fields: Record<string, unknown>;
    },
  ): void {
    const { kind, input, message, shortMessage, fields } = failure;
    slot.failures++;
    const delay =
      RETRY_DELAYS_MS[Math.min(slot.failures, RETRY_DELAYS_MS.length) - 1];
    slot.retryAtMs = now() + delay;
    slot.lastError = redact(shortMessage);
    record(slot, kind, input, message);
    diagnostics?.event(
      kind === "exited" ? "switcher-exited" : "switcher-start-failed",
      {
        pipelineId,
        input,
        failures: slot.failures,
        retryInMs: delay,
        ...fields,
      },
    );
    console.warn(
      `[switcher] pipeline ${pipelineId}: ${redact(message)}; retrying in ${delay / 1000} s`,
    );
    if (!slot.failureLogged) {
      slot.failureLogged = true;
      appendPipelineLogSafe(
        db,
        pipelineId,
        "switcher_failed",
        `Switcher ${kind === "exited" ? "stopped unexpectedly" : "could not start"} (${slot.lastError}); restarting with back-off`,
      );
    }
  }

  // The streak of failures is over: the process has run long enough.
  function endStreak(pipelineId: number, slot: Slot, announce: boolean): void {
    if (slot.failures === 0) return;
    const count = slot.failures;
    slot.failures = 0;
    slot.failureLogged = false;
    slot.lastError = null;
    if (announce) {
      diagnostics?.event("switcher-recovered", { pipelineId, failures: count });
      appendPipelineLogSafe(
        db,
        pipelineId,
        "switcher_recovered",
        `Switcher running again after ${count} ${count === 1 ? "failure" : "failures"}`,
      );
    }
  }

  function startChild(
    pipeline: Pipeline,
    slot: Slot,
    input: PipelineInput,
    protocol: InputProtocol,
  ): void {
    const at = now();
    if (
      slot.epochMs === null ||
      (slot.stoppedAtMs !== null && at - slot.stoppedAtMs > EPOCH_IDLE_RESET_MS)
    ) {
      slot.epochMs = at;
    }
    const offsetSec = (at - slot.epochMs) / 1000;
    let child: SwitcherProcess;
    try {
      child = spawn(
        buildSwitcherArgs(
          urls.pull(inputStreamName(pipeline.streamKey, input), protocol),
          urls.publish(pipeline.streamKey, protocol),
          offsetSec,
        ),
      );
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      fail(pipeline.id, slot, {
        kind: "start-failed",
        input,
        message: `Could not start ffmpeg on the ${input} input: ${text}`,
        shortMessage: text,
        fields: { error: text },
      });
      return;
    }
    slot.child = child;
    slot.input = input;
    slot.protocol = protocol;
    slot.startedAtMs = at;
    slot.stderrTail = "";
    slot.stopWhy = null;
    slot.retryAtMs = null;
    slot.stoppedAtMs = null;
    slot.starts++;
    let resolveClosed = () => {};
    slot.closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    // Both pipes stay open (see outputs.ts): progress on stdout is read and dropped, and when
    // this process dies ffmpeg gets SIGPIPE on its next write and ends instead of orphaned.
    child.stdout?.resume();
    child.stderr?.on("data", (chunk: Buffer | string) => {
      slot.stderrTail = (slot.stderrTail + String(chunk)).slice(
        -STDERR_TAIL_CHARS,
      );
    });
    child.on("error", (err) => {
      diagnostics?.event("switcher-process-error", {
        pipelineId: pipeline.id,
        error: err.message,
      });
    });
    child.on("close", (code, signal) =>
      onClose(pipeline.id, slot, child, resolveClosed, { code, signal }),
    );
    record(
      slot,
      "started",
      input,
      `Started on the ${input} input (${protocol}, pid ${child.pid ?? "unknown"})`,
    );
    diagnostics?.event("switcher-started", {
      pipelineId: pipeline.id,
      input,
      protocol,
      pid: child.pid ?? null,
      offsetSec,
      starts: slot.starts,
    });
  }

  // A process that is already gone is what a signal is for. Any other failure leaves a
  // process running that should not, and is evidence.
  function signalChild(
    pipelineId: number,
    child: SwitcherProcess,
    signal: NodeJS.Signals,
  ): void {
    try {
      child.kill(signal);
    } catch (err) {
      if (isNoSuchProcess(err)) return;
      diagnostics?.event("switcher-signal-failed", {
        pipelineId,
        pid: child.pid ?? null,
        signal,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function stopChild(
    pipelineId: number,
    slot: Slot,
    why: string,
  ): Promise<void> {
    const { child, closed } = slot;
    if (!child || !closed) return;
    if (slot.stopWhy === null) {
      slot.stopWhy = why;
      slot.killTimer = setTimeout(
        () => signalChild(pipelineId, child, "SIGKILL"),
        SIGKILL_DELAY_MS,
      );
      slot.killTimer.unref?.();
      signalChild(pipelineId, child, "SIGTERM");
    }
    await closed;
  }

  // One pipeline, one step at a time: stop what should not run (and wait for its exit), then
  // start what should. A request that arrives while a stop is awaited is seen by the next turn
  // of the loop, which decides again from the pipeline as it is then.
  async function reconcilePipeline(pipelineId: number): Promise<void> {
    const slot = slotOf(pipelineId);
    if (slot.working) return;
    slot.working = true;
    try {
      for (;;) {
        const pipeline = db.getPipeline(pipelineId);
        const input = pipeline ? wanted(pipeline) : null;
        if (!pipeline?.backup) slot.protocol = null;
        if (!slot.child && !explainExit(pipelineId, slot, pipeline)) return;
        if (slot.child) {
          if (input === slot.input && !slot.restartRequested) {
            if (
              slot.failures > 0 &&
              now() - (slot.startedAtMs ?? now()) >= STABLE_RUN_MS
            ) {
              endStreak(pipelineId, slot, true);
            }
            return;
          }
          const why = slot.restartRequested
            ? "restart"
            : whyNotRunning(pipeline);
          await stopChild(pipelineId, slot, why);
          slot.restartRequested = false;
          continue;
        }
        if (stopped || !pipeline || input === null) return;
        if (slot.retryAtMs !== null && now() < slot.retryAtMs) return;
        const protocol = inputs.getProtocol(pipelineId, input);
        if (!protocol) return;
        startChild(pipeline, slot, input, protocol);
        return;
      }
    } finally {
      slot.working = false;
    }
  }

  // A switch or a restart asked for replaces the process that ended by itself: it is not
  // waited for, and its evidence is kept.
  function explainExitAsReplaced(
    pipelineId: number,
    slot: Slot,
    why: string,
  ): void {
    const exit = slot.unexplainedExit;
    if (exit === null) return;
    slot.unexplainedExit = null;
    recordStopped(
      pipelineId,
      slot,
      exit.input,
      `${why} (ffmpeg had ended with ${describeExit(exit.code, exit.signal)})`,
      {
        pid: exit.pid,
        ranMs: exit.ranMs,
        code: exit.code,
        signal: exit.signal,
        endedByItself: true,
      },
    );
  }

  function switchTo(
    pipelineId: number,
    to: PipelineInput,
    confirmRestart: boolean,
    automaticReason: string | null,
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
    if (!inputs.isLive(pipelineId, to)) {
      return refuse("not-publishing", `The ${to} input is not publishing`);
    }
    const differ = inputs.mismatch(pipeline);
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
    db.setPipelineOnAir(pipelineId, to);
    const slot = slotOf(pipelineId);
    explainExitAsReplaced(pipelineId, slot, `switch to the ${to} input`);
    slot.switchStartedAt = now();
    // The new input is no reason to wait for the old one's back-off.
    slot.retryAtMs = null;
    const how =
      automaticReason === null ? "" : ` automatically: ${automaticReason}`;
    const text = `Switched from ${from} to ${to}${how}`;
    record(slot, "switched", to, text);
    diagnostics?.event("switcher-switched", {
      pipelineId,
      from,
      to,
      outputsRestart,
      automatic: automaticReason !== null,
      ...(automaticReason === null ? {} : { reason: automaticReason }),
    });
    appendPipelineLogSafe(
      db,
      pipelineId,
      automaticReason === null ? "switched" : "switched_auto",
      `${text}${outputsRestart ? "; the running outputs restart (the inputs differ)" : ""}`,
    );
    void reconcilePipeline(pipelineId);
    return { ok: true, switched: true, from, to, outputsRestart };
  }

  const service: Switcher = {
    start() {
      if (timer || stopped) return;
      timer = setInterval(
        () => void service.reconcile(),
        RECONCILE_INTERVAL_MS,
      );
      timer.unref?.();
    },

    shutdown() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      for (const [pipelineId, slot] of slots) {
        if (slot.killTimer) clearTimeout(slot.killTimer);
        // The exit that follows is the stop, not a failure to recover from.
        if (slot.child) {
          slot.stopWhy = "server shutdown";
          signalChild(pipelineId, slot.child, "SIGKILL");
        }
      }
    },

    async reconcile() {
      try {
        const pipelines = db.listPipelines();
        const present = new Set(pipelines.map((p) => p.id));
        const ids = new Set([...present, ...slots.keys()]);
        await Promise.all(
          [...ids].map(async (id) => {
            await reconcilePipeline(id);
            // A deleted pipeline's process is stopped by the pass above; then it is forgotten.
            const slot = slots.get(id);
            if (!present.has(id) && slot && !slot.child && !slot.working)
              slots.delete(id);
          }),
        );
        failures.succeeded();
      } catch (err) {
        failures.failed(err);
      }
    },

    requestSwitch: (pipelineId, to, confirmRestart) =>
      switchTo(pipelineId, to, confirmRestart, null),

    requestAutoSwitch: (pipelineId, to, reason) =>
      switchTo(pipelineId, to, false, reason),

    restart(pipelineId, why) {
      const pipeline = db.getPipeline(pipelineId);
      if (!pipeline?.backup) return false;
      const slot = slotOf(pipelineId);
      explainExitAsReplaced(pipelineId, slot, "restart");
      slot.switchStartedAt = now();
      slot.retryAtMs = null;
      slot.failures = 0;
      slot.failureLogged = false;
      if (slot.child) slot.restartRequested = true;
      record(slot, "restarted", pipeline.onAir, `Restart: ${why}`);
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
      void reconcilePipeline(pipelineId);
      return true;
    },

    swapAgeMs(pipelineId) {
      const slot = slots.get(pipelineId);
      if (!slot) return null;
      // An exit not explained yet is a swap only while its input still publishes.
      const exit = slot.unexplainedExit;
      const unexplained =
        exit !== null && inputs.isLive(pipelineId, exit.input) ? exit.at : null;
      const startedAt =
        unexplained === null || slot.switchStartedAt === null
          ? (unexplained ?? slot.switchStartedAt)
          : Math.max(unexplained, slot.switchStartedAt);
      return startedAt === null ? null : now() - startedAt;
    },

    publishProtocol: (pipelineId) => slots.get(pipelineId)?.protocol ?? null,

    status(pipeline) {
      if (!pipeline.backup) return null;
      const slot = slots.get(pipeline.id) ?? newSlot();
      const input = wanted(pipeline);
      const state: SwitcherState = slot.child
        ? input === slot.input && slot.stopWhy === null
          ? "running"
          : "switching"
        : input === null
          ? "idle"
          : slot.retryAtMs !== null
            ? "retrying"
            : "switching";
      return {
        state,
        onAir: pipeline.onAir,
        input: slot.input,
        pid: slot.child?.pid ?? null,
        startedAtMs: slot.startedAtMs,
        starts: slot.starts,
        failures: slot.failures,
        nextRetryAtMs: slot.child ? null : slot.retryAtMs,
        lastError: slot.lastError,
      };
    },

    history: (pipelineId) => [...(slots.get(pipelineId)?.history ?? [])],
  };
  return service;
}

// The Switcher with the real FFmpeg and SRS on this host.
export function spawnSwitcherFfmpeg(args: string[]): SwitcherProcess {
  return childProcess.spawn(readAppConfig().ffmpegPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: ffmpegEnv(),
  });
}

export const srsSwitcherUrls: SwitcherUrls = {
  pull: (name, protocol) =>
    protocol === "srt" ? srtPullUrl(name) : rtmpPullUrl(name),
  publish: (name, protocol) => {
    const srs = readSrsConfigValues();
    return protocol === "srt"
      ? srtPublishUrl(name, srs.rtmpHost, srs.srtPassphrase)
      : rtmpPublishUrl(name, srs.rtmpHost);
  },
};

// A Switcher a previous instance of the server left running would hold its pipeline's key
// against the new one. Asked to end, not waited for, like the outputs' orphans.
export function killOrphanedSwitchers(diagnostics: DiagnosticsLogger): number {
  let killed = 0;
  for (const pid of findPidsByExecutable(
    readAppConfig().ffmpegPath,
    isSwitcherFfmpegArgs,
  )) {
    console.warn(
      `[switcher] killing orphaned ffmpeg pid=${pid} left by a previous instance`,
    );
    try {
      process.kill(pid, "SIGTERM");
      killed++;
    } catch (err) {
      if (isNoSuchProcess(err)) continue;
      diagnostics.event("switcher-signal-failed", {
        pid,
        signal: "SIGTERM",
        error: err instanceof Error ? err.message : String(err),
        orphan: true,
      });
    }
  }
  return killed;
}
