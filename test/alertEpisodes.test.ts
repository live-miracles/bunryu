import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createAlertEpisodes } from '../src/utils/alertEpisodes.ts';
import type { DiagnosticsLogger } from '../src/utils/diagnostics.ts';
import type { PipelineAlert } from '../src/utils/srtLinkAlerts.ts';

function recorder() {
    const events: Array<{ event: string } & Record<string, unknown>> = [];
    const diagnostics: DiagnosticsLogger = {
        event: (event, fields) => void events.push({ event, ...fields }),
        close: async () => {},
    };
    return { events, diagnostics };
}

const alert = (code: string, message = code): PipelineAlert => ({
    severity: 'warning',
    code,
    message,
    sinceMs: 0,
});

describe('alert episodes', () => {
    test('a flickering alert is one episode that keeps its start, ending after the quiet polls', () => {
        const { events, diagnostics } = recorder();
        const episodes = createAlertEpisodes(diagnostics, 3);
        const polls: PipelineAlert[][] = [
            [alert('loss', 'first')],
            [],
            [alert('loss', 'last')],
            [],
            [],
            [],
        ];
        const since: number[] = [];
        polls.forEach((alerts, i) => {
            episodes.track(1, alerts, 1000 + i * 5000);
            for (const a of alerts) since.push(a.sinceMs);
        });

        assert.deepEqual(since, [1000, 1000]);
        assert.deepEqual(
            events.map((e) => [e.event, e.code, e.reason]),
            [
                ['pipeline-alert-started', 'loss', undefined],
                ['pipeline-alert-ended', 'loss', 'cleared'],
            ],
        );
        assert.equal(events[1].durationMs, 10_000);
        assert.equal(events[1].activePolls, 2);
        assert.equal(events[1].lastMessage, 'last');
    });

    test("one pipeline's polls leave another's episodes alone; a deleted pipeline's end at once", () => {
        const { events, diagnostics } = recorder();
        const episodes = createAlertEpisodes(diagnostics, 1);
        episodes.track(1, [alert('loss')], 0);
        episodes.track(2, [alert('loss')], 0);
        episodes.track(2, [], 5000);

        episodes.keepOnly(new Set([2]));
        episodes.keepOnly(new Set([2]));

        assert.deepEqual(
            events
                .filter((e) => e.event === 'pipeline-alert-ended')
                .map((e) => [e.pipelineId, e.reason]),
            [
                [2, 'cleared'],
                [1, 'pipeline deleted'],
            ],
        );
    });
});
