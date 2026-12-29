// A Job's id names its owner and its subject (ADR 0010): `output:<outputId>` for an
// output's FFmpeg. History rows and diagnostics are keyed by it. Each owner registers
// with the runner under its prefix.
export const OUTPUT_JOB_PREFIX = "output:";
export const ENCODE_JOB_PREFIX = "encode:";
export const SWITCHER_JOB_PREFIX = "switcher:";
export const RECORDING_JOB_PREFIX = "recording:";

export function outputJobId(outputId: number): string {
  return `${OUTPUT_JOB_PREFIX}${outputId}`;
}

export function outputIdOf(jobId: string): number {
  return Number(jobId.slice(OUTPUT_JOB_PREFIX.length));
}

// A shared encode's Job: `encode:<pipelineId>:<recipe key>`, the key being
// `<video>_a<audio>` (utils/renditions.ts). The shared encode's own id, the one the
// API and the dashboard use, is the part after `encode:`.
export function encodeJobId(encodeId: string): string {
  return `${ENCODE_JOB_PREFIX}${encodeId}`;
}

export function encodeIdOf(jobId: string): string {
  return jobId.slice(ENCODE_JOB_PREFIX.length);
}

// The History rows of every shared encode of one pipeline start with this.
export function pipelineEncodeJobIdPrefix(pipelineId: number): string {
  return `encode:${pipelineId}:`;
}

// A pipeline's Switcher Job: `switcher:<pipelineId>`. One per pipeline, so its
// History is deleted by the exact id (a prefix would match pipeline 30 for 3).
export function switcherJobId(pipelineId: number): string {
  return `${SWITCHER_JOB_PREFIX}${pipelineId}`;
}

export function switcherPipelineIdOf(jobId: string): number {
  return Number(jobId.slice(SWITCHER_JOB_PREFIX.length));
}

// A pipeline's recording Job: `recording:<pipelineId>`. One per pipeline, like the Switcher's.
export function recordingJobId(pipelineId: number): string {
  return `${RECORDING_JOB_PREFIX}${pipelineId}`;
}

export function recordingPipelineIdOf(jobId: string): number {
  return Number(jobId.slice(RECORDING_JOB_PREFIX.length));
}
