import type { Express } from 'express';
import path from 'path';
import {
    httpSrsApi,
    type SrsApi,
    type SrsStream,
    type SrsClient,
    type SrsStreamVideo,
    type SrsStreamAudio,
    type AudioTrackInfo,
} from '../utils/srs.ts';
import { readAppConfig } from '../utils/appConfig.ts';
import { readSrsConfigValues } from '../utils/srsConfig.ts';
import {
    buildPipelineHealth,
    displayedMedia,
    hasLocalSrtConflict,
    isLoopbackIp,
    isSrtStream,
    localSrtTargets,
    type SrsPublisherInfo,
} from '../utils/pipelineHealth.ts';
import { RENDITION_APP, isRenditionOutput } from '../utils/renditions.ts';
import type { Db, Output } from '../types.ts';
import type { OutputService } from './outputs.ts';
import type { SrtRelayService, SrtRelayStats, SrtRelayStreamStatus } from './srtRelay.ts';
import type { InputState } from './inputState.ts';
import { createLoopFailureReporter, type DiagnosticsLogger } from '../utils/diagnostics.ts';
import {
    readCpuPressure,
    readDiskUsage,
    readHostMemory,
    readUdpStats,
} from '../utils/procStats.ts';
import { readRelayConfig } from '../utils/relayConfig.ts';
import { createRelayErrorLog } from '../utils/relayErrorLog.ts';
import { createSrtRecentTracker, type SrtRecent } from '../utils/srtRecent.ts';
import {
    describePublisherSource,
    nextPublisherLog,
    type PublisherLogState,
} from '../utils/publisherLog.ts';
import { isProbeUsable, type KeyframeStats } from './mediaProbe.ts';
import { createProbeScheduler } from './probeScheduler.ts';
import { createLegTracker } from './legTracker.ts';
import { createInputLifecycle, type PollStaggers } from './inputLifecycle.ts';
import { pipelineDiagnosticsOf } from './healthDiagnostics.ts';
import { createAlertHold, type AlertHold } from '../utils/alertHold.ts';
import { createPipelineMaps } from '../utils/pipelineMaps.ts';
import { createLogThrottle } from '../utils/logThrottle.ts';
import { appendPipelineLogSafe, writePipelineLog } from '../utils/pipelineLog.ts';
import { buildHealthVerdicts, type HealthVerdicts } from '../utils/healthVerdicts.ts';
import { createHostMonitor, type HostAlert } from './hostMonitor.ts';
import {
    STREAM_NOT_SERVED_CODE,
    createStreamServingTracker,
    notServedAlertMessage,
    notServedLogLine,
    type ServingFinding,
} from '../utils/streamServing.ts';
import type { ProcessUsages } from './resourceUsage.ts';
import {
    srtIntervalAlerts,
    type PipelineAlert,
    type RelayInputSample,
} from '../utils/srtLinkAlerts.ts';

export type { PipelineAlert, HealthVerdicts };
export type { LegHistorySample, LegHistorySeries } from './legTracker.ts';

export { isProbeUsable };

const POLL_INTERVAL_MS = 5000;
// An alert absent for this many polls in a row (~30 s) ends its episode, so a
// condition that flickers poll to poll is one episode, not dozens.
const ALERT_EPISODE_QUIET_POLLS = 6;
const MAX_SRS_EVENTS = 200;
const LEG_HISTORY_MAX_SAMPLES = (60 * 60 * 1000) / POLL_INTERVAL_MS;
const LEG_HISTORY_MAX_WINDOW_MS = 30 * 60 * 1000;
const LEG_HEALTH_WINDOW_MS = 60 * 1000;
const DIAGNOSTICS_SNAPSHOT_INTERVAL_MS = 60 * 1000;
// A verdict that cannot be worked out is asked for again by every dashboard every 5 s;
// it is logged once a minute per input or output, with the others counted.
const VERDICT_ERROR_LOG_INTERVAL_MS = 60 * 1000;

export interface InputHealth {
    connected: boolean;
    live: boolean;
    isSrt: boolean;
    mediaOk: boolean | null;
    mediaProbeStartedAt: number | null;
    mediaCheckedAt: number | null;
    mediaError: string | null;
    // When the probe started failing (ms since epoch); null while it succeeds.
    mediaFailingSince: number | null;
    // The keyframe check of the current publisher; null until it has run (or when it failed).
    keyframes: (KeyframeStats & { checkedAt: number }) | null;
    recvBitrateKbps: number | null;
    sendBitrateKbps: number | null;
    readers: number;
    uptimeMs: number | null;
    publisherIp: string | null;
    publisherType: string | null;
    video: SrsStreamVideo | null;
    audio: SrsStreamAudio | null;
    audioTracks: AudioTrackInfo[];
}

// Per-output entry in the health snapshot: live process stats (OutputStats from
// the output service) merged with the persisted lastError read from the DB.
// lastError is not part of the runtime stats — it's joined in here so the UI can
// show the last failure alongside live status.
interface OutputHealth {
    status: string;
    pid: number | null;
    bitrateKbps: number | null;
    startedAtMs: number | null;
    failures: number;
    nextRetryAtMs: number | null;
    warningReason: string | null;
    warningSinceMs: number | null;
    lastError: string | null;
    hasErrorHistory: boolean;
    memoryUsageBytes: number | null;
    memoryLimitBytes: number | null;
    cpuPercent: number | null;
    speed: number | null;
    lastOutTimeUs: number | null;
    lastTotalSizeBytes: number | null;
    progressAgeMs: number | null;
    outputProgressAgeMs: number | null;
    // Shared encodes (renditions, see utils/renditions.ts): `role` tells a
    // rendition row from an ordinary output, `renditionId` is the rendition a
    // running shared output pulls, `ready` is set for renditions only, and
    // `readers` (renditions only, null otherwise) counts the outputs pulling it.
    role: 'rendition' | 'output';
    renditionId: string | null;
    ready: boolean | null;
    readers: number | null;
}

export interface PipelineHealth {
    input: InputHealth;
    outputs: Record<string, OutputHealth>;
    alerts: PipelineAlert[];
    srtBonding: SrtRelayStreamStatus & {
        acceptedBySrs: boolean;
        publishConflict: boolean;
        srsPublisher: SrsPublisherInfo | null;
        localSrtPublisherConflict: boolean;
        input: {
            expectedLegs: number;
            recent: SrtRecent | null;
            legs: Array<{ recent: SrtRecent | null }>;
        };
        output: { recent: SrtRecent | null };
    };
}

export interface HealthSnapshot {
    generatedAt: string;
    srsReachable: boolean;
    srtRelay: SrtRelayStats;
    // Host resource alerts open right now (see the host alert trackers below). The
    // dashboard beeps when memory or disk joins the list.
    hostAlerts: HostAlert[];
    // Config revision at snapshot time. Clients compare this against the rev they
    // loaded /api/config at; a mismatch means the config was edited elsewhere and
    // the client should reload. Carried on the health snapshot so it reaches every
    // client on the regular 5s poll without an extra request.
    configRev: number;
    pipelines: Record<string, PipelineHealth>;
}

// One line of the dashboard's Server events table: a service becoming unreachable or
// a host resource alert starting ('problem'), and the matching recovery.
export interface SrsEvent {
    ts: number;
    source: 'srs' | 'relay' | 'host';
    type: 'problem' | 'recovered';
    message: string;
}

export function createHealthService(
    db: Db,
    outputService: OutputService,
    srtRelayService: SrtRelayService,
    inputState: InputState,
    diagnostics?: DiagnosticsLogger,
    getProcessUsage?: () => ProcessUsages,
    srs: SrsApi = httpSrsApi,
) {
    let snapshot: HealthSnapshot = {
        generatedAt: new Date().toISOString(),
        srsReachable: false,
        srtRelay: srtRelayService.getStats(),
        hostAlerts: [],
        configRev: db.getConfigRev(),
        pipelines: {},
    };

    // Called with each new snapshot (every poll). A listener must not throw; one that does is
    // recorded once per failure episode and the poll carries on.
    const snapshotListeners: Array<(snapshot: HealthSnapshot) => void> = [];
    const listenerFailures = createLoopFailureReporter('health-snapshot-listener', diagnostics);

    const srsEvents: SrsEvent[] = [];
    let prevSrsReachable: boolean | null = null;
    // Only 'failed' (was reachable, now isn't) is worth a "down" event — 'stopped'
    // also covers a relay that has simply never been started (no bonding pipeline
    // configured), which would otherwise fire a spurious down event on every boot.
    let prevRelayFailed = false;
    let lastDiagnosticsSnapshotAt = 0;
    let lastRcvbufErrors: number | null = null;
    let clientsUnavailable = false;

    function pushSrsEvent(
        source: SrsEvent['source'],
        type: SrsEvent['type'],
        message: string,
    ): void {
        srsEvents.push({ ts: Date.now(), source, type, message });
        if (srsEvents.length > MAX_SRS_EVENTS) srsEvents.shift();
    }

    // State kept per pipeline between polls that the input lifecycle does not own.
    const pipelineMaps = createPipelineMaps();
    // Open alert episodes by `${pipelineId}:${code}`. Alerts are rebuilt every
    // poll; these turn them into one started and one ended diagnostics event.
    const alertEpisodes = new Map<
        string,
        {
            pipelineId: number;
            code: string;
            startedAtMs: number;
            lastSeenMs: number;
            activePolls: number;
            absentPolls: number;
            lastMessage: string;
        }
    >();

    function endAlertEpisode(key: string, reason: string): void {
        const episode = alertEpisodes.get(key);
        if (!episode) return;
        alertEpisodes.delete(key);
        diagnostics?.event('pipeline-alert-ended', {
            pipelineId: episode.pipelineId,
            code: episode.code,
            durationMs: episode.lastSeenMs - episode.startedAtMs,
            activePolls: episode.activePolls,
            lastMessage: episode.lastMessage,
            reason,
        });
    }

    function trackAlertEpisodes(pipelineId: number, alerts: PipelineAlert[]): void {
        const now = Date.now();
        const seen = new Set<string>();
        for (const alert of alerts) {
            const key = `${pipelineId}:${alert.code}`;
            seen.add(key);
            const episode = alertEpisodes.get(key);
            if (episode) {
                alert.sinceMs = episode.startedAtMs;
                episode.lastSeenMs = now;
                episode.activePolls += 1;
                episode.absentPolls = 0;
                episode.lastMessage = alert.message;
                continue;
            }
            alertEpisodes.set(key, {
                pipelineId,
                code: alert.code,
                startedAtMs: now,
                lastSeenMs: now,
                activePolls: 1,
                absentPolls: 0,
                lastMessage: alert.message,
            });
            alert.sinceMs = now;
            diagnostics?.event('pipeline-alert-started', {
                pipelineId,
                code: alert.code,
                severity: alert.severity,
                message: alert.message,
            });
        }
        for (const [key, episode] of alertEpisodes) {
            if (episode.pipelineId !== pipelineId || seen.has(key)) continue;
            episode.absentPolls += 1;
            if (episode.absentPolls >= ALERT_EPISODE_QUIET_POLLS) endAlertEpisode(key, 'cleared');
        }
    }
    const relayInputSamples = pipelineMaps.map<RelayInputSample>();
    const srtAlertHolds = pipelineMaps.map<AlertHold>();
    const legTracker = createLegTracker({
        historyMaxSamples: LEG_HISTORY_MAX_SAMPLES,
        pollIntervalMs: POLL_INTERVAL_MS,
        healthWindowMs: LEG_HEALTH_WINDOW_MS,
        appendPipelineLog: (pipelineId, event, message) =>
            db.appendPipelineLog(pipelineId, event, message),
        diagnostics,
    });
    const srtRecent = createSrtRecentTracker();
    // Goryu's latest error per stream, kept in the pipeline log and the diagnostics before
    // the relay drops it with the session. Repeats are merged: utils/relayErrorLog.ts.
    const relayErrorLog = createRelayErrorLog();
    const recordRelayError = (
        pipelineId: number,
        now: number,
        lastError: string | null,
        lastErrorAt: number | null,
    ): void => {
        const record = relayErrorLog.observe(pipelineId, now, lastError, lastErrorAt);
        if (!record) return;
        if (record.diagnostics) {
            diagnostics?.event('relay-stream-error', {
                pipelineId,
                error: lastError,
                repeat: record.kind === 'repeat',
                count: record.count,
                spanMs: record.spanMs,
            });
        }
        const message = `Relay error: ${record.message}`;
        const logId = record.logId;
        if (
            record.kind === 'repeat' &&
            logId !== null &&
            writePipelineLog(pipelineId, 'relay_error', message, () =>
                db.updatePipelineLog(pipelineId, logId, message),
            )
        ) {
            return;
        }
        relayErrorLog.setLogId(
            pipelineId,
            appendPipelineLogSafe(db, pipelineId, 'relay_error', message),
        );
    };
    // Whether the current publisher's source address has been logged. See utils/publisherLog.ts.
    const publisherLogs = pipelineMaps.map<PublisherLogState>();
    // The ffprobe checks of each connected publisher. A format that differs from the
    // previous publisher's restarts the outputs that were already running.
    const probes = createProbeScheduler({
        db,
        diagnostics,
        onUsableProbe: (pipelineId, result) => inputLifecycle.noteProbe(pipelineId, result),
    });
    const inputLifecycle = createInputLifecycle({
        db,
        outputService,
        inputState,
        probes,
        diagnostics,
    });

    // Streams SRS receives but serves to no reader (see utils/streamServing.ts): a pipeline's
    // input and each shared encode's internal stream. Keyed `input:<pipelineId>` and
    // `rendition:<outputId>`.
    const streamServing = createStreamServingTracker();

    // Records what was done about a stream that is not served. Never throws: it also runs
    // when a reconnect settles, outside the poll.
    function noteNotServed(
        target: { pipelineId: number; renditionId: string | null },
        finding: ServingFinding,
        kickError: string | null,
    ): void {
        try {
            const { notServed } = finding;
            diagnostics?.event('stream-not-served', {
                pipelineId: target.pipelineId,
                renditionId: target.renditionId,
                action: finding.action,
                kickError,
                kicksInARow: finding.kicksInARow,
                publisherId: notServed.publisherId,
                publisherType: notServed.publisherType,
                recvKbps: notServed.recvKbps,
                starved: notServed.starved,
            });
            const line = notServedLogLine(
                finding,
                target.renditionId ? `Shared encode ${target.renditionId}` : 'Input',
                kickError,
            );
            console.warn(`[srs] pipeline ${target.pipelineId}: ${line}`);
            db.appendPipelineLog(target.pipelineId, 'stream_not_served', line);
        } catch (err) {
            console.error(
                `[srs] recording a stream that is not served failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    // One poll of one watched stream. Call only when SRS's streams and clients were both read.
    // Reconnects the publisher when the tracker says so, without waiting for SRS's answer.
    function checkServing(
        target: { pipelineId: number; renditionId: string | null },
        stream: SrsStream | undefined,
        clients: SrsClient[],
        now: number,
    ): ServingFinding | null {
        const key = target.renditionId
            ? `rendition:${target.renditionId}`
            : `input:${target.pipelineId}`;
        const finding = streamServing.observe(key, stream, clients, now);
        if (!finding) return null;
        if (finding.action === 'kick') {
            const publisherId = finding.notServed.publisherId;
            Promise.resolve()
                .then(() => srs.kick(publisherId))
                .then(
                    () => noteNotServed(target, finding, null),
                    (err: unknown) =>
                        noteNotServed(
                            target,
                            finding,
                            err instanceof Error ? err.message : String(err),
                        ),
                );
        } else if (finding.raised) {
            noteNotServed(target, finding, null);
        }
        return finding;
    }

    let pollInProgress = false;

    // CPU use of the processes the server manages, largest first, from the samples
    // already taken: the previous poll's per-output FFmpeg CPU and the usage source's
    // node/srs/relay. Cheap, unlike scanning /proc, so it can name suspects on a start.
    function topCpuConsumers(limit: number): { name: string; cpuPercent: number }[] {
        const consumers: { name: string; cpuPercent: number }[] = [];
        const usage = getProcessUsage?.();
        if (usage) {
            for (const name of ['node', 'srs', 'relay'] as const) {
                const { cpuPercent } = usage[name];
                if (cpuPercent != null) consumers.push({ name, cpuPercent });
            }
        }
        for (const [pipelineId, pipeline] of Object.entries(snapshot.pipelines)) {
            for (const [outputId, output] of Object.entries(pipeline.outputs)) {
                if (output.cpuPercent != null) {
                    consumers.push({
                        name: `output ${outputId} (pipeline ${pipelineId})`,
                        cpuPercent: output.cpuPercent,
                    });
                }
            }
        }
        return consumers.sort((a, b) => b.cpuPercent - a.cpuPercent).slice(0, limit);
    }

    const hostMonitor = createHostMonitor({
        pollIntervalMs: POLL_INTERVAL_MS,
        record: (type, message) => pushSrsEvent('host', type, message),
        topCpuConsumers,
        diagnostics,
        readers: { cpuPercent: () => getProcessUsage?.().hostCpuPercent ?? null },
    });

    const pollFailures = createLoopFailureReporter('health-poll', diagnostics);

    async function poll(): Promise<void> {
        if (pollInProgress) return;
        pollInProgress = true;
        try {
            await doPoll();
            pollFailures.succeeded();
        } catch (err) {
            pollFailures.failed(err);
        } finally {
            pollInProgress = false;
        }
    }

    async function doPoll(): Promise<void> {
        const pipelines = db.listPipelines();
        const activePipelineIds = new Set(pipelines.map((pipeline) => pipeline.id));
        for (const [key, episode] of alertEpisodes) {
            if (!activePipelineIds.has(episode.pipelineId))
                endAlertEpisode(key, 'pipeline deleted');
        }
        pipelineMaps.keepOnly(activePipelineIds);
        inputLifecycle.keepOnly(activePipelineIds);
        legTracker.keepOnly(activePipelineIds);
        inputState.keepOnly(activePipelineIds);
        srtRecent.keepOnly(activePipelineIds);
        relayErrorLog.keepOnly(activePipelineIds);
        probes.keepOnly(activePipelineIds);

        const outputRows = db.listOutputs();
        const watchedStreams = new Set<string>();
        for (const pipeline of pipelines) watchedStreams.add(`input:${pipeline.id}`);
        for (const o of outputRows) {
            if (isRenditionOutput(o)) watchedStreams.add(`rendition:${o.id}`);
        }
        streamServing.keepOnly(watchedStreams);
        const outputsByPipeline = new Map<number, string[]>();
        const outputById = new Map<string, Output>();
        const lastErrorById = new Map<string, string | null>();
        const hasErrorHistoryById = new Map<string, boolean>();
        for (const o of outputRows) {
            const ids = outputsByPipeline.get(o.pipelineId);
            if (ids) ids.push(o.id);
            else outputsByPipeline.set(o.pipelineId, [o.id]);
            outputById.set(o.id, o);
            lastErrorById.set(o.id, o.lastError);
            hasErrorHistoryById.set(o.id, o.hasErrorHistory);
        }

        // Which pipelines' running outputs publish into which local SRT stream, once per poll.
        const localTargets = localSrtTargets(
            outputRows,
            (outputId) => outputService.getStats(outputId).status === 'running',
            () => readSrsConfigValues().srtPort,
        );

        let streams: SrsStream[] = [];
        let clients: SrsClient[] = [];
        let srsReachable = true;
        const [streamsResult, clientsResult] = await Promise.allSettled([
            srs.streams(),
            srs.clients(),
        ]);
        if (streamsResult.status === 'fulfilled') {
            streams = streamsResult.value;
        } else {
            srsReachable = false;
            if (prevSrsReachable !== false) {
                const reason = streamsResult.reason;
                const msg = `Unreachable: ${reason instanceof Error ? reason.message : String(reason)}`;
                pushSrsEvent('srs', 'problem', msg);
                console.warn(`[srs] ${msg}`);
                diagnostics?.event('srs-transition', { from: 'up', to: 'down', message: msg });
            }
        }
        // The clients list only names publishers. Without it the poll cannot tell the
        // relay from another publisher, so it makes no verdict on that (below) instead of
        // reporting a publish conflict on every bonded input, and records the failure once.
        const clientsKnown = clientsResult.status === 'fulfilled';
        if (clientsResult.status === 'fulfilled') {
            clients = clientsResult.value;
            if (clientsUnavailable) {
                clientsUnavailable = false;
                diagnostics?.event('srs-clients-available');
            }
        } else if (!clientsUnavailable) {
            clientsUnavailable = true;
            const reason = clientsResult.reason;
            const message = reason instanceof Error ? reason.message : String(reason);
            console.warn(`[srs] clients list unavailable: ${message}`);
            diagnostics?.event('srs-clients-unavailable', { message });
        }
        if (srsReachable && prevSrsReachable === false) {
            pushSrsEvent('srs', 'recovered', 'Reachable again');
            console.log('[srs] reachable again');
            diagnostics?.event('srs-transition', { from: 'down', to: 'up' });
        }
        prevSrsReachable = srsReachable;
        inputState.setSrsReachable(srsReachable);

        const relayStats = srtRelayService.getStats();
        const relayFailed = relayStats.status === 'failed';
        if (relayFailed && !prevRelayFailed) {
            const msg = `Unreachable: ${relayStats.lastError ?? 'unknown error'}`;
            pushSrsEvent('relay', 'problem', msg);
            console.warn(`[relay] ${msg}`);
            diagnostics?.event('relay-transition', { from: 'running', to: 'failed', message: msg });
        } else if (!relayFailed && prevRelayFailed && relayStats.status === 'running') {
            pushSrsEvent('relay', 'recovered', 'Reachable again');
            console.log('[relay] reachable again');
            diagnostics?.event('relay-transition', { from: 'failed', to: 'running' });
        }
        prevRelayFailed = relayFailed;
        hostMonitor.check();

        const liveByPath = new Map<string, SrsStream>();
        for (const s of streams) {
            if (s.publish?.active) {
                liveByPath.set(`${s.app}/${s.name}`, s);
            }
        }
        const publisherByCid = new Map<string, SrsClient>();
        for (const client of clients) {
            if (client.publish && client.id) publisherByCid.set(client.id, client);
        }
        const pipelinesHealth: Record<string, PipelineHealth> = {};
        const staggers: PollStaggers = { ffprobe: 0, restart: 0 };
        for (const pipeline of pipelines) {
            const path = `live/${pipeline.streamKey}`;
            // When SRS is unreachable we can't distinguish a real stream drop from a
            // transient API failure, so there is no stream to observe: the lifecycle keeps
            // the last known live state and fires no spurious offline/online transitions
            // or mass restarts.
            const s = srsReachable ? liveByPath.get(path) : undefined;
            const {
                live: displayLive,
                connected: displayConnected,
                isSrt: nowSrtInput,
            } = inputLifecycle.observe(pipeline, s, srsReachable, staggers);

            const outputsHealth: Record<string, OutputHealth> = {};
            for (const outId of outputsByPipeline.get(pipeline.id) ?? []) {
                const stats = outputService.getStats(outId);
                const outputRow = outputById.get(outId);
                // Internal streams never feed pipeline liveness (that looks up
                // live/<key> only); they are read here, for a rendition's readers.
                const isRendition = !!outputRow && isRenditionOutput(outputRow);
                const renditionStream = isRendition
                    ? liveByPath.get(`${RENDITION_APP}/${outputRow.url.split('/').pop()}`)
                    : undefined;
                if (isRendition && srsReachable && clientsKnown) {
                    checkServing(
                        { pipelineId: pipeline.id, renditionId: outId },
                        renditionStream,
                        clients,
                        Date.now(),
                    );
                }
                outputsHealth[outId] = {
                    ...stats,
                    readers: isRendition ? Math.max(0, (renditionStream?.clients ?? 1) - 1) : null,
                    failures: stats.failures,
                    lastError: lastErrorById.get(outId) ?? null,
                    hasErrorHistory: hasErrorHistoryById.get(outId) ?? false,
                };
            }

            const srtStream = isSrtStream(displayLive, s);
            const mediaProbe = probes.status(pipeline.id);
            const { probed: probedMedia, video: displayVideo } = displayedMedia(mediaProbe, s);
            inputState.setInputResolution(
                pipeline.id,
                displayConnected ? (displayVideo?.width ?? null) : null,
                displayConnected ? (displayVideo?.height ?? null) : null,
            );
            const bondingStreamId = `#!::r=live/${pipeline.streamKey},m=publish`;
            const rawBondingStatus = srtRelayService.getStreamStatus(bondingStreamId);
            const now = Date.now();
            const previousRelaySample = relayInputSamples.get(pipeline.id);
            const relayInput = rawBondingStatus.input;
            const currentRelaySample = {
                recvLossTotal: relayInput.recvLossTotal,
                recvDropTotal: relayInput.recvDropTotal,
                recvUniquePacketsTotal: relayInput.recvUniquePacketsTotal,
                retransTotal: relayInput.retransTotal,
                belatedTotal: relayInput.belatedTotal,
                latencyMs: relayInput.latencyMs,
                recvBitrateKbps: s?.kbps?.recv_30s ?? null,
                forwardedPackets: rawBondingStatus.forwardedPackets,
            };
            relayInputSamples.set(pipeline.id, currentRelaySample);
            const keyframes = probes.keyframes(pipeline.id);
            // The frame rate is RTMP only: an SRT input's frames are counted in larger
            // batches, and its link quality comes from the relay's loss/drop alerts.
            const alerts = inputLifecycle.alerts(
                pipeline.id,
                {
                    fpsStream: displayLive && !srtStream ? s : undefined,
                    nominalFps: probedMedia?.video?.fps ?? null,
                    connected: displayConnected,
                    keyframes,
                    video: probedMedia?.video ?? null,
                },
                now,
            );
            // Held for 30 s so the status they set stays on screen (see utils/alertHold.ts).
            const intervalHold = srtAlertHolds.get(pipeline.id) ?? createAlertHold();
            srtAlertHolds.set(pipeline.id, intervalHold);
            if (rawBondingStatus.inputActive) {
                const fresh = previousRelaySample
                    ? srtIntervalAlerts(previousRelaySample, currentRelaySample, now)
                    : [];
                alerts.push(...intervalHold.apply(fresh));
            } else {
                intervalHold.clear();
            }
            const {
                expectedLegs,
                legHealth,
                alerts: legAlerts,
            } = legTracker.observe(pipeline.id, relayInput, rawBondingStatus.inputActive, now);
            alerts.push(...legAlerts);
            if (srsReachable && clientsKnown) {
                const finding = checkServing(
                    { pipelineId: pipeline.id, renditionId: null },
                    s,
                    clients,
                    now,
                );
                if (finding) {
                    alerts.push({
                        severity: 'error',
                        code: STREAM_NOT_SERVED_CODE,
                        message: notServedAlertMessage(finding),
                        sinceMs: now,
                    });
                }
            }
            const publisher = s?.publish?.cid ? publisherByCid.get(s.publish.cid) : undefined;
            {
                const logged = nextPublisherLog(
                    publisherLogs.get(pipeline.id),
                    displayConnected && publisher?.id ? publisher.id : null,
                    now,
                    (waitedMs) =>
                        describePublisherSource({
                            protocol: nowSrtInput ? 'srt' : 'rtmp',
                            ip: publisher?.ip ?? null,
                            loopback: isLoopbackIp(publisher?.ip),
                            relay: {
                                active: rawBondingStatus.inputActive,
                                bonded: relayInput.bonded,
                                peer: relayInput.peer,
                            },
                            waitedMs,
                        }),
                );
                if (logged.state) publisherLogs.set(pipeline.id, logged.state);
                else publisherLogs.delete(pipeline.id);
                if (logged.line) {
                    appendPipelineLogSafe(
                        db,
                        pipeline.id,
                        'publisher',
                        `Publisher: ${logged.line}`,
                    );
                    diagnostics?.event('publisher-source', {
                        pipelineId: pipeline.id,
                        source: logged.line,
                    });
                }
            }
            const recent = srtRecent.update(pipeline.id, now, rawBondingStatus);
            recordRelayError(
                pipeline.id,
                now,
                rawBondingStatus.lastError,
                rawBondingStatus.lastErrorAt,
            );
            const { input, srtBonding } = buildPipelineHealth({
                stream: s,
                publisher,
                clientsKnown,
                live: displayLive,
                connected: displayConnected,
                protocol: inputState.getProtocol(pipeline.id),
                uptimeMs: displayLive ? inputLifecycle.uptimeMs(pipeline.id) : null,
                probe: {
                    status: mediaProbe,
                    inFlightSince: probes.inFlightSince(pipeline.id),
                    keyframes,
                },
                relay: { status: rawBondingStatus, expectedLegs, legHealth, recent },
                localSrtPublisherConflict: hasLocalSrtConflict(
                    localTargets,
                    pipeline.id,
                    pipeline.streamKey,
                ),
            });
            pipelinesHealth[String(pipeline.id)] = {
                input,
                outputs: outputsHealth,
                alerts,
                srtBonding,
            };
            trackAlertEpisodes(pipeline.id, alerts);
        }

        snapshot = {
            generatedAt: new Date().toISOString(),
            srsReachable,
            srtRelay: relayStats,
            hostAlerts: hostMonitor.openAlerts(),
            configRev: db.getConfigRev(),
            pipelines: pipelinesHealth,
        };
        try {
            for (const listener of snapshotListeners) listener(snapshot);
            listenerFailures.succeeded();
        } catch (err) {
            listenerFailures.failed(err);
        }

        const snapshotAt = Date.now();
        if (
            diagnostics &&
            snapshotAt - lastDiagnosticsSnapshotAt >= DIAGNOSTICS_SNAPSHOT_INTERVAL_MS
        ) {
            const pipelineDiagnostics = pipelineDiagnosticsOf(pipelinesHealth);
            const mem = process.memoryUsage();
            const host = readHostMemory();
            const dataDir = path.dirname(readAppConfig().databasePath);
            const dataDisk = readDiskUsage(dataDir);
            // Kernel-side evidence for the SRT ingest sockets (the UDP buffer ceiling
            // decision in the design docs): a rising rcvbufErrorsDelta or any socket
            // drops means datagrams were lost before SRT saw them.
            const ingestPorts: number[] = [];
            for (const readPort of [
                () => readSrsConfigValues().srtPort,
                () => readRelayConfig().input_port,
            ]) {
                try {
                    ingestPorts.push(readPort());
                } catch {
                    /* config unreadable: that port is skipped */
                }
            }
            const udp = readUdpStats(ingestPorts);
            const rcvbufErrorsDelta =
                udp.rcvbufErrors != null && lastRcvbufErrors != null
                    ? Math.max(0, udp.rcvbufErrors - lastRcvbufErrors)
                    : null;
            lastRcvbufErrors = udp.rcvbufErrors;
            const usage = getProcessUsage?.();
            diagnostics.event('health-snapshot', {
                srsReachable,
                relay: relayStats,
                // CPU/RSS of the control plane, SRS and the relay over time (same
                // samples the dashboard shows, up to ~10s old). The per-output
                // numbers below only cover ffmpeg, so a Node heap leak or a
                // runaway SRS/relay would otherwise be invisible until the OOM
                // killer acted. Node's RSS is read fresh; heap detail is Node-only.
                processes: {
                    node: {
                        cpuPercent: usage?.node.cpuPercent ?? null,
                        rssBytes: mem.rss,
                        heapUsedBytes: mem.heapUsed,
                        heapTotalBytes: mem.heapTotal,
                        externalBytes: mem.external,
                        arrayBuffersBytes: mem.arrayBuffers,
                    },
                    srs: {
                        cpuPercent: usage?.srs.cpuPercent ?? null,
                        rssBytes: usage?.srs.ramBytes ?? null,
                    },
                    relay: {
                        cpuPercent: usage?.relay.cpuPercent ?? null,
                        rssBytes: usage?.relay.ramBytes ?? null,
                    },
                },
                host: {
                    totalBytes: host?.totalBytes ?? null,
                    availableBytes: host?.availableBytes ?? null,
                    swapUsedBytes: host?.swapUsedBytes ?? null,
                    dataDisk: dataDisk
                        ? {
                              path: dataDir,
                              totalBytes: dataDisk.totalBytes,
                              availableBytes: dataDisk.availableBytes,
                          }
                        : null,
                    cpuPressure: readCpuPressure(),
                    udp: { ...udp, rcvbufErrorsDelta },
                },
                pipelines: pipelineDiagnostics,
            });
            lastDiagnosticsSnapshotAt = snapshotAt;
        }
    }

    let pollTimer: NodeJS.Timeout | undefined;

    function start(): void {
        void poll();
        pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS);
        pollTimer.unref();
    }

    const verdictErrorLog = createLogThrottle({
        intervalMs: VERDICT_ERROR_LOG_INTERVAL_MS,
        maxKeys: 1000,
    });

    function reportVerdictError(what: string, id: string, err: unknown): void {
        const error = err instanceof Error ? err.message : String(err);
        const { shouldLog, suppressed } = verdictErrorLog.note(`${what}:${id}`, Date.now());
        if (!shouldLog) return;
        console.error(`[health] the status of ${what} ${id} could not be worked out: ${error}`);
        diagnostics?.event('status-verdict-failed', {
            what,
            id,
            error,
            suppressedSimilar: suppressed,
        });
    }

    // The verdicts are worked out when they are asked for, from the saved pipelines and
    // outputs as they are now and the last poll, so a change the operator just made (an
    // output started, a pipeline added) is in them before the next poll. If the database
    // cannot be read there are none, which the dashboard shows as "unknown" instead of
    // failing the whole health response.
    function currentVerdicts(): HealthVerdicts {
        try {
            return buildHealthVerdicts(
                {
                    pipelines: db.listPipelines(),
                    outputs: db.listOutputs(),
                    health: snapshot.pipelines,
                },
                reportVerdictError,
            );
        } catch (err) {
            reportVerdictError('verdicts', 'all', err);
            return { inputs: {}, outputs: {} };
        }
    }

    function registerRoutes(app: Express): void {
        app.get('/api/health', (_req, res) => {
            res.json({ ...snapshot, verdicts: currentVerdicts() });
        });
        app.post('/api/pipelines/:pipelineId/reprobe', (req, res) => {
            const pipelineId = Number(req.params.pipelineId);
            const pipeline = db.listPipelines().find((p) => p.id === pipelineId);
            if (!pipeline) {
                res.status(404).json({ error: 'Pipeline not found' });
                return;
            }
            const protocol = inputState.getProtocol(pipelineId);
            if (!protocol) {
                res.status(409).json({ error: 'Input is not connected' });
                return;
            }
            if (!probes.reprobe(pipelineId, pipeline.streamKey, protocol)) {
                res.status(409).json({ error: 'An ffprobe is already running for this input' });
                return;
            }
            console.log(`[probe] user reprobe requested: pipeline ${pipelineId} (${protocol})`);
            res.json({ ok: true });
        });
        app.get('/api/health/pipelines/:pipelineId/legs/history', (req, res) => {
            const pipelineId = Number(req.params.pipelineId);
            if (
                !Number.isInteger(pipelineId) ||
                !db.listPipelines().some((p) => p.id === pipelineId)
            ) {
                res.status(404).json({ error: 'Pipeline not found' });
                return;
            }
            const now = Date.now();
            const requestedTo = Number(req.query.to);
            const requestedFrom = Number(req.query.from);
            const to = Number.isFinite(requestedTo) ? Math.min(requestedTo, now) : now;
            const from = Number.isFinite(requestedFrom)
                ? Math.max(requestedFrom, to - LEG_HISTORY_MAX_WINDOW_MS)
                : to - LEG_HISTORY_MAX_WINDOW_MS;
            const requestedAfter = Number(req.query.after);
            const after = Number.isFinite(requestedAfter) ? requestedAfter : null;
            const legSeries = legTracker.history(pipelineId);
            const series = legSeries.map((leg) => ({
                ...leg,
                samples: leg.samples.filter(
                    (sample) =>
                        sample.ts >= from &&
                        sample.ts <= to &&
                        (after === null || sample.ts > after),
                ),
            }));
            const allSamples = legSeries.flatMap((leg) => leg.samples);
            const oldestTs =
                allSamples.length > 0 ? Math.min(...allSamples.map((sample) => sample.ts)) : null;
            res.json({
                pipelineId,
                from,
                to,
                oldestTs,
                intervalMs: POLL_INTERVAL_MS,
                legs: series,
            });
        });
    }

    function shutdown(): void {
        // No poll after the kill sweep: one could restart outputs the sweep just killed.
        clearInterval(pollTimer);
        probes.shutdown();
    }

    return {
        start,
        registerRoutes,
        shutdown,
        getSrsEvents: (): SrsEvent[] => [...srsEvents],
        getSnapshot: (): HealthSnapshot => snapshot,
        onSnapshot: (listener: (snapshot: HealthSnapshot) => void): void => {
            snapshotListeners.push(listener);
        },
    };
}

export type HealthService = ReturnType<typeof createHealthService>;
