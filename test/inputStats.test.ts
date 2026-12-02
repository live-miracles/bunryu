import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { videoSpec, audioSpecLines, keyframeSpec } from '../public/ts/core/media-spec.ts';
import { renderInputStats } from '../public/ts/features/input-stats-view.ts';
import { withInputVerdict } from './helpers/verdicts.ts';
import type { AudioTrackInfo, KeyframeStats, PipelineView } from '../public/ts/types.ts';

const video = {
    codec: 'h264',
    width: 1920,
    height: 1080,
    fps: 50,
    fieldOrder: 'progressive',
    profile: 'High',
    level: '4.2',
};
const track = (over: Partial<AudioTrackInfo>): AudioTrackInfo => ({
    index: 0,
    codec: 'aac',
    sampleRate: 48000,
    channels: 2,
    profile: 'LC',
    language: null,
    title: null,
    pid: null,
    ...over,
});

describe('videoSpec', () => {
    test('reads as one line with scan+rate and an L-prefixed level', () => {
        assert.equal(videoSpec(video), 'h264 1920x1080p50 High L4.2');
    });

    test('marks interlaced field order', () => {
        assert.equal(
            videoSpec({ ...video, fps: 25, fieldOrder: 'tt' }),
            'h264 1920x1080i25tff High L4.2',
        );
    });

    test('escapes the codec, profile and level, which come from ffprobe and SRS', () => {
        const spec = videoSpec({ ...video, codec: '<b>', profile: '"x"', level: '<i>' });
        assert.equal(spec, '&lt;b&gt; 1920x1080p50 &quot;x&quot; L&lt;i&gt;');
    });

    test('is null until the size is known', () => {
        assert.equal(videoSpec({ ...video, width: 0 }), null);
        assert.equal(videoSpec(null), null);
    });
});

describe('keyframeSpec', () => {
    const kf = (over: Partial<KeyframeStats>) => ({
        windowSec: 12,
        spanSec: 11.96,
        keyframes: 6,
        meanGapSec: 2,
        maxGapSec: 2,
        ...over,
    });

    test('a steady interval reads as "every N s"', () => {
        assert.equal(keyframeSpec(kf({})), 'every 2.0 s');
    });

    test('an uneven interval gives the mean and the longest gap', () => {
        assert.equal(
            keyframeSpec(kf({ meanGapSec: 2.4, maxGapSec: 3.5 })),
            'every 2.4 s on average, up to 3.5 s',
        );
    });

    test('too few keyframes in the window say so', () => {
        assert.equal(
            keyframeSpec(kf({ keyframes: 1, meanGapSec: null, maxGapSec: 11.9 })),
            '1 in 12 s',
        );
        assert.equal(
            keyframeSpec(kf({ keyframes: 0, meanGapSec: null, maxGapSec: 11.9 })),
            '0 in 12 s',
        );
    });
});

describe('audioSpecLines', () => {
    test('one line per track, with the label escaped', () => {
        const lines = audioSpecLines(
            [track({}), track({ index: 1, language: 'hin', title: '<b>' })],
            null,
        );
        assert.equal(lines[0], 'Track 1: aac LC 2ch 48kHz');
        assert.equal(
            lines[1],
            'Track 2: aac LC 2ch 48kHz <span class="text-muted">hin &lt;b&gt;</span>',
        );
    });

    test('includes the PID when a multi-track input reports one (MPEG-TS over SRT)', () => {
        const lines = audioSpecLines([track({ pid: 257 }), track({ index: 1, pid: null })], null);
        assert.equal(lines[0], 'Track 1 (PID 257): aac LC 2ch 48kHz');
        assert.equal(lines[1], 'Track 2: aac LC 2ch 48kHz');
    });

    test('leaves the PID out for a single track', () => {
        assert.deepEqual(audioSpecLines([track({ pid: 257 })], null), [
            'Track 1: aac LC 2ch 48kHz',
        ]);
    });

    test('escapes the codec and profile', () => {
        const lines = audioSpecLines([track({ codec: '<img src=x>', profile: '"><svg>' })], null);
        assert.ok(!lines[0].includes('<img') && !lines[0].includes('<svg'));
        assert.match(lines[0], /&lt;img src=x&gt; &quot;&gt;&lt;svg&gt;/);
    });

    test('falls back to the single SRS audio when there are no tracks', () => {
        const fallback = { codec: 'aac', profile: 'LC', channel: 1, sample_rate: 44100 };
        assert.deepEqual(audioSpecLines([], fallback), ['Track 1: aac LC 1ch 44.1kHz']);
    });
});

describe('renderInputStats', () => {
    const input = (over: Partial<PipelineView['input']>) =>
        withInputVerdict({
            connected: true,
            live: true,
            mediaOk: true,
            mediaError: null,
            mediaCheckedAt: Date.now() - 125_000,
            publisherIp: '198.51.100.7',
            recvBitrateKbps: 5200,
            video,
            audio: null,
            audioTracks: [track({})],
            ...over,
        }) as PipelineView['input']; // a fixture with only the fields the view reads

    test('shows source, video and audio as labelled lines with the probe time', () => {
        const html = renderInputStats(input({}), {});
        assert.match(html, /Source/);
        assert.match(html, /198\.51\.100\.7 · <span class="">5\.2 Mbps<\/span>/);
        assert.match(html, /h264 1920x1080p50 High L4\.2/);
        assert.match(html, /Track 1: aac LC 2ch 48kHz/);
        assert.match(html, /probed 2 min ago/);
        assert.match(html, /title="When ffprobe last read the input: \d/);
    });

    test('the probe again button spins and is disabled while a probe is pending', () => {
        for (const over of [{}, { mediaOk: null }]) {
            const idle = renderInputStats(input(over), {});
            assert.match(idle, /data-action="reprobe" title="Probe the input again"/);
            assert.doesNotMatch(idle, /loading-xs/);
            const pending = renderInputStats(input(over), { reprobing: true });
            assert.match(pending, /data-action="reprobe" disabled title="Probing the input…"/);
            assert.match(pending, /loading-xs/);
        }
    });

    test('the pipeline page says since when for a failed probe and for each waiting state', () => {
        const ago = Date.now() - 4 * 60_000;
        const failed = renderInputStats(
            input({ mediaOk: false, mediaError: 'no video stream', mediaFailingSince: ago }),
            {},
        );
        assert.match(failed, /no video stream <span[^>]*>since 4 min ago<\/span>/);
        const waiting = renderInputStats(input({ mediaOk: null, mediaProbeStartedAt: ago }), {});
        assert.match(waiting, /Waiting for ffprobe[^<]*<span[^>]*>since 4 min ago<\/span>/);
        const notLive = renderInputStats(input({ live: false, mediaCheckedAt: ago }), {});
        assert.match(notLive, /waiting for valid media\. <span[^>]*>since 4 min ago<\/span>/);
        // No time known: how far ffprobe got, as before.
        assert.match(
            renderInputStats(input({ live: false, mediaCheckedAt: null }), {}),
            /Input connected, waiting for valid media\. <span class="text-muted">ffprobe not run yet/,
        );
    });

    test('shows the measured keyframe interval, in warning colour when it raised the alert', () => {
        const keyframes = {
            windowSec: 12,
            spanSec: 11.96,
            keyframes: 2,
            meanGapSec: 6,
            maxGapSec: 6,
            checkedAt: 1,
        };
        const ok = renderInputStats(
            input({ keyframes: { ...keyframes, meanGapSec: 2, maxGapSec: 2 } }),
            {},
        );
        assert.match(ok, /Keyframes/);
        assert.match(ok, /every 2\.0 s/);
        assert.ok(!/text-warning[^>]*>every/.test(ok));
        const bad = renderInputStats(
            input({
                keyframes,
                alerts: [
                    {
                        severity: 'warning',
                        code: 'input-keyframe-interval',
                        message: 'Keyframes too far apart.',
                        sinceMs: Date.now(),
                    },
                ],
            }),
            {},
        );
        assert.match(bad, /text-warning[^>]*>every 6\.0 s/);
        assert.ok(!/Keyframes/.test(renderInputStats(input({ keyframes: null }), {})));
    });

    test('marks a starved input bitrate as a warning', () => {
        assert.match(
            renderInputStats(input({ recvBitrateKbps: 150 }), {}),
            /class="text-warning"[^>]*>150 kbps/,
        );
        assert.ok(!/text-warning/.test(renderInputStats(input({ recvBitrateKbps: 900 }), {})));
    });

    test('prints what is wrong with the input as text, not only in the status dot', () => {
        const noAudio = renderInputStats(input({ audioTracks: [], audio: null }), {});
        assert.match(noAudio, /text-warning[^>]*>No audio track detected in input\./);
        assert.match(
            renderInputStats(input({ recvBitrateKbps: 150, uptimeMs: 60_000 }), {}),
            />Input bitrate is 150 kb\/s, below 200 kb\/s\./,
        );
    });

    test('prints an input alert with its hint', () => {
        const html = renderInputStats(
            input({
                alerts: [
                    {
                        severity: 'warning',
                        code: 'input-interlaced',
                        message: 'Input is interlaced (1080i25tff).',
                        sinceMs: Date.now() - 60_000,
                    },
                ],
            }),
            {},
        );
        assert.match(html, />Input is interlaced \(1080i25tff\)\./);
        // The hint is behind an info icon on the line, not a line of its own.
        assert.match(html, /js-tooltip[^]*>Hint: Set the encoder/);
        assert.doesNotMatch(html, /text-muted">Hint:/);
        assert.match(html, /since 1 min ago/);
    });

    test('a healthy input prints no issue lines', () => {
        const html = renderInputStats(input({ recvBitrateKbps: 900 }), {});
        assert.ok(!/text-warning|text-error|Hint:/.test(html));
    });

    test('an input still being probed shows its notice once, not also as an issue', () => {
        const html = renderInputStats(input({ mediaOk: null, live: true }), {});
        assert.equal(html.match(/Waiting for ffprobe/g)?.length, 1);
    });

    test('prefers the relay-reported source IP', () => {
        const html = renderInputStats(input({ publisherIp: '127.0.0.1', recvBitrateKbps: 900 }), {
            sourceIp: '203.0.113.9',
        });
        assert.match(html, /203\.0\.113\.9/);
        assert.ok(!/127\.0\.0\.1/.test(html));
    });

    test('tells a direct SRT input that it has no loss stats, naming the relay port', () => {
        const html = renderInputStats(input({}), {
            directSrt: true,
            relayPort: 10081,
        });
        assert.match(html, /Sent straight to SRS: no packet loss or retransmit stats/);
        assert.match(html, /SRT mode of the Publish card \(port 10081\)/);
    });

    test('shows no direct-SRT hint otherwise', () => {
        assert.ok(!/straight to SRS/.test(renderInputStats(input({ recvBitrateKbps: 900 }), {})));
        assert.ok(
            !/straight to SRS/.test(
                renderInputStats(input({}), { directSrt: false, relayPort: 10081 }),
            ),
        );
    });

    test('still shows the probe notice instead of stats while ffprobe has not finished', () => {
        const html = renderInputStats(input({ mediaOk: null }), {});
        assert.match(html, /Waiting for ffprobe/);
        assert.ok(!/Source/.test(html));
    });
});
