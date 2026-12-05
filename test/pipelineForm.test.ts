import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// The parts of a DOM element the dashboard code touches; a test adds the others it needs.
interface FakeElement {
    value: string;
    textContent: string;
    innerHTML: string;
    disabled: boolean;
    title: string;
    classList: {
        add(c: string): unknown;
        remove(c: string): unknown;
        toggle(c: string, force?: boolean): unknown;
        contains(c: string): boolean;
    };
    close?: () => void;
    showModal?: () => unknown;
    focus?: () => void;
}

function fakeElement(value = ''): FakeElement {
    const classes = new Set<string>();
    return {
        value,
        textContent: '',
        innerHTML: '',
        disabled: false,
        title: '',
        classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
            contains: (c) => classes.has(c),
        },
    };
}

// The page's document, window and fetch are replaced by fakes, set through this untyped view.
const globals = globalThis as unknown as Record<string, unknown>;
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('the Add Pipeline form', () => {
    let elements: Record<string, FakeElement>;
    let requests: { url: string; method: string; body: unknown }[];
    let urlParams: string[];
    let refused: boolean;
    let modalOpened: number;
    let modalClosed: number;
    const realDocument = globals.document;
    const realFetch = globals.fetch;
    const realWindow = globals.window;

    const toast = () => elements['error-msg'].textContent;
    const editor = () =>
        require('../public/ts/features/editor.ts') as typeof import('../public/ts/features/editor.ts');

    beforeEach(() => {
        elements = {
            'pipe-id-input': fakeElement('7'),
            'pipe-name-input': Object.assign(fakeElement('Leftover'), { focus() {} }),
            'pipe-modal-title': fakeElement(),
            'pipe-key-select': fakeElement(),
            'pipe-group-select': fakeElement(),
            'error-msg': fakeElement(),
            'error-alert': fakeElement(),
        };
        elements['error-alert'].classList.add('hidden');
        modalOpened = 0;
        modalClosed = 0;
        elements['edit-pipe-modal'] = Object.assign(fakeElement(), {
            showModal: () => modalOpened++,
            close: () => modalClosed++,
        });
        globals.document = {
            getElementById: (id: string) => elements[id] ?? null,
            querySelectorAll: () => [],
            querySelector: () => null,
            addEventListener() {},
            title: '',
        };
        urlParams = [];
        globals.window = {
            location: { search: '', href: 'http://localhost/' },
            history: {
                replaceState: (_s: unknown, _t: string, url: URL) => urlParams.push(url.search),
            },
            addEventListener() {},
        };
        requests = [];
        refused = false;
        // Only the pipeline saves are answered; the refresh after one never settles.
        globals.fetch = (url: unknown, opts: { method?: string; body?: string }) => {
            const path = String(url);
            if (opts.method !== 'POST' || !/^\/api\/pipelines(\/\d+)?$/.test(path)) {
                return new Promise(() => {});
            }
            requests.push({ url: path, method: 'POST', body: JSON.parse(opts.body ?? '{}') });
            if (refused) {
                return Promise.resolve({
                    ok: false,
                    status: 409,
                    json: async () => ({ error: 'A pipeline named "Stage" already exists' }),
                });
            }
            return Promise.resolve({ ok: true, status: 201, json: async () => ({ id: 12 }) });
        };
        const { state } =
            require('../public/ts/core/state.ts') as typeof import('../public/ts/core/state.ts');
        state.streamKeys = [
            { id: 31, slot: 3, key: 'key03_abcdef' },
            { id: 11, slot: 1, key: 'key01_abcdef' },
            { id: 21, slot: 2, key: 'key02_abcdef' },
        ];
        state.pipelines = [{ id: '1', streamKeyId: 11 }] as typeof state.pipelines;
        state.config.groups = [{ id: 5, name: 'Main', position: 0 }];
    });

    afterEach(() => {
        globals.document = realDocument;
        globals.fetch = realFetch;
        globals.window = realWindow;
    });

    test('the + button opens an empty form on the next free stream key, with no group', () => {
        editor().openAddPipeline();

        assert.equal(modalOpened, 1);
        assert.equal(elements['pipe-modal-title'].textContent, 'Add Pipeline');
        assert.equal(elements['pipe-id-input'].value, '');
        assert.equal(elements['pipe-name-input'].value, '');
        // Slot 1 is in use, so the lowest free slot (2) is selected.
        assert.match(elements['pipe-key-select'].innerHTML, /value="21" selected/);
        assert.doesNotMatch(elements['pipe-key-select'].innerHTML, /value="11" selected/);
        assert.match(elements['pipe-group-select'].innerHTML, /value="" selected/);
        assert.equal(elements['pipe-key-select'].disabled, false);
        assert.equal(requests.length, 0);
    });

    test('with every key taken the form starts on the first key', () => {
        const { state } =
            require('../public/ts/core/state.ts') as typeof import('../public/ts/core/state.ts');
        state.pipelines = [
            { id: '1', streamKeyId: 11 },
            { id: '2', streamKeyId: 21 },
            { id: '3', streamKeyId: 31 },
        ] as typeof state.pipelines;

        editor().openAddPipeline();

        assert.match(elements['pipe-key-select'].innerHTML, /value="11" selected/);
    });

    test('Save creates the pipeline with the name, key and group, selects it and closes the form', async () => {
        editor().openAddPipeline();
        elements['pipe-name-input'].value = '  Stage ';
        elements['pipe-key-select'].value = '21';
        elements['pipe-group-select'].value = '5';

        void editor().submitPipelineForm();
        await settle();

        assert.deepEqual(requests, [
            {
                url: '/api/pipelines',
                method: 'POST',
                body: { name: 'Stage', streamKeyId: 21, groupId: 5 },
            },
        ]);
        assert.deepEqual(urlParams, ['?p=12']);
        assert.equal(modalClosed, 1);
    });

    test('a blank name is marked and nothing is created', async () => {
        editor().openAddPipeline();
        elements['pipe-name-input'].value = '   ';

        await editor().submitPipelineForm();

        assert.ok(elements['pipe-name-input'].classList.contains('input-error'));
        assert.deepEqual(requests, []);
        assert.equal(modalClosed, 0);
    });

    test("the server's refusal is shown and the form stays open for another name", async () => {
        editor().openAddPipeline();
        elements['pipe-name-input'].value = 'Stage';
        elements['pipe-key-select'].value = '21';
        refused = true;

        await editor().submitPipelineForm();

        assert.equal(toast(), 'A pipeline named "Stage" already exists');
        assert.equal(modalClosed, 0);
        assert.deepEqual(urlParams, []);
    });

    test('Save on an opened pipeline still edits it instead of creating one', async () => {
        const { state } =
            require('../public/ts/core/state.ts') as typeof import('../public/ts/core/state.ts');
        state.pipelines = [
            { id: '7', name: 'Hall', streamKeyId: 11, groupId: null, outs: [], renditions: [] },
        ] as unknown as typeof state.pipelines;
        editor().openEditPipeline('7');
        assert.equal(elements['pipe-modal-title'].textContent, 'Edit Pipeline');
        elements['pipe-name-input'].value = 'Hall 2';
        elements['pipe-key-select'].value = '11';
        elements['pipe-group-select'].value = '';

        void editor().submitPipelineForm();
        await settle();

        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, '/api/pipelines/7');
        assert.equal(modalClosed, 1);
    });

    describe('pipeline dropdowns follow the sidebar', () => {
        const views = () =>
            [
                { id: '1', name: 'Spare', groupId: null },
                { id: '2', name: 'Hall', groupId: 6 },
                { id: '3', name: 'Stage', groupId: 5 },
                { id: '4', name: 'Aisle', groupId: 6 },
            ] as unknown as import('../public/ts/types.ts').PipelineView[];
        const labels = (html: string) =>
            [...html.matchAll(/<optgroup label="([^"]*)"|>([^<]+)<\/option>/g)].map(
                (m) => m[1] ?? m[2],
            );
        const render = () =>
            editor().pipelineOptionsHtml(
                views(),
                (p) => `<option value="${p.id}">${p.name}</option>`,
            );

        test('under a heading per group in group order, pipelines in their order, the ungrouped last', () => {
            const { state } =
                require('../public/ts/core/state.ts') as typeof import('../public/ts/core/state.ts');
            state.config.groups = [
                { id: 6, name: 'Backup', position: 0 },
                { id: 5, name: 'Main', position: 1 },
            ];

            assert.deepEqual(labels(render()), [
                'Backup',
                'Hall',
                'Aisle',
                'Main',
                'Stage',
                'No Group',
                'Spare',
            ]);
        });

        test('a group with no pipelines gets no heading', () => {
            const { state } =
                require('../public/ts/core/state.ts') as typeof import('../public/ts/core/state.ts');
            state.config.groups = [
                { id: 7, name: 'Empty', position: 0 },
                { id: 5, name: 'Main', position: 1 },
            ];

            assert.ok(!labels(render()).includes('Empty'));
        });

        test('with no groups in use the list stays flat, in the order given', () => {
            const { state } =
                require('../public/ts/core/state.ts') as typeof import('../public/ts/core/state.ts');
            state.config.groups = [];

            const html = render();
            assert.doesNotMatch(html, /optgroup/);
            assert.deepEqual(labels(html), ['Spare', 'Hall', 'Stage', 'Aisle']);
        });
    });
});
