import type { Db, PipelineLogEvent } from '../types.ts';
import { createLogThrottle } from './logThrottle.ts';

// The pipeline log (each pipeline's log lines and the Events table) is evidence, not
// control: a failed write (disk full, SQLite busy) must not break the poll or the input
// transition that wrote it, but it must not vanish either, or an incident loses the lines
// that explain it with nothing saying so. The first failure in each interval goes to the
// journal with the error and the lost line; the rest are counted, and the count is logged
// at the first write attempt after the interval.
const FAILURE_LOG_INTERVAL_MS = 60_000;
const failureLog = createLogThrottle({ intervalMs: FAILURE_LOG_INTERVAL_MS });

function failedWrites(count: number): string {
    return `${count} more pipeline log ${count === 1 ? 'write' : 'writes'}`;
}

// Runs one write to the pipeline log (an append or an update) and returns its result, or
// null when it threw.
export function writePipelineLog<T>(
    pipelineId: number,
    event: PipelineLogEvent,
    message: string,
    write: () => T,
    now = Date.now(),
): T | null {
    for (const { suppressed } of failureLog.flush(now)) {
        console.warn(`[pipeline-log] ${failedWrites(suppressed)} failed and were not recorded`);
    }
    try {
        return write();
    } catch (err) {
        // The flush above has already reported any count from an earlier interval.
        if (failureLog.note('write', now).shouldLog) {
            console.warn(
                `[pipeline-log] pipeline ${pipelineId}: could not write its "${event}" line; ` +
                    `the pipeline log and Events table miss it: ${err instanceof Error ? err.message : String(err)}. ` +
                    `Line: ${message}`,
            );
        }
        return null;
    }
}

export function appendPipelineLogSafe(
    db: Pick<Db, 'appendPipelineLog'>,
    pipelineId: number,
    event: PipelineLogEvent,
    message: string,
): number | null {
    return writePipelineLog(pipelineId, event, message, () =>
        db.appendPipelineLog(pipelineId, event, message),
    );
}
