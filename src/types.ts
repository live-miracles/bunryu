export interface StreamKey {
    id: number;
    slot: number;
    key: string;
}

export interface Pipeline {
    id: number;
    name: string;
    streamKey: string;
    streamKeyId: number;
    groupId: number | null;
}

export interface CreatePipelineOptions {
    name?: string;
    streamKeyId?: number;
    groupId?: number | null;
}

export interface PipelineGroup {
    id: number;
    name: string;
    position: number;
}

// Every event a pipeline log line is written with. Each has its severity (the colour of
// its badge) in utils/activityFeed.ts, so a new event does not type-check until it has one.
export type PipelineLogEvent =
    | 'online'
    | 'offline'
    | 'format_changed'
    | 'publisher'
    | 'keyframe_interval'
    | 'probe_recovered'
    | 'probe_failed'
    | 'relay_error'
    | 'stream_not_served'
    | 'legs'
    | 'leg_health'
    | 'leg_degraded'
    | 'leg_failed'
    | 'leg_recovered';

export interface PipelineLog {
    id: number;
    pipelineId: number;
    ts: number;
    // A PipelineLogEvent, or an event an older version wrote.
    event: string;
    message: string;
}

// 'crash' covers anything that forced ffmpeg to stop unexpectedly (unhandled
// exit, or the app's own watchdogs killing a stalled/stuck/OOM process) —
// these are genuine failures and drive retry/error-status logic. 'stopped' is
// recorded on every deliberate stop, even with an empty message: whatever
// ffmpeg had printed to stderr at that moment (if anything) is kept as a
// diagnostic breadcrumb, but the marker itself exists so it becomes the
// newest history entry and supersedes any earlier crash — a stop always
// clears "is there a current error", regardless of whether stderr had
// anything to say. 'warning' records an FFmpeg warning burst (timestamp or
// decode errors) on a still-running output: it is informational, never counts
// as the current error, and has its own, smaller share of the history.
// 'started' marks a person pressing Start; like 'stopped' it supersedes an
// earlier crash as the current error.
export type OutputErrorKind = 'crash' | 'stopped' | 'warning' | 'started';

export interface OutputErrorRecord {
    ts: number;
    message: string;
    kind: OutputErrorKind;
    // On a 'stopped' record: the output was stopped while it kept failing to
    // stay up (this many failed attempts in a row), so the stop stays visible as
    // an error until the output is started again.
    failedAttempts?: number;
    // A crash that repeats with the same signature (see crashSignature in db/)
    // stays one record: `ts` is the first, `lastTs` the latest of `count` crashes.
    count?: number;
    lastTs?: number;
    // When the output had run steadily again after this crash. A recovered crash
    // is no longer the current error.
    recoveredTs?: number;
}

export interface Output {
    id: string;
    pipelineId: number;
    seq: number;
    name: string;
    desiredState: 'running' | 'stopped';
    videoEncoding: string;
    url: string;
    audioEncoding: string;
    // Where viewers watch what this output sends; shown as a link, '' when none.
    watchUrl: string;
    lastError: string | null;
    hasErrorHistory: boolean;
}

export interface Db {
    getConfigRev(): number;

    getSetting(key: string): string | null;
    setSetting(key: string, value: string): void;

    listStreamKeys(): StreamKey[];
    regenerateStreamKeys(): StreamKey[];

    listPipelineGroups(): PipelineGroup[];
    // Whole-collection replace, keyed by id (not by array position) so a
    // group that survives the save keeps the same id — pipelines reference
    // groups by id via a foreign key. An item with no id is inserted as a
    // new group; an existing group id left out of the array is deleted
    // (member pipelines fall back to ungrouped via ON DELETE SET NULL).
    replacePipelineGroups(groups: { id?: number; name: string }[]): PipelineGroup[];

    // With no options: the next free key and the name "Pipeline <id>". `streamKeyId` may be a
    // key another pipeline already has (a shared key is allowed, the dashboard warns about it).
    // Throws when the name is taken or, with no `streamKeyId`, every key is assigned.
    createPipeline(opts?: CreatePipelineOptions): Pipeline;
    // Pipeline names are unique, ignoring case; `exceptId` is a pipeline being renamed.
    isPipelineNameTaken(name: string, exceptId?: number): boolean;
    getPipeline(id: number): Pipeline | undefined;
    listPipelines(): Pipeline[];
    // groupId is tri-state: omitted leaves the pipeline's group untouched,
    // null clears it, a number reassigns it. Throws when another pipeline has the new name.
    updatePipeline(
        id: number,
        name: string,
        streamKeyId?: number,
        groupId?: number | null,
    ): Pipeline | null;
    deletePipeline(id: number): boolean;

    createOutput(params: {
        pipelineId: number;
        name: string;
        videoEncoding?: string;
        url: string;
        audioEncoding?: string;
        watchUrl?: string;
    }): Output;
    // All-or-nothing batch create (single transaction, single configRev bump).
    createOutputs(
        paramsList: {
            pipelineId: number;
            name: string;
            videoEncoding?: string;
            url: string;
            audioEncoding?: string;
            watchUrl?: string;
        }[],
    ): Output[];
    getOutput(id: string): Output | null;
    listOutputs(): Output[];
    listOutputIds(): {
        id: string;
        pipelineId: number;
        lastError: string | null;
        hasErrorHistory: boolean;
    }[];
    listOutputsForPipeline(pipelineId: number): Output[];
    updateOutput(
        id: string,
        params: {
            name: string;
            videoEncoding: string;
            url: string;
            audioEncoding: string;
            watchUrl: string;
        },
    ): Output | null;
    setOutputDesiredState(id: string, desiredState: 'running' | 'stopped'): Output | null;
    deleteOutput(id: string): boolean;
    deleteOutputsForPipeline(pipelineId: number): void;
    setDesiredStateForPipeline(pipelineId: number, state: 'running' | 'stopped'): void;

    setOutputLastError(
        id: string,
        message: string,
        kind: OutputErrorKind,
        failedAttempts?: number,
    ): void;
    getOutputErrorHistory(id: string): OutputErrorRecord[];
    // Marks the latest crash as recovered when it is the current error: how many
    // times it happened, or null when there was nothing to recover from.
    markOutputRecovered(id: string): number | null;

    // Returns the new row's id, for a line that is updated in place later.
    appendPipelineLog(pipelineId: number, event: PipelineLogEvent, message: string): number;
    // False when the row is gone (the log keeps only the newest 100 lines).
    updatePipelineLog(pipelineId: number, id: number, message: string): boolean;
    getPipelineLogs(pipelineId: number, limit?: number): PipelineLog[];
    // The newest lines of every pipeline together, newest first.
    listRecentPipelineLogs(limit: number): PipelineLog[];
    // The History of every output that has one.
    listOutputHistories(): {
        id: string;
        pipelineId: number;
        name: string;
        history: OutputErrorRecord[];
    }[];

    createSession(token: string): void;
    deleteSession(token: string): void;
    listSessions(): string[];
    pruneExpiredSessions(maxAgeMs: number): void;
}
