import type { PipelineGroup } from '../types.ts';

// The sidebar's order: the groups by position, each with its pipelines in the order given
// (the dragged order), then the pipelines in no group. A pipeline whose group no longer
// exists (deleted in another session) counts as in no group. The sidebar and every
// dropdown that lists pipelines take their order from here, so they cannot differ.
export interface PipelineSections<T> {
    groups: { group: PipelineGroup; pipelines: T[] }[];
    ungrouped: T[];
}

export function pipelineSections<T extends { groupId: number | null }>(
    pipelines: readonly T[],
    groups: readonly PipelineGroup[],
): PipelineSections<T> {
    const ordered = [...groups].sort((a, b) => a.position - b.position);
    const known = new Map(ordered.map((group) => [group.id, { group, pipelines: [] as T[] }]));
    const ungrouped: T[] = [];
    for (const pipeline of pipelines) {
        const section = pipeline.groupId === null ? undefined : known.get(pipeline.groupId);
        (section ? section.pipelines : ungrouped).push(pipeline);
    }
    return { groups: ordered.map((group) => known.get(group.id)!), ungrouped };
}
