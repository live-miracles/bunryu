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
