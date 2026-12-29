import type { RecordingState } from "../services/recordings.ts";
import type { SwitcherState } from "../services/switcher.ts";
import type { Output, Pipeline, PipelineInput } from "../types.ts";
import {
  type InputStatus,
  type InputStatusEntry,
  inputHealth,
  toInputStatusEntry,
} from "./inputStatus.ts";
import {
  buildOutputViews,
  type OutputHealthEntry,
  type OutStatus,
  outputHealth,
  outputsByPipeline,
  type SharedEncodeHealthEntry,
} from "./outputStatus.ts";
import type { PipelineAlert } from "./srtLinkAlerts.ts";

// The verdict on every input and output: its status and the problems behind it, worked
// out here, once, for everything that shows or reports it (the dashboard through
// /api/health, the Key Vault report). The rules are in outputStatus.ts and inputStatus.ts.

export interface VerdictIssue {
  severity: "warning" | "error";
  message: string;
  // An input alert's code and start, so the dashboard can add its hint and age.
  code?: string;
  sinceMs?: number;
}

export interface Verdict<S extends string> {
  status: S;
  issues: VerdictIssue[];
}

export type InputVerdict = Verdict<InputStatus>;

// A shared encode's row also has `withoutInput`: its own state without "the input is not
// live", which its two-half status dot shows on the input's side. Other outputs have none.
export type OutputVerdict = Verdict<OutStatus> & {
  withoutInput?: Verdict<OutStatus>;
};

export interface HealthVerdicts {
  // By pipeline id.
  inputs: Record<string, InputVerdict>;
  // By output id, and by shared encode id (`<pipelineId>:<recipe key>`).
  outputs: Record<string, OutputVerdict>;
  // By pipeline id, for a pipeline with backup on: the verdict on each of its two inputs, which
  // the Main and Backup tabs show. `inputs` above is the pipeline's own (its on-air input,
  // and the Switcher that passes it on), with what the pipeline's alerts say about the standby
  // input (standbyInput.ts).
  backupInputs: Record<string, Record<PipelineInput, InputVerdict>>;
}

// The part of a health snapshot's per-pipeline entry that decides the verdicts.
export type PipelineStatusHealth = {
  input: Partial<InputStatusEntry> & { connected: boolean };
  outputs: Record<string, OutputHealthEntry>;
  sharedEncodes?: Record<string, SharedEncodeHealthEntry>;
  alerts?: readonly PipelineAlert[];
  // Each input of a pipeline with backup on (PipelineHealth.inputs); null or left out otherwise.
  inputs?: Record<
    PipelineInput,
    { input: Partial<InputStatusEntry> & { connected: boolean } }
  > | null;
};

export interface VerdictSource {
  pipelines: readonly Pipeline[];
  outputs: readonly Output[];
  // By pipeline id. A pipeline, or one of its outputs, that the last poll has not seen
  // yet is not in it; it gets the verdict of something not connected or not running.
  health: Record<string, PipelineStatusHealth | undefined>;
}

// The verdict on a pipeline's Switcher process, which the dashboard's Switcher row shows as
// the left half of its dot. Idle (nothing to copy: the on-air input is not publishing) is
// off, not a failure: the input's own verdict says what is wrong.
const SWITCHER_VERDICTS: Record<
  SwitcherState,
  (lastError: string | null) => InputVerdict
> = {
  running: () => ({ status: "good", issues: [] }),
  switching: () => ({ status: "warn", issues: [] }),
  retrying: (lastError) => ({
    status: "error",
    issues: [
      {
        severity: "error",
        message: lastError
          ? `Failed: ${lastError}`
          : "Failed; trying again shortly",
      },
    ],
  }),
  idle: () => ({ status: "off", issues: [] }),
};

export function switcherVerdict(status: {
  state: SwitcherState;
  lastError: string | null;
  // A running process the Job watchdog has a concern about (as an output's warning).
  warningReason?: string | null;
}): InputVerdict {
  if (status.state === "running" && status.warningReason)
    return {
      status: "warn",
      issues: [{ severity: "warning", message: status.warningReason }],
    };
  return SWITCHER_VERDICTS[status.state](status.lastError);
}

// The verdict on a pipeline's recording, which the Overview's row and the pipeline's badge
// show. Waiting (nothing to record yet) is off: the input's own verdict says why.
const RECORDING_VERDICTS: Record<
  RecordingState,
  (lastError: string | null) => InputVerdict
> = {
  recording: () => ({ status: "good", issues: [] }),
  waiting: () => ({ status: "off", issues: [] }),
  retrying: (lastError) => SWITCHER_VERDICTS.retrying(lastError),
  "disk-full": () => ({
    status: "error",
    issues: [{ severity: "error", message: "Stopped: the disk is full" }],
  }),
};

export function recordingVerdict(status: {
  state: RecordingState;
  lastError: string | null;
  warningReason?: string | null;
}): InputVerdict {
  if (status.state === "recording" && status.warningReason)
    return {
      status: "warn",
      issues: [{ severity: "warning", message: status.warningReason }],
    };
  return RECORDING_VERDICTS[status.state](status.lastError);
}

// What a verdict is when it could not be worked out: neither fine nor failed, and it
// says so, instead of taking the poll or the page down with it.
export const UNKNOWN_VERDICT: Readonly<Verdict<"warn">> = {
  status: "warn",
  issues: [
    { severity: "warning", message: "The status could not be worked out." },
  ],
};

const unknown = (): Verdict<"warn"> => ({
  status: "warn",
  issues: [...UNKNOWN_VERDICT.issues],
});

// A verdict for every pipeline and every output in `source`. One that cannot be worked
// out (malformed data) gets UNKNOWN_VERDICT and is passed to `onError`; the others are
// not affected.
export function buildHealthVerdicts(
  source: VerdictSource,
  onError: (
    what: "input" | "output",
    id: string,
    err: unknown,
  ) => void = () => {},
): HealthVerdicts {
  const outputsOf = outputsByPipeline(source.outputs);
  const verdicts: HealthVerdicts = {
    inputs: {},
    outputs: {},
    backupInputs: {},
  };

  for (const pipeline of source.pipelines) {
    const health = source.health[String(pipeline.id)];
    const outputs = outputsOf.get(pipeline.id) ?? [];
    const input = { connected: health?.input.connected ?? false };

    try {
      verdicts.inputs[pipeline.id] = inputHealth(
        toInputStatusEntry(health?.input),
        health?.alerts ?? [],
      );
    } catch (err) {
      onError("input", String(pipeline.id), err);
      verdicts.inputs[pipeline.id] = unknown();
    }

    // A pipeline with backup the poll has not seen yet has no `inputs` block: both inputs are
    // off, as the plain input of a new pipeline is.
    if (health?.inputs || pipeline.backup) {
      try {
        verdicts.backupInputs[pipeline.id] = {
          main: inputHealth(toInputStatusEntry(health?.inputs?.main.input), []),
          backup: inputHealth(
            toInputStatusEntry(health?.inputs?.backup.input),
            [],
          ),
        };
      } catch (err) {
        onError("input", String(pipeline.id), err);
        verdicts.backupInputs[pipeline.id] = {
          main: unknown(),
          backup: unknown(),
        };
      }
    }

    let views;
    try {
      views = buildOutputViews(outputs, health?.outputs, health?.sharedEncodes);
    } catch (err) {
      // The pipeline's outputs could not even be read: each is unknown.
      for (const output of outputs) {
        onError("output", String(output.id), err);
        verdicts.outputs[output.id] = unknown();
      }
      continue;
    }
    for (const view of views) {
      try {
        const verdict: OutputVerdict = outputHealth(view, input);
        if (view.isSharedEncode)
          verdict.withoutInput = outputHealth(view, input, false);
        verdicts.outputs[view.id] = verdict;
      } catch (err) {
        onError("output", view.id, err);
        verdicts.outputs[view.id] = unknown();
      }
    }
  }
  return verdicts;
}
