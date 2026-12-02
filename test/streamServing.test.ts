import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
    createStreamServingTracker,
    servingSample,
    KICK_INTERVAL_MS,
    MAX_KICKS_IN_A_ROW,
} from '../src/utils/streamServing.ts';
import type { SrsClient, SrsStream } from '../src/utils/srs.ts';

// The numbers are the fail report's (2026-11-30): a stuck reader is sent 4,438 bytes, a
// healthy one about 31 MB in 30 s, and the stream receives about 8 Mbps.
const STUCK_BYTES = 4438;
const HEALTHY_BYTES = 31_000_000;

const stream = (over: Partial<SrsStream> = {}): SrsStream =>
    ({
        id: 'vid-1',
        name: 'key11',
        app: 'live',
        vhost: 'v',
        live_ms: 0,
        publish: { active: true, cid: 'pub-1' },
        kbps: { recv_30s: 8100, send_30s: 0 },
        clients: 2,
        frames: 0,
        recv_bytes: 0,
        send_bytes: 0,
        ...over,
    }) as SrsStream;

const publisher = (over: Partial<SrsClient> = {}): SrsClient => ({
    id: 'pub-1',
    stream: 'vid-1',
    publish: true,
    type: 'fmle-publish',
    alive: 600,
    ...over,
});

const reader = (id: string, over: Partial<SrsClient> = {}): SrsClient => ({
    id,
    stream: 'vid-1',
    publish: false,
    type: 'rtmp-play',
    ip: '127.0.0.1',
    alive: 12,
    send_bytes: STUCK_BYTES,
    ...over,
});

describe('servingSample', () => {
    test('a reader of this session sent only the handshake is starved', () => {
        const sample = servingSample(stream(), [publisher(), reader('r1')]);
        assert.equal(sample.kind, 'starved');
        assert.deepEqual(
            sample.kind === 'starved' && sample.starved.map((r) => [r.id, r.sendBytes]),
            [['r1', STUCK_BYTES]],
        );
    });

    test('one fed reader makes the stream served, whatever the others got', () => {
        const sample = servingSample(stream(), [
            publisher(),
            reader('r1'),
            reader('r2', { send_bytes: 64 * 1024 }),
        ]);
        assert.equal(sample.kind, 'served');
    });

    test('says nothing without a reader old enough to judge, of this session, on this stream', () => {
        const unknown = (clients: SrsClient[], s = stream()) =>
            assert.equal(servingSample(s, clients).kind, 'unknown');
        unknown([publisher()]);
        unknown([publisher(), reader('r1', { alive: 9 })]);
        // Waiting since before this publisher, still holding what the last session sent it.
        unknown([publisher({ alive: 20 }), reader('r1', { alive: 300, send_bytes: 1000 })]);
        unknown([publisher(), reader('r1', { stream: 'vid-2' })]);
        // The publisher is not in the list, or sends too little, or is gone.
        unknown([reader('r1')]);
        unknown([publisher(), reader('r1')], stream({ kbps: { recv_30s: 99, send_30s: 0 } }));
        unknown([publisher(), reader('r1')], stream({ publish: { active: false } }));
    });
});

describe('stream serving tracker', () => {
    const MIN = 60_000;

    test('two distinct starved readers flag it and reconnect the publisher once', () => {
        const tracker = createStreamServingTracker();
        assert.equal(tracker.observe('p11', stream(), [publisher(), reader('r1')], 0), null);
        assert.equal(
            tracker.observe('p11', stream(), [publisher(), reader('r1')], 5000),
            null,
            'the same reader twice is one reader',
        );
        const found = tracker.observe('p11', stream(), [publisher(), reader('r2')], 10_000);
        assert.equal(found?.action, 'kick');
        assert.equal(found?.raised, true);
        assert.equal(found?.kicksInARow, 1);
        assert.deepEqual(
            found?.notServed.starved.map((r) => r.id),
            ['r1', 'r2'],
        );
        assert.equal(found?.notServed.recvKbps, 8100);
        // Between readers (no one playing) it stays flagged, without a second reconnect.
        const later = tracker.observe('p11', stream(), [publisher()], 15_000);
        assert.equal(later?.action, 'wait');
        assert.equal(later?.raised, false);
    });

    test('a fed reader, a new publisher or the stream going away clears it', () => {
        const flag = (tracker = createStreamServingTracker()) => {
            tracker.observe('p', stream(), [publisher(), reader('r1'), reader('r2')], 0);
            return tracker;
        };
        let tracker = flag();
        assert.equal(
            tracker.observe(
                'p',
                stream(),
                [publisher(), reader('r3', { send_bytes: HEALTHY_BYTES })],
                5000,
            ),
            null,
        );
        assert.equal(tracker.observe('p', stream(), [publisher()], 10_000), null);

        tracker = flag();
        const next = stream({ publish: { active: true, cid: 'pub-2' } });
        assert.equal(
            tracker.observe('p', next, [publisher({ id: 'pub-2', alive: 2 })], 5000),
            null,
        );

        tracker = flag();
        assert.equal(tracker.observe('p', undefined, [], 5000), null);
    });

    test('an SRT publisher is reconnected like an RTMP one', () => {
        const tracker = createStreamServingTracker();
        const clients = [publisher({ type: 'srt-publish' }), reader('r1'), reader('r2')];
        const found = tracker.observe('p', stream(), clients, 0);
        assert.equal(found?.action, 'kick');
        assert.equal(found?.kicksInARow, 1);
    });

    test('reconnects at most once per interval and stops after a streak that did not help', () => {
        const tracker = createStreamServingTracker();
        // Every new session is stuck again.
        const stuckSession = (n: number, at: number) => {
            const s = stream({ publish: { active: true, cid: `pub-${n}` } });
            const clients = [
                publisher({ id: `pub-${n}`, alive: 20 }),
                reader(`a${n}`),
                reader(`b${n}`),
            ];
            return tracker.observe('p', s, clients, at);
        };
        assert.equal(stuckSession(1, 0)?.action, 'kick');
        assert.equal(stuckSession(2, 1 * MIN)?.action, 'wait', 'inside the interval');
        assert.equal(stuckSession(2, KICK_INTERVAL_MS)?.action, 'kick');
        assert.equal(stuckSession(3, 2 * KICK_INTERVAL_MS)?.action, 'kick');
        const last = stuckSession(4, 3 * KICK_INTERVAL_MS);
        assert.equal(last?.action, 'limit');
        assert.equal(last?.kicksInARow, MAX_KICKS_IN_A_ROW);
    });

    test('a reconnect that did not take is tried again after the interval', () => {
        const tracker = createStreamServingTracker();
        const clients = [publisher(), reader('r1'), reader('r2')];
        assert.equal(tracker.observe('p', stream(), clients, 0)?.action, 'kick');
        assert.equal(tracker.observe('p', stream(), clients, KICK_INTERVAL_MS - 1)?.action, 'wait');
        assert.equal(tracker.observe('p', stream(), clients, KICK_INTERVAL_MS)?.action, 'kick');
    });

    test('a session that ends without being flagged starts the streak again', () => {
        const tracker = createStreamServingTracker();
        const session = (n: number, readers: SrsClient[], at: number) =>
            tracker.observe(
                'p',
                stream({ publish: { active: true, cid: `pub-${n}` } }),
                [publisher({ id: `pub-${n}` }), ...readers],
                at,
            );
        session(1, [reader('a'), reader('b')], 0);
        session(2, [reader('c'), reader('d')], KICK_INTERVAL_MS);
        // A healthy session with no reader old enough to say so (an input with no outputs,
        // whose probe succeeds in a second), then a stuck one.
        assert.equal(session(3, [], 2 * KICK_INTERVAL_MS), null);
        const found = session(4, [reader('e'), reader('f')], 3 * KICK_INTERVAL_MS);
        assert.equal(found?.action, 'kick');
        assert.equal(found?.kicksInARow, 1);
    });

    test('keeps each watched stream apart and forgets the ones that are gone', () => {
        const tracker = createStreamServingTracker();
        tracker.observe('a', stream(), [publisher(), reader('r1')], 0);
        assert.equal(tracker.observe('b', stream(), [publisher(), reader('r2')], 0), null);
        tracker.keepOnly(new Set(['b']));
        assert.equal(tracker.observe('a', stream(), [publisher(), reader('r3')], 0), null);
    });
});
