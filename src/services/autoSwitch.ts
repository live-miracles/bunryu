import type { Db, Pipeline, PipelineInput } from "../types.ts";
import {
  createLoopFailureReporter,
  type DiagnosticsLogger,
} from "../utils/diagnostics.ts";
import { createLogThrottle } from "../utils/logThrottle.ts";
import { appendPipelineLogSafe } from "../utils/pipelineLog.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import type { RaisedAlert } from "../utils/srtLinkAlerts.ts";
import { inputFormatOf } from "./inputLifecycle.ts";
import type { InputProtocol } from "./inputState.ts";
import type { PipelineInputStatus } from "./pipelineInputs.ts";
import type { Switcher } from "./switcher.ts";

// The automatic switch of a pipeline with backup on and `autoSwitch` on: when the on-air
// input stops publishing and the other one is publishing with a passing probe, the pipeline
// is switched to it, in either direction (ADR 0009). It is decided from the health poll
// alone, once per poll per pipeline, so it is never a loop of its own: a pipeline whose
// setting is off costs one comparison. Its memory is in this process only: after a restart
// nothing is remembered, and the first minute has no bound (the bound exists to stop a
// flapping encoder from making the pipeline swing, not to survive a restart).
//
// Rules, each of them a way to do less:
// - Only an on-air input that is down switches. The other input coming back, or going away,
//   is nothing while the on-air one is fine; both down is the usual input-down state.
// - The on-air input must have been seen down for AUTO_SWITCH_DOWN_MS first.
// - At most one attempt per AUTO_SWITCH_MIN_SPACING_MS per pipeline. A refused or failed
//   attempt counts, so a failure is never retried in a tight loop. A manual switch is made
//   by the Switcher without passing here: not counted, never blocked.
// - Never across a difference in protocol or format that restarts the outputs: that switch
//   is for an operator to confirm.

// How long the on-air input must have been seen down. A little under the 5 s health poll, so
// the switch is made at the second poll that sees it down: 5 to 10 s after the drop, or after
// SRS's 5 s publish timeout for an encoder that stays connected but sends nothing. The wait
// is what lets an encoder reconnect (a few seconds for RTMP) without a switch. Under 5 s on
// purpose: a poll's own jitter must not push the switch to the third poll.
export const AUTO_SWITCH_DOWN_MS = 4_000;
export const AUTO_SWITCH_MIN_SPACING_MS = 60_000;
// How long the "switched automatically" warning stays on the pipeline (as the flapping
// alert's window does): long enough for an operator who looked away to see it.
export const AUTO_SWITCH_ALERT_MS = 5 * 60_000;
// A reason for holding back is written to the pipeline log and the diagnostics at most this
// often per pipeline, however long it lasts or however often the input flaps.
const HELD_REPORT_INTERVAL_MS = 5 * 60_000;
const MAX_REPORT_KEYS = 500;

export const AUTO_SWITCH_ALERT_CODE = "input-auto-switched";

const NAMES: Record<PipelineInput, string> = {
  main: "Main",
  backup: "Backup",
};

type InputView = Pick<PipelineInputStatus, "live" | "protocol" | "probe">;

export interface AutoSwitchDeps {
  db: Pick<Db, "appendPipelineLog">;
  inputs: {
    status(
      pipeline: { id: number; streamKey: string },
      input: PipelineInput,
    ): InputView;
  };
  switcher: Pick<Switcher, "requestAutoSwitch">;
  now: () => number;
  diagnostics?: DiagnosticsLogger;
}

export interface AutoSwitch {
  // Once per health poll per pipeline, after the inputs were observed and before the input
  // lifecycle looks at the pipeline (a switch starts the lifecycle's hold).
  evaluate(
    pipeline: Pick<
      Pipeline,
      "id" | "streamKey" | "backup" | "autoSwitch" | "onAir"
    >,
    srsReachable: boolean,
  ): void;
  // The warning for a pipeline that was switched lately; empty otherwise.
  alerts(pipelineId: number, now: number): RaisedAlert[];
  keepOnly(activePipelineIds: Set<number>): void;
}

// What the last on-air input looked like while it was up, for the comparison with the
// input that would replace it after it is gone. A field is null until seen.
interface Reference {
  protocol: InputProtocol | null;
  format: string | null;
}

interface Switched {
  atMs: number;
  alert: string;
}

export function createAutoSwitch({
  db,
  inputs,
  switcher,
  now,
  diagnostics,
}: AutoSwitchDeps): AutoSwitch {
  const maps = createPipelineMaps();
  // When the on-air input was first seen down; absent while it is up.
  const downSince = maps.map<number>();
  const references = maps.map<Reference>();
  const lastAttemptAt = maps.map<number>();
  const lastSwitch = maps.map<Switched>();
  const failures = createLoopFailureReporter("auto-switch", diagnostics);
  const reports = createLogThrottle({
    intervalMs: HELD_REPORT_INTERVAL_MS,
    maxKeys: MAX_REPORT_KEYS,
  });

  function forget(pipelineId: number): void {
    downSince.delete(pipelineId);
    references.delete(pipelineId);
    lastAttemptAt.delete(pipelineId);
  }

  function rememberOnAir(pipelineId: number, status: InputView): void {
    const reference = references.get(pipelineId) ?? {
      protocol: null,
      format: null,
    };
    reference.protocol = status.protocol ?? reference.protocol;
    if (status.probe?.ok && status.probe.result) {
      reference.format = inputFormatOf(status.probe.result);
    }
    references.set(pipelineId, reference);
  }

  // Why the other input differs from the last on-air one in a way that restarts the outputs
  // (the comparison of PipelineInputs.mismatch), or null. What is not known does not differ.
  function difference(reference: Reference | undefined, other: InputView) {
    if (!reference) return null;
    const differences: string[] = [];
    if (
      reference.protocol &&
      other.protocol &&
      reference.protocol !== other.protocol
    ) {
      differences.push(`protocol (${reference.protocol} vs ${other.protocol})`);
    }
    if (reference.format && other.probe?.ok && other.probe.result) {
      const format = inputFormatOf(other.probe.result);
      if (format !== reference.format) {
        differences.push(`format (${reference.format} vs ${format})`);
      }
    }
    return differences.length === 0 ? null : differences.join(" and ");
  }

  // Why no switch was made, for the operator who wonders: once per interval per reason.
  function held(
    pipelineId: number,
    reason: "mismatch" | "rate-limited" | "refused",
    message: string,
    fields: Record<string, unknown>,
  ): void {
    const { shouldLog, suppressed } = reports.note(
      `${pipelineId}:${reason}`,
      now(),
    );
    if (!shouldLog) return;
    diagnostics?.event("auto-switch-held", {
      pipelineId,
      reason,
      message,
      suppressedPolls: suppressed,
      ...fields,
    });
    appendPipelineLogSafe(db, pipelineId, "auto_switch_held", message);
  }

  function evaluateOne(
    pipeline: Pick<Pipeline, "id" | "streamKey" | "autoSwitch" | "onAir">,
  ): void {
    const { id } = pipeline;
    const at = now();
    const from = pipeline.onAir;
    const to: PipelineInput = from === "main" ? "backup" : "main";
    const onAir = inputs.status(pipeline, from);
    if (onAir.live) {
      downSince.delete(id);
      rememberOnAir(id, onAir);
      return;
    }
    const since = downSince.get(id) ?? at;
    downSince.set(id, since);
    if (at - since < AUTO_SWITCH_DOWN_MS) return;
    const other = inputs.status(pipeline, to);
    // Both down, or the other one not proven yet: the usual input-down state, nothing more.
    if (!other.live || !other.probe?.ok) return;

    const differs = difference(references.get(id), other);
    if (differs !== null) {
      held(
        id,
        "mismatch",
        `Not switched to ${NAMES[to]} automatically: ${NAMES[from]} and ${NAMES[to]} differ in ${differs}, so switching restarts the outputs. Switch by hand to confirm`,
        { from, to, differences: differs },
      );
      return;
    }
    const last = lastAttemptAt.get(id);
    if (last !== undefined && at - last < AUTO_SWITCH_MIN_SPACING_MS) {
      held(
        id,
        "rate-limited",
        `Not switched to ${NAMES[to]} automatically: the last automatic switch attempt was ${Math.round((at - last) / 1000)} s ago (at most one a minute)`,
        { from, to, lastAttemptMsAgo: at - last },
      );
      return;
    }

    lastAttemptAt.set(id, at);
    const reason = `${NAMES[from]} stopped publishing`;
    const result = switcher.requestAutoSwitch(id, to, reason);
    if (!result.ok) {
      held(
        id,
        "refused",
        `Automatic switch to ${NAMES[to]} failed: ${result.error}`,
        { from, to, refusal: result.reason },
      );
      return;
    }
    if (!result.switched) return;
    lastSwitch.set(id, {
      atMs: at,
      alert: `Switched to ${NAMES[to]} automatically: ${reason}`,
    });
    // The input that went down starts again as a reference only when it is on air again.
    downSince.delete(id);
    diagnostics?.event("auto-switch", {
      pipelineId: id,
      from,
      to,
      downMs: at - since,
    });
  }

  return {
    evaluate(pipeline, srsReachable) {
      if (!pipeline.backup || !pipeline.autoSwitch) {
        forget(pipeline.id);
        return;
      }
      // With SRS out of reach nothing is known about the inputs; once it is back, they
      // reconnect on their own, and the wait starts over.
      if (!srsReachable) {
        downSince.delete(pipeline.id);
        return;
      }
      try {
        evaluateOne(pipeline);
        failures.succeeded();
      } catch (err) {
        failures.failed(err);
      }
    },

    alerts(pipelineId, at) {
      const switched = lastSwitch.get(pipelineId);
      if (!switched) return [];
      if (at - switched.atMs >= AUTO_SWITCH_ALERT_MS) {
        lastSwitch.delete(pipelineId);
        return [];
      }
      return [
        {
          severity: "warning",
          code: AUTO_SWITCH_ALERT_CODE,
          message: switched.alert,
        },
      ];
    },

    keepOnly: maps.keepOnly,
  };
}
