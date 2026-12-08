import type { Express } from 'express';
import { parseName } from '../utils/inputLimits.ts';
import type { CreatePipelineOptions, Db } from '../types.ts';
import type { OutputService } from '../services/outputs.ts';
import type { PreviewService } from '../services/preview.ts';
import type { SrtRelayService } from '../services/srtRelay.ts';
import { splitOutputs } from '../utils/renditions.ts';
import { createRestreamLoopChecker } from '../utils/restreamLoop.ts';
import { parseId } from '../utils/parseId.ts';
import { pipelineEventSeverity } from '../utils/activityFeed.ts';
import { pipelineBusyReason } from '../services/outputDesiredState.ts';

export function registerPipelineApi(
    app: Express,
    db: Db,
    outputService: OutputService,
    previewService: PreviewService,
    srtRelayService: SrtRelayService,
): void {
    // With no body the pipeline gets the next free key and "Pipeline <id>". The dashboard's
    // configuration paste sends a name, a group and, once the free keys are used up, the key
    // of another pipeline (a shared key is allowed: the dashboard warns about it).
    app.post('/api/pipelines', (req, res) => {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const opts: CreatePipelineOptions = {};
        if (body.name !== undefined) {
            const parsedName = parseName(body.name);
            if ('error' in parsedName) return res.status(400).json({ error: parsedName.error });
            opts.name = parsedName.name;
        }
        if (body.streamKeyId !== undefined) {
            if (!db.listStreamKeys().some((key) => key.id === body.streamKeyId)) {
                return res.status(400).json({ error: 'invalid streamKeyId' });
            }
            opts.streamKeyId = body.streamKeyId as number;
        }
        if (body.groupId !== undefined && body.groupId !== null) {
            if (!db.listPipelineGroups().some((g) => g.id === body.groupId)) {
                return res.status(400).json({ error: 'invalid groupId' });
            }
            opts.groupId = body.groupId as number;
        }
        try {
            return res.status(201).json(db.createPipeline(opts));
        } catch (error) {
            // Expected when every stream key is taken or the name is, so not a server error.
            const message = error instanceof Error ? error.message : 'could not create pipeline';
            return res.status(409).json({ error: message });
        }
    });

    app.get('/api/pipelines/:id', (req, res) => {
        const id = parseId(req.params.id);
        if (id === null) return res.status(400).json({ error: 'invalid id' });
        const pipeline = db.getPipeline(id);
        if (!pipeline) return res.status(404).json({ error: 'Pipeline not found' });
        const streamId = `#!::r=live/${pipeline.streamKey},m=publish`;
        return res.json({
            ...pipeline,
            srtRelay: srtRelayService.getStats(),
            srtBonding: srtRelayService.getStreamStatus(streamId),
        });
    });

    app.post('/api/pipelines/:id', async (req, res) => {
        const id = parseId(req.params.id);
        if (id === null) return res.status(400).json({ error: 'invalid id' });
        const existing = db.getPipeline(id);
        if (!existing) return res.status(404).json({ error: 'Pipeline not found' });

        const parsedName = parseName(req.body?.name);
        if ('error' in parsedName) return res.status(400).json({ error: parsedName.error });
        const name = parsedName.name;
        // Checked here, before the key-change side effects below; saving the name a pipeline
        // already has is always fine.
        if (name !== existing.name && db.isPipelineNameTaken(name, id)) {
            return res.status(409).json({ error: `A pipeline named "${name}" already exists` });
        }
        // The streamKeyId and groupId checks come before the key-change side effects below:
        // a bad one would otherwise stop the shared encodes and the preview and then
        // fail to save.
        if (
            req.body?.streamKeyId !== undefined &&
            !db.listStreamKeys().some((key) => key.id === req.body.streamKeyId)
        ) {
            return res.status(400).json({ error: 'invalid streamKeyId' });
        }
        // groupId is tri-state: the key may be absent (leave the pipeline's
        // group untouched), explicit null (clear it), or a number (reassign).
        let groupId: number | null | undefined;
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, 'groupId')) {
            const raw = req.body.groupId;
            if (raw === null) {
                groupId = null;
            } else {
                const n = Number(raw);
                if (!Number.isInteger(n) || !db.listPipelineGroups().some((g) => g.id === n)) {
                    return res.status(400).json({ error: 'invalid groupId' });
                }
                groupId = n;
            }
        }

        const streamKeyId = req.body?.streamKeyId as number | undefined;
        const keyChanged = streamKeyId !== undefined && streamKeyId !== existing.streamKeyId;

        if (keyChanged) {
            // Every output and shared encode pulls the input by its key: with none in use,
            // the next start of each reads the new key.
            const busy = pipelineBusyReason(
                db,
                outputService,
                id,
                'Stop all outputs before changing the stream key',
            );
            if (busy) return res.status(409).json({ error: busy });
            const { outputs } = splitOutputs(db.listOutputsForPipeline(id));
            // The pipeline's outputs were checked against the key it had. On the new key
            // one of them may publish into a pipeline that leads back to it.
            const newKey = db.listStreamKeys().find((k) => k.id === streamKeyId)?.key;
            const checkLoop = createRestreamLoopChecker(db);
            for (const o of outputs) {
                const loop = newKey
                    ? await checkLoop(id, o.url, { streamKey: newKey, skipOutputId: o.id })
                    : null;
                if (loop) {
                    return res.status(409).json({
                        error: `Output "${o.name}" would loop back into this pipeline on that stream key: ${loop}`,
                    });
                }
            }
            // The preview pulls a fixed stream key and has no retry loop, so a
            // key reassignment would leave it pinned to the old key. Stop it;
            // the user can replay against the new key.
            previewService.stop(id);
        }

        try {
            return res.json(db.updatePipeline(id, name, streamKeyId, groupId));
        } catch (error) {
            // Another rename took the name while this request waited for outputs to stop.
            const message = error instanceof Error ? error.message : 'could not save pipeline';
            return res.status(409).json({ error: message });
        }
    });

    // The one way a pipeline is deleted (by itself or with its group): stop the preview,
    // retire every output row, then delete the pipeline. Refuses while any output, shared
    // encodes included, is in use.
    async function removePipeline(id: number): Promise<{ error: string } | null> {
        const busy = pipelineBusyReason(
            db,
            outputService,
            id,
            'Stop all outputs before deleting this pipeline',
        );
        if (busy) return { error: busy };

        previewService.stop(id);
        const outputs = db.listOutputsForPipeline(id);
        await Promise.all(outputs.map((o) => outputService.retire(o.id)));

        try {
            db.deletePipeline(id);
            return null;
        } catch (error) {
            return { error: error instanceof Error ? error.message : 'could not delete pipeline' };
        }
    }

    app.delete('/api/pipelines/:id', async (req, res) => {
        const id = parseId(req.params.id);
        if (id === null) return res.status(400).json({ error: 'invalid id' });
        if (!db.getPipeline(id)) return res.status(404).json({ error: 'Pipeline not found' });

        const failure = await removePipeline(id);
        if (failure) return res.status(409).json(failure);
        return res.json({ ok: true });
    });

    // Deleting a group deletes the pipelines in it, under the rule for deleting one pipeline:
    // if any has an output that is not stopped, nothing is deleted and the answer names them
    // (stop the outputs or move the pipelines to another group first).
    app.delete('/api/settings/pipeline-groups/:id', async (req, res) => {
        const id = parseId(req.params.id);
        if (id === null) return res.status(400).json({ error: 'invalid id' });
        const group = db.listPipelineGroups().find((g) => g.id === id);
        if (!group) return res.status(404).json({ error: 'Group not found' });

        const members = db.listPipelines().filter((p) => p.groupId === id);
        const STOP_FIRST = 'stop';
        const busy = members
            .map((p) => ({ p, reason: pipelineBusyReason(db, outputService, p.id, STOP_FIRST) }))
            .filter((b) => b.reason !== null);
        const running = busy.filter((b) => b.reason === STOP_FIRST).map((b) => b.p);
        if (running.length > 0) {
            const names = running.map((p) => `"${p.name}"`).join(', ');
            return res.status(409).json({
                error: `Stop the outputs of ${names}, or move ${running.length === 1 ? 'it' : 'them'} out of the group, before deleting "${group.name}"`,
            });
        }
        if (busy.length > 0) return res.status(409).json({ error: busy[0].reason });

        for (const pipeline of members) {
            // An output may have been started since the check above; stop at the first
            // pipeline that refuses and keep the group with what is left in it.
            const failure = await removePipeline(pipeline.id);
            if (failure) {
                return res.status(409).json({
                    error: `"${pipeline.name}" was not deleted: ${failure.error}. The group was kept`,
                });
            }
        }

        db.replacePipelineGroups(
            db
                .listPipelineGroups()
                .filter((g) => g.id !== id)
                .map(({ id: keptId, name }) => ({ id: keptId, name })),
        );
        return res.json({ ok: true });
    });

    app.get('/api/pipelines/:id/logs', (req, res) => {
        const id = parseId(req.params.id);
        if (id === null) return res.status(400).json({ error: 'invalid id' });
        if (!db.getPipeline(id)) return res.status(404).json({ error: 'Pipeline not found' });
        return res.json(
            db
                .getPipelineLogs(id)
                .map((log) => ({ ...log, severity: pipelineEventSeverity(log.event) })),
        );
    });
}
