import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writePipelineLog } from '../src/utils/pipelineLog.ts';

test('a failed pipeline log write is logged with its line, the repeats counted, never thrown', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const fail = () => {
        throw new Error('database or disk is full');
    };
    const warnings = () => warn.mock.calls.map((call) => String(call.arguments[0]));

    assert.equal(
        writePipelineLog(1, 'online', 'Input media detected', () => 7, 0),
        7,
    );
    assert.equal(writePipelineLog(1, 'online', 'Input media detected', fail, 1000), null);
    assert.equal(writePipelineLog(2, 'offline', 'Input disconnected', fail, 2000), null);
    assert.equal(writePipelineLog(2, 'offline', 'Input disconnected', fail, 3000), null);
    assert.equal(warnings().length, 1);
    assert.match(warnings()[0], /pipeline 1: could not write its "online" line/);
    assert.match(warnings()[0], /database or disk is full/);
    assert.match(warnings()[0], /Line: Input media detected/);

    // Once the interval is over, the next write attempt reports the held-back count,
    // whether it succeeds or not.
    assert.equal(
        writePipelineLog(3, 'publisher', 'Publisher: x', () => 8, 61_000),
        8,
    );
    assert.deepEqual(warnings().slice(1), [
        '[pipeline-log] 2 more pipeline log writes failed and were not recorded',
    ]);
});
