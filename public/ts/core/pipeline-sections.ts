import type { PipelineGroup } from "../types.ts";

// The sidebar's order: the groups, each with its pipelines, both in the order given (the
// dragged order, as the server lists them), then the pipelines in no group. A pipeline whose
// group no longer exists (deleted in another session) counts as in no group. The sidebar, the
// Status view and every dropdown that lists pipelines take their order from here, so they
// cannot differ.
export interface PipelineSections<T> {
  groups: { group: PipelineGroup; pipelines: T[] }[];
  ungrouped: T[];
}

export function pipelineSections<T extends { groupId: number | null }>(
  pipelines: readonly T[],
  groups: readonly PipelineGroup[],
): PipelineSections<T> {
  const sections = groups.map((group) => ({ group, pipelines: [] as T[] }));
  const known = new Map(sections.map((s) => [s.group.id, s]));
  const ungrouped: T[] = [];
  for (const pipeline of pipelines) {
    const section =
      pipeline.groupId === null ? undefined : known.get(pipeline.groupId);
    (section ? section.pipelines : ungrouped).push(pipeline);
  }
  return { groups: sections, ungrouped };
}
