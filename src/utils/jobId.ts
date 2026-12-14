// A Job's id names its owner and its subject (ADR 0010): `output:<outputId>` for an
// output's FFmpeg. History rows and diagnostics are keyed by it.
export function outputJobId(outputId: string): string {
  return `output:${outputId}`;
}

// The History rows of every output of one pipeline start with this; output ids are
// `<pipelineId>-<seq>`, so pipeline 1 does not match pipeline 12.
export function pipelineOutputJobIdPrefix(pipelineId: number): string {
  return `output:${pipelineId}-`;
}

// A shared encode's Job: `encode:<pipelineId>:<recipe key>`, the key being
// `<video>_a<audio>` (utils/renditions.ts). The shared encode's own id, the one the
// API and the dashboard use, is the part after `encode:`.
export function encodeJobId(encodeId: string): string {
  return `encode:${encodeId}`;
}

export function encodeIdOf(jobId: string): string {
  return jobId.slice("encode:".length);
}

// The History rows of every shared encode of one pipeline start with this.
export function pipelineEncodeJobIdPrefix(pipelineId: number): string {
  return `encode:${pipelineId}:`;
}

// A pipeline's Switcher Job: `switcher:<pipelineId>`. One per pipeline, so its
// History is deleted by the exact id (a prefix would match pipeline 30 for 3).
export function switcherJobId(pipelineId: number): string {
  return `switcher:${pipelineId}`;
}
