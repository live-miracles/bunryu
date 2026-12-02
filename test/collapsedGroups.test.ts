import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { freshImport } from './helpers/freshImport.ts';

const KEY = 'bunryu.collapsedGroups';

// state.ts reads localStorage when it is first loaded, so each test installs a
// fake storage and loads a fresh copy of the module.
type StateModule = typeof import('../public/ts/core/state.ts');

// The dashboard only calls getItem and setItem.
function fakeStorage(impl: Pick<Storage, 'getItem' | 'setItem'>): Storage {
    return impl as unknown as Storage;
}

async function loadState(stored?: string) {
    const store = new Map<string, string>(stored === undefined ? [] : [[KEY, stored]]);
    global.localStorage = fakeStorage({
        getItem: (k) => (store.has(k) ? (store.get(k) ?? null) : null),
        setItem: (k, v) => {
            store.set(k, v);
        },
    });
    return {
        ...(await freshImport<StateModule>('../public/ts/core/state.ts', import.meta.url)),
        store,
    };
}

describe('collapsed pipeline groups', () => {
    beforeEach(() => {
        Reflect.deleteProperty(global, 'localStorage');
    });

    test('start expanded when nothing is stored', async () => {
        assert.equal(await (await loadState()).state.collapsedGroupIds.size, 0);
    });

    test('are restored after a reload', async () => {
        const first = await loadState();
        first.state.collapsedGroupIds.add(3);
        first.state.collapsedGroupIds.add(7);
        first.saveCollapsedGroups();

        const second = await loadState(first.store.get(KEY));
        assert.deepEqual([...second.state.collapsedGroupIds], [3, 7]);
    });

    test('ignore a corrupt stored value', async () => {
        assert.equal(await (await loadState('{not json')).state.collapsedGroupIds.size, 0);
        assert.equal(await (await loadState('{"a":1}')).state.collapsedGroupIds.size, 0);
        assert.deepEqual(
            [...(await (await loadState('[1,"x",null,2.5,4]')).state.collapsedGroupIds)],
            [1, 4],
        );
    });

    test('survive blocked storage', async () => {
        const { state, saveCollapsedGroups } = await loadState();
        global.localStorage = fakeStorage({
            getItem: () => {
                throw new Error('blocked');
            },
            setItem: () => {
                throw new Error('blocked');
            },
        });
        state.collapsedGroupIds.add(1);
        assert.doesNotThrow(saveCollapsedGroups);
        assert.equal(
            (
                await freshImport<typeof import('../public/ts/core/state.ts')>(
                    '../public/ts/core/state.ts',
                    import.meta.url,
                )
            ).state.collapsedGroupIds.size,
            0,
        );
    });
});
