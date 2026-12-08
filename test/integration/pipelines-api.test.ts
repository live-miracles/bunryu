import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { createDb } from '../../src/db/index.ts';
import { registerPipelineApi } from '../../src/api/pipelines.ts';
import type { OutputService } from '../../src/services/outputs.ts';
import type { PreviewService } from '../../src/services/preview.ts';
import type { SrtRelayService } from '../../src/services/srtRelay.ts';
import { dispatch } from '../helpers/http.ts';

function makeFakePreviewService() {
    const stopped: number[] = [];
    return {
        stopped,
        stop(pipelineId: number) {
            stopped.push(pipelineId);
        },
    };
}

function makeFakeOutputService() {
    const retired: string[] = [];
    // Outputs whose FFmpeg has not exited yet, though the operator stopped them.
    const stillRunning = new Set<string>();
    return {
        retired,
        stillRunning,
        getStats: (outputId: string) => ({
            status: stillRunning.has(outputId) ? 'running' : 'stopped',
        }),
        async retire(outputId: string) {
            retired.push(outputId);
        },
    };
}

function makeFakeSrtRelayService() {
    return {
        getStats() {
            return { status: 'running', pid: 4242 };
        },
        getStreamStatus(streamId: string) {
            return { streamId, acceptedBySrs: false };
        },
    };
}

function createHarness() {
    const app = express();
    const db = createDb(':memory:');
    const previewService = makeFakePreviewService();
    const outputService = makeFakeOutputService();
    const srtRelayService = makeFakeSrtRelayService();
    // The fakes implement only the methods the pipeline routes call.
    registerPipelineApi(
        app,
        db,
        outputService as unknown as OutputService,
        previewService as unknown as PreviewService,
        srtRelayService as unknown as SrtRelayService,
    );
    return {
        db,
        previewService,
        outputService,
        srtRelayService,
        request: (method: string, route: string, body?: unknown) =>
            dispatch(app, method, route, body),
    };
}

describe('Pipelines API integration', () => {
    describe('POST /api/pipelines', () => {
        test('creates a pipeline with an assigned stream key', async () => {
            const harness = createHarness();
            const res = await harness.request('POST', '/api/pipelines');
            assert.equal(res.status, 201);
            assert.ok(res.body.id > 0);
            assert.ok(res.body.streamKey.startsWith('key'));
        });

        test('409s with the reason when every stream key is already assigned', async () => {
            const harness = createHarness();
            for (const _key of harness.db.listStreamKeys()) harness.db.createPipeline();

            const res = await harness.request('POST', '/api/pipelines');

            assert.equal(res.status, 409);
            assert.equal(res.body.error, 'No unassigned stream keys available');
        });
    });

    describe('POST /api/pipelines with a body', () => {
        test('creates the pipeline with the name and group asked for', async () => {
            const harness = createHarness();
            const [group] = harness.db.replacePipelineGroups([{ name: 'Morning' }]);
            const res = await harness.request('POST', '/api/pipelines', {
                name: ' Main Stage ',
                groupId: group.id,
            });
            assert.equal(res.status, 201);
            assert.equal(res.body.name, 'Main Stage');
            assert.equal(res.body.groupId, group.id);
        });

        test('can share the key of another pipeline when every key is assigned', async () => {
            const harness = createHarness();
            const keys = harness.db.listStreamKeys();
            for (const _key of keys) harness.db.createPipeline();
            const last = keys[keys.length - 1];
            const res = await harness.request('POST', '/api/pipelines', {
                name: 'Extra',
                streamKeyId: last.id,
            });
            assert.equal(res.status, 201);
            assert.equal(res.body.streamKeyId, last.id);
        });

        test('409s for a name another pipeline has, in any case', async () => {
            const harness = createHarness();
            harness.db.createPipeline({ name: 'Main Stage' });
            const res = await harness.request('POST', '/api/pipelines', { name: 'main stage' });
            assert.equal(res.status, 409);
            assert.match(res.body.error, /already exists/);
            assert.equal(harness.db.listPipelines().length, 1);
        });

        test('400s for a bad name, key or group, creating nothing', async () => {
            const harness = createHarness();
            for (const body of [
                { name: '   ' },
                { name: 5 },
                { streamKeyId: 99999 },
                { groupId: 99999 },
            ]) {
                const res = await harness.request('POST', '/api/pipelines', body);
                assert.equal(res.status, 400, JSON.stringify(body));
            }
            assert.equal(harness.db.listPipelines().length, 0);
        });
    });

    describe('GET /api/pipelines/:id', () => {
        test('400s for a non-numeric id', async () => {
            const harness = createHarness();
            const res = await harness.request('GET', '/api/pipelines/abc');
            assert.equal(res.status, 400);
            // A real id with junk after it is not that pipeline.
            const p = harness.db.createPipeline();
            assert.equal((await harness.request('GET', `/api/pipelines/${p.id}abc`)).status, 400);
        });

        test('404s for an unknown id', async () => {
            const harness = createHarness();
            const res = await harness.request('GET', '/api/pipelines/9999');
            assert.equal(res.status, 404);
        });

        test('merges srtRelay stats and srtBonding stream status into the pipeline payload', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();

            const res = await harness.request('GET', `/api/pipelines/${p.id}`);

            assert.equal(res.status, 200);
            assert.equal(res.body.id, p.id);
            assert.deepEqual(res.body.srtRelay, { status: 'running', pid: 4242 });
            assert.equal(res.body.srtBonding.streamId, `#!::r=live/${p.streamKey},m=publish`);
        });
    });

    describe('POST /api/pipelines/:id (update)', () => {
        test('400s for a non-numeric id', async () => {
            const harness = createHarness();
            const res = await harness.request('POST', '/api/pipelines/abc', { name: 'X' });
            assert.equal(res.status, 400);
        });

        test('404s for an unknown id', async () => {
            const harness = createHarness();
            const res = await harness.request('POST', '/api/pipelines/9999', { name: 'X' });
            assert.equal(res.status, 404);
        });

        test('rejects an over-long, control-character or non-string name', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            for (const name of ['x'.repeat(81), 'a\nb', { trim: () => 'x' }, 7]) {
                const res = await harness.request('POST', `/api/pipelines/${p.id}`, { name });
                assert.equal(res.status, 400, JSON.stringify(name));
            }
            assert.equal(harness.db.getPipeline(p.id)?.name, p.name);
        });

        test('rejects a missing name', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            const res = await harness.request('POST', `/api/pipelines/${p.id}`, {});
            assert.equal(res.status, 400);
        });

        test('rejects a whitespace-only name', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            const res = await harness.request('POST', `/api/pipelines/${p.id}`, { name: '   ' });
            assert.equal(res.status, 400);
        });

        test("409s when the new name is another pipeline's, in any case, and changes nothing", async () => {
            const harness = createHarness();
            harness.db.createPipeline({ name: 'Main Stage' });
            const p = harness.db.createPipeline();
            const res = await harness.request('POST', `/api/pipelines/${p.id}`, {
                name: 'MAIN STAGE',
            });
            assert.equal(res.status, 409);
            assert.match(res.body.error, /already exists/);
            assert.equal(harness.db.getPipeline(p.id)?.name, p.name);
        });

        test('keeps the name when saved again with a key change', async () => {
            const harness = createHarness();
            const p1 = harness.db.createPipeline({ name: 'A' });
            const p2 = harness.db.createPipeline({ name: 'B' });
            const res = await harness.request('POST', `/api/pipelines/${p1.id}`, {
                name: 'A',
                streamKeyId: p2.streamKeyId,
            });
            assert.equal(res.status, 200);
        });

        test('renames without touching the stream key when streamKeyId is omitted', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            const res = await harness.request('POST', `/api/pipelines/${p.id}`, { name: 'New' });
            assert.equal(res.status, 200);
            assert.equal(res.body.name, 'New');
            assert.equal(res.body.streamKeyId, p.streamKeyId);
            assert.deepEqual(harness.previewService.stopped, []);
        });

        test('reassigns the stream key when none of its outputs are active, and stops the preview', async () => {
            const harness = createHarness();
            const p1 = harness.db.createPipeline();
            const p2 = harness.db.createPipeline();

            const res = await harness.request('POST', `/api/pipelines/${p1.id}`, {
                name: p1.name,
                streamKeyId: p2.streamKeyId,
            });

            assert.equal(res.status, 200);
            assert.equal(res.body.streamKeyId, p2.streamKeyId);
            assert.deepEqual(harness.previewService.stopped, [p1.id]);
        });

        test('refuses a stream key that would make an output loop back into its pipeline', async () => {
            const harness = createHarness();
            const a = harness.db.createPipeline();
            const b = harness.db.createPipeline();
            const spare = harness.db
                .listStreamKeys()
                .find((k) => k.id !== a.streamKeyId && k.id !== b.streamKeyId);
            assert.ok(spare);
            // A feeds B, and B feeds the spare key. Putting A on the spare key closes the circle.
            harness.db.createOutput({
                pipelineId: a.id,
                name: 'A to B',
                url: `rtmp://127.0.0.1:21935/live/${b.streamKey}`,
            });
            harness.db.createOutput({
                pipelineId: b.id,
                name: 'B to spare',
                url: `rtmp://127.0.0.1:21935/live/${spare.key}`,
            });
            const res = await harness.request('POST', `/api/pipelines/${a.id}`, {
                name: a.name,
                streamKeyId: spare.id,
            });
            assert.equal(res.status, 409);
            assert.match(res.body.error, /restream loop/);
            assert.equal(harness.db.getPipeline(a.id)?.streamKeyId, a.streamKeyId);
            assert.equal(harness.previewService.stopped.length, 0);
        });

        test('rejects a streamKeyId that is not an existing key, before stopping anything', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            for (const streamKeyId of [null, 'abc', 1.5, 99999]) {
                const res = await harness.request('POST', `/api/pipelines/${p.id}`, {
                    name: p.name,
                    streamKeyId,
                });
                assert.equal(res.status, 400, String(streamKeyId));
                assert.equal(res.body.error, 'invalid streamKeyId');
            }
            assert.equal(harness.db.getPipeline(p.id)?.streamKeyId, p.streamKeyId);
            assert.deepEqual(harness.previewService.stopped, []);
        });

        test('409s a stream key change while any output is running, and does not touch the preview or db', async () => {
            const harness = createHarness();
            const p1 = harness.db.createPipeline();
            const p2 = harness.db.createPipeline();
            const o = harness.db.createOutput({ pipelineId: p1.id, name: 'X', url: 'rtmp://x' });
            harness.db.setOutputDesiredState(o.id, 'running');

            const res = await harness.request('POST', `/api/pipelines/${p1.id}`, {
                name: p1.name,
                streamKeyId: p2.streamKeyId,
            });

            assert.equal(res.status, 409);
            assert.equal(harness.db.getPipeline(p1.id)?.streamKeyId, p1.streamKeyId);
            assert.deepEqual(harness.previewService.stopped, []);
        });

        test('a shared encode not yet stopped refuses a key change with its own reason, and the change goes through once it is', async () => {
            const harness = createHarness();
            const p1 = harness.db.createPipeline();
            const p2 = harness.db.createPipeline();
            harness.db.createOutput({ pipelineId: p1.id, name: 'U', url: 'rtmp://u' });
            const r = harness.db.createOutput({
                pipelineId: p1.id,
                name: 'Shared encode 720p · track 0',
                url: 'rtmp://127.0.0.1:21935/internal/r1_720p_a0',
                videoEncoding: '720p',
                audioEncoding: '0',
            });
            harness.db.setOutputDesiredState(r.id, 'running');
            const change = () =>
                harness.request('POST', `/api/pipelines/${p1.id}`, {
                    name: p1.name,
                    streamKeyId: p2.streamKeyId,
                });

            const refused = await change();
            assert.equal(refused.status, 409);
            assert.match(refused.body.error, /shared encode is still stopping/);
            assert.equal(harness.db.getOutput(r.id)?.desiredState, 'running');
            assert.deepEqual(harness.previewService.stopped, []);

            // The reconciler idle-stops it; its FFmpeg exits a moment later.
            harness.db.setOutputDesiredState(r.id, 'stopped');
            harness.outputService.stillRunning.add(r.id);
            assert.equal((await change()).status, 409);
            harness.outputService.stillRunning.delete(r.id);

            const res = await change();
            assert.equal(res.status, 200);
            assert.equal(res.body.streamKeyId, p2.streamKeyId);
            assert.deepEqual(harness.previewService.stopped, [p1.id]);
        });

        test('an output the operator stopped blocks a key change until its process has exited', async () => {
            const harness = createHarness();
            const p1 = harness.db.createPipeline();
            const p2 = harness.db.createPipeline();
            const o = harness.db.createOutput({ pipelineId: p1.id, name: 'U', url: 'rtmp://u' });
            harness.outputService.stillRunning.add(o.id);
            const change = () =>
                harness.request('POST', `/api/pipelines/${p1.id}`, {
                    name: p1.name,
                    streamKeyId: p2.streamKeyId,
                });

            const refused = await change();
            assert.equal(refused.status, 409);
            assert.equal(refused.body.error, 'Stop all outputs before changing the stream key');

            harness.outputService.stillRunning.delete(o.id);
            assert.equal((await change()).status, 200);
        });

        test('a rendition-only change of key still refuses while a user output runs, touching no encode', async () => {
            const harness = createHarness();
            const p1 = harness.db.createPipeline();
            const p2 = harness.db.createPipeline();
            const user = harness.db.createOutput({ pipelineId: p1.id, name: 'U', url: 'rtmp://u' });
            harness.db.setOutputDesiredState(user.id, 'running');
            const r = harness.db.createOutput({
                pipelineId: p1.id,
                name: 'Shared encode 720p · track 0',
                url: 'rtmp://127.0.0.1:21935/internal/r1_720p_a0',
                videoEncoding: '720p',
                audioEncoding: '0',
            });
            harness.db.setOutputDesiredState(r.id, 'running');

            const res = await harness.request('POST', `/api/pipelines/${p1.id}`, {
                name: p1.name,
                streamKeyId: p2.streamKeyId,
            });

            assert.equal(res.status, 409);
            assert.equal(res.body.error, 'Stop all outputs before changing the stream key');
            assert.equal(harness.db.getOutput(r.id)?.desiredState, 'running');
        });

        test('renaming with an unchanged streamKeyId succeeds even with a running output', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            const o = harness.db.createOutput({ pipelineId: p.id, name: 'X', url: 'rtmp://x' });
            harness.db.setOutputDesiredState(o.id, 'running');

            const res = await harness.request('POST', `/api/pipelines/${p.id}`, {
                name: 'Renamed',
                streamKeyId: p.streamKeyId,
            });

            assert.equal(res.status, 200);
            assert.equal(res.body.name, 'Renamed');
            // Key didn't actually change, so the active-output guard never applies.
            assert.deepEqual(harness.previewService.stopped, []);
        });

        test('leaves the group untouched when groupId is omitted', async () => {
            const harness = createHarness();
            const [group] = harness.db.replacePipelineGroups([{ name: 'Main' }]);
            const p = harness.db.createPipeline();
            harness.db.updatePipeline(p.id, p.name, undefined, group.id);

            const res = await harness.request('POST', `/api/pipelines/${p.id}`, { name: 'New' });

            assert.equal(res.status, 200);
            assert.equal(res.body.groupId, group.id);
        });

        test('reassigns the group', async () => {
            const harness = createHarness();
            const [group] = harness.db.replacePipelineGroups([{ name: 'Main' }]);
            const p = harness.db.createPipeline();

            const res = await harness.request('POST', `/api/pipelines/${p.id}`, {
                name: p.name,
                groupId: group.id,
            });

            assert.equal(res.status, 200);
            assert.equal(res.body.groupId, group.id);
        });

        test('clears the group with an explicit null groupId', async () => {
            const harness = createHarness();
            const [group] = harness.db.replacePipelineGroups([{ name: 'Main' }]);
            const p = harness.db.createPipeline();
            harness.db.updatePipeline(p.id, p.name, undefined, group.id);

            const res = await harness.request('POST', `/api/pipelines/${p.id}`, {
                name: p.name,
                groupId: null,
            });

            assert.equal(res.status, 200);
            assert.equal(res.body.groupId, null);
        });

        test('rejects an unknown groupId with 400 and does not change the pipeline', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();

            const res = await harness.request('POST', `/api/pipelines/${p.id}`, {
                name: p.name,
                groupId: 999999,
            });

            assert.equal(res.status, 400);
            assert.equal(harness.db.getPipeline(p.id)?.groupId, null);
        });

        test('a bad groupId stops no preview and changes nothing when the key changes too', async () => {
            const harness = createHarness();
            const p1 = harness.db.createPipeline();
            const p2 = harness.db.createPipeline();

            const res = await harness.request('POST', `/api/pipelines/${p1.id}`, {
                name: p1.name,
                streamKeyId: p2.streamKeyId,
                groupId: 999999,
            });

            assert.equal(res.status, 400);
            assert.deepEqual(harness.previewService.stopped, []);
            assert.equal(harness.db.getPipeline(p1.id)?.streamKeyId, p1.streamKeyId);
        });
    });

    describe('DELETE /api/pipelines/:id', () => {
        test('400s for a non-numeric id', async () => {
            const harness = createHarness();
            const res = await harness.request('DELETE', '/api/pipelines/abc');
            assert.equal(res.status, 400);
        });

        test('404s for an unknown id', async () => {
            const harness = createHarness();
            const res = await harness.request('DELETE', '/api/pipelines/9999');
            assert.equal(res.status, 404);
        });

        test('409s and deletes nothing while any output is running', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            const o = harness.db.createOutput({ pipelineId: p.id, name: 'X', url: 'rtmp://x' });
            harness.db.setOutputDesiredState(o.id, 'running');

            const res = await harness.request('DELETE', `/api/pipelines/${p.id}`);

            assert.equal(res.status, 409);
            assert.ok(harness.db.getPipeline(p.id));
            assert.deepEqual(harness.outputService.retired, []);
        });

        test('a shared encode not yet stopped refuses the delete with its own reason, retiring nothing', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            harness.db.createOutput({ pipelineId: p.id, name: 'U', url: 'rtmp://u' });
            const r = harness.db.createOutput({
                pipelineId: p.id,
                name: 'Shared encode 720p · track 0',
                url: 'rtmp://127.0.0.1:21935/internal/r1_720p_a0',
                videoEncoding: '720p',
                audioEncoding: '0',
            });
            harness.db.setOutputDesiredState(r.id, 'running');

            const res = await harness.request('DELETE', `/api/pipelines/${p.id}`);

            assert.equal(res.status, 409);
            assert.match(res.body.error, /shared encode is still stopping/);
            assert.ok(harness.db.getPipeline(p.id));
            assert.deepEqual(harness.outputService.retired, []);
        });

        test('an output the operator stopped blocks the delete until its process has exited', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            const o = harness.db.createOutput({ pipelineId: p.id, name: 'U', url: 'rtmp://u' });
            harness.outputService.stillRunning.add(o.id);

            const refused = await harness.request('DELETE', `/api/pipelines/${p.id}`);
            assert.equal(refused.status, 409);
            assert.deepEqual(harness.outputService.retired, []);

            harness.outputService.stillRunning.delete(o.id);
            const res = await harness.request('DELETE', `/api/pipelines/${p.id}`);
            assert.equal(res.status, 200);
            assert.deepEqual(harness.outputService.retired, [o.id]);
            assert.equal(harness.db.getPipeline(p.id), undefined);
        });

        test('stops the preview and every output, then deletes the pipeline and cascades its outputs', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            const o1 = harness.db.createOutput({ pipelineId: p.id, name: 'A', url: 'rtmp://a' });
            const o2 = harness.db.createOutput({ pipelineId: p.id, name: 'B', url: 'rtmp://b' });

            const res = await harness.request('DELETE', `/api/pipelines/${p.id}`);

            assert.equal(res.status, 200);
            assert.equal(harness.db.getPipeline(p.id), undefined);
            assert.deepEqual(harness.previewService.stopped, [p.id]);
            assert.deepEqual(new Set(harness.outputService.retired), new Set([o1.id, o2.id]));
            assert.equal(harness.db.listOutputsForPipeline(p.id).length, 0);
        });
    });

    describe('DELETE /api/settings/pipeline-groups/:id', () => {
        // A group with two pipelines, each with one output.
        function groupWithPipelines(harness: ReturnType<typeof createHarness>) {
            const [group] = harness.db.replacePipelineGroups([{ name: 'Main' }]);
            const pipelines = [harness.db.createPipeline(), harness.db.createPipeline()];
            const outputs = pipelines.map((p) => {
                harness.db.updatePipeline(p.id, p.name, undefined, group.id);
                return harness.db.createOutput({
                    pipelineId: p.id,
                    name: 'X',
                    url: `rtmp://x/${p.id}`,
                });
            });
            return { group, pipelines, outputs };
        }

        test('400s for a non-numeric id and 404s for an unknown group', async () => {
            const harness = createHarness();
            assert.equal(
                (await harness.request('DELETE', '/api/settings/pipeline-groups/abc')).status,
                400,
            );
            assert.equal(
                (await harness.request('DELETE', '/api/settings/pipeline-groups/99')).status,
                404,
            );
        });

        test('deletes the group, its pipelines and their outputs, retiring every output', async () => {
            const harness = createHarness();
            const { group, pipelines, outputs } = groupWithPipelines(harness);
            const other = harness.db.createPipeline();

            const res = await harness.request(
                'DELETE',
                `/api/settings/pipeline-groups/${group.id}`,
            );

            assert.equal(res.status, 200);
            assert.deepEqual(harness.db.listPipelineGroups(), []);
            for (const p of pipelines) assert.equal(harness.db.getPipeline(p.id), undefined);
            assert.deepEqual(
                new Set(harness.outputService.retired),
                new Set(outputs.map((o) => o.id)),
            );
            assert.deepEqual(
                new Set(harness.previewService.stopped),
                new Set(pipelines.map((p) => p.id)),
            );
            assert.ok(harness.db.getPipeline(other.id));
        });

        test('409s naming the pipelines with a running output and deletes nothing', async () => {
            const harness = createHarness();
            const { group, pipelines, outputs } = groupWithPipelines(harness);
            harness.db.setOutputDesiredState(outputs[1].id, 'running');

            const res = await harness.request(
                'DELETE',
                `/api/settings/pipeline-groups/${group.id}`,
            );

            assert.equal(res.status, 409);
            assert.ok(res.body.error.includes(`"${pipelines[1].name}"`));
            assert.ok(!res.body.error.includes(`"${pipelines[0].name}"`));
            assert.equal(harness.db.listPipelineGroups().length, 1);
            for (const p of pipelines) assert.ok(harness.db.getPipeline(p.id));
            assert.deepEqual(harness.outputService.retired, []);
            assert.deepEqual(harness.previewService.stopped, []);

            // With only a shared encode left to stop, the answer says so instead.
            harness.db.setOutputDesiredState(outputs[1].id, 'stopped');
            const r = harness.db.createOutput({
                pipelineId: pipelines[0].id,
                name: 'Shared encode 720p · track 0',
                url: 'rtmp://127.0.0.1:21935/internal/r1_720p_a0',
                videoEncoding: '720p',
                audioEncoding: '0',
            });
            harness.db.setOutputDesiredState(r.id, 'running');
            const waiting = await harness.request(
                'DELETE',
                `/api/settings/pipeline-groups/${group.id}`,
            );
            assert.equal(waiting.status, 409);
            assert.match(waiting.body.error, /shared encode is still stopping/);
            assert.deepEqual(harness.outputService.retired, []);
        });

        test('deletes an empty group', async () => {
            const harness = createHarness();
            const [group] = harness.db.replacePipelineGroups([{ name: 'Empty' }]);

            const res = await harness.request(
                'DELETE',
                `/api/settings/pipeline-groups/${group.id}`,
            );

            assert.equal(res.status, 200);
            assert.deepEqual(harness.db.listPipelineGroups(), []);
        });
    });

    describe('GET /api/pipelines/:id/logs', () => {
        test('400s for a non-numeric id', async () => {
            const harness = createHarness();
            const res = await harness.request('GET', '/api/pipelines/abc/logs');
            assert.equal(res.status, 400);
        });

        test('404s for an unknown pipeline', async () => {
            const harness = createHarness();
            const res = await harness.request('GET', '/api/pipelines/9999/logs');
            assert.equal(res.status, 404);
        });

        test('returns logs newest first', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            harness.db.appendPipelineLog(p.id, 'online', 'first');
            harness.db.appendPipelineLog(p.id, 'leg_failed', 'second');

            const res = await harness.request('GET', `/api/pipelines/${p.id}/logs`);

            assert.equal(res.status, 200);
            // Each line carries the severity the Events table gives its event.
            assert.deepEqual(
                res.body.map((l: { message: string; severity: string }) => [l.message, l.severity]),
                [
                    ['second', 'error'],
                    ['first', 'ok'],
                ],
            );
        });

        test('returns an empty array for a pipeline with no logs', async () => {
            const harness = createHarness();
            const p = harness.db.createPipeline();
            const res = await harness.request('GET', `/api/pipelines/${p.id}/logs`);
            assert.deepEqual(res.body, []);
        });
    });
});
