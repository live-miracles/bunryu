import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { pipelineSections } from '../public/ts/core/pipeline-sections.ts';

const group = (id: number, position: number) => ({ id, name: `G${id}`, position });
const pipe = (id: string, groupId: number | null) => ({ id, groupId });

describe('pipelineSections: the sidebar order', () => {
    test('groups by position, each with its pipelines in the order given, then the ungrouped', () => {
        const { groups, ungrouped } = pipelineSections(
            [pipe('a', null), pipe('b', 2), pipe('c', 1), pipe('d', 2), pipe('e', null)],
            [group(1, 1), group(2, 0)],
        );

        assert.deepEqual(
            groups.map((s) => [s.group.id, s.pipelines.map((p) => p.id)]),
            [
                [2, ['b', 'd']],
                [1, ['c']],
            ],
        );
        assert.deepEqual(
            ungrouped.map((p) => p.id),
            ['a', 'e'],
        );
    });

    test('a pipeline whose group no longer exists is ungrouped, and an empty group is kept', () => {
        const { groups, ungrouped } = pipelineSections([pipe('a', 9)], [group(1, 0)]);

        assert.deepEqual(
            groups.map((s) => [s.group.id, s.pipelines.length]),
            [[1, 0]],
        );
        assert.deepEqual(
            ungrouped.map((p) => p.id),
            ['a'],
        );
    });
});
