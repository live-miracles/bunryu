import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePipelines, pipelineBusyHint } from '../public/ts/core/pipeline.ts';
import {
    renderSharedEncodeRows,
    sharedEncodeIndicator,
    sharedEncodeUsage,
    SHARED_ENCODE_RESTART_LOCKOUT_MS,
    type SharedEncodeCardDeps,
    type SharedEncodeSide,
    type SharedEncodeStatus,
} from '../public/ts/features/shared-encodes.ts';
import type { StatusIssue } from '../public/ts/core/status.ts';
import type {
    LayoutOrderEntry,
    Output,
    OutputStatus,
    OutputView,
    Pipeline,
    PipelineHealth,
    PipelineView,
} from '../public/ts/types.ts';
import type { Pipeline as ServerPipeline } from '../src/types.ts';
import { sharedEncodeIssue } from '../src/utils/outputStatus.ts';
import { sharedEncodeLabel } from '../public/ts/core/renditions.ts';
import { buildHealthVerdicts } from '../src/utils/healthVerdicts.ts';

const ENCODINGS = ['copy', '720p', '1080p', 'vertical_rotate'];
const R720 = 'rtmp://127.0.0.1:21935/internal/r1_720p_a1';

const outputRow = (id: string, overrides: Partial<Output> = {}): Output => ({
    id,
    pipelineId: '1',
    seq: Number(id.split('-')[1]),
    name: `out ${id}`,
    desiredState: 'running',
    videoEncoding: 'copy',
    url: `rtmp://dest.example/live/${id}`,
    audioEncoding: 'copy',
    watchUrl: '',
    lastError: null,
    hasErrorHistory: false,
    ...overrides,
});
const renditionRow = (
    id: string,
    url: string,
    video: string,
    audio: string,
    overrides: Partial<Output> = {},
) =>
    outputRow(id, {
        name: `Shared encode ${video} · track ${audio}`,
        url,
        videoEncoding: video,
        audioEncoding: audio,
        ...overrides,
    });

// An output's health as the server sends it: the dashboard's OutputStatus with the two
// shared-encode fields always present, which the server's verdict rules require.
type OutputHealthRow = OutputStatus & { renditionId: string | null; ready: boolean | null };

const outputHealth = (overrides: Partial<OutputStatus> = {}): OutputHealthRow => ({
    status: 'running',
    pid: 1,
    bitrateKbps: 3000,
    startedAtMs: Date.now() - 65_000,
    failures: 0,
    nextRetryAtMs: null,
    warningReason: null,
    warningSinceMs: null,
    speed: null,
    lastError: null,
    hasErrorHistory: false,
    memoryUsageBytes: null,
    memoryLimitBytes: null,
    cpuPercent: null,
    role: 'output',
    renditionId: null,
    ready: null,
    readers: null,
    ...overrides,
});

// A live input with good media: the right half of a shared encode's dot is green.
const GOOD_INPUT = {
    connected: true,
    live: true,
    mediaOk: true,
    mediaError: null,
    recvBitrateKbps: 4000,
    uptimeMs: 120_000,
    audioTracks: [{}],
    audio: null,
};

// The slice of a pipeline's health these tests need; the SRT bonding block is left out.
function pipelineHealthOf(
    outputs: Record<string, OutputHealthRow>,
): PipelineHealth & { outputs: Record<string, OutputHealthRow> } {
    return { input: GOOD_INPUT, outputs, alerts: [] } as unknown as PipelineHealth & {
        outputs: Record<string, OutputHealthRow>;
    };
}

function parse({
    outputs,
    health = {},
    layoutOrder = [],
}: {
    outputs: Output[];
    health?: Record<string, OutputHealthRow>;
    layoutOrder?: LayoutOrderEntry[];
}): PipelineView {
    // The server and the dashboard type a pipeline differently (a number id, no URLs).
    const serverPipelines: ServerPipeline[] = [
        { id: 1, name: 'P1', streamKey: 'key01', streamKeyId: 1, groupId: null },
    ];
    const pipelines: Pipeline[] = [
        {
            id: '1',
            name: 'P1',
            streamKey: 'key01',
            streamKeyId: 1,
            groupId: null,
            rtmpPublishUrl: '',
            srtPublishUrl: '',
            rtmpPublishUrlLocal: '',
            srtPublishUrlLocal: '',
        },
    ];
    const pipelineHealth = pipelineHealthOf(health);
    return parsePipelines(
        { pipelines, outputs, layoutOrder, encodings: ENCODINGS },
        {
            pipelines: { 1: pipelineHealth },
            // What the server sends: its verdicts on the same outputs and health.
            verdicts: buildHealthVerdicts({
                pipelines: serverPipelines,
                outputs: outputs.map((o) => ({ ...o, pipelineId: 1 })),
                health: { 1: pipelineHealth },
            }),
        },
    )[0];
}

// An output of the parsed pipeline; the test fails here if it is not there.
function outOf(p: PipelineView, id: string): OutputView {
    const out = p.outs.find((o) => o.id === id);
    assert.ok(out, `output ${id}`);
    return out;
}

// The first match of `re` in `html`; the test fails here when there is none.
function firstMatch(html: string, re: RegExp): RegExpMatchArray {
    const m = html.match(re);
    assert.ok(m, `${re} in the html`);
    return m;
}

const FLEET = () => [
    outputRow('1-1', { name: 'Plain', url: 'rtmp://plain.example/live/k' }),
    renditionRow('1-2', R720, '720p', '1', { name: 'Shared encode 720p · track 2' }),
    outputRow('1-3', { name: 'YouTube', videoEncoding: '720p', audioEncoding: '1' }),
    outputRow('1-4', { name: 'Twitch', videoEncoding: '720p', audioEncoding: '1' }),
    outputRow('1-5', {
        name: 'Multi',
        audioEncoding: '0,1',
        url: 'srt://dest.example:9000?mode=caller',
    }),
    outputRow('1-7', { name: 'No encode yet', videoEncoding: '1080p', audioEncoding: 'copy' }),
];

describe('parsePipelines: shared encodes', () => {
    test('rendition rows go to renditions; outs keeps only the user outputs, in order', () => {
        const p = parse({ outputs: FLEET() });

        assert.deepEqual(
            p.outs.map((o) => o.id),
            ['1-1', '1-3', '1-4', '1-5', '1-7'],
        );
        assert.deepEqual(
            p.renditions.map((o) => o.id),
            ['1-2'],
        );
    });

    test('a shared encode wanted running keeps delete and key change disabled after the outputs stop', () => {
        const stop = 'Stop all outputs before deleting';
        const rendition = (desiredState: 'running' | 'stopped') =>
            outputRow('1-2', {
                url: R720,
                videoEncoding: '720p',
                audioEncoding: '1',
                desiredState,
            });
        const user = (desiredState: 'running' | 'stopped') => outputRow('1-1', { desiredState });

        assert.equal(
            pipelineBusyHint(parse({ outputs: [user('running'), rendition('running')] }), stop),
            stop,
        );
        assert.match(
            pipelineBusyHint(parse({ outputs: [user('stopped'), rendition('running')] }), stop) ??
                '',
            /shared encode is still stopping/,
        );
        assert.equal(
            pipelineBusyHint(parse({ outputs: [user('stopped'), rendition('stopped')] }), stop),
            null,
        );
    });

    test('a pipeline with no shared encodes has an empty renditions list', () => {
        const p = parse({ outputs: [outputRow('1-1')] });
        assert.deepEqual(p.renditions, []);
        assert.equal(p.outs.length, 1);
    });

    test('outputs with a shared recipe point at their rendition; the rest do not', () => {
        const p = parse({ outputs: FLEET() });
        const byId = Object.fromEntries(p.outs.map((o) => [o.id, o]));

        assert.equal(byId['1-3'].sharedEncode?.id, '1-2');
        assert.equal(byId['1-4'].sharedEncode?.id, '1-2');
        assert.equal(byId['1-1'].sharedEncode, null, 'plain copy');
        assert.equal(byId['1-5'].sharedEncode, null, 'multi-track');
        assert.equal(byId['1-7'].sharedEncode, null, 'rendition not created yet');
    });

    test('a rendition lists its dependents', () => {
        const p = parse({ outputs: FLEET() });
        assert.deepEqual(
            p.renditions[0].dependents.map((d) => d.name),
            ['YouTube', 'Twitch'],
        );
    });

    test('health fills ready, readers and status on the rendition', () => {
        const p = parse({
            outputs: FLEET(),
            health: {
                '1-2': outputHealth({ role: 'rendition', ready: true, readers: 2 }),
            },
        });

        assert.equal(p.renditions[0].ready, true);
        assert.equal(p.renditions[0].readers, 2);
        assert.equal(p.renditions[0].status, 'running');
    });

    test('a stale layout order that mentions a rendition id changes nothing for outs', () => {
        const p = parse({
            outputs: FLEET(),
            layoutOrder: [{ id: 1, outs: ['1-4', '1-2', '1-3'] }],
        });

        assert.deepEqual(
            p.outs.map((o) => o.id),
            ['1-4', '1-3', '1-1', '1-5', '1-7'],
        );
        assert.deepEqual(
            p.renditions.map((o) => o.id),
            ['1-2'],
        );
    });
});

describe('parsePipelines: outputs that started direct', () => {
    test('a running output that is not reading the encode is not linked to it, and is not its dependent', () => {
        const p = parse({
            outputs: FLEET(),
            health: {
                '1-2': outputHealth({ role: 'rendition', ready: true, readers: 1 }),
                // started while it was alone with its recipe: running, reading the input
                '1-3': outputHealth({ renditionId: null }),
                // started later: reads the encode
                '1-4': outputHealth({ renditionId: '1-2' }),
            },
        });
        const byId = Object.fromEntries(p.outs.map((o) => [o.id, o]));

        assert.equal(byId['1-3'].sharedEncode, null);
        assert.equal(byId['1-4'].sharedEncode?.id, '1-2');
        assert.deepEqual(
            p.renditions[0].dependents.map((d) => d.id),
            ['1-4'],
        );
    });

    test('outputs that are not running yet are linked: they will read the encode when they start', () => {
        const p = parse({
            outputs: FLEET(),
            health: { '1-3': outputHealth({ status: 'stopped', startedAtMs: null }) },
        });
        assert.equal(outOf(p, '1-3').sharedEncode?.id, '1-2');
        assert.deepEqual(
            p.renditions[0].dependents.map((d) => d.id),
            ['1-3', '1-4'],
        );
    });

    test('a running direct output gets no waiting warning, even while the encode is down', () => {
        const p = parse({
            outputs: FLEET(),
            health: {
                '1-2': outputHealth({ role: 'rendition', ready: false, status: 'failed' }),
                '1-3': outputHealth({ renditionId: null }),
            },
        });
        assert.equal(sharedEncodeIssue(outOf(p, '1-3')), null);
    });
});

describe('sharedEncodeIssue', () => {
    const view = (rendition: Partial<OutputStatus> = {}, output: Partial<OutputStatus> = {}) => {
        const p = parse({
            outputs: FLEET(),
            health: {
                '1-2': outputHealth({ role: 'rendition', ...rendition }),
                '1-3': outputHealth({ status: 'stopped', startedAtMs: null, ...output }),
            },
        });
        return outOf(p, '1-3');
    };

    test('waiting for a rendition that is not ready yet', () => {
        const issue = sharedEncodeIssue(view({ status: 'running', ready: false }));
        assert.ok(issue);
        assert.equal(issue.severity, 'warning');
        assert.equal(issue.message, 'Waiting for Shared encode 720p · track 2');
    });

    test('a failed rendition is named with its last error line', () => {
        const issue = sharedEncodeIssue(
            view({
                status: 'failed',
                ready: false,
                lastError: `${Date.now()}\nexit=1\nConnection refused`,
                failures: 2,
            }),
        );
        assert.ok(issue);
        assert.equal(issue.severity, 'warning');
        assert.equal(issue.message, 'Shared encode failed: Connection refused');
    });

    test('a rendition that is between retries with a current error counts as failed', () => {
        const issue = sharedEncodeIssue(
            view({
                status: 'stopped',
                startedAtMs: null,
                failures: 1,
                ready: false,
                lastError: `${Date.now()}\nexit=1\nBroken pipe`,
            }),
        );
        assert.ok(issue);
        assert.equal(issue.message, 'Shared encode failed: Broken pipe');
    });

    test('also while the output itself is in the failed state after being restarted by the rendition', () => {
        const issue = sharedEncodeIssue(
            view({ status: 'running', ready: false }, { status: 'failed' }),
        );
        assert.ok(issue);
        assert.match(issue.message, /^Waiting for Shared encode /);
    });

    test('nothing to say when the rendition is ready, the output runs, or it is stopped', () => {
        assert.equal(sharedEncodeIssue(view({ status: 'running', ready: true })), null);
        assert.equal(
            sharedEncodeIssue(view({ ready: false, status: 'running' }, { status: 'running' })),
            null,
        );
        const p = parse({
            outputs: FLEET().map((o) =>
                o.id === '1-3' ? { ...o, desiredState: 'stopped' as const } : o,
            ),
        });
        assert.equal(sharedEncodeIssue(outOf(p, '1-3')), null);
    });

    test('an output without a shared encode has no issue', () => {
        const p = parse({ outputs: FLEET() });
        assert.equal(sharedEncodeIssue(outOf(p, '1-1')), null);
        assert.equal(sharedEncodeIssue(outOf(p, '1-7')), null);
    });

    test('a rendition whose desired state is stopped is idle, not an error', () => {
        const p = parse({
            outputs: FLEET().map((o) =>
                o.id === '1-2' ? { ...o, desiredState: 'stopped' as const } : o,
            ),
            health: { '1-3': outputHealth({ status: 'stopped', startedAtMs: null }) },
        });
        const issue = sharedEncodeIssue(outOf(p, '1-3'));
        assert.ok(issue);
        assert.match(issue.message, /^Waiting for Shared encode /);
    });
});

describe('sharedEncodeLabel and sharedEncodeUsage', () => {
    // Only these four fields of a rendition are read here.
    const r = (
        video: string,
        audio: string,
        dependents: unknown[] = [],
        readers: number | null = null,
    ) =>
        ({
            videoEncoding: video,
            audioEncoding: audio,
            dependents,
            readers,
        }) as unknown as OutputView;

    test('names the video unless it is copy and the audio track as T<n>', () => {
        assert.equal(sharedEncodeLabel(r('720p', '1')), '720p · T2');
        assert.equal(sharedEncodeLabel(r('copy', '0')), 'T1');
        assert.equal(sharedEncodeLabel(r('1080p', 'copy')), '1080p');
    });

    test('counts the outputs that use it and the clients reading it', () => {
        assert.equal(sharedEncodeUsage(r('copy', '0', [{}], null)), '1 out · 0 reads');
        assert.equal(sharedEncodeUsage(r('copy', '0', [{}, {}], 1)), '2 outs · 1 read');
    });
});

describe('Shared encodes card', () => {
    const side = (status: SharedEncodeStatus, issues: StatusIssue[] = []): SharedEncodeSide => ({
        status,
        issues,
    });
    const deps = (overrides: Partial<SharedEncodeCardDeps> = {}): SharedEncodeCardDeps => ({
        restartLocked: () => false,
        ...overrides,
    });
    // The pipeline with the verdicts the two halves of the dot show replaced: the encode's
    // own, and the input's.
    const withSides = (
        pipeline: PipelineView,
        { ffmpeg, input }: { ffmpeg?: SharedEncodeSide; input?: SharedEncodeSide },
    ): PipelineView => ({
        ...pipeline,
        input: { ...pipeline.input, verdict: input ?? pipeline.input.verdict },
        renditions: pipeline.renditions.map((r) => ({
            ...r,
            verdict: { ...r.verdict, withoutInput: ffmpeg ?? r.verdict.withoutInput },
        })),
    });
    const pipelineWith = (renditionHealth: Partial<OutputStatus> = {}, rows = FLEET()) =>
        parse({
            outputs: rows,
            health: {
                '1-2': outputHealth({
                    role: 'rendition',
                    ready: true,
                    readers: 2,
                    cpuPercent: 41,
                    memoryUsageBytes: 90 * 1024 * 1024,
                    memoryLimitBytes: 650 * 1024 * 1024,
                    ...renditionHealth,
                }),
            },
        });

    test('shows one row per rendition with name, counts, uptime and metrics', () => {
        const html = renderSharedEncodeRows(pipelineWith(), deps());

        assert.equal((html.match(/data-shared-encode=/g) ?? []).length, 1);
        assert.ok(
            !html.includes('Shared encode'),
            'the card title already says it; the row shows only the encoding',
        );
        assert.match(html, />720p</);
        assert.match(html, />T2</);
        assert.match(html, /2 outs · 2 reads/);
        assert.match(html, /1m 5s/);
        // An encode always shows its CPU (what it costs); the other figures only when off.
        assert.match(html, /title="CPU \(% of a core\)"[^>]*>41%?</);
        assert.ok(!/title="(bitrate|memory)/.test(html), 'a healthy encode has no other figure');
    });

    test('shows each figure that is off as its own badge, like an output card', () => {
        const html = renderSharedEncodeRows(
            pipelineWith({ bitrateKbps: 120, memoryUsageBytes: 600 * 1024 * 1024, speed: 0.8 }),
            deps(),
        );

        assert.match(html, /badge-warning[^>]*title="bitrate: below 200 kbps">120 kbps</);
        assert.match(html, /title="memory"/);
        assert.match(html, /title="speed \(x realtime\)"/);
        assert.match(html, /title="CPU \(% of a core\)"/);
    });

    describe('status dot', () => {
        const dot = (html: string) => firstMatch(html, /<div aria-label="status"[^>]*>/)[0];
        // The text of the problems, on the row under the dot.
        const issues = (html: string) =>
            firstMatch(html, /data-shared-encode-issues>((?:<div[^>]*>[^<]*<\/div>)+)<\/div>/)[1];

        test('is split: the left half is FFmpeg, the right half is the SRS input', () => {
            const html = renderSharedEncodeRows(
                withSides(pipelineWith(), {
                    ffmpeg: side('error', [{ severity: 'error', message: 'x' }]),
                    input: side('warn', [{ severity: 'warning', message: 'y' }]),
                }),
                deps(),
            );
            assert.match(
                dot(html),
                /var\(--dot-bad\) 0 45%, transparent 45% 55%, var\(--dot-warn\) 55% 100%/,
            );
        });

        test('lists the problems of both halves on the row, with no tooltip', () => {
            const html = renderSharedEncodeRows(
                withSides(pipelineWith(), {
                    ffmpeg: side('error', [{ severity: 'error', message: 'enc died' }]),
                    input: side('warn', [{ severity: 'warning', message: 'no keyframes' }]),
                }),
                deps(),
            );
            const text = issues(html);
            assert.match(text, /<div class="text-error text-xs leading-snug">enc died<\/div>/);
            assert.match(
                text,
                /<div class="text-warning text-xs leading-snug">no keyframes<\/div>/,
            );
            assert.ok(text.indexOf('enc died') < text.indexOf('no keyframes'), 'FFmpeg first');
            assert.ok(!/aria-label="status"[^>]*js-tooltip/.test(html));
        });

        test('a healthy encode lists nothing', () => {
            assert.ok(
                !/data-shared-encode-issues/.test(renderSharedEncodeRows(pipelineWith(), deps())),
            );
        });

        test('an encode nobody uses is grey on both sides and says it is idle', () => {
            const rows = FLEET().map((o) =>
                o.id === '1-2' ? { ...o, desiredState: 'stopped' as const } : o,
            );
            const html = renderSharedEncodeRows(
                withSides(
                    pipelineWith({ status: 'stopped', startedAtMs: null, ready: false }, rows),
                    { input: side('error', [{ severity: 'error', message: 'z' }]) },
                ),
                deps(),
            );
            assert.match(
                dot(html),
                /var\(--dot-off\) 0 45%, transparent 45% 55%, var\(--dot-off\) 55% 100%/,
            );
            assert.match(issues(html), /Idle: it starts with the first output that uses it\./);
            assert.ok(!/>z</.test(html), 'the input problem is not listed while idle');
        });
    });

    test('sharedEncodeIndicator greys both halves for an encode nobody uses', () => {
        const rendition = pipelineWith().renditions[0];
        const input = side('error', [{ severity: 'error', message: 'z' }]);
        const live = sharedEncodeIndicator(rendition, side('good'), input);
        assert.equal(live.idle, false);
        assert.equal(live.input.status, 'error');
        const idle = sharedEncodeIndicator(
            { ...rendition, desiredState: 'stopped' },
            side('good'),
            input,
        );
        assert.equal(idle.idle, true);
        assert.deepEqual([idle.ffmpeg.status, idle.input.status], ['off', 'off']);
        assert.deepEqual(idle.input.issues, []);
    });

    test('shows the encoding as badges like an output card: video if not copy, audio as T<n>', () => {
        const only = (video: string, audio: string) =>
            renderSharedEncodeRows(
                parse({
                    outputs: [
                        renditionRow(
                            '1-2',
                            `rtmp://127.0.0.1:21935/internal/r1_${video}_a${audio}`,
                            video,
                            audio,
                        ),
                    ],
                    health: { '1-2': outputHealth({ role: 'rendition', ready: true, readers: 0 }) },
                }),
                deps(),
            );
        const both = only('720p', '1');
        assert.match(
            both,
            /<span class="badge badge-sm badge-accent badge-soft whitespace-nowrap">720p<\/span>/,
        );
        assert.match(
            both,
            /<span class="badge badge-xs badge-accent badge-soft whitespace-nowrap">T2<\/span>/,
        );

        const audioOnly = only('copy', '0');
        assert.match(audioOnly, />T1</);
        assert.ok(!audioOnly.includes('>copy<'), 'copy video is not a badge');
        assert.ok(!audioOnly.includes('badge-sm badge-accent'));

        const videoOnly = only('1080p', 'copy');
        assert.match(videoOnly, />1080p</);
        assert.ok(!videoOnly.includes('badge-xs badge-accent'), 'source audio is not a badge');
    });

    test('uses singular forms and zero readers', () => {
        const p = pipelineWith(
            { readers: 0 },
            FLEET().filter((o) => o.id !== '1-4'),
        );
        assert.match(renderSharedEncodeRows(p, deps()), /1 out · 0 reads/);
        const p1 = pipelineWith({ readers: 1 });
        assert.match(renderSharedEncodeRows(p1, deps()), /2 outs · 1 read\b/);
    });

    test('renders nothing for a pipeline without renditions', () => {
        assert.equal(renderSharedEncodeRows(parse({ outputs: [outputRow('1-1')] }), deps()), '');
    });

    test('shows failures and the current last error with its time', () => {
        const ts = new Date(2026, 9, 17, 12, 34, 56).getTime();
        const html = renderSharedEncodeRows(
            pipelineWith({
                status: 'failed',
                startedAtMs: null,
                failures: 3,
                lastError: `${ts}\nexit=1\nServer returned 403`,
                hasErrorHistory: true,
            }),
            deps(),
        );

        assert.match(html, /Server returned 403/);
        assert.match(html, /12:34:56/);
        assert.match(html, />3</, 'failure count');
        assert.match(html, /data-action="error-info" data-out-id="1-2"/);
    });

    test('no error line while the rendition is stopped, no failure badge at zero', () => {
        const ts = Date.now();
        const pipeline = pipelineWith({ lastError: `${ts}\nboom` }).renditions.length
            ? parse({
                  outputs: FLEET().map((o) =>
                      o.id === '1-2' ? { ...o, desiredState: 'stopped' as const } : o,
                  ),
                  health: {
                      '1-2': outputHealth({
                          status: 'stopped',
                          lastError: `${ts}\nboom`,
                          startedAtMs: null,
                      }),
                  },
              })
            : null;
        // (A pipeline without renditions would have failed inside the render below.)
        assert.ok(pipeline);
        const stopped = renderSharedEncodeRows(pipeline, deps());
        assert.ok(!stopped.includes('boom'));
        assert.ok(!renderSharedEncodeRows(pipelineWith(), deps()).includes('badge-error'));
    });

    test('History only when there is a history; Restart only enabled while running and not locked', () => {
        const none = renderSharedEncodeRows(pipelineWith(), deps());
        assert.ok(!none.includes('data-action="error-info"'));
        assert.match(none, /data-action="restart-shared" data-out-id="1-2"(?![^>]*disabled)/);

        const locked = renderSharedEncodeRows(pipelineWith(), deps({ restartLocked: () => true }));
        assert.match(locked, /data-action="restart-shared"[^>]*disabled/);

        const stopped = renderSharedEncodeRows(
            pipelineWith({ status: 'stopped', startedAtMs: null, ready: false }),
            deps(),
        );
        assert.match(stopped, /data-action="restart-shared"[^>]*disabled/);
        assert.equal(SHARED_ENCODE_RESTART_LOCKOUT_MS, 5000);
    });

    test('History is red only while the latest record is a crash', () => {
        const button = (over: Partial<OutputStatus>) =>
            firstMatch(
                renderSharedEncodeRows(pipelineWith({ hasErrorHistory: true, ...over }), deps()),
                /<button[^>]*data-action="error-info"[^>]*>/,
            )[0];

        assert.match(button({ lastError: `${Date.now()}\nexit=1` }), /text-error/);
        assert.ok(!/text-error/.test(button({ lastError: null })));
    });

    test('Restart is styled like Start/Stop and sits between the status dot and the encoding', () => {
        const html = renderSharedEncodeRows(pipelineWith(), deps());
        const dot = html.indexOf('aria-label="status"');
        const restart = html.indexOf('data-action="restart-shared"');
        const name = html.indexOf('>720p<');
        const history = html.indexOf('data-action="error-info"');

        assert.ok(
            dot >= 0 && dot < restart && restart < name,
            'dot, then Restart, then the encoding',
        );
        assert.match(
            html,
            /<button class="btn btn-xs btn-square btn-warning btn-outline"[^>]*data-action="restart-shared"/,
        );
        assert.ok(
            !/btn-ghost[^>]*data-action="restart-shared"/.test(html),
            'not the ghost icon button',
        );
        assert.equal(history, -1, 'no history yet in this fixture');
        const withHistory = renderSharedEncodeRows(pipelineWith({ hasErrorHistory: true }), deps());
        assert.ok(
            withHistory.indexOf('data-action="error-info"') > withHistory.indexOf('>720p<'),
            'History stays on the right',
        );
    });

    test('one wrapping row like an output card: dot, Restart, every badge, History pushed to the end', () => {
        const html = renderSharedEncodeRows(
            pipelineWith({ hasErrorHistory: true, failures: 2, bitrateKbps: 120 }),
            deps(),
        );
        const at = (needle: string) => html.indexOf(needle);
        const order = [
            at('aria-label="status"'),
            at('data-action="restart-shared"'),
            at('>720p<'),
            at('>T2<'),
            at('1m 5s'),
            at('2 outs · 2 reads'),
            at('120 kbps'),
            at('badge-error'),
            at('data-action="error-info"'),
        ];

        assert.ok(
            order.every((i) => i >= 0),
            JSON.stringify(order),
        );
        assert.deepEqual(
            order,
            [...order].sort((a, b) => a - b),
            'dot, Restart, encoding, uptime, counts, metrics, failures, then History',
        );
        // All of them are siblings in one wrapping flex row, so they only wrap when
        // the card is too narrow; History is the right-aligned item at the end.
        assert.equal((html.match(/flex-wrap/g) ?? []).length, 1, 'a single wrapping row');
        assert.match(html, /ml-auto[^"]*">\s*<button[^>]*data-action="error-info"/);
    });

    test('lists the dependent output names in the tooltip', () => {
        const html = renderSharedEncodeRows(pipelineWith(), deps());
        assert.match(html, /js-tooltip/);
        assert.match(html, /YouTube/);
        assert.match(html, /Twitch/);
        assert.ok(!html.includes('Plain'), 'only outputs that use it');
    });

    test('every string from names and errors is escaped', () => {
        const evil = '<img src=x onerror=alert(1)>';
        const rows = FLEET().map((o) =>
            o.id === '1-3' ? { ...o, name: evil } : o.id === '1-2' ? { ...o, name: evil } : o,
        );
        const html = renderSharedEncodeRows(
            parse({
                outputs: rows,
                health: {
                    '1-2': outputHealth({
                        role: 'rendition',
                        ready: false,
                        status: 'failed',
                        startedAtMs: null,
                        failures: 1,
                        lastError: `${Date.now()}\n${evil}`,
                    }),
                },
            }),
            deps(),
        );

        assert.ok(!html.includes('<img'), html);
        assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    });
});
