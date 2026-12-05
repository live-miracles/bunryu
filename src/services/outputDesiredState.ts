import type { Db, Output } from '../types.ts';
import type { OutputService } from './outputs.ts';
import { splitOutputs } from '../utils/renditions.ts';

// A person, the destination policy or the shared-encode reconciler changes what an output
// should be doing: the Desired state is written first, then the process is told. The order
// is the point. The close handler of an exited ffmpeg retries only an output that is
// desired-running, so a Stop that kills first can see its output respawned, and a Start
// that spawns first can see its output never retried after a crash. Every caller goes
// through here, so none repeats the pair by hand (`retire()`, for an output about to be
// deleted, is the third member and stays in the service).

// Desired-running, then start. If the start throws (an invalid URL, an output that is gone)
// the output goes back to desired-stopped and the error is rethrown, so nothing is left
// "running" that no retry loop owns.
export async function wantRunning(
    db: Pick<Db, 'setOutputDesiredState'>,
    outputService: Pick<OutputService, 'start'>,
    outputId: string,
    options?: { byUser?: boolean },
): Promise<void> {
    db.setOutputDesiredState(outputId, 'running');
    try {
        await outputService.start(outputId, options);
    } catch (err) {
        try {
            db.setOutputDesiredState(outputId, 'stopped');
        } catch {
            /* best-effort: the start error is the one to report */
        }
        throw err;
    }
}

// Desired-stopped, then stop. Does not wait for the process to exit: use `retire()` when the
// row is about to be deleted.
export function wantStopped(
    db: Pick<Db, 'setOutputDesiredState'>,
    outputService: Pick<OutputService, 'stop'>,
    outputId: string,
): void {
    db.setOutputDesiredState(outputId, 'stopped');
    outputService.stop(outputId);
}

// The one rule for "in use", for every check that refuses a change while an output is busy
// (editing its settings, changing the pipeline's key, deleting or clearing outputs, deleting a
// pipeline or a group, resetting the SRT passphrase). An output is in use while it is wanted
// running or its process has not finished: still exiting after a stop, or waiting to retry
// after a crash. Shared encodes count like any output, so a change waits the 15 s a shared
// encode takes to stop after its last output; it then finds nothing to stop.
export function isOutputInUse(
    output: Pick<Output, 'id' | 'desiredState'>,
    outputService: Pick<OutputService, 'getStats'>,
): boolean {
    return (
        output.desiredState !== 'stopped' || outputService.getStats(output.id).status !== 'stopped'
    );
}

const SHARED_ENCODE_STOPPING =
    'A shared encode is still stopping (it stops 15 s after its last output); try again in a few seconds';

// Why the pipeline's outputs cannot be changed now, or null: `stopFirst` while one of the
// operator's outputs is in use, a shared encode's own reason while only one of those is.
export function pipelineBusyReason(
    db: Pick<Db, 'listOutputsForPipeline'>,
    outputService: Pick<OutputService, 'getStats'>,
    pipelineId: number,
    stopFirst: string,
): string | null {
    const { outputs, sharedEncodes } = splitOutputs(
        db.listOutputsForPipeline(pipelineId).filter((o) => isOutputInUse(o, outputService)),
    );
    if (outputs.length > 0) return stopFirst;
    if (sharedEncodes.length > 0) return SHARED_ENCODE_STOPPING;
    return null;
}
