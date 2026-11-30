import { after, describe, test, beforeEach, afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isProbeUsable, type HealthService, type HealthSnapshot } from '../src/services/health';
import type { Db, Output, Pipeline } from '../src/types';
import type { OutputService } from '../src/services/outputs';
import type {
    SrtRelayInputStatus,
    SrtRelayLegStatus,
    SrtRelayOutputStatus,
    SrtRelayService,
    SrtRelayStreamStatus,
} from '../src/services/srtRelay';
import type { InputProtocol, InputState } from '../src/services/inputState';
import type { DiagnosticsLogger } from '../src/utils/diagnostics';
import type { SrsApi } from '../src/utils/srs';
import type { HealthVerdicts } from '../src/utils/healthVerdicts';
import { dispatch } from './helpers/http';

describe('health media probe validation', () => {
    test('accepts video with codec and dimensions', () => {
        assert.equal(
            isProbeUsable({
                video: {
                    codec: 'h264',
                    width: 1920,
                    height: 1080,
                    fps: 50,
                    profile: 'Main',
                    level: '4.2',
                    fieldOrder: 'progressive',
                },
                audio: null,
                audioTracks: [],
            }),
            true,
        );
    });

    test('rejects missing or dimensionless video', () => {
        assert.equal(isProbeUsable(null), false);
        assert.equal(isProbeUsable({ video: null, audio: null, audioTracks: [] }), false);
        assert.equal(
            isProbeUsable({
                video: {
                    codec: 'h264',
                    width: 0,
                    height: 0,
                    fps: null,
                    profile: '',
                    level: '',
                    fieldOrder: null,
                },
                audio: null,
                audioTracks: [],
            }),
            false,
        );
    });
});

// ── createHealthService poll orchestration ─────────────

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunryu-health-'));
const originalCwd = process.cwd();

after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
});

function sleep(ms: number) {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// What GET /api/health serves: the snapshot plus the verdicts of every input and output.
type HealthResponse = HealthSnapshot & { verdicts: HealthVerdicts };

function getSnapshot(app: object): Promise<HealthResponse> {
    return dispatch(app, 'GET', '/api/health').then((res) => res.body);
}

function jsonResponse(body: unknown, ok = true, status = 200) {
    return { ok, status, json: async () => body };
}

// SRS as the health poll sees it: the streams and clients it has, or an Error to make that
// call fail. A function is asked again at every poll, so SRS can change between polls.
// `kicks` records the clients the poll disconnected; `kick` can return an Error to refuse.
function fakeSrs({
    streams = [],
    clients = [],
    kick,
}: { streams?: unknown; clients?: unknown; kick?: (id: string) => unknown } = {}) {
    const answer = (value: unknown) => async () => {
        const current = typeof value === 'function' ? value() : value;
        if (current instanceof Error) throw current;
        return current;
    };
    const kicks: string[] = [];
    return {
        streams: answer(streams),
        clients: answer(clients),
        kicks,
        async kick(id: string) {
            kicks.push(id);
            const result = kick?.(id);
            if (result instanceof Error) throw result;
        },
    } as unknown as SrsApi & { kicks: string[] };
}

// A diagnostics event has whatever fields the code under test logged, and the tests read
// them by name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DiagEvent = { event: string; [field: string]: any };

interface FakeLogRow {
    id: number;
    pipelineId: number;
    event: string;
    message: string;
}

// The pipelines and outputs are partial rows: a test gives only the fields its scenario reads.
function makeFakeDb(pipelines: Array<Partial<Pipeline>>, outputs: Array<Partial<Output>> = []) {
    const logs: FakeLogRow[] = [];
    const db = {
        logs,
        appendLogThrows: false,
        getConfigRev: () => 1,
        listPipelines: () => pipelines,
        listOutputs: () => outputs,
        appendPipelineLog(pipelineId: number, event: string, message: string) {
            if (this.appendLogThrows) throw new Error('db busy');
            logs.push({ id: logs.length + 1, pipelineId, event, message });
            return logs.length;
        },
        updatePipelineLog(pipelineId: number, id: number, message: string) {
            const row = logs.find((l) => l.id === id && l.pipelineId === pipelineId);
            if (row) row.message = message;
            return !!row;
        },
    };
    return db as unknown as Db & { logs: FakeLogRow[]; appendLogThrows: boolean };
}

type FakeDb = ReturnType<typeof makeFakeDb>;

function makeFakeOutputService() {
    const restarts: Array<{ pipelineId: number; staggerBase: number | undefined }> = [];
    const formatRestarts: Array<{ pipelineId: number; why: string; startedBeforeMs: number }> = [];
    return {
        restarts,
        getStats: () => ({
            status: 'stopped',
            pid: null,
            bitrateKbps: null,
            startedAtMs: null,
            failures: 0,
            warningReason: null,
            memoryUsageBytes: null,
            memoryLimitBytes: null,
            cpuPercent: null,
        }),
        restartPipelineOutputs(pipelineId: number, staggerBase?: number) {
            restarts.push({ pipelineId, staggerBase });
            return 0;
        },
        formatRestarts,
        restartRunningOutputs(pipelineId: number, why: string, startedBeforeMs: number) {
            formatRestarts.push({ pipelineId, why, startedBeforeMs });
            return 3;
        },
        takeInputFault: () => false,
    } as unknown as OutputService & {
        restarts: typeof restarts;
        formatRestarts: typeof formatRestarts;
    };
}

function makeFakeSrtRelay(): SrtRelayService {
    return {
        getStats: () => ({ status: 'stopped', lastError: null }),
        getStreamStatus: () => makeBondingStatus({ inputActive: false }),
    } as unknown as SrtRelayService;
}

// The SRS/relay rows of the Server events table, without any host resource rows a
// real /proc reading on the machine running the tests could add.
function srsServiceEvents(service: HealthService) {
    return service.getSrsEvents().filter((e) => e.source !== 'host');
}

function makeDiagnosticsSpy() {
    const events: DiagEvent[] = [];
    return {
        events,
        event(event: string, fields: Record<string, unknown> = {}) {
            events.push({ event, ...fields });
        },
        close() {},
    } as unknown as DiagnosticsLogger & { events: typeof events };
}

// Fills in the full SrtRelayStreamStatus shape (see src/services/srtRelay.ts)
// so tests only need to specify the fields a given scenario cares about.
type BondingOverrides = Partial<Omit<SrtRelayStreamStatus, 'input' | 'output'>> & {
    input?: Partial<SrtRelayInputStatus>;
    output?: Partial<SrtRelayOutputStatus>;
};

function makeBondingStatus(overrides: BondingOverrides = {}): SrtRelayStreamStatus {
    const { input: inputOverrides, output: outputOverrides, ...rest } = overrides;
    return {
        inputActive: true,
        outputConnected: true,
        retryFailures: 0,
        forwardedPackets: 0,
        forwardedBytes: 0,
        lastPacketAt: null,
        lastInputPacketAt: null,
        lastErrorAt: null,
        lastError: null,
        ...rest,
        input: {
            bonded: true,
            peer: null,
            recvPacketsTotal: 0,
            recvUniquePacketsTotal: 0,
            recvLossTotal: 0,
            recvDropTotal: 0,
            retransTotal: 0,
            rttMs: null,
            latencyMs: 100,
            bandwidthMbps: null,
            recvRateMbps: null,
            belatedTotal: 0,
            belatedAvgMs: null,
            undecryptTotal: null,
            reorderDistance: null,
            rcvBufMs: null,
            legs: [],
            ...inputOverrides,
        },
        output: {
            sentPacketsTotal: 0,
            sendLossTotal: 0,
            sendDropTotal: 0,
            retransTotal: 0,
            rttMs: null,
            latencyMs: null,
            bandwidthMbps: null,
            sendRateMbps: null,
            undecryptTotal: null,
            sndBufMs: null,
            ...outputOverrides,
        },
    };
}

function makeLeg(overrides: Partial<SrtRelayLegStatus> = {}): SrtRelayLegStatus {
    return {
        ip: '203.0.113.10',
        port: 10081,
        state: 'running',
        rttMs: 5,
        latencyMs: 100,
        recvPacketsTotal: 0,
        recvUniquePacketsTotal: 0,
        recvLossTotal: 0,
        recvDropTotal: 0,
        retransTotal: 0,
        bandwidthMbps: 10,
        recvRateMbps: 1,
        belatedTotal: 0,
        belatedAvgMs: 0,
        undecryptTotal: 0,
        reorderDistance: 0,
        rcvBufMs: 100,
        ...overrides,
    };
}

// A relay double whose getStreamStatus() result the test can swap out between
// polls to simulate the bonded relay's stats changing over time.
function makeFakeSrtRelayMutable(initialStatus: SrtRelayStreamStatus) {
    let status = initialStatus;
    return {
        setStatus(next: SrtRelayStreamStatus) {
            status = next;
        },
        getStats: () => ({ status: 'running', lastError: null }),
        getStreamStatus: () => status,
    } as unknown as SrtRelayService & { setStatus(next: SrtRelayStreamStatus): void };
}

async function tickPoll(t: TestContext, ms = 5000) {
    t.mock.timers.tick(ms);
    await sleep(20);
}

function makeFakeInputState() {
    const live = new Map<number, boolean>();
    const protocol = new Map<number, InputProtocol>();
    const inputState = {
        setSrsReachable() {},
        setPipelineState(id: number, isLive: boolean, proto: InputProtocol | null) {
            live.set(id, isLive);
            if (proto) protocol.set(id, proto);
            else protocol.delete(id);
        },
        setInputResolution() {},
        clearPipeline(id: number) {
            live.delete(id);
            protocol.delete(id);
        },
        keepOnly(ids: Set<number>) {
            for (const id of [...live.keys()]) {
                if (!ids.has(id)) this.clearPipeline(id);
            }
        },
        isLive: (id: number) => live.get(id) ?? false,
        getProtocol: (id: number) => protocol.get(id) ?? null,
    };
    return inputState as unknown as InputState;
}

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

// loadHealthService() has replaced execFile with a mock; a test re-scripts it here.
function mockExecFile(
    implementation: (
        command: string,
        args: string[],
        options: unknown,
        callback: ExecFileCallback,
    ) => unknown,
) {
    (
        childProcess.execFile as unknown as {
            mock: { mockImplementation(fn: typeof implementation): void };
        }
    ).mock.mockImplementation(implementation);
}

function loadHealthService(t: TestContext) {
    fs.writeFileSync(
        path.join(tempDir, 'bunryu.json'),
        JSON.stringify(
            {
                port: 8080,
                database_path: './db.sqlite',
                srs_config_path: './srs.conf',
                ffmpeg_path: 'ffmpeg',
                ffprobe_path: 'ffprobe',
            },
            null,
            4,
        ),
        'utf8',
    );
    fs.writeFileSync(
        path.join(tempDir, 'srs.conf'),
        'listen 1935;\nhttp_api {\n    listen 1985;\n}\n',
        'utf8',
    );
    // No pipeline in these tests reaches the ffprobe-scheduling branch with a
    // real url unless explicitly connected+protocol'd; guard it anyway so a
    // real ffprobe binary is never shelled out to during this suite.
    t.mock.method(
        childProcess,
        'execFile',
        (_cmd: string, _args: string[], _opts: unknown, cb: (...args: unknown[]) => void) => {
            queueMicrotask(() => cb(new Error('ffprobe disabled in test'), '', ''));
        },
    );
    delete require.cache[require.resolve('../src/services/health')];
    delete require.cache[require.resolve('../src/services/hostMonitor')];
    delete require.cache[require.resolve('../src/utils/srsConfig')];
    return (require('../src/services/health') as typeof import('../src/services/health'))
        .createHealthService;
}

describe('createHealthService poll orchestration', () => {
    beforeEach(() => {
        process.chdir(tempDir);
    });

    afterEach(() => {
        process.chdir(originalCwd);
        delete require.cache[require.resolve('../src/services/health')];
        delete require.cache[require.resolve('../src/services/hostMonitor')];
        delete require.cache[require.resolve('../src/utils/appConfig')];
        delete require.cache[require.resolve('../src/utils/srsConfig')];
    });

    test('marks srsReachable false and logs a down event when the streams fetch rejects', async (t) => {
        const down = new Error('ECONNREFUSED');
        const createHealthService = loadHealthService(t);
        const db = makeFakeDb([]);
        const service = createHealthService(
            db,
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            undefined,
            undefined,
            fakeSrs({ streams: down, clients: down }),
        );
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);

        const snapshot = await getSnapshot(app);
        assert.equal(snapshot.srsReachable, false);
        const events = srsServiceEvents(service);
        assert.equal(events.length, 1);
        assert.equal(events[0].source, 'srs');
        assert.equal(events[0].type, 'problem');
        assert.match(events[0].message, /ECONNREFUSED/);

        service.shutdown();
    });

    test('/api/health carries a verdict for every saved input and output, worked out when asked', async (t) => {
        t.mock.method(console, 'error', () => {});
        const createHealthService = loadHealthService(t);
        const outputs: Array<Partial<Output>> = [
            {
                id: '1-1',
                pipelineId: 1,
                seq: 1,
                name: 'YouTube',
                desiredState: 'stopped',
                videoEncoding: 'copy',
                url: 'rtmp://a.example/live/key',
                audioEncoding: 'copy',
                lastError: null,
                hasErrorHistory: false,
            },
        ];
        const db = makeFakeDb(
            [{ id: 1, name: 'Hindi', streamKey: 'key01_a', streamKeyId: 1, groupId: null }],
            outputs,
        );
        const diagnostics = makeDiagnosticsSpy();
        const service = createHealthService(
            db,
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
            undefined,
            fakeSrs(),
        );
        const app = express();
        service.registerRoutes(app);
        service.start();
        await sleep(20);

        let { verdicts } = await getSnapshot(app);
        assert.deepEqual(verdicts.inputs[1], { status: 'off', issues: [] });
        assert.deepEqual(verdicts.outputs['1-1'], { status: 'off', issues: [] });

        // The operator starts the output: its verdict follows at once, not at the next poll.
        outputs[0].desiredState = 'running';
        ({ verdicts } = await getSnapshot(app));
        assert.equal(verdicts.outputs['1-1'].status, 'warn');
        assert.match(verdicts.outputs['1-1'].issues[0].message, /waiting to start/);

        // A database that cannot be read leaves the response without verdicts, not failed.
        db.listOutputs = () => {
            throw new Error('database is locked');
        };
        const snapshot = await getSnapshot(app);
        assert.deepEqual(snapshot.verdicts, { inputs: {}, outputs: {} });
        assert.equal(typeof snapshot.srsReachable, 'boolean');
        const failed = diagnostics.events.find((e) => e.event === 'status-verdict-failed');
        assert.ok(failed);
        assert.match(failed.error, /database is locked/);

        service.shutdown();
    });

    test('a poll that throws is recorded and does not reject unhandled', async (t) => {
        t.mock.method(globalThis, 'fetch', async () => {
            throw new Error('ECONNREFUSED');
        });
        const createHealthService = loadHealthService(t);
        const db = makeFakeDb([]);
        db.listPipelines = () => {
            throw new Error('database is locked');
        };
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        t.after(() => process.off('unhandledRejection', onUnhandled));
        const events: DiagEvent[] = [];
        const service = createHealthService(
            db,
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            { event: (event, fields) => events.push({ event, ...fields }), close: async () => {} },
        );

        service.start();
        await sleep(20);
        service.shutdown();

        assert.deepEqual(unhandled, []);
        const failed = events.find((e) => e.event === 'health-poll-failed');
        assert.ok(failed, 'expected a health-poll-failed diagnostics event');
        assert.match(failed.error, /database is locked/);
    });

    test('hands each snapshot to its listeners, and a listener that throws does not stop the poll', async (t) => {
        t.mock.method(globalThis, 'fetch', async () => {
            throw new Error('ECONNREFUSED');
        });
        const createHealthService = loadHealthService(t);
        const events: DiagEvent[] = [];
        const service = createHealthService(
            makeFakeDb([]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            { event: (event, fields) => events.push({ event, ...fields }), close: async () => {} },
        );
        const seen: HealthSnapshot[] = [];
        service.onSnapshot((snapshot) => seen.push(snapshot));
        service.onSnapshot(() => {
            throw new Error('listener bug');
        });
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);
        service.shutdown();

        assert.equal(seen.length, 1);
        assert.equal(seen[0], service.getSnapshot());
        // The response is the snapshot plus the verdicts worked out when it is asked for.
        const { verdicts, ...served } = await getSnapshot(app);
        assert.deepEqual(served, JSON.parse(JSON.stringify(seen[0])));
        assert.deepEqual(verdicts, { inputs: {}, outputs: {} });
        const failed = events.filter((e) => e.event === 'health-snapshot-listener-failed');
        assert.equal(failed.length, 1);
        assert.match(failed[0].error, /listener bug/);
    });

    test('does not log a second down event on consecutive unreachable polls', async (t) => {
        const down = new Error('down');
        const createHealthService = loadHealthService(t);
        const service = createHealthService(
            makeFakeDb([]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            undefined,
            undefined,
            fakeSrs({ streams: down, clients: down }),
        );
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);
        const snap1 = await getSnapshot(app);
        assert.equal(snap1.srsReachable, false);
        assert.equal(srsServiceEvents(service).length, 1);

        service.shutdown();
    });

    test('a malformed (non-JSON) streams response is treated as unreachable, not a crash', async (t) => {
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/')) {
                return { ok: true, status: 200, json: async () => JSON.parse('not json') };
            }
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const service = createHealthService(
            makeFakeDb([]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
        );
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);

        const snapshot = await getSnapshot(app);
        assert.equal(snapshot.srsReachable, false);

        service.shutdown();
    });

    test('a clients-endpoint failure alone does not flip srsReachable false (streams endpoint is load-bearing)', async (t) => {
        const createHealthService = loadHealthService(t);
        const service = createHealthService(
            makeFakeDb([]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            undefined,
            undefined,
            fakeSrs({ streams: [], clients: new Error('clients endpoint down') }),
        );
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);

        const snapshot = await getSnapshot(app);
        assert.equal(snapshot.srsReachable, true);

        service.shutdown();
    });

    // POLL_INTERVAL_MS (5s) is not configurable, so these two tests fake only
    // 'setInterval' to fire the second poll deterministically without a real
    // 5s wait, while leaving setTimeout/setImmediate real so the async fetch
    // chain and ffprobe scheduling underneath each poll still resolve normally.
    test('logs an up event once SRS becomes reachable again after an outage', async (t) => {
        let failing = true;
        const down = new Error('down');
        const createHealthService = loadHealthService(t);
        const service = createHealthService(
            makeFakeDb([]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            undefined,
            undefined,
            fakeSrs({ streams: () => (failing ? down : []), clients: () => (failing ? down : []) }),
        );
        const app = express();
        service.registerRoutes(app);

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);
        assert.equal((await getSnapshot(app)).srsReachable, false);
        assert.equal(srsServiceEvents(service).length, 1);

        failing = false;
        t.mock.timers.tick(5000);
        await sleep(20);

        assert.equal((await getSnapshot(app)).srsReachable, true);
        const events = srsServiceEvents(service);
        assert.equal(events.length, 2);
        assert.equal(events[1].type, 'recovered');

        service.shutdown();
    });

    test('hides a pipeline as offline during an SRS outage even though it was live moments before', async (t) => {
        let reachable = true;
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const down = new Error('down');
        const liveStream = {
            id: 's1',
            name: 'key01',
            vhost: '__defaultVhost__',
            app: 'live',
            tcUrl: 'rtmp://x/live',
            live_ms: 0,
            publish: { active: true, cid: 'cid-1' },
            kbps: { recv_30s: 100, send_30s: 100 },
            clients: 1,
            frames: 0,
            recv_bytes: 0,
            send_bytes: 0,
        };
        const createHealthService = loadHealthService(t);
        const db = makeFakeDb([pipeline]);
        const service = createHealthService(
            db,
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            undefined,
            undefined,
            fakeSrs({
                streams: () => (reachable ? [liveStream] : down),
                clients: () => (reachable ? [] : down),
            }),
        );
        const app = express();
        service.registerRoutes(app);

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);
        const liveSnap = await getSnapshot(app);
        assert.equal(liveSnap.pipelines['1'].input.connected, true);
        assert.equal(liveSnap.pipelines['1'].input.live, true);
        assert.ok(db.logs.some((l) => l.event === 'online'));

        reachable = false;
        t.mock.timers.tick(5000);
        await sleep(20);

        const outageSnap = await getSnapshot(app);
        assert.equal(outageSnap.srsReachable, false);
        // Displayed state must not show a stale "green" input while SRS
        // itself is unreachable, even though the pipeline was live seconds
        // ago and no offline log entry has fired (no false transition).
        assert.equal(outageSnap.pipelines['1'].input.connected, false);
        assert.equal(outageSnap.pipelines['1'].input.live, false);
        assert.equal(
            db.logs.filter((l) => l.event === 'offline').length,
            0,
            'an SRS outage must not itself log a pipeline offline transition',
        );

        service.shutdown();
    });

    // The fault of fail-reports/2026-11-30-srs-accepts-publisher-but-serves-no-media.md, with
    // its numbers: SRS receives the stream but sends its readers only the handshake. It
    // cannot be reproduced on scripts/test-stack.sh (it needs SRS 6.0's cleanup race).
    describe('a stream SRS receives but does not serve', () => {
        const pipelines = [
            { id: 1, name: 'Track 5', streamKey: 'key11', streamKeyId: 11 },
            { id: 2, name: 'Track 6', streamKey: 'key12', streamKeyId: 12 },
        ];
        const live = (id: string, name: string, cid: string, app = 'live') => ({
            id,
            name,
            vhost: '__defaultVhost__',
            app,
            tcUrl: `rtmp://x/${app}`,
            live_ms: 0,
            publish: { active: true, cid },
            kbps: { recv_30s: 8100, send_30s: 0 },
            clients: 3,
            frames: 0,
            recv_bytes: 0,
            send_bytes: 0,
        });
        const client = (id: string, stream: string, over: Record<string, unknown> = {}) => ({
            id,
            stream,
            ip: '127.0.0.1',
            publish: false,
            type: 'rtmp-play',
            alive: 12,
            send_bytes: 4438,
            ...over,
        });
        const publisher = (id: string, stream: string) =>
            client(id, stream, { publish: true, type: 'fmle-publish', alive: 600, send_bytes: 0 });

        async function start(
            t: TestContext,
            srs: ReturnType<typeof fakeSrs>,
            outputs: Array<Partial<Output>> = [],
        ) {
            t.mock.method(console, 'warn', () => {});
            const createHealthService = loadHealthService(t);
            const db = makeFakeDb(pipelines, outputs);
            const diagnostics = makeDiagnosticsSpy();
            const service = createHealthService(
                db,
                makeFakeOutputService(),
                makeFakeSrtRelay(),
                makeFakeInputState(),
                diagnostics,
                undefined,
                srs,
            );
            const app = express();
            service.registerRoutes(app);
            t.mock.timers.enable({ apis: ['setInterval'] });
            service.start();
            await sleep(20);
            return { service, app, db, diagnostics };
        }

        test('raises the input alert and reconnects only the stuck publisher, once', async (t) => {
            let fed = false;
            const srs = fakeSrs({
                streams: [live('s11', 'key11', 'pub-11'), live('s12', 'key12', 'pub-12')],
                clients: () => [
                    publisher('pub-11', 's11'),
                    client('r1', 's11', fed ? { send_bytes: 11_600_000 } : {}),
                    client('r2', 's11'),
                    publisher('pub-12', 's12'),
                    client('r3', 's12', { send_bytes: 31_000_000 }),
                ],
            });
            const { service, app, db, diagnostics } = await start(t, srs);

            const snap = await getSnapshot(app);
            const [alert] = snap.pipelines['1'].alerts.filter(
                (a) => a.code === 'stream-not-served',
            );
            assert.equal(alert?.severity, 'error');
            assert.match(alert.message, /8\.1 Mbps.*2 readers.*being reconnected/);
            assert.ok(!snap.pipelines['2'].alerts.some((a) => a.code === 'stream-not-served'));
            assert.deepEqual(srs.kicks, ['pub-11']);
            const [event] = diagnostics.events.filter((e) => e.event === 'stream-not-served');
            assert.equal(event.pipelineId, 1);
            assert.equal(event.action, 'kick');
            assert.equal(event.kickError, null);
            assert.deepEqual(
                event.starved.map((r: { id: string }) => r.id),
                ['r1', 'r2'],
            );
            assert.match(
                db.logs.find((l) => l.event === 'stream_not_served')?.message ?? '',
                /^Input: .*reconnected its publisher \(1 of 3/,
            );

            await tickPoll(t);
            assert.deepEqual(srs.kicks, ['pub-11'], 'no second reconnect inside the interval');

            fed = true;
            await tickPoll(t);
            assert.ok(
                !(await getSnapshot(app)).pipelines['1'].alerts.some(
                    (a) => a.code === 'stream-not-served',
                ),
            );
            service.shutdown();
        });

        test('does nothing while the clients list is unavailable, and a refused reconnect is logged', async (t) => {
            let clientsDown = true;
            const srs = fakeSrs({
                streams: [live('s11', 'key11', 'pub-11')],
                clients: () =>
                    clientsDown
                        ? new Error('clients endpoint down')
                        : [publisher('pub-11', 's11'), client('r1', 's11'), client('r2', 's11')],
                kick: () => new Error('SRS clients API 404'),
            });
            const { service, app, diagnostics } = await start(t, srs);
            assert.ok(
                !(await getSnapshot(app)).pipelines['1'].alerts.some(
                    (a) => a.code === 'stream-not-served',
                ),
            );
            assert.deepEqual(srs.kicks, []);

            clientsDown = false;
            await tickPoll(t);
            assert.deepEqual(srs.kicks, ['pub-11']);
            const event = diagnostics.events.find((e) => e.event === 'stream-not-served');
            assert.equal(event?.kickError, 'SRS clients API 404');
            service.shutdown();
        });

        test("reconnects a shared encode's stuck internal stream, with no input alert", async (t) => {
            const rendition: Partial<Output> = {
                id: '1-1',
                pipelineId: 1,
                seq: 1,
                name: 'Shared encode 720p · track 0',
                desiredState: 'running',
                videoEncoding: '720p',
                audioEncoding: '0',
                url: 'rtmp://127.0.0.1:1935/internal/r1_720p_a0',
                lastError: null,
                hasErrorHistory: false,
            };
            const srs = fakeSrs({
                streams: [
                    live('s11', 'key11', 'pub-11'),
                    live('s90', 'r1_720p_a0', 'enc-1', 'internal'),
                ],
                clients: [
                    publisher('pub-11', 's11'),
                    client('enc-reader', 's11', { send_bytes: 31_000_000 }),
                    publisher('enc-1', 's90'),
                    client('o1', 's90'),
                    client('o2', 's90'),
                ],
            });
            const { service, app, db } = await start(t, srs, [rendition]);
            assert.deepEqual(srs.kicks, ['enc-1']);
            assert.ok(
                !(await getSnapshot(app)).pipelines['1'].alerts.some(
                    (a) => a.code === 'stream-not-served',
                ),
            );
            await sleep(20);
            assert.match(
                db.logs.find((l) => l.event === 'stream_not_served')?.message ?? '',
                /^Shared encode 1-1: /,
            );
            service.shutdown();
        });
    });

    test('does not crash the poll loop when appendPipelineLog throws', async (t) => {
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/')) {
                return jsonResponse({
                    code: 0,
                    streams: [
                        {
                            id: 's1',
                            name: 'key01',
                            vhost: '__defaultVhost__',
                            app: 'live',
                            tcUrl: 'rtmp://x/live',
                            live_ms: 0,
                            publish: { active: true, cid: 'cid-1' },
                            kbps: { recv_30s: 0, send_30s: 0 },
                            clients: 1,
                            frames: 0,
                            recv_bytes: 0,
                            send_bytes: 0,
                        },
                    ],
                });
            }
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const db = makeFakeDb([pipeline]);
        db.appendLogThrows = true;
        const outputService = makeFakeOutputService();
        const service = createHealthService(
            db,
            outputService,
            makeFakeSrtRelay(),
            makeFakeInputState(),
        );
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);

        const snapshot = await getSnapshot(app);
        assert.equal(snapshot.pipelines['1'].input.connected, true);
        // The pipeline just went live: restartPipelineOutputs must still have
        // been invoked even though appendPipelineLog threw.
        assert.equal(outputService.restarts.length, 1);
        assert.equal(outputService.restarts[0].pipelineId, 1);

        service.shutdown();
    });

    test('restartPipelineOutputs is invoked exactly once on the offline-to-online transition', async (t) => {
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/')) {
                return jsonResponse({
                    code: 0,
                    streams: [
                        {
                            id: 's1',
                            name: 'key01',
                            vhost: '__defaultVhost__',
                            app: 'live',
                            tcUrl: 'rtmp://x/live',
                            live_ms: 0,
                            publish: { active: true, cid: 'cid-1' },
                            kbps: { recv_30s: 0, send_30s: 0 },
                            clients: 1,
                            frames: 0,
                            recv_bytes: 0,
                            send_bytes: 0,
                        },
                    ],
                });
            }
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const outputService = makeFakeOutputService();
        const service = createHealthService(
            makeFakeDb([pipeline]),
            outputService,
            makeFakeSrtRelay(),
            makeFakeInputState(),
        );
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);
        assert.equal(outputService.restarts.length, 1);

        service.shutdown();
    });

    test('shutdown stops the poll interval', async (t) => {
        let fetches = 0;
        t.mock.timers.enable({ apis: ['setInterval'] });
        t.mock.method(globalThis, 'fetch', async () => {
            fetches++;
            return jsonResponse({ code: 0, streams: [], clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const service = createHealthService(
            makeFakeDb([]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
        );

        service.start();
        await sleep(20);
        service.shutdown();
        const before = fetches;
        await tickPoll(t);
        await tickPoll(t);

        assert.equal(fetches, before, 'no poll runs after shutdown');
    });

    test('a deleted pipeline is forgotten by the input state, so its live flag cannot linger', async (t) => {
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const pipelines = [pipeline];
        t.mock.timers.enable({ apis: ['setInterval'] });
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/')) {
                return jsonResponse({
                    code: 0,
                    streams: [
                        {
                            id: 's1',
                            name: 'key01',
                            vhost: '__defaultVhost__',
                            app: 'live',
                            tcUrl: 'rtmp://x/live',
                            live_ms: 0,
                            publish: { active: true, cid: 'cid-1' },
                            kbps: { recv_30s: 0, send_30s: 0 },
                            clients: 1,
                            frames: 0,
                            recv_bytes: 0,
                            send_bytes: 0,
                        },
                    ],
                });
            }
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const inputState = makeFakeInputState();
        const service = createHealthService(
            makeFakeDb(pipelines),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            inputState,
        );
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);
        assert.equal(inputState.isLive(1), true);

        pipelines.length = 0;
        await tickPoll(t);

        assert.equal(inputState.isLive(1), false);
        service.shutdown();
    });

    test('a deleted pipeline leaves no per-pipeline state, so its id reused is not a publisher change', async (t) => {
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const pipelines = [pipeline];
        let cid = 'cid-1';
        t.mock.timers.enable({ apis: ['setInterval'] });
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/')) {
                return jsonResponse({
                    code: 0,
                    streams: [
                        {
                            id: 's1',
                            name: 'key01',
                            vhost: '__defaultVhost__',
                            app: 'live',
                            tcUrl: 'rtmp://x/live',
                            live_ms: 0,
                            publish: { active: true, cid },
                            kbps: { recv_30s: 0, send_30s: 0 },
                            clients: 1,
                            frames: 0,
                            recv_bytes: 0,
                            send_bytes: 0,
                        },
                    ],
                });
            }
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const db = makeFakeDb(pipelines);
        const diagnostics = makeDiagnosticsSpy();
        const service = createHealthService(
            db,
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);
        assert.equal(db.logs.filter((l) => l.event === 'online').length, 1);

        // Deleted while its input is live, then a pipeline with the same id is added
        // and another encoder is live on it: the new publisher is not compared with
        // the one the deleted pipeline had.
        pipelines.length = 0;
        await tickPoll(t);
        pipelines.push(pipeline);
        cid = 'cid-2';
        await tickPoll(t);
        assert.equal(db.logs.filter((l) => l.event === 'online').length, 2);
        assert.deepEqual(
            diagnostics.events.filter((e) => e.event === 'input-publisher-transition'),
            [],
        );

        service.shutdown();
    });

    test('an unassigned/deleted pipeline never appears in the snapshot', async (t) => {
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/')) return jsonResponse({ code: 0, streams: [] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const service = createHealthService(
            makeFakeDb([]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
        );
        const app = express();
        service.registerRoutes(app);

        service.start();
        await sleep(20);

        const snapshot = await getSnapshot(app);
        assert.deepEqual(snapshot.pipelines, {});

        service.shutdown();
    });
});

describe('createHealthService diagnostics and bonded-leg alerts', () => {
    beforeEach(() => {
        process.chdir(tempDir);
    });

    afterEach(() => {
        process.chdir(originalCwd);
        delete require.cache[require.resolve('../src/services/health')];
        delete require.cache[require.resolve('../src/services/hostMonitor')];
        delete require.cache[require.resolve('../src/utils/appConfig')];
        delete require.cache[require.resolve('../src/utils/srsConfig')];
    });

    function streamFixture(overrides = {}) {
        return {
            id: 's1',
            name: 'key01',
            vhost: '__defaultVhost__',
            app: 'live',
            tcUrl: 'rtmp://x/live',
            live_ms: 0,
            publish: { active: true, cid: 'cid-1' },
            kbps: { recv_30s: 1000, send_30s: 0 },
            clients: 1,
            frames: 0,
            recv_bytes: 0,
            send_bytes: 0,
            ...overrides,
        };
    }

    test('surfaces packet-drop, retransmission, belated, latency, bitrate-collapse, and forwarding-stalled alerts once a relay baseline exists', async (t) => {
        let stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const relay = makeFakeSrtRelayMutable(
            makeBondingStatus({
                forwardedPackets: 1000,
                input: {
                    recvUniquePacketsTotal: 1000,
                    recvDropTotal: 0,
                    retransTotal: 0,
                    belatedTotal: 0,
                    latencyMs: 100,
                },
            }),
        );
        const diagnostics = makeDiagnosticsSpy();
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            relay,
            makeFakeInputState(),
            diagnostics,
        );
        const app = express();
        service.registerRoutes(app);

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);
        // Baseline poll: no previous sample yet, so no alerts should fire.
        assert.deepEqual((await getSnapshot(app)).pipelines['1'].alerts, []);

        // Same publish.cid, only the bitrate changes — kept out of the same
        // object literal reused above so the streams fetch reflects it live.
        stream = streamFixture({ kbps: { recv_30s: 300, send_30s: 0 } });
        relay.setStatus(
            makeBondingStatus({
                forwardedPackets: 1000, // unchanged despite more received packets below
                input: {
                    recvUniquePacketsTotal: 1600,
                    recvDropTotal: 50,
                    retransTotal: 40,
                    belatedTotal: 150,
                    latencyMs: 5000,
                },
            }),
        );
        await tickPoll(t);

        const alerts = (await getSnapshot(app)).pipelines['1'].alerts;
        assert.deepEqual(
            alerts.map((a) => a.code),
            [
                'srt-packets-dropped',
                'srt-retransmissions',
                'srt-belated-packets',
                'srt-high-latency',
                'input-bitrate-collapse',
                'relay-forwarding-stalled',
            ],
        );
        assert.equal(
            alerts.find((a) => a.code === 'input-bitrate-collapse')?.message,
            'Input bitrate dropped from 1 Mb/s to 300 kb/s.',
        );

        service.shutdown();
    });

    describe('input frame rate', () => {
        // Polls an RTMP input whose ffprobe reports 50 fps; `framesPerPoll(i)`
        // is how many frames SRS counts between poll i-1 and poll i (5 s).
        // The measurement window is 2 minutes, i.e. 24 polls.
        async function pollFrameRate(
            t: TestContext,
            framesPerPoll: (poll: number) => number,
            {
                polls = 27,
                changeCidAt = null,
            }: { polls?: number; changeCidAt?: number | null } = {},
        ) {
            let frames = 1024;
            let cid = 'cid-1';
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({
                        code: 0,
                        streams: [streamFixture({ frames, publish: { active: true, cid } })],
                    });
                return jsonResponse({ code: 0, clients: [] });
            });
            const createHealthService = loadHealthService(t);
            mockExecFile((_cmd, _args, _opts, cb) => {
                queueMicrotask(() =>
                    cb(
                        null,
                        JSON.stringify({
                            streams: [
                                {
                                    codec_type: 'video',
                                    codec_name: 'h264',
                                    width: 1920,
                                    height: 1080,
                                    r_frame_rate: '50/1',
                                },
                            ],
                        }),
                        '',
                    ),
                );
                return { kill() {} };
            });
            const service = createHealthService(
                makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
                makeFakeOutputService(),
                makeFakeSrtRelay(),
                makeFakeInputState(),
            );
            const app = express();
            service.registerRoutes(app);
            t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
            service.start();
            await sleep(300);
            const history = [];
            for (let i = 1; i <= polls; i++) {
                frames += framesPerPoll(i);
                if (i === changeCidAt) cid = 'cid-2';
                await tickPoll(t);
                history.push((await getSnapshot(app)).pipelines['1'].alerts.map((a) => a.code));
            }
            service.shutdown();
            return history;
        }

        test('warns when the counted frame rate is below 90% of the probed rate', async (t) => {
            // 200 frames per 5 s poll is 40 fps against a 50 fps encoder.
            const history = await pollFrameRate(t, () => 200);
            assert.deepEqual(history[22], []);
            assert.ok(
                history.at(-1)?.includes('input-low-framerate'),
                `expected input-low-framerate, got ${JSON.stringify(history.at(-1))}`,
            );
        });

        test('warns when the counted frame rate is above 110% of the probed rate', async (t) => {
            const history = await pollFrameRate(t, () => 280);
            assert.ok(
                history.at(-1)?.includes('input-high-framerate'),
                `expected input-high-framerate, got ${JSON.stringify(history.at(-1))}`,
            );
        });

        test('stays quiet at the probed rate, even with counter steps every other poll', async (t) => {
            // SRS adds frames in batches; 500 then 0 is the worst alignment.
            const history = await pollFrameRate(t, (i) => (i % 2 ? 500 : 0));
            assert.deepEqual(history.flat(), []);
        });

        test('restarts the measurement when the publisher changes', async (t) => {
            // 40 fps would be flagged once a full window has passed; the new
            // cid at poll 20 restarts it, so nothing is flagged by poll 27.
            const history = await pollFrameRate(t, () => 200, { changeCidAt: 20 });
            assert.ok(
                history.flat().includes('publisher-reconnected'),
                `expected the cid change to be seen, got ${JSON.stringify(history)}`,
            );
            assert.ok(!history.flat().includes('input-low-framerate'), JSON.stringify(history));
        });
    });

    describe('keyframe interval check', () => {
        // ffprobe packet lines for 12 s at 25 fps, a keyframe every `gop` seconds.
        const packets = (gop: number) =>
            Array.from({ length: 300 }, (_, i) => {
                const t = i / 25;
                return `${(t + 0.08).toFixed(6)},${t.toFixed(6)},${i % (gop * 25) === 0 ? 'K__' : '___'}`;
            }).join('\n');

        // One pipeline; the probe answers the stream JSON, the keyframe call `keyframeAnswer`.
        async function keyframes(
            t: TestContext,
            {
                gop,
                keyframeError = null,
                hangKeyframe = null,
                settleFirst = true,
                fieldOrder = null,
            }: {
                gop: number;
                keyframeError?: Error | null;
                hangKeyframe?: ((signal: string) => unknown) | null;
                settleFirst?: boolean;
                fieldOrder?: string | null;
            },
        ) {
            let cid = 'cid-1';
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({
                        code: 0,
                        streams: [streamFixture({ publish: { active: true, cid } })],
                    });
                return jsonResponse({ code: 0, clients: [] });
            });
            const createHealthService = loadHealthService(t);
            const calls: string[][] = [];
            mockExecFile((_cmd, args, _opts, cb) => {
                calls.push(args);
                queueMicrotask(() => {
                    if (args.includes('-read_intervals')) {
                        if (hangKeyframe) return; // still reading its 12 s window
                        if (keyframeError) return cb(keyframeError, '', 'boom');
                        return cb(null, packets(gop), '');
                    }
                    cb(
                        null,
                        JSON.stringify({
                            streams: [
                                {
                                    codec_type: 'video',
                                    codec_name: 'h264',
                                    width: 1920,
                                    height: 1080,
                                    r_frame_rate: '50/1',
                                    ...(fieldOrder ? { field_order: fieldOrder } : {}),
                                },
                            ],
                        }),
                        '',
                    );
                });
                if (hangKeyframe && args.includes('-read_intervals')) {
                    return { exitCode: null, signalCode: null, kill: hangKeyframe };
                }
                return { kill() {} };
            });
            const diagnostics = makeDiagnosticsSpy();
            const db = makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]);
            const app = express();
            const service = createHealthService(
                db,
                makeFakeOutputService(),
                makeFakeSrtRelay(),
                makeFakeInputState(),
                diagnostics,
            );
            service.registerRoutes(app);
            t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
            service.start();
            await sleep(300);
            // The check starts 60 s after the first successful probe, from a poll.
            const settle = async () => {
                for (let i = 0; i < 13; i++) await tickPoll(t);
                await sleep(100);
            };
            if (settleFirst) await settle();
            return {
                calls,
                diagnostics,
                db,
                settle,
                snapshot: async () => {
                    await tickPoll(t); // the next poll carries the probe results
                    return (await getSnapshot(app)).pipelines['1'];
                },
                reconnect: async (nextCid: string) => {
                    cid = nextCid;
                    await tickPoll(t);
                    await sleep(300);
                },
                shutdown: () => service.shutdown(),
            };
        }

        test('a 6 s GOP raises input-keyframe-interval, with the measurement shown', async (t) => {
            const ctx = await keyframes(t, { gop: 6 });
            const pipeline = await ctx.snapshot();
            assert.equal(pipeline.input.keyframes?.keyframes, 2);
            assert.equal(pipeline.input.keyframes?.maxGapSec, 6);
            const alert = pipeline.alerts.find((a) => a.code === 'input-keyframe-interval');
            assert.ok(alert, JSON.stringify(pipeline.alerts));
            assert.equal(alert.severity, 'warning');
            assert.match(alert.message, /6\.0 s/);
            const event = ctx.diagnostics.events.find((e) => e.event === 'keyframe-interval');
            assert.ok(event);
            assert.equal(event.tooLong, true);
            assert.equal(event.maxGapSec, 6);
            assert.equal(ctx.db.logs.filter((l) => l.event === 'keyframe_interval').length, 1);
            ctx.shutdown();
        });

        test('an interlaced probe raises input-interlaced', async (t) => {
            const ctx = await keyframes(t, { gop: 2, fieldOrder: 'tt' });
            const alert = (await ctx.snapshot()).alerts.find((a) => a.code === 'input-interlaced');
            assert.ok(alert);
            assert.equal(alert.severity, 'warning');
            assert.match(alert.message, /1080i50tff/);
            ctx.shutdown();
        });

        test('a progressive probe does not', async (t) => {
            const ctx = await keyframes(t, { gop: 2, fieldOrder: 'progressive' });
            const alerts = (await ctx.snapshot()).alerts;
            assert.ok(!alerts.some((a) => a.code === 'input-interlaced'));
            ctx.shutdown();
        });

        test('a 2 s GOP raises nothing but is still reported', async (t) => {
            const ctx = await keyframes(t, { gop: 2 });
            const pipeline = await ctx.snapshot();
            assert.equal(pipeline.input.keyframes?.meanGapSec, 2);
            assert.ok(!pipeline.alerts.some((a) => a.code === 'input-keyframe-interval'));
            assert.equal(
                ctx.diagnostics.events.find((e) => e.event === 'keyframe-interval')?.tooLong,
                false,
            );
            assert.equal(ctx.db.logs.filter((l) => l.event === 'keyframe_interval').length, 0);
            ctx.shutdown();
        });

        test('runs once per publisher, not on every poll, and again for a new publisher', async (t) => {
            const ctx = await keyframes(t, { gop: 2 });
            const count = () => ctx.calls.filter((a) => a.includes('-read_intervals')).length;
            assert.equal(count(), 1);
            await tickPoll(t);
            await tickPoll(t);
            await sleep(300);
            assert.equal(count(), 1);
            await ctx.reconnect('cid-2');
            await ctx.settle();
            assert.equal(count(), 2);
            ctx.shutdown();
        });

        test('waits 60 s after the first successful probe before measuring', async (t) => {
            const ctx = await keyframes(t, { gop: 2, settleFirst: false });
            const count = () => ctx.calls.filter((a) => a.includes('-read_intervals')).length;
            for (let i = 0; i < 11; i++) await tickPoll(t); // 55 s
            await sleep(100);
            assert.equal(count(), 0);
            assert.equal((await ctx.snapshot()).input.keyframes, null);
            await ctx.settle();
            assert.equal(count(), 1);
            assert.equal((await ctx.snapshot()).input.keyframes?.maxGapSec, 2);
            ctx.shutdown();
        });

        test('a publisher that changes during the wait is measured on its own clock', async (t) => {
            const ctx = await keyframes(t, { gop: 2, settleFirst: false });
            const count = () => ctx.calls.filter((a) => a.includes('-read_intervals')).length;
            for (let i = 0; i < 9; i++) await tickPoll(t); // 45 s
            await ctx.reconnect('cid-2'); // new publisher: its probe restarts the 60 s
            for (let i = 0; i < 9; i++) await tickPoll(t); // 45 s later, 95 s after the first probe
            await sleep(100);
            assert.equal(count(), 0, 'the first publisher never got a check');
            await ctx.settle();
            assert.equal(count(), 1);
            ctx.shutdown();
        });

        test('shutdown kills a check still in flight', async (t) => {
            const kills: string[] = [];
            const ctx = await keyframes(t, {
                gop: 2,
                hangKeyframe: (sig: string) => kills.push(sig),
            });
            assert.equal(ctx.calls.filter((a) => a.includes('-read_intervals')).length, 1);
            ctx.shutdown();
            assert.deepEqual(kills, ['SIGKILL']);
        });

        test('after a mass reconnect only a few checks run at once, the rest queue', async (t) => {
            const keys = ['key01', 'key02', 'key03', 'key04', 'key05', 'key06'];
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({
                        code: 0,
                        streams: keys.map((name, i) =>
                            streamFixture({
                                id: `s${i}`,
                                name,
                                publish: { active: true, cid: `c${i}` },
                            }),
                        ),
                    });
                return jsonResponse({ code: 0, clients: [] });
            });
            const createHealthService = loadHealthService(t);
            const started = [];
            const waiting: ExecFileCallback[] = [];
            mockExecFile((_cmd, args, _opts, cb) => {
                if (args.includes('-read_intervals')) {
                    started.push(args.at(-1));
                    waiting.push(cb); // each check reads its 12 s window until released
                } else {
                    queueMicrotask(() =>
                        cb(
                            null,
                            JSON.stringify({
                                streams: [
                                    {
                                        codec_type: 'video',
                                        codec_name: 'h264',
                                        width: 1920,
                                        height: 1080,
                                        r_frame_rate: '50/1',
                                    },
                                ],
                            }),
                            '',
                        ),
                    );
                }
                return { exitCode: null, signalCode: null, kill() {} };
            });
            const db = makeFakeDb(
                keys.map((streamKey, i) => ({
                    id: i + 1,
                    name: `P${i + 1}`,
                    streamKey,
                    streamKeyId: i + 1,
                })),
            );
            const service = createHealthService(
                db,
                makeFakeOutputService(),
                makeFakeSrtRelay(),
                makeFakeInputState(),
            );
            t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
            service.start();
            await sleep(2000); // every pipeline's probe, 200 ms apart
            for (let i = 0; i < 13; i++) await tickPoll(t); // 60 s after the probes
            await sleep(100);
            assert.equal(started.length, 4, 'four checks run, two wait');
            waiting.shift()?.(null, packets(2), '');
            await sleep(50);
            assert.equal(started.length, 5, 'a finished check starts the next one');
            service.shutdown();
        });

        test('a failed check is a diagnostics event, raises no alert and is not retried', async (t) => {
            const ctx = await keyframes(t, {
                gop: 2,
                keyframeError: Object.assign(new Error('exit 1'), { code: 1 }),
            });
            t.mock.method(console, 'warn', () => {});
            await tickPoll(t);
            await tickPoll(t);
            await sleep(300);
            const pipeline = await ctx.snapshot();
            assert.equal(pipeline.input.keyframes, null);
            assert.equal(pipeline.input.mediaOk, true);
            assert.ok(!pipeline.alerts.some((a) => a.code === 'input-keyframe-interval'));
            const failed = ctx.diagnostics.events.filter(
                (e) => e.event === 'keyframe-probe-failed',
            );
            assert.equal(failed.length, 1);
            assert.equal(failed[0].reason, 'exit');
            assert.equal(ctx.calls.filter((a) => a.includes('-read_intervals')).length, 1);
            ctx.shutdown();
        });
    });

    describe('input format change on a new publisher', () => {
        // One pipeline whose publisher cid and ffprobe answer the test controls.
        interface FormatProbe {
            codec: string;
            width: number;
            height: number;
            audio: number;
        }

        async function format(t: TestContext) {
            let cid = 'cid-1';
            let probe: FormatProbe | null = { codec: 'h264', width: 1920, height: 1080, audio: 1 };
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({
                        code: 0,
                        streams: [streamFixture({ publish: { active: true, cid } })],
                    });
                return jsonResponse({ code: 0, clients: [] });
            });
            const createHealthService = loadHealthService(t);
            mockExecFile((_cmd, _args, _opts, cb) => {
                queueMicrotask(() => {
                    if (!probe) return cb(new Error('no media'), '', '');
                    const streams = [
                        {
                            codec_type: 'video',
                            codec_name: probe.codec,
                            width: probe.width,
                            height: probe.height,
                            r_frame_rate: '50/1',
                        },
                        ...Array.from({ length: probe.audio }, () => ({
                            codec_type: 'audio',
                            codec_name: 'aac',
                            sample_rate: '48000',
                            channels: 2,
                        })),
                    ];
                    cb(null, JSON.stringify({ streams }), '');
                });
                return { kill() {} };
            });
            const outputs = makeFakeOutputService();
            const diagnostics = makeDiagnosticsSpy();
            const db = makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]);
            const service = createHealthService(
                db,
                outputs,
                makeFakeSrtRelay(),
                makeFakeInputState(),
                diagnostics,
            );
            t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
            service.start();
            await sleep(300); // first poll and its probe
            return {
                outputs,
                diagnostics,
                db,
                // A new publisher: another cid, probed on the next poll.
                async reconnect(nextProbe: FormatProbe | null, nextCid: string, ms = 5000) {
                    probe = nextProbe;
                    cid = nextCid;
                    await tickPoll(t, ms);
                    await sleep(300);
                },
                shutdown: () => service.shutdown(),
            };
        }

        test('restarts the running outputs when the next publisher has another resolution', async (t) => {
            const ctx = await format(t);
            assert.equal(ctx.outputs.formatRestarts.length, 0, 'the first probe only records');
            await ctx.reconnect({ codec: 'h264', width: 1280, height: 720, audio: 1 }, 'cid-2');
            assert.equal(ctx.outputs.formatRestarts.length, 1);
            const [call] = ctx.outputs.formatRestarts;
            assert.equal(call.pipelineId, 1);
            assert.match(
                call.why,
                /h264 1920x1080, 1 audio track \(aac 48000 Hz 2ch\) to h264 1280x720, 1 audio track \(aac 48000 Hz 2ch\)/,
            );
            assert.ok(call.startedBeforeMs > 0);
            const event = ctx.diagnostics.events.find((e) => e.event === 'input-format-changed');
            assert.ok(event);
            assert.equal(event.outputsRestarted, 3);
            assert.equal(event.suppressed, false);
            assert.ok(ctx.db.logs.some((l) => l.event === 'format_changed'));
            ctx.shutdown();
        });

        test('restarts on a changed codec or audio track count too', async (t) => {
            const ctx = await format(t);
            await ctx.reconnect({ codec: 'hevc', width: 1920, height: 1080, audio: 1 }, 'cid-2');
            assert.match(String(ctx.outputs.formatRestarts.at(-1)?.why), /to hevc 1920x1080/);
            await ctx.reconnect(
                { codec: 'hevc', width: 1920, height: 1080, audio: 2 },
                'cid-3',
                65_000,
            );
            assert.match(
                String(ctx.outputs.formatRestarts.at(-1)?.why),
                /1 audio track \(aac 48000 Hz 2ch\) to hevc 1920x1080, 2 audio tracks \(aac 48000 Hz 2ch\)/,
            );
            ctx.shutdown();
        });

        test('leaves the outputs alone when the next publisher has the same format', async (t) => {
            const ctx = await format(t);
            await ctx.reconnect({ codec: 'h264', width: 1920, height: 1080, audio: 1 }, 'cid-2');
            assert.equal(ctx.outputs.formatRestarts.length, 0);
            assert.ok(!ctx.diagnostics.events.some((e) => e.event === 'input-format-changed'));
            ctx.shutdown();
        });

        test('a failed probe restarts nothing and does not forget the last good format', async (t) => {
            const ctx = await format(t);
            await ctx.reconnect(null, 'cid-2');
            assert.equal(ctx.outputs.formatRestarts.length, 0);
            // The encoder comes back as it was: still no change from the last good probe.
            await ctx.reconnect(
                { codec: 'h264', width: 1920, height: 1080, audio: 1 },
                'cid-3',
                65_000,
            );
            assert.equal(ctx.outputs.formatRestarts.length, 0);
            ctx.shutdown();
        });

        test('a second change within a minute is reported but does not restart again', async (t) => {
            const ctx = await format(t);
            await ctx.reconnect({ codec: 'h264', width: 1280, height: 720, audio: 1 }, 'cid-2');
            await ctx.reconnect({ codec: 'h264', width: 1920, height: 1080, audio: 1 }, 'cid-3');
            assert.equal(ctx.outputs.formatRestarts.length, 1);
            const events = ctx.diagnostics.events.filter((e) => e.event === 'input-format-changed');
            assert.deepEqual(
                events.map((e) => [e.suppressed, e.outputsRestarted]),
                [
                    [false, 3],
                    [true, 0],
                ],
            );
            ctx.shutdown();
        });
    });

    describe('POST /api/pipelines/:id/reprobe', () => {
        function post(app: object, url: string) {
            return dispatch(app, 'POST', url);
        }

        // One live RTMP pipeline whose ffprobe calls are counted, and a second one that is idle.
        async function reprobeSetup(t: TestContext) {
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({
                        code: 0,
                        streams: [streamFixture({ publish: { active: true, cid: 'cid-1' } })],
                    });
                return jsonResponse({ code: 0, clients: [] });
            });
            const createHealthService = loadHealthService(t);
            const probeCalls: Array<string | undefined> = [];
            mockExecFile((_cmd, args, _opts, cb) => {
                probeCalls.push(args.at(-1));
                queueMicrotask(() =>
                    cb(
                        null,
                        JSON.stringify({
                            streams: [
                                {
                                    codec_type: 'video',
                                    codec_name: 'h264',
                                    width: 1920,
                                    height: 1080,
                                    r_frame_rate: '50/1',
                                },
                            ],
                        }),
                        '',
                    ),
                );
                return { kill() {} };
            });
            const db = makeFakeDb([
                { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 },
                { id: 2, name: 'P2', streamKey: 'key02', streamKeyId: 2 },
            ]);
            const service = createHealthService(
                db,
                makeFakeOutputService(),
                makeFakeSrtRelay(),
                makeFakeInputState(),
            );
            const app = express();
            service.registerRoutes(app);
            t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
            service.start();
            await sleep(300); // first poll and its probe
            return { app, probeCalls, shutdown: () => service.shutdown() };
        }

        test('probes the connected input again and answers ok', async (t) => {
            const ctx = await reprobeSetup(t);
            assert.equal(ctx.probeCalls.length, 1, 'the poll probed pipeline 1 once');
            const answer = await post(ctx.app, '/api/pipelines/1/reprobe');
            assert.equal(answer.status, 200);
            assert.deepEqual(answer.body, { ok: true });
            await sleep(100);
            assert.equal(ctx.probeCalls.length, 2);
            assert.equal(ctx.probeCalls[1], ctx.probeCalls[0], 'the same stream is read');
            ctx.shutdown();
        });

        test('refuses an unknown pipeline and one whose input is not connected', async (t) => {
            const ctx = await reprobeSetup(t);
            const unknown = await post(ctx.app, '/api/pipelines/99/reprobe');
            assert.equal(unknown.status, 404);
            const idle = await post(ctx.app, '/api/pipelines/2/reprobe');
            assert.equal(idle.status, 409);
            assert.match(idle.body.error, /not connected/);
            const junk = await post(ctx.app, '/api/pipelines/abc/reprobe');
            assert.equal(junk.status, 404);
            assert.equal(ctx.probeCalls.length, 1, 'none of them started an ffprobe');
            ctx.shutdown();
        });

        test('refuses a second request while the first probe is still running', async (t) => {
            const ctx = await reprobeSetup(t);
            // Held open: the fake ffprobe of the reprobe never answers.
            mockExecFile(() => ({ kill() {} }));
            const first = await post(ctx.app, '/api/pipelines/1/reprobe');
            assert.equal(first.status, 200);
            await sleep(50);
            const second = await post(ctx.app, '/api/pipelines/1/reprobe');
            assert.equal(second.status, 409);
            assert.match(second.body.error, /already running/);
            ctx.shutdown();
        });
    });

    test('records one started and one ended event per alert episode', async (t) => {
        const stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        let received = 1000;
        let dropped = 0;
        const status = () =>
            makeBondingStatus({
                forwardedPackets: received,
                input: { recvUniquePacketsTotal: received, recvDropTotal: dropped },
            });
        const relay = makeFakeSrtRelayMutable(status());
        const diagnostics = makeDiagnosticsSpy();
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            relay,
            makeFakeInputState(),
            diagnostics,
        );
        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        // Drops on two polls with one clean poll between: one episode.
        // The interval alert is held in the payload for 30 s (six polls) after the last drop,
        // and the episode ends after six more polls without it.
        for (const drops of [5, 0, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) {
            received += 900;
            dropped += drops;
            relay.setStatus(status());
            await tickPoll(t);
        }

        const episodes = diagnostics.events.filter((e) => e.event.startsWith('pipeline-alert-'));
        assert.deepEqual(
            episodes.map((e) => [e.event, e.code]),
            [
                ['pipeline-alert-started', 'srt-packets-dropped'],
                ['pipeline-alert-ended', 'srt-packets-dropped'],
            ],
        );
        assert.equal(episodes[0].pipelineId, 1);
        assert.match(episodes[0].message, /drops are 0\.6% \(5 packets\)/);
        assert.equal(episodes[1].activePolls, 9, 'two raised polls and the 30 s hold');

        service.shutdown();
    });

    test('forgets a bonded leg that has sent no sample for an hour', async (t) => {
        const stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const relay = makeFakeSrtRelayMutable(
            makeBondingStatus({ input: { legs: [makeLeg({ ip: '203.0.113.10' })] } }),
        );
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            relay,
            makeFakeInputState(),
        );
        const app = express();
        service.registerRoutes(app);
        t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
        service.start();
        await sleep(20);

        // The cellular leg comes back on a new IP; the old one never returns.
        relay.setStatus(makeBondingStatus({ input: { legs: [makeLeg({ ip: '198.51.100.20' })] } }));
        t.mock.timers.tick(61 * 60 * 1000 - 5000);
        await sleep(20);
        await tickPoll(t);

        const history = (await dispatch(app, 'GET', '/api/health/pipelines/1/legs/history')).body;
        assert.deepEqual(
            history.legs.map((leg: { ip: string }) => leg.ip),
            ['198.51.100.20'],
        );

        service.shutdown();
    });

    test('an alert keeps the time its episode started instead of moving to each poll', async (t) => {
        const stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        let received = 1000;
        let dropped = 0;
        const status = () =>
            makeBondingStatus({
                forwardedPackets: received,
                input: { recvUniquePacketsTotal: received, recvDropTotal: dropped },
            });
        const relay = makeFakeSrtRelayMutable(status());
        const service = createHealthService(
            makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
            makeFakeOutputService(),
            relay,
            makeFakeInputState(),
        );
        const app = express();
        service.registerRoutes(app);
        t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
        service.start();
        await sleep(20);

        const sinceByPoll: Array<number | undefined> = [];
        for (const drops of [5, 5, 5]) {
            received += 900;
            dropped += drops;
            relay.setStatus(status());
            await tickPoll(t);
            const alert = (await getSnapshot(app)).pipelines['1'].alerts.find(
                (a) => a.code === 'srt-packets-dropped',
            );
            sinceByPoll.push(alert?.sinceMs);
        }

        assert.equal(sinceByPoll[1], sinceByPoll[0], 'sinceMs must not move with each poll');
        assert.equal(sinceByPoll[2], sinceByPoll[0]);
        service.shutdown();
    });

    test('the output health passes the warning start time through', async (t) => {
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [streamFixture()] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const service = createHealthService(
            makeFakeDb(
                [{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }],
                [
                    {
                        id: '1-1',
                        pipelineId: 1,
                        seq: 1,
                        name: 'out',
                        desiredState: 'running',
                        videoEncoding: 'copy',
                        url: 'rtmp://dest.example/live/k',
                        audioEncoding: 'copy',
                        lastError: null,
                        hasErrorHistory: false,
                    },
                ],
            ),
            {
                ...makeFakeOutputService(),
                getStats: () => ({
                    ...makeFakeOutputService().getStats(''),
                    status: 'running',
                    warningReason: 'falling behind',
                    warningSinceMs: 1234,
                }),
            },
            makeFakeSrtRelay(),
            makeFakeInputState(),
        );
        const app = express();
        service.registerRoutes(app);
        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        const out = (await getSnapshot(app)).pipelines['1'].outputs['1-1'];
        assert.equal(out.warningSinceMs, 1234);
        service.shutdown();
    });

    test('reports pure packet loss (no drops) instead of the drop alert', async (t) => {
        const stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const relay = makeFakeSrtRelayMutable(
            makeBondingStatus({
                forwardedPackets: 1000,
                input: { recvUniquePacketsTotal: 1000, recvLossTotal: 0, recvDropTotal: 0 },
            }),
        );
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            relay,
            makeFakeInputState(),
        );
        const app = express();
        service.registerRoutes(app);

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        relay.setStatus(
            makeBondingStatus({
                forwardedPackets: 1900,
                input: { recvUniquePacketsTotal: 1900, recvLossTotal: 20, recvDropTotal: 0 },
            }),
        );
        await tickPoll(t);

        const alerts = (await getSnapshot(app)).pipelines['1'].alerts;
        assert.deepEqual(
            alerts.map((a) => a.code),
            ['srt-packet-loss'],
        );

        service.shutdown();
    });

    test('logs a bonded-leg-transition event and a bonded-leg-quality alert when a leg comes up with bad packet quality', async (t) => {
        const stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const relay = makeFakeSrtRelayMutable(
            makeBondingStatus({
                input: {
                    legs: [
                        makeLeg({
                            state: 'pending',
                            recvUniquePacketsTotal: 500,
                            recvDropTotal: 0,
                        }),
                    ],
                },
            }),
        );
        const diagnostics = makeDiagnosticsSpy();
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            relay,
            makeFakeInputState(),
            diagnostics,
        );
        const app = express();
        service.registerRoutes(app);

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        relay.setStatus(
            makeBondingStatus({
                input: {
                    legs: [
                        makeLeg({
                            state: 'running',
                            recvUniquePacketsTotal: 1100,
                            recvDropTotal: 50,
                        }),
                    ],
                },
            }),
        );
        await tickPoll(t);

        const transition = diagnostics.events.find((e) => e.event === 'bonded-leg-transition');
        assert.ok(transition, 'expected a bonded-leg-transition event');
        assert.equal(transition.from, 'pending');
        assert.equal(transition.to, 'running');
        assert.equal(transition.pipelineId, 1);

        const snapshot = await getSnapshot(app);
        const qualityAlert = snapshot.pipelines['1'].alerts.find(
            (a) => a.code === 'bonded-leg-quality',
        );
        assert.ok(qualityAlert, 'expected a bonded-leg-quality alert');
        assert.equal(qualityAlert.severity, 'error');
        assert.match(qualityAlert.message, /^Bonded leg 203\.0\.113\.10:10081: Leg packet drops/);
        assert.equal(transition.bonded, true);
        assert.equal(snapshot.pipelines['1'].srtBonding.input.legs[0].health, 'error');

        service.shutdown();
    });

    test('flags a bonded leg that drops out of the group and clears it when the leg returns', async (t) => {
        const stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const leg = (ip: string) => makeLeg({ ip });
        const withLegs = (...ips: string[]) => makeBondingStatus({ input: { legs: ips.map(leg) } });
        const relay = makeFakeSrtRelayMutable(withLegs('203.0.113.10', '203.0.113.11'));
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            relay,
            makeFakeInputState(),
            makeDiagnosticsSpy(),
        );
        const app = express();
        service.registerRoutes(app);
        const legDownAlert = async () => {
            const snapshot = await getSnapshot(app);
            const { alerts, srtBonding } = snapshot.pipelines['1'];
            return {
                alert: alerts.find((a) => a.code === 'bonded-leg-down'),
                legs: srtBonding.input.legs.length,
                expectedLegs: srtBonding.input.expectedLegs,
            };
        };

        t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
        service.start();
        await sleep(20);
        assert.deepEqual(await legDownAlert(), { alert: undefined, legs: 2, expectedLegs: 2 });
        // The group's size is trusted once it has held for 15 s.
        await tickPoll(t);
        await tickPoll(t);
        await tickPoll(t);

        // The relay lists a failed leg as absent, never as broken.
        relay.setStatus(withLegs('203.0.113.10'));
        await tickPoll(t);
        const lost = await legDownAlert();
        assert.equal(lost.legs, 1);
        assert.equal(lost.expectedLegs, 2);
        assert.equal(lost.alert?.severity, 'warning');
        assert.equal(lost.alert?.message, '1 of 2 bonded legs is down.');

        relay.setStatus(withLegs('203.0.113.10', '203.0.113.12'));
        await tickPoll(t);
        assert.deepEqual(await legDownAlert(), { alert: undefined, legs: 2, expectedLegs: 2 });

        service.shutdown();
    });

    test('forgets how many legs a bonded input had once the input goes away', async (t) => {
        const stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const relay = makeFakeSrtRelayMutable(
            makeBondingStatus({
                input: {
                    legs: [makeLeg({ ip: '203.0.113.10' }), makeLeg({ ip: '203.0.113.11' })],
                },
            }),
        );
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            relay,
            makeFakeInputState(),
            makeDiagnosticsSpy(),
        );
        const app = express();
        service.registerRoutes(app);

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        relay.setStatus(makeBondingStatus({ inputActive: false, input: { legs: [] } }));
        await tickPoll(t);
        // A new session that starts with a single leg has not lost anything.
        relay.setStatus(makeBondingStatus({ input: { legs: [makeLeg({ ip: '203.0.113.10' })] } }));
        await tickPoll(t);

        const { alerts, srtBonding } = (await getSnapshot(app)).pipelines['1'];
        assert.equal(
            alerts.some((a) => a.code === 'bonded-leg-down'),
            false,
        );
        assert.equal(srtBonding.input.expectedLegs, 1);

        service.shutdown();
    });

    describe('when the SRS clients list cannot be read', () => {
        async function bondedSnapshot(
            t: TestContext,
            clientsOk: boolean,
            diagnostics?: DiagnosticsLogger,
        ) {
            const stream = streamFixture({ tcUrl: 'srt://x:10080' });
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({ code: 0, streams: [stream] });
                if (!clientsOk) throw new Error('timed out');
                return jsonResponse({
                    code: 0,
                    clients: [{ id: 'cid-1', ip: '127.0.0.1', type: 'srt-publish', publish: true }],
                });
            });
            const createHealthService = loadHealthService(t);
            const service = createHealthService(
                makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
                makeFakeOutputService(),
                makeFakeSrtRelayMutable(makeBondingStatus({ input: { legs: [] } })),
                makeFakeInputState(),
                diagnostics,
            );
            const app = express();
            service.registerRoutes(app);
            t.mock.timers.enable({ apis: ['setInterval'] });
            service.start();
            await sleep(20);
            const snapshot = await getSnapshot(app);
            service.shutdown();
            return snapshot.pipelines['1'].srtBonding;
        }

        test('the relay is accepted by SRS when its publisher is a loopback relay client', async (t) => {
            const bonding = await bondedSnapshot(t, true, makeDiagnosticsSpy());
            assert.equal(bonding.acceptedBySrs, true);
            assert.equal(bonding.publishConflict, false);
        });

        test('a failed clients call is not a publish conflict, and is logged', async (t) => {
            const diagnostics = makeDiagnosticsSpy();
            const bonding = await bondedSnapshot(t, false, diagnostics);
            assert.equal(bonding.publishConflict, false);
            assert.equal(bonding.acceptedBySrs, true);
            const failed = diagnostics.events.filter((e) => e.event === 'srs-clients-unavailable');
            assert.equal(failed.length, 1);
            assert.match(failed[0].message, /timed out/);
        });
    });

    describe("another pipeline's SRT output into a pipeline's stream key", () => {
        async function conflictSnapshot(t: TestContext, outputOverrides: Partial<Output>) {
            const stream = streamFixture({ tcUrl: 'srt://x:10080' });
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({ code: 0, streams: [stream] });
                return jsonResponse({
                    code: 0,
                    clients: [{ id: 'cid-1', ip: '127.0.0.1', type: 'srt-publish', publish: true }],
                });
            });
            const outputService = makeFakeOutputService();
            const outputs: Array<Partial<Output>> = [
                {
                    id: '2-1',
                    pipelineId: 2,
                    seq: 1,
                    name: 'Local SRT',
                    desiredState: 'running',
                    videoEncoding: 'copy',
                    audioEncoding: 'copy',
                    url: 'srt://127.0.0.1:10080?streamid=#!::r=live/key01,m=publish',
                    lastError: null,
                    hasErrorHistory: false,
                    ...outputOverrides,
                },
            ];
            outputService.getStats = (() => ({
                status: 'running',
                pid: 1,
                bitrateKbps: 4000,
                startedAtMs: 1,
                failures: 0,
                warningReason: null,
                memoryUsageBytes: null,
                memoryLimitBytes: null,
                cpuPercent: null,
            })) as unknown as OutputService['getStats'];
            const createHealthService = loadHealthService(t);
            const service = createHealthService(
                makeFakeDb(
                    [
                        { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 },
                        { id: 2, name: 'P2', streamKey: 'key02', streamKeyId: 2 },
                    ],
                    outputs,
                ),
                outputService,
                makeFakeSrtRelayMutable(makeBondingStatus({ input: { legs: [] } })),
                makeFakeInputState(),
                makeDiagnosticsSpy(),
            );
            const app = express();
            service.registerRoutes(app);
            t.mock.timers.enable({ apis: ['setInterval'] });
            service.start();
            await sleep(20);
            const snapshot = await getSnapshot(app);
            service.shutdown();
            return snapshot.pipelines['1'].srtBonding;
        }

        test('stops SRS taking the relay for that pipeline', async (t) => {
            const bonding = await conflictSnapshot(t, {});
            assert.equal(bonding.localSrtPublisherConflict, true);
            assert.equal(bonding.acceptedBySrs, false);
            assert.equal(bonding.publishConflict, true);
        });

        test('does not when that output is stopped', async (t) => {
            const stopped = await conflictSnapshot(t, { desiredState: 'stopped' });
            assert.equal(stopped.localSrtPublisherConflict, false);
            assert.equal(stopped.acceptedBySrs, true);
        });

        test('does not when it points at another stream key', async (t) => {
            const other = await conflictSnapshot(t, {
                url: 'srt://127.0.0.1:10080?streamid=#!::r=live/key09,m=publish',
            });
            assert.equal(other.localSrtPublisherConflict, false);
            assert.equal(other.publishConflict, false);
        });
    });

    describe('a main/backup group', () => {
        // In a backup group the standby leg is idle by design while the main leg runs.
        const legsWith = (...states: SrtRelayLegStatus['state'][]) =>
            makeBondingStatus({
                input: {
                    legs: states.map((state, i) =>
                        makeLeg({ ip: `203.0.113.${10 + i}`, state, recvUniquePacketsTotal: 500 }),
                    ),
                },
            });

        async function legHealths(t: TestContext, status: SrtRelayStreamStatus) {
            const stream = streamFixture();
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({ code: 0, streams: [stream] });
                return jsonResponse({ code: 0, clients: [] });
            });
            const createHealthService = loadHealthService(t);
            const service = createHealthService(
                makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
                makeFakeOutputService(),
                makeFakeSrtRelayMutable(status),
                makeFakeInputState(),
                makeDiagnosticsSpy(),
            );
            const app = express();
            service.registerRoutes(app);
            t.mock.timers.enable({ apis: ['setInterval'] });
            service.start();
            await sleep(20);
            const snapshot = await getSnapshot(app);
            service.shutdown();
            return snapshot.pipelines['1'].srtBonding.input.legs.map((leg) => leg.health);
        }

        test('does not warn about a standby leg while another leg carries the stream', async (t) => {
            assert.deepEqual(await legHealths(t, legsWith('running', 'idle')), ['ok', 'ok']);
        });

        test('still warns about an idle leg when nothing is running', async (t) => {
            assert.deepEqual(await legHealths(t, legsWith('idle', 'idle')), ['warn', 'warn']);
        });

        test('still warns about a leg that is pending', async (t) => {
            assert.deepEqual(await legHealths(t, legsWith('running', 'pending')), ['ok', 'warn']);
        });
    });

    describe('bonded leg history', () => {
        // The relay drops a failed leg from legs[] instead of reporting it broken, so the pipeline
        // log and the diagnostics are where an operator can see which link went and when.
        const legsOf = (...ips: string[]) =>
            makeBondingStatus({ input: { legs: ips.map((ip) => makeLeg({ ip })) } });
        const legLines = (db: FakeDb) =>
            db.logs.filter((l) => l.event === 'legs').map((l) => l.message);

        async function startService(
            t: TestContext,
            status: SrtRelayStreamStatus,
            {
                db = null,
                withDate = false,
                now,
            }: { db?: FakeDb | null; withDate?: boolean; now?: number } = {},
        ) {
            const stream = streamFixture();
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({ code: 0, streams: [stream] });
                return jsonResponse({ code: 0, clients: [] });
            });
            const createHealthService = loadHealthService(t);
            const relay = makeFakeSrtRelayMutable(status);
            const diagnostics = makeDiagnosticsSpy();
            const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
            const fakeDb = db ?? makeFakeDb([pipeline]);
            const service = createHealthService(
                fakeDb,
                makeFakeOutputService(),
                relay,
                makeFakeInputState(),
                diagnostics,
            );
            t.mock.timers.enable({
                apis: withDate ? ['setInterval', 'Date'] : ['setInterval'],
                ...(now === undefined ? {} : { now }),
            });
            service.start();
            await sleep(20);
            return { relay, diagnostics, db: fakeDb, service };
        }

        test('logs the starting legs, then each leg that is lost or joins, with addresses', async (t) => {
            const { relay, diagnostics, db, service } = await startService(
                t,
                legsOf('203.0.113.10', '203.0.113.11'),
            );
            assert.deepEqual(legLines(db), [
                'Bonded input connected with 2 legs: 203.0.113.10:10081, 203.0.113.11:10081',
            ]);

            await tickPoll(t); // nothing changed: nothing logged
            assert.equal(legLines(db).length, 1);

            relay.setStatus(legsOf('203.0.113.10'));
            await tickPoll(t);
            relay.setStatus(legsOf('203.0.113.10', '203.0.113.12'));
            await tickPoll(t);

            assert.deepEqual(legLines(db).slice(1), [
                'Bonded legs went from 2 to 1: lost 203.0.113.11:10081 (now: 203.0.113.10:10081)',
                'Bonded legs went from 1 to 2: joined 203.0.113.12:10081 (now: 203.0.113.10:10081, 203.0.113.12:10081)',
            ]);
            const events = diagnostics.events.filter((e) => e.event === 'bonded-legs-changed');
            assert.equal(events.length, 3);
            assert.deepEqual(
                events.map((e) => [e.pipelineId, e.from, e.to, e.joined, e.left]),
                [
                    [1, 0, 2, ['203.0.113.10:10081', '203.0.113.11:10081'], []],
                    [1, 2, 1, [], ['203.0.113.11:10081']],
                    [1, 1, 2, ['203.0.113.12:10081'], []],
                ],
            );
            service.shutdown();
        });

        test('reports the last minutes of loss, retransmits and drops per leg, group and output', async (t) => {
            const at = (lost: number, dropped: number, sendDropped: number) =>
                makeBondingStatus({
                    input: {
                        recvDropTotal: dropped,
                        legs: [makeLeg({ recvLossTotal: lost, retransTotal: lost })],
                    },
                    output: { sendDropTotal: sendDropped },
                });
            const { relay, service } = await startService(t, at(100, 40, 0), { withDate: true });
            relay.setStatus(at(107, 41, 3));
            await tickPoll(t);
            relay.setStatus(at(109, 42, 3));
            await tickPoll(t);

            const app = express();
            service.registerRoutes(app);
            const { srtBonding } = (await getSnapshot(app)).pipelines['1'];
            assert.equal(srtBonding.input.recent?.spanMs, 10_000);
            assert.equal(srtBonding.input.recent?.drop, 2);
            assert.equal(srtBonding.input.legs[0].recent?.loss, 9);
            assert.equal(srtBonding.input.legs[0].recent?.retrans, 9);
            assert.equal(srtBonding.output.recent?.drop, 3);
            assert.equal(srtBonding.input.recvDropTotal, 42, 'the totals are still reported');
            service.shutdown();
        });

        describe('relay errors', () => {
            const CLOCK = 1_800_000_000_000;
            const publishError = (retryMs: number | null) =>
                `Failed to publish to downstream output: srt_connect target=127.0.0.1:10080 streamid=#!::r=live/key01,m=publish: Connection setup failure; retrying in ${retryMs} ms`;
            const withError = (message: string | null, at: number | null) =>
                makeBondingStatus({
                    inputActive: true,
                    lastError: message,
                    lastErrorAt: at,
                    input: { legs: [makeLeg()] },
                });
            const errorLines = (db: FakeDb) => db.logs.filter((l) => l.event === 'relay_error');

            test('writes the relay error to the pipeline log once and merges its retries', async (t) => {
                const { relay, diagnostics, db, service } = await startService(
                    t,
                    withError(null, null),
                    { withDate: true, now: CLOCK },
                );
                const at = Date.now();
                relay.setStatus(withError(publishError(1000), at));
                await tickPoll(t);
                relay.setStatus(withError(publishError(2000), at + 3000));
                await tickPoll(t);
                relay.setStatus(withError(publishError(4000), at + 8000));
                await tickPoll(t);
                relay.setStatus(withError(publishError(4000), at + 8000));
                await tickPoll(t); // the same error seen again is not a repeat

                const lines = errorLines(db);
                assert.equal(lines.length, 1, 'one line however often it retries');
                assert.equal(
                    lines[0].message,
                    'Relay error: Failed to publish to downstream output: srt_connect target=127.0.0.1:10080: Connection setup failure (seen 3 times over 8 s)',
                );
                assert.doesNotMatch(lines[0].message, /key01/);
                const events = diagnostics.events.filter((e) => e.event === 'relay-stream-error');
                assert.equal(events.length, 1, 'diagnostics are bounded too');
                assert.equal(events[0].pipelineId, 1);
                assert.equal(events[0].repeat, false);
                service.shutdown();
            });

            test('does not log an error the relay was already holding when the dashboard started', async (t) => {
                const stale = CLOCK - 10 * 60 * 1000;
                const { db, service } = await startService(
                    t,
                    withError(publishError(1000), stale),
                    { withDate: true, now: CLOCK },
                );
                await tickPoll(t);
                assert.equal(errorLines(db).length, 0);
                service.shutdown();
            });

            test('a log write that fails does not stop the poll', async (t) => {
                const { relay, db, service } = await startService(t, withError(null, null), {
                    withDate: true,
                    now: CLOCK,
                });
                db.appendLogThrows = true;
                relay.setStatus(withError(publishError(1000), Date.now()));
                await tickPoll(t);
                assert.equal(errorLines(db).length, 0);
                db.appendLogThrows = false;
                relay.setStatus(
                    withError('Input error from peer 203.0.113.9:4000: broken', Date.now()),
                );
                await tickPoll(t);
                assert.equal(errorLines(db).length, 1, 'the next error is recorded');
                service.shutdown();
            });
        });

        test('a leg that returns from a new port is logged as lost and joined', async (t) => {
            const withPort = (port: number) =>
                makeBondingStatus({
                    input: {
                        legs: [
                            makeLeg({ ip: '203.0.113.10', port: 10081 }),
                            makeLeg({ ip: '198.51.100.7', port }),
                        ],
                    },
                });
            const { relay, db, service } = await startService(t, withPort(49152));
            relay.setStatus(withPort(50001));
            await tickPoll(t);
            assert.equal(
                legLines(db)[1],
                'Bonded legs changed (still 2): lost 198.51.100.7:49152; joined 198.51.100.7:50001 (now: 203.0.113.10:10081, 198.51.100.7:50001)',
            );
            service.shutdown();
        });

        test('does not call the legs lost when the whole input goes away and comes back', async (t) => {
            const { relay, diagnostics, db, service } = await startService(
                t,
                legsOf('203.0.113.10', '203.0.113.11'),
            );
            relay.setStatus(makeBondingStatus({ inputActive: false, input: { legs: [] } }));
            await tickPoll(t);
            assert.equal(
                legLines(db).length,
                1,
                'an input going away is logged as offline, not as lost legs',
            );

            relay.setStatus(legsOf('203.0.113.10'));
            await tickPoll(t);
            assert.deepEqual(legLines(db).slice(1), [
                'Bonded input connected with 1 leg: 203.0.113.10:10081',
            ]);
            assert.equal(
                diagnostics.events.filter((e) => e.event === 'bonded-legs-changed').length,
                2,
            );
            service.shutdown();
        });

        test('logs nothing for a plain SRT input', async (t) => {
            const plain = (ip: string) =>
                makeBondingStatus({
                    input: { bonded: false, legs: [makeLeg({ ip, port: 49152 })] },
                });
            const { relay, diagnostics, db, service } = await startService(
                t,
                plain('198.51.100.7'),
            );
            relay.setStatus(plain('198.51.100.8'));
            await tickPoll(t);
            assert.deepEqual(legLines(db), []);
            assert.equal(
                diagnostics.events.some((e) => e.event === 'bonded-legs-changed'),
                false,
            );
            service.shutdown();
        });

        test('keeps a flapping leg out of the pipeline log but every change in the diagnostics', async (t) => {
            const { relay, diagnostics, db, service } = await startService(
                t,
                legsOf('203.0.113.10', '203.0.113.11'),
                { withDate: true },
            );
            // 8 changes, one per poll: the leg goes down, comes back, and so on.
            for (let i = 0; i < 8; i++) {
                relay.setStatus(
                    i % 2 === 0 ? legsOf('203.0.113.10') : legsOf('203.0.113.10', '203.0.113.11'),
                );
                await tickPoll(t);
            }
            const changes = diagnostics.events.filter((e) => e.event === 'bonded-legs-changed');
            assert.equal(changes.length, 9, 'the starting legs plus all 8 changes');
            assert.equal(
                legLines(db).length,
                4,
                'only 4 lines fit in a minute, the start included',
            );

            // The burst ends; once its minute is over the hidden changes are counted once.
            for (let i = 0; i < 13; i++) await tickPoll(t);
            const lines = legLines(db);
            assert.equal(lines.length, 5);
            assert.equal(
                lines[4],
                '5 more bonded leg changes in the last minute not shown here (all are in the diagnostics log)',
            );
            for (let i = 0; i < 13; i++) await tickPoll(t);
            assert.equal(legLines(db).length, 5, 'the summary is written once');
            service.shutdown();
        });

        test('keeps recording to the diagnostics when the pipeline log cannot be written', async (t) => {
            const db = makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]);
            const { relay, diagnostics, service } = await startService(
                t,
                legsOf('203.0.113.10', '203.0.113.11'),
                { db },
            );
            db.appendLogThrows = true;
            relay.setStatus(legsOf('203.0.113.10'));
            await tickPoll(t);
            const events = diagnostics.events.filter((e) => e.event === 'bonded-legs-changed');
            assert.equal(events.length, 2);
            assert.deepEqual(events[1].left, ['203.0.113.11:10081']);
            service.shutdown();
        });
    });

    test('describes a plain relay input as an SRT input, not a bonded leg', async (t) => {
        const stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const plainLink = (overrides: Partial<SrtRelayLegStatus>) =>
            makeLeg({ ip: '198.51.100.7', port: 49152, state: 'running', ...overrides });
        const plainStatus = (linkOverrides: Partial<SrtRelayLegStatus>) =>
            makeBondingStatus({
                input: {
                    bonded: false,
                    peer: { ip: '198.51.100.7', port: 49152 },
                    legs: [plainLink(linkOverrides)],
                },
            });
        const relay = makeFakeSrtRelayMutable(
            plainStatus({ recvUniquePacketsTotal: 500, recvDropTotal: 0 }),
        );
        const diagnostics = makeDiagnosticsSpy();
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            relay,
            makeFakeInputState(),
            diagnostics,
        );
        const app = express();
        service.registerRoutes(app);

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        relay.setStatus(plainStatus({ recvUniquePacketsTotal: 1100, recvDropTotal: 50 }));
        await tickPoll(t);

        const snapshot = await getSnapshot(app);
        const input = snapshot.pipelines['1'].srtBonding.input;
        assert.equal(input.bonded, false);
        assert.deepEqual(input.peer, { ip: '198.51.100.7', port: 49152 });
        assert.equal(input.legs[0].health, 'error');

        const qualityAlert = snapshot.pipelines['1'].alerts.find(
            (a) => a.code === 'bonded-leg-quality',
        );
        assert.ok(qualityAlert, 'expected a quality alert for the plain input');
        assert.match(
            qualityAlert.message,
            /^SRT input from 198\.51\.100\.7:49152: Connection packet drops/,
        );
        assert.doesNotMatch(qualityAlert.message, /leg/i);
        assert.equal(input.legs[0].healthReason?.startsWith('Connection packet drops'), true);

        service.shutdown();
    });

    test('logs input-publisher-transition and surfaces a transient publisher-reconnected alert on a CID change', async (t) => {
        let stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );
        const app = express();
        service.registerRoutes(app);

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        stream = streamFixture({ publish: { active: true, cid: 'cid-2' } });
        await tickPoll(t);

        const transition = diagnostics.events.find((e) => e.event === 'input-publisher-transition');
        assert.deepEqual(transition, {
            event: 'input-publisher-transition',
            pipelineId: 1,
            fromCid: 'cid-1',
            toCid: 'cid-2',
            protocol: 'rtmp',
        });

        const snapshot = await getSnapshot(app);
        assert.ok(
            snapshot.pipelines['1'].alerts.some((a) => a.code === 'publisher-reconnected'),
            'expected a transient publisher-reconnected alert right after the CID change',
        );

        service.shutdown();
    });

    describe('input-flapping alert', () => {
        async function pollWithConnectionPattern(t: TestContext, pattern: boolean[]) {
            let present = pattern[0];
            const stream = streamFixture();
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({ code: 0, streams: present ? [stream] : [] });
                return jsonResponse({ code: 0, clients: [] });
            });
            const createHealthService = loadHealthService(t);
            const diagnostics = makeDiagnosticsSpy();
            const service = createHealthService(
                makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
                makeFakeOutputService(),
                makeFakeSrtRelay(),
                makeFakeInputState(),
                diagnostics,
            );
            const app = express();
            service.registerRoutes(app);
            t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
            service.start();
            await sleep(20);
            for (const next of pattern.slice(1)) {
                present = next;
                await tickPoll(t);
            }
            const snapshot = await getSnapshot(app);
            service.shutdown();
            return { alerts: snapshot.pipelines['1'].alerts, diagnostics, tickPoll };
        }

        test('three disconnects within five minutes raise a warning', async (t) => {
            const { alerts, diagnostics } = await pollWithConnectionPattern(t, [
                true,
                false,
                true,
                false,
                true,
                false,
                true,
            ]);
            const flap = alerts.find((a) => a.code === 'input-flapping');
            assert.ok(flap, 'expected an input-flapping alert');
            assert.equal(flap.severity, 'warning');
            assert.match(flap.message, /disconnected 3 times in the last 5 minutes/);
            assert.ok(
                diagnostics.events.some(
                    (e) => e.event === 'pipeline-alert-started' && e.code === 'input-flapping',
                ),
            );
        });

        test('two disconnects (an encoder restart or two) do not', async (t) => {
            const { alerts } = await pollWithConnectionPattern(t, [true, false, true, false, true]);
            assert.ok(!alerts.some((a) => a.code === 'input-flapping'));
        });

        test('disconnects older than five minutes no longer count', async (t) => {
            let present = true;
            const stream = streamFixture();
            t.mock.method(globalThis, 'fetch', async (url: unknown) => {
                if (String(url).includes('/streams/'))
                    return jsonResponse({ code: 0, streams: present ? [stream] : [] });
                return jsonResponse({ code: 0, clients: [] });
            });
            const createHealthService = loadHealthService(t);
            const service = createHealthService(
                makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
                makeFakeOutputService(),
                makeFakeSrtRelay(),
                makeFakeInputState(),
            );
            const app = express();
            service.registerRoutes(app);
            t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
            service.start();
            await sleep(20);
            for (const next of [false, true, false, true, false, true]) {
                present = next;
                await tickPoll(t);
            }
            assert.ok(
                (await getSnapshot(app)).pipelines['1'].alerts.some(
                    (a) => a.code === 'input-flapping',
                ),
            );
            // Stay connected for six minutes (72 polls): the three drops age out.
            for (let i = 0; i < 72; i++) await tickPoll(t);
            assert.ok(
                !(await getSnapshot(app)).pipelines['1'].alerts.some(
                    (a) => a.code === 'input-flapping',
                ),
            );
            service.shutdown();
        });
    });

    test('logs srs-transition and input-transition diagnostics events across an outage and recovery', async (t) => {
        let reachable = true;
        const stream = streamFixture();
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (!reachable) throw new Error('down');
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [stream] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
        const service = createHealthService(
            makeFakeDb([pipeline]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );
        const app = express();
        service.registerRoutes(app);

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        const inputTransition = diagnostics.events.find((e) => e.event === 'input-transition');
        assert.deepEqual(inputTransition, {
            event: 'input-transition',
            pipelineId: 1,
            from: 'offline',
            to: 'live',
            protocol: 'rtmp',
        });

        reachable = false;
        await tickPoll(t);
        assert.deepEqual(
            diagnostics.events.filter((e) => e.event === 'srs-transition'),
            [{ event: 'srs-transition', from: 'up', to: 'down', message: 'Unreachable: down' }],
        );

        reachable = true;
        await tickPoll(t);
        assert.deepEqual(
            diagnostics.events.filter((e) => e.event === 'srs-transition'),
            [
                { event: 'srs-transition', from: 'up', to: 'down', message: 'Unreachable: down' },
                { event: 'srs-transition', from: 'down', to: 'up' },
            ],
        );

        service.shutdown();
    });
    // The unmocked fs functions take many overloads; the pass-through only forwards its arguments.
    const passthrough = (fn: unknown) => fn as (...args: unknown[]) => unknown;

    // Serves a fake /proc/meminfo (and process list) and lets every other read
    // through, so the rest of the health service still sees the real fs.
    interface HostState {
        availableKb: number;
        cpuSome10?: number;
        diskFreeRatio?: number;
        dataDevice?: number;
        rcvbufErrors?: number;
    }

    function mockHostMemory(t: TestContext, state: HostState) {
        const realReadFileSync = fs.readFileSync;
        const realReaddirSync = fs.readdirSync;
        t.mock.method(fs, 'readFileSync', (file: string, ...rest: unknown[]) => {
            if (file === '/proc/meminfo') {
                return `MemTotal: 1024000 kB\nMemAvailable: ${state.availableKb} kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n`;
            }
            if (file === '/proc/77/status') return 'Name:\tffmpeg\nVmRSS:\t 99000 kB\n';
            if (file === '/proc/pressure/cpu') {
                return `some avg10=${state.cpuSome10 ?? 0.88} avg60=0.38 avg300=0.22 total=123\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;
            }
            if (file === '/proc/net/snmp') {
                return (
                    'Tcp: ActiveOpens\nTcp: 1\n' +
                    'Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors\n' +
                    `Udp: 100 0 ${state.rcvbufErrors ?? 5} 50 ${state.rcvbufErrors ?? 5} 0\n`
                );
            }
            // 0x2760 is 10080, the default SRT port; 0x1388 (5000) is not an ingest port.
            if (file === '/proc/net/udp') {
                return (
                    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n' +
                    '  12: 00000000:2760 00000000:0000 07 00000000:0000A000 00:00000000 00000000  1000 0 1 2 0000000000000000 7\n' +
                    '  13: 00000000:1388 00000000:0000 07 00000000:00000000 00:00000000 00000000  1000 0 2 2 0000000000000000 9\n'
                );
            }
            if (file === '/proc/net/udp6') return '  sl  local_address\n';
            return passthrough(realReadFileSync)(file, ...rest);
        });
        t.mock.method(fs, 'readdirSync', (dir: string, ...rest: unknown[]) =>
            dir === '/proc' ? ['77'] : passthrough(realReaddirSync)(dir, ...rest),
        );
        // Disk: state.diskFreeRatio of a 1000-block filesystem, for both the data
        // directory (tempDir here) and '/', which share a device unless state.dataDevice
        // is set.
        const realStatSync = fs.statSync;
        t.mock.method(fs, 'statfsSync', () => ({
            bsize: 1024 * 1024,
            blocks: 1000,
            bavail: Math.round((state.diskFreeRatio ?? 0.5) * 1000),
        }));
        t.mock.method(fs, 'statSync', (file: string, ...rest: unknown[]) =>
            file === '/' || file === tempDir
                ? { dev: file === tempDir ? (state.dataDevice ?? 1) : 1 }
                : passthrough(realStatSync)(file, ...rest),
        );
    }

    test('logs host-memory transitions with top processes, with hysteresis', async (t) => {
        const state: HostState = { availableKb: 400_000 }; // 39% of 1000MB: healthy
        mockHostMemory(t, state);
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [streamFixture()] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        const service = createHealthService(
            makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );
        const app = express();
        service.registerRoutes(app);
        const memoryEvents = () =>
            diagnostics.events.filter((e) => e.event.startsWith('host-memory-'));

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);
        assert.deepEqual(memoryEvents(), [], 'no event while memory is healthy');

        state.availableKb = 100_000; // ~90% used: an error
        await tickPoll(t);
        assert.equal(memoryEvents().length, 1, 'one event although the warning level opened too');
        assert.equal(memoryEvents()[0].event, 'host-memory-critical');
        assert.equal(memoryEvents()[0].availableMb, 98);
        assert.equal(memoryEvents()[0].totalMb, 1000);
        assert.equal(
            memoryEvents()[0].message,
            'Memory critical: 90% used (98MB of 1000MB available); top: ffmpeg(77)=97MB',
        );
        assert.deepEqual(memoryEvents()[0].topProcesses, [{ pid: 77, name: 'ffmpeg', rssMb: 97 }]);

        state.availableKb = 150_000; // ~85.4% used: under the error line, over its end line
        await tickPoll(t);
        assert.equal(memoryEvents().length, 1, 'no repeat events while still above the end line');

        state.availableKb = 190_000; // ~81% used: the error ends, the warning stays open
        await tickPoll(t);
        assert.equal(memoryEvents().length, 2);

        state.availableKb = 400_000; // ~61% used: under 65%
        await tickPoll(t);
        assert.deepEqual(
            memoryEvents().map((e) => [e.event, e.severity]),
            [
                ['host-memory-critical', 'error'],
                ['host-memory-recovered', 'error'],
                ['host-memory-recovered', 'warning'],
            ],
        );

        service.shutdown();
    });

    test('logs host-cpu-saturated/recovered with hysteresis and shows both in the Server events table', async (t) => {
        const state: HostState = { availableKb: 400_000, cpuSome10: 20 };
        mockHostMemory(t, state);
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [streamFixture()] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        const service = createHealthService(
            makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
            () => ({
                node: { cpuPercent: 4, ramBytes: 1 },
                srs: { cpuPercent: 31.5, ramBytes: 1 },
                relay: { cpuPercent: null, ramBytes: null },
                hostCpuPercent: null,
            }),
        );
        const cpuEvents = () => diagnostics.events.filter((e) => e.event.startsWith('host-cpu-'));
        const hostRows = () => service.getSrsEvents().filter((e) => e.source === 'host');

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);
        assert.deepEqual(cpuEvents(), []);

        // Five polls at 60 is 25 s of the 30 s needed (the first poll above was healthy).
        state.cpuSome10 = 60;
        for (let i = 0; i < 5; i++) await tickPoll(t);
        assert.deepEqual(cpuEvents(), [], 'not sustained long enough yet');
        await tickPoll(t);
        assert.equal(cpuEvents().length, 1);
        assert.equal(cpuEvents()[0].event, 'host-cpu-saturated');
        assert.equal(cpuEvents()[0].pressure10, 60);
        assert.equal(cpuEvents()[0].thresholdPercent, 50);
        assert.deepEqual(cpuEvents()[0].topConsumers, [
            { name: 'srs', cpuPercent: 31.5 },
            { name: 'node', cpuPercent: 4 },
        ]);
        assert.equal(hostRows().length, 1);
        assert.equal(hostRows()[0].type, 'problem');
        assert.match(hostRows()[0].message, /^CPU saturated: pressure 60%/);

        // Between the 30 and 50 lines: still open, however long it stays there.
        state.cpuSome10 = 40;
        for (let i = 0; i < 15; i++) await tickPoll(t);
        assert.equal(cpuEvents().length, 1);

        state.cpuSome10 = 10;
        for (let i = 0; i < 11; i++) await tickPoll(t);
        assert.equal(cpuEvents().length, 1, 'recovery needs 60 s below 30');
        await tickPoll(t);
        assert.deepEqual(
            cpuEvents().map((e) => e.event),
            ['host-cpu-saturated', 'host-cpu-pressure-recovered'],
        );
        assert.equal(cpuEvents()[1].peakPressure10, 60);
        assert.equal(hostRows().length, 2);
        assert.equal(hostRows()[1].type, 'recovered');

        service.shutdown();
    });

    test('logs host-disk transitions per filesystem, once for a shared device', async (t) => {
        const state: HostState = { availableKb: 400_000, diskFreeRatio: 0.5 };
        mockHostMemory(t, state);
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [streamFixture()] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        const service = createHealthService(
            makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );
        const app = express();
        service.registerRoutes(app);
        const diskEvents = () => diagnostics.events.filter((e) => e.event.startsWith('host-disk-'));

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);
        assert.deepEqual(diskEvents(), []);

        const hostAlerts = async () =>
            (await getSnapshot(app)).hostAlerts.map((a) => `${a.kind}:${a.severity}`);
        assert.deepEqual(await hostAlerts(), []);

        state.diskFreeRatio = 0.08; // 92% used: an error
        await tickPoll(t);
        assert.deepEqual(await hostAlerts(), ['disk:error'], 'the snapshot lists the open alert');
        assert.equal(diskEvents().length, 1, 'data dir and / are one device: one event');
        assert.equal(diskEvents()[0].event, 'host-disk-critical');
        assert.equal(diskEvents()[0].path, tempDir);
        assert.equal(diskEvents()[0].availableMb, 80);
        assert.equal(diskEvents()[0].totalMb, 1000);

        state.diskFreeRatio = 0.12; // 88% used: under the error line, over its end line
        await tickPoll(t);
        assert.equal(diskEvents().length, 1, 'no flapping inside the band');
        assert.deepEqual(await hostAlerts(), ['disk:error'], 'still open inside the band');

        state.diskFreeRatio = 0.3; // 70% used: the error ends, the warning stays
        await tickPoll(t);
        assert.deepEqual(await hostAlerts(), ['disk:warning']);

        state.diskFreeRatio = 0.5;
        await tickPoll(t);
        assert.deepEqual(await hostAlerts(), []);
        assert.deepEqual(
            diskEvents().map((e) => e.event),
            ['host-disk-critical', 'host-disk-recovered', 'host-disk-recovered'],
        );
        const rows = service.getSrsEvents().filter((e) => e.source === 'host');
        assert.deepEqual(
            rows.map((e) => e.type),
            ['problem', 'recovered', 'recovered'],
        );

        // A separate data device is checked on its own, alongside '/'.
        state.dataDevice = 2;
        state.diskFreeRatio = 0.05;
        await tickPoll(t);
        assert.deepEqual(
            diskEvents()
                .slice(3)
                .map((e) => e.path),
            [tempDir, '/'],
        );

        service.shutdown();
    });

    test('health-snapshot records node/srs/relay CPU and RSS, host memory and each output memory limit', async (t) => {
        mockHostMemory(t, { availableKb: 400_000 });
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [streamFixture()] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        const MB = 1024 * 1024;
        const service = createHealthService(
            makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
            () => ({
                node: { cpuPercent: 7, ramBytes: 1 }, // node RSS is read fresh, not from here
                srs: { cpuPercent: 12, ramBytes: 48 * MB },
                relay: { cpuPercent: null, ramBytes: 10 * MB },
                hostCpuPercent: null,
            }),
        );

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        const snapshot = diagnostics.events.find((e) => e.event === 'health-snapshot');
        assert.ok(snapshot, 'expected a health-snapshot event on the first poll');
        const { node, srs, relay } = snapshot.processes;
        assert.equal(node.cpuPercent, 7);
        assert.ok(node.rssBytes > 1, 'node RSS must be read from the live process');
        assert.ok(node.heapUsedBytes > 0);
        assert.ok(node.heapTotalBytes >= node.heapUsedBytes);
        assert.deepEqual(srs, { cpuPercent: 12, rssBytes: 48 * MB });
        assert.deepEqual(relay, { cpuPercent: null, rssBytes: 10 * MB });
        assert.deepEqual(snapshot.host, {
            totalBytes: 1024000 * 1024,
            availableBytes: 400_000 * 1024,
            swapUsedBytes: 0,
            dataDisk: {
                path: tempDir,
                totalBytes: 1000 * MB,
                availableBytes: 500 * MB,
            },
            cpuPressure: { some10: 0.88, some60: 0.38 },
            udp: {
                rcvbufErrors: 5,
                sockets: [{ port: 10080, rxQueueBytes: 40960, drops: 7 }],
                rcvbufErrorsDelta: null,
            },
        });

        service.shutdown();
    });

    test('health-snapshot reports how many datagrams the kernel dropped since the previous snapshot', async (t) => {
        const state: HostState = { availableKb: 400_000, rcvbufErrors: 5 };
        mockHostMemory(t, state);
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [streamFixture()] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        const service = createHealthService(
            makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );
        const deltas = () =>
            diagnostics.events
                .filter((e) => e.event === 'health-snapshot')
                .map((e) => e.host.udp.rcvbufErrorsDelta);

        t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
        service.start();
        await sleep(20);
        state.rcvbufErrors = 12;
        for (let i = 0; i < 12; i++) await tickPoll(t); // one minute: the next snapshot
        state.rcvbufErrors = 3; // a counter that went backwards (reset) is not a negative drop
        for (let i = 0; i < 12; i++) await tickPoll(t);

        assert.deepEqual(deltas(), [null, 7, 0]);

        service.shutdown();
    });

    test('health-snapshot still records node and host memory when no process-usage source is wired', async (t) => {
        mockHostMemory(t, { availableKb: 400_000 });
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [streamFixture()] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        const service = createHealthService(
            makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);

        const snapshot = diagnostics.events.find((e) => e.event === 'health-snapshot');
        assert.ok(snapshot);
        assert.ok(snapshot.processes.node.rssBytes > 0);
        assert.equal(snapshot.processes.node.cpuPercent, null);
        assert.deepEqual(snapshot.processes.srs, { cpuPercent: null, rssBytes: null });
        assert.equal(snapshot.host.availableBytes, 400_000 * 1024);

        service.shutdown();
    });

    test('records a failed ffprobe in diagnostics and the pipeline log, once per publisher in the log', async (t) => {
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [streamFixture()] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        const db = makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]);
        const service = createHealthService(
            db,
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(50);

        const failed = diagnostics.events.filter((e) => e.event === 'media-probe-failed');
        assert.equal(failed.length, 1);
        assert.equal(failed[0].pipelineId, 1);
        assert.equal(failed[0].reason, 'exit');
        assert.equal(failed[0].attempt, 1);
        assert.match(failed[0].error, /ffprobe did not detect a readable media stream/);
        const probeLogs = db.logs.filter((l) => l.event === 'probe_failed');
        assert.equal(probeLogs.length, 1);
        assert.equal(probeLogs[0].pipelineId, 1);

        service.shutdown();
    });

    test('a throw while recording a probe result is logged, not an unhandled rejection', async (t) => {
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/'))
                return jsonResponse({ code: 0, streams: [streamFixture()] });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const diagnostics = makeDiagnosticsSpy();
        diagnostics.event = (event) => {
            if (event === 'media-probe-failed') throw new Error('diagnostics write failed');
        };
        const rejections: unknown[] = [];
        const onRejection = (reason: unknown) => rejections.push(reason);
        process.on('unhandledRejection', onRejection);
        t.after(() => process.off('unhandledRejection', onRejection));
        const errors: string[] = [];
        t.mock.method(console, 'error', (...args: unknown[]) => errors.push(args.join(' ')));
        const service = createHealthService(
            makeFakeDb([{ id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 }]),
            makeFakeOutputService(),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );

        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(50);

        assert.deepEqual(rejections, []);
        assert.ok(
            errors.some((e) => /pipeline 1.*diagnostics write failed/.test(e)),
            `expected a logged probe error, got: ${JSON.stringify(errors)}`,
        );

        service.shutdown();
    });
});

describe('shared encodes (renditions) in the health snapshot', () => {
    const RENDITION_URL = 'rtmp://127.0.0.1:1935/internal/r1_720p_a0';
    const pipeline = { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1 };
    const stream = (overrides = {}) => ({
        id: 's1',
        name: 'key01',
        vhost: '__defaultVhost__',
        app: 'live',
        tcUrl: 'rtmp://x/live',
        live_ms: 0,
        publish: { active: true, cid: 'cid-1' },
        kbps: { recv_30s: 1000, send_30s: 0 },
        clients: 1,
        frames: 0,
        recv_bytes: 0,
        send_bytes: 0,
        ...overrides,
    });
    const outputRow = (overrides: Partial<Output>): Partial<Output> => ({
        id: '1-1',
        pipelineId: 1,
        seq: 1,
        name: 'out',
        desiredState: 'running',
        videoEncoding: 'copy',
        url: 'rtmp://dest.example/live/k',
        audioEncoding: 'copy',
        lastError: null,
        hasErrorHistory: false,
        ...overrides,
    });
    const renditionRow = (overrides = {}) =>
        outputRow({
            id: '1-1',
            name: 'Shared encode 720p · track 0',
            url: RENDITION_URL,
            videoEncoding: '720p',
            audioEncoding: '0',
            ...overrides,
        });
    const statsFor = (extra = {}) => ({
        status: 'running',
        pid: 1,
        bitrateKbps: null,
        startedAtMs: null,
        failures: 0,
        warningReason: null,
        memoryUsageBytes: null,
        memoryLimitBytes: null,
        cpuPercent: null,
        role: 'output',
        renditionId: null,
        ready: null,
        ...extra,
    });

    beforeEach(() => {
        process.chdir(tempDir);
    });

    afterEach(() => {
        process.chdir(originalCwd);
        delete require.cache[require.resolve('../src/services/health')];
        delete require.cache[require.resolve('../src/services/hostMonitor')];
        delete require.cache[require.resolve('../src/utils/appConfig')];
        delete require.cache[require.resolve('../src/utils/srsConfig')];
    });

    async function pollOnce(
        t: TestContext,
        {
            streams,
            outputs,
            outputStats = {},
            diagnostics,
            outputService,
        }: {
            streams: unknown[];
            outputs: Array<Partial<Output>>;
            outputStats?: Record<string, unknown>;
            diagnostics?: DiagnosticsLogger;
            outputService?: OutputService;
        },
    ) {
        t.mock.method(globalThis, 'fetch', async (url: unknown) => {
            if (String(url).includes('/streams/')) return jsonResponse({ code: 0, streams });
            return jsonResponse({ code: 0, clients: [] });
        });
        const createHealthService = loadHealthService(t);
        const service = createHealthService(
            makeFakeDb([pipeline], outputs),
            outputService ??
                ({
                    ...makeFakeOutputService(),
                    getStats: (id: string) => outputStats[id],
                } as unknown as OutputService),
            makeFakeSrtRelay(),
            makeFakeInputState(),
            diagnostics,
        );
        const app = express();
        service.registerRoutes(app);
        t.mock.timers.reset(); // pollOnce may run twice in one test
        t.mock.timers.enable({ apis: ['setInterval'] });
        service.start();
        await sleep(20);
        const snapshot = await getSnapshot(app);
        service.shutdown();
        return snapshot;
    }

    test('a rendition reports its readers: clients minus the publisher of internal/<name>', async (t) => {
        const snapshot = await pollOnce(t, {
            streams: [
                stream(),
                stream({
                    id: 's2',
                    name: 'r1_720p_a0',
                    app: 'internal',
                    clients: 3,
                    publish: { active: true, cid: 'cid-2' },
                }),
            ],
            outputs: [renditionRow()],
            outputStats: { '1-1': statsFor({ role: 'rendition', ready: true }) },
        });

        const out = snapshot.pipelines['1'].outputs['1-1'];
        assert.equal(out.readers, 2);
        assert.equal(out.role, 'rendition');
        assert.equal(out.ready, true);
    });

    test('a rendition with no live internal stream has 0 readers; other outputs have null', async (t) => {
        const snapshot = await pollOnce(t, {
            streams: [stream()],
            outputs: [renditionRow(), outputRow({ id: '1-2' })],
            outputStats: {
                '1-1': statsFor({ role: 'rendition', ready: false }),
                '1-2': statsFor({ renditionId: '1-1' }),
            },
        });

        const { outputs } = snapshot.pipelines['1'];
        assert.equal(outputs['1-1'].readers, 0);
        assert.equal(outputs['1-2'].readers, null);
        assert.equal(outputs['1-2'].renditionId, '1-1');
        assert.equal(outputs['1-2'].role, 'output');
    });

    test('an internal stream that is not publishing does not count', async (t) => {
        const snapshot = await pollOnce(t, {
            streams: [
                stream(),
                stream({
                    id: 's2',
                    name: 'r1_720p_a0',
                    app: 'internal',
                    clients: 4,
                    publish: { active: false },
                }),
            ],
            outputs: [renditionRow()],
            outputStats: { '1-1': statsFor({ role: 'rendition' }) },
        });

        assert.equal(snapshot.pipelines['1'].outputs['1-1'].readers, 0);
    });

    test('internal streams never change the pipeline input, its readers, or restart outputs', async (t) => {
        const withInternal = [
            stream({ clients: 2 }),
            // Even one named exactly like the pipeline key, in the internal app.
            stream({ id: 's2', name: 'key01', app: 'internal', clients: 9 }),
            stream({ id: 's3', name: 'r1_720p_a0', app: 'internal', clients: 5 }),
        ];
        const without = [stream({ clients: 2 })];
        const run = async (streams: ReturnType<typeof stream>[]) => {
            const outputService = {
                ...makeFakeOutputService(),
                getStats: () => statsFor(),
            } as unknown as ReturnType<typeof makeFakeOutputService>;
            const snapshot = await pollOnce(t, {
                streams,
                outputs: [renditionRow()],
                outputService,
            });
            return { input: snapshot.pipelines['1'].input, restarts: outputService.restarts };
        };

        const a = await run(without);
        const b = await run(withInternal);

        assert.equal(b.input.connected, true);
        assert.equal(b.input.readers, 1);
        // uptimeMs is wall-clock dependent; everything else must be identical.
        const stable = ({ uptimeMs: _uptimeMs, ...rest }: { uptimeMs?: unknown }) => rest;
        assert.deepEqual(stable(b.input), stable(a.input));
        assert.equal(b.restarts.length, a.restarts.length);
    });

    test('an internal stream alone does not make a pipeline live', async (t) => {
        const snapshot = await pollOnce(t, {
            streams: [stream({ id: 's2', name: 'key01', app: 'internal', clients: 3 })],
            outputs: [],
            outputStats: {},
        });

        assert.equal(snapshot.pipelines['1'].input.connected, false);
        assert.equal(snapshot.pipelines['1'].input.live, false);
    });

    test('the diagnostics snapshot leaves out stopped outputs', async (t) => {
        const diagnostics = makeDiagnosticsSpy();
        await pollOnce(t, {
            streams: [stream()],
            outputs: [outputRow({ id: '1-1' }), outputRow({ id: '1-2' })],
            outputStats: {
                '1-1': statsFor({}),
                '1-2': statsFor({ status: 'stopped', pid: null }),
            },
            diagnostics,
        });

        const snapshot = diagnostics.events.find((e) => e.event === 'health-snapshot');
        assert.ok(snapshot);
        assert.deepEqual(Object.keys(snapshot.pipelines['1'].outputs), ['1-1']);
    });

    test('the diagnostics snapshot carries role and renditionId per output', async (t) => {
        const diagnostics = makeDiagnosticsSpy();
        await pollOnce(t, {
            streams: [stream()],
            outputs: [renditionRow(), outputRow({ id: '1-2' })],
            outputStats: {
                '1-1': statsFor({ role: 'rendition', ready: true }),
                '1-2': statsFor({ renditionId: '1-1' }),
            },
            diagnostics,
        });

        const snapshot = diagnostics.events.find((e) => e.event === 'health-snapshot');
        assert.ok(snapshot);
        const outputs = snapshot.pipelines['1'].outputs;
        assert.equal(outputs['1-1'].role, 'rendition');
        assert.equal(outputs['1-1'].renditionId, null);
        assert.equal(outputs['1-1'].ready, true);
        assert.equal(outputs['1-2'].role, 'output');
        assert.equal(outputs['1-2'].renditionId, '1-1');
    });
});
