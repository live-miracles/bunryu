import type { SrsClient, SrsStream } from './srs.js';

// A stream SRS receives from its publisher but sends nothing to anyone who plays it.
// SRS 6.0 does this when its cleanup tick removes a new stream's source before the
// publisher reaches on_publish (fixed upstream in 7.0.127, ossrs/srs#4449): the publisher
// keeps a source nobody else finds, and every player gets an empty one. A new publisher
// session cures it, and readers already waiting are then served without a restart. See
// fail-reports/2026-11-30-srs-accepts-publisher-but-serves-no-media.md.
//
// The evidence is what SRS itself says it sent each reader (any client playing the stream:
// an output, a shared encode, the input probe, a preview), not ffprobe's outcome. A stuck
// reader is sent the handshake and Play.Start only, about 4.4 KB; a healthy one gets the GOP
// cache at once and then the stream's rate.

// Below this the publisher is not sending enough to judge (and recv_30s is 0 for the first
// seconds of a publisher).
export const MIN_RECV_KBPS = 100;
// SRS refreshes a client's byte counts every 3 s, so a reader this old has had at least 7 s
// of data counted: about 87 KB at MIN_RECV_KBPS, megabytes at the real 8 Mbps.
export const MIN_READER_AGE_S = 10;
// At or above this a reader is fed. A stuck reader stays at about 4.4 KB.
export const FED_BYTES = 64 * 1024;
// Distinct starved readers in one publisher session before the stream counts as not served,
// so one odd client cannot raise it. With outputs that is seconds; with only the input probe
// (up to 15 s each, retried 30 s after a failure) about a minute.
export const STARVED_READERS_TO_FLAG = 2;
// Reconnecting the publisher, per watched stream: at most once per interval, and at most this
// many sessions in a row that were not served after a reconnect.
export const KICK_INTERVAL_MS = 10 * 60_000;
export const MAX_KICKS_IN_A_ROW = 3;

// SRS's names for an RTMP publisher (srs_client_type_string). Only these are reconnected:
// the fault was never seen on SRT, and reconnecting the relay's publish is untested.
const RTMP_PUBLISHER_TYPES = new Set(['fmle-publish', 'flash-publish', 'haivision-publish']);

export interface StarvedReader {
    id: string;
    type: string | null;
    ip: string | null;
    sendBytes: number;
    aliveS: number;
}

export type ServingSample =
    | { kind: 'unknown' }
    | { kind: 'served' }
    | { kind: 'starved'; publisher: SrsClient; starved: StarvedReader[] };

// One poll of one stream. Only readers that joined during this publisher session count:
// a reader outlives a session and its send_bytes keeps what the previous one sent it.
export function servingSample(stream: SrsStream, clients: readonly SrsClient[]): ServingSample {
    if (!stream.publish?.active || (stream.kbps?.recv_30s ?? 0) < MIN_RECV_KBPS) {
        return { kind: 'unknown' };
    }
    const publisher = clients.find((c) => c.id === stream.publish.cid);
    if (!publisher || typeof publisher.alive !== 'number') return { kind: 'unknown' };
    const starved: StarvedReader[] = [];
    for (const c of clients) {
        if (c.publish || c.stream !== stream.id || typeof c.alive !== 'number') continue;
        if (c.alive < MIN_READER_AGE_S || c.alive > publisher.alive) continue;
        const sendBytes = c.send_bytes ?? 0;
        if (sendBytes >= FED_BYTES) return { kind: 'served' };
        starved.push({
            id: c.id,
            type: c.type ?? null,
            ip: c.ip ?? null,
            sendBytes,
            aliveS: c.alive,
        });
    }
    return starved.length > 0 ? { kind: 'starved', publisher, starved } : { kind: 'unknown' };
}

export interface NotServed {
    publisherId: string;
    publisherType: string | null;
    recvKbps: number;
    // Every starved reader of this session, with its latest counts.
    starved: StarvedReader[];
}

// What to do about a stream that is not served this poll.
// kick: reconnect the publisher now. srt: not an RTMP publisher, alert only. wait: the last
// reconnect was less than KICK_INTERVAL_MS ago. limit: MAX_KICKS_IN_A_ROW did not help.
export type ServingAction = 'kick' | 'srt' | 'wait' | 'limit';

export interface ServingFinding {
    notServed: NotServed;
    action: ServingAction;
    // True on the first poll of this publisher session that finds it not served, so a caller
    // logs a skipped reconnect once, not every poll.
    raised: boolean;
    // Reconnects made for sessions in a row that were not served, counting this one.
    kicksInARow: number;
}

export interface StreamServingTracker {
    // One poll of one watched stream (`stream` undefined: SRS has no live stream there). Call
    // it only when SRS's streams and clients lists were both read. Returns the finding while
    // the stream is not served. An 'action: kick' is counted as made.
    observe(
        key: string,
        stream: SrsStream | undefined,
        clients: readonly SrsClient[],
        now: number,
    ): ServingFinding | null;
    // Forget every watched stream that is not in the set (a deleted pipeline or shared encode).
    keepOnly(keys: ReadonlySet<string>): void;
}

interface WatchState {
    // The current publisher session, while there is one.
    session: {
        publisherId: string;
        starved: Map<string, StarvedReader>;
        notServed: NotServed | null;
    } | null;
    lastKickAt: number | null;
    kicksInARow: number;
}

export function createStreamServingTracker(): StreamServingTracker {
    const states = new Map<string, WatchState>();

    // A session that ends without having been found not served breaks the streak: the
    // reconnect before it worked, or the stream was never stuck.
    function endSession(state: WatchState): void {
        if (state.session && !state.session.notServed) state.kicksInARow = 0;
        state.session = null;
    }

    return {
        observe(key, stream, clients, now) {
            let state = states.get(key);
            if (!state) {
                state = { session: null, lastKickAt: null, kicksInARow: 0 };
                states.set(key, state);
            }
            const publisherId = stream?.publish?.active ? stream.publish.cid : undefined;
            if (!stream || !publisherId) {
                endSession(state);
                return null;
            }
            if (state.session?.publisherId !== publisherId) {
                endSession(state);
                state.session = {
                    publisherId,
                    starved: new Map(),
                    notServed: null,
                };
            }
            const session = state.session!;
            const sample = servingSample(stream, clients);
            if (sample.kind === 'served') {
                session.starved.clear();
                session.notServed = null;
                state.kicksInARow = 0;
                return null;
            }
            if (sample.kind === 'starved') {
                for (const reader of sample.starved) session.starved.set(reader.id, reader);
            }
            if (session.starved.size < STARVED_READERS_TO_FLAG) return null;

            const raised = session.notServed === null;
            const publisher =
                sample.kind === 'starved'
                    ? sample.publisher
                    : clients.find((c) => c.id === publisherId);
            session.notServed = {
                publisherId,
                publisherType: publisher?.type ?? session.notServed?.publisherType ?? null,
                recvKbps: stream.kbps?.recv_30s ?? 0,
                starved: [...session.starved.values()],
            };

            // A reconnect that did not take (the publisher is still the same one) is tried again
            // after the interval, and counts towards the limit.
            let action: ServingAction;
            if (!RTMP_PUBLISHER_TYPES.has(session.notServed.publisherType ?? '')) {
                action = 'srt';
            } else if (state.kicksInARow >= MAX_KICKS_IN_A_ROW) {
                action = 'limit';
            } else if (state.lastKickAt !== null && now - state.lastKickAt < KICK_INTERVAL_MS) {
                action = 'wait';
            } else {
                action = 'kick';
                state.lastKickAt = now;
                state.kicksInARow += 1;
            }
            return {
                notServed: session.notServed,
                action,
                raised,
                kicksInARow: state.kicksInARow,
            };
        },

        keepOnly(keys) {
            for (const key of states.keys()) if (!keys.has(key)) states.delete(key);
        },
    };
}

// The input alert's code; the dashboard lists it under the input.
export const STREAM_NOT_SERVED_CODE = 'stream-not-served';

function formatRate(kbps: number): string {
    return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${kbps} kbps`;
}

function readersText(n: number): string {
    return n === 1 ? '1 reader' : `${n} readers`;
}

// The input alert's message.
export function notServedAlertMessage(finding: ServingFinding): string {
    const { recvKbps, starved } = finding.notServed;
    const what = `SRS receives this input (${formatRate(recvKbps)}) but sends nothing to the ${readersText(starved.length)} that played it, so its outputs get no data.`;
    switch (finding.action) {
        case 'kick':
        case 'wait':
            return `${what} Its publisher is being reconnected.`;
        case 'limit':
            return `${what} Reconnecting its publisher ${MAX_KICKS_IN_A_ROW} times did not help: restart the encoder or the output that feeds it.`;
        case 'srt':
            return `${what} Restart the encoder: an SRT publisher is not reconnected automatically.`;
    }
}

// The pipeline-log line for what was done (`kickError` set when the reconnect failed).
export function notServedLogLine(
    finding: ServingFinding,
    stream: string,
    kickError: string | null,
): string {
    const { recvKbps, starved } = finding.notServed;
    const what = `${stream}: SRS receives ${formatRate(recvKbps)} but sent nothing to ${readersText(starved.length)}`;
    switch (finding.action) {
        case 'kick':
            return kickError
                ? `${what}; reconnecting its publisher failed: ${kickError}`
                : `${what}; reconnected its publisher (${finding.kicksInARow} of ${MAX_KICKS_IN_A_ROW} in a row)`;
        case 'wait':
            return `${what}; its publisher was reconnected less than ${KICK_INTERVAL_MS / 60_000} minutes ago, waiting before the next try`;
        case 'limit':
            return `${what}; reconnecting its publisher ${MAX_KICKS_IN_A_ROW} times in a row did not help, not trying again`;
        case 'srt':
            return `${what}; an SRT publisher is not reconnected automatically`;
    }
}
