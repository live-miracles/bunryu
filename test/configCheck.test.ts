import { describe, test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshImport } from './helpers/freshImport.ts';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunryu-configcheck-'));
const originalCwd = process.cwd();
const file = (name: string) => path.join(tempDir, name);

process.chdir(tempDir);
after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
});

// The three readers cache their first successful read at module scope, so every
// test loads them afresh against its own fixture files.
async function load() {
    return await freshImport<typeof import('../src/utils/configCheck.ts')>(
        '../src/utils/configCheck.ts',
        import.meta.url,
    );
}

function writeValidFiles() {
    for (const name of ['bunryu.json', 'srs.conf', 'goryu.json']) {
        fs.rmSync(file(name), { recursive: true, force: true });
    }
    fs.writeFileSync(file('bunryu.json'), JSON.stringify({ srs_config_path: './srs.conf' }));
    fs.writeFileSync(file('srs.conf'), 'listen 1935;\n');
    fs.writeFileSync(file('goryu.json'), '{}');
}

function replaceWithDirectory(name: string) {
    fs.rmSync(file(name), { force: true });
    fs.mkdirSync(file(name));
}

describe('isPermanentConfigError', async () => {
    const { isPermanentConfigError } = await load();
    const withCode = (code: string) => Object.assign(new Error('read failed'), { code });

    test('a missing file or invalid JSON is permanent, also as the cause of a wrapper', () => {
        assert.equal(isPermanentConfigError(withCode('ENOENT')), true);
        assert.equal(isPermanentConfigError(new SyntaxError('bad json')), true);
        assert.equal(
            isPermanentConfigError(new Error('Failed to read', { cause: withCode('ENOENT') })),
            true,
        );
    });

    test('other errors may pass on the next start', () => {
        assert.equal(isPermanentConfigError(withCode('EIO')), false);
        assert.equal(isPermanentConfigError(withCode('EMFILE')), false);
        assert.equal(isPermanentConfigError(new Error('plain')), false);
        assert.equal(isPermanentConfigError('not an error'), false);
    });
});

describe('startup config check', () => {
    beforeEach(writeValidFiles);

    test('passes when all three files are readable', async () => {
        const { checkConfigFiles } = await load();
        assert.doesNotThrow(() => checkConfigFiles());
    });

    for (const [name, label] of [
        ['bunryu.json', 'app config'],
        ['srs.conf', 'SRS config'],
        ['goryu.json', 'relay config'],
    ]) {
        test(`${name}: missing is permanent and names the file`, async () => {
            fs.rmSync(file(name));
            const { checkConfigFiles, isPermanentConfigError } = await load();
            assert.throws(
                () => checkConfigFiles(),
                (err: Error) => {
                    assert.match(err.message, new RegExp(`Failed to read ${label} .*${name}`));
                    return isPermanentConfigError(err);
                },
            );
        });

        test(`${name}: an unreadable file that is present is not permanent`, async () => {
            replaceWithDirectory(name);
            const { checkConfigFiles, isPermanentConfigError } = await load();
            assert.throws(
                () => checkConfigFiles(),
                (err) => !isPermanentConfigError(err),
            );
        });
    }

    for (const name of ['bunryu.json', 'goryu.json']) {
        test(`${name}: invalid JSON is permanent`, async () => {
            fs.writeFileSync(file(name), '{ not json');
            const { checkConfigFiles, isPermanentConfigError } = await load();
            assert.throws(
                () => checkConfigFiles(),
                (err) => isPermanentConfigError(err),
            );
        });
    }
});

describe('exitIfConfigUnusable', () => {
    beforeEach(writeValidFiles);

    test('does nothing when the files are fine', async (t) => {
        const exit = t.mock.method(process, 'exit', () => {});
        await (await load()).exitIfConfigUnusable();
        assert.equal(exit.mock.callCount(), 0);
    });

    test('exits 78 with the file named when one is missing', async (t) => {
        const exit = t.mock.method(process, 'exit', () => {});
        const error = t.mock.method(console, 'error', () => {});
        fs.rmSync(file('goryu.json'));
        await (await load()).exitIfConfigUnusable();
        assert.deepEqual(exit.mock.calls[0].arguments, [78]);
        assert.match(String(error.mock.calls[0].arguments[0]), /goryu\.json/);
    });

    test('rethrows a failure that may pass on a retry, so the process crashes and restarts', async (t) => {
        const exit = t.mock.method(process, 'exit', () => {});
        replaceWithDirectory('srs.conf');
        await assert.rejects(
            async () => await (await load()).exitIfConfigUnusable(),
            /Failed to read SRS config/,
        );
        assert.equal(exit.mock.callCount(), 0);
    });
});
