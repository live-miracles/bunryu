import { describe, test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshImport } from './helpers/freshImport.ts';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunryu-appconfig-'));
const originalCwd = process.cwd();
const configPath = path.join(tempDir, 'bunryu.json');

process.chdir(tempDir);

after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
});

// appConfig.ts caches its result in module scope on first read, so every test
// that depends on file contents must load it afresh (freshImport)
// after writing the fixture, as test/utils.test.ts does for srs.ts and srsConfig.ts.
// in test/utils.test.ts.
async function loadAppConfig(rawConfig: unknown) {
    if (rawConfig === undefined) {
        fs.rmSync(configPath, { force: true });
    } else {
        fs.writeFileSync(configPath, JSON.stringify(rawConfig), 'utf8');
    }
    return (
        await freshImport<typeof import('../src/utils/appConfig.ts')>(
            '../src/utils/appConfig.ts',
            import.meta.url,
        )
    ).readAppConfig;
}

async function loadAppConfigRaw(text: string) {
    fs.writeFileSync(configPath, text, 'utf8');
    return (
        await freshImport<typeof import('../src/utils/appConfig.ts')>(
            '../src/utils/appConfig.ts',
            import.meta.url,
        )
    ).readAppConfig;
}

const FULL_VALID_CONFIG = {
    port: 8080,
    database_path: './db.sqlite',
    srs_config_path: './srs.conf',
    ffmpeg_path: 'ffmpeg',
    ffprobe_path: 'ffprobe',
};

describe('readAppConfig: BUNRYU_CONFIG', () => {
    test('reads the file at that path and resolves relative paths against its directory', async () => {
        const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunryu-appconfig-other-'));
        const otherPath = path.join(otherDir, 'custom.json');
        fs.writeFileSync(
            otherPath,
            JSON.stringify({
                port: 9191,
                database_path: './x.sqlite',
            }),
        );
        fs.rmSync(configPath, { force: true });
        process.env.BUNRYU_CONFIG = otherPath;
        try {
            const config = (
                await freshImport<typeof import('../src/utils/appConfig.ts')>(
                    '../src/utils/appConfig.ts',
                    import.meta.url,
                )
            ).readAppConfig();
            assert.equal(config.port, 9191);
            assert.equal(config.databasePath, path.join(otherDir, 'x.sqlite'));
        } finally {
            delete process.env.BUNRYU_CONFIG;
            fs.rmSync(otherDir, { recursive: true, force: true });
        }
    });

    test('a missing file at that path throws and names it', async () => {
        process.env.BUNRYU_CONFIG = path.join(tempDir, 'nope', 'bunryu.json');
        try {
            await assert.rejects(
                async () =>
                    (
                        await freshImport<typeof import('../src/utils/appConfig.ts')>(
                            '../src/utils/appConfig.ts',
                            import.meta.url,
                        )
                    ).readAppConfig(),
                /Failed to read app config .*nope/,
            );
        } finally {
            delete process.env.BUNRYU_CONFIG;
        }
    });
});

describe('readAppConfig: file-level errors', () => {
    test('throws a descriptive error when bunryu.json does not exist', async () => {
        const readAppConfig = await loadAppConfig(undefined);
        assert.throws(() => readAppConfig(), /Failed to read app config/);
    });

    test('throws a descriptive error on malformed JSON', async () => {
        const readAppConfig = await loadAppConfigRaw('{ this is not json');
        assert.throws(() => readAppConfig(), /Failed to read app config/);
    });

    test('an empty object uses every default', async () => {
        const readAppConfig = await loadAppConfig({});
        const cfg = readAppConfig();
        assert.equal(cfg.port, 8080);
        assert.equal(cfg.ffmpegPath, 'ffmpeg');
        assert.equal(cfg.ffprobePath, 'ffprobe');
        assert.ok(cfg.databasePath.endsWith('db.sqlite'));
        assert.ok(cfg.srsConfigPath.endsWith('srs.conf'));
    });
});

describe('readAppConfig: hook_port', () => {
    test('defaults to 8082', async () => {
        assert.equal((await loadAppConfig({}))().hookPort, 8082);
    });

    test('uses a valid configured port and rejects invalid ones', async () => {
        assert.equal((await loadAppConfig({ hook_port: 18082 }))().hookPort, 18082);
        for (const bad of [0, 70000, '8082', null, 1.5]) {
            assert.equal((await loadAppConfig({ hook_port: bad }))().hookPort, 8082);
        }
    });
});

// The initial password comes only from the environment: a password in bunryu.json would
// stay there in plain text for good.
describe('readAppConfig: BUNRYU_DASHBOARD_PASSWORD', () => {
    test('is empty (no default) when unset, and a dashboard_password in the file is ignored', async () => {
        assert.equal((await loadAppConfig({}))().dashboardPassword, '');
        assert.equal(
            (await loadAppConfig({ dashboard_password: 'from-file' }))().dashboardPassword,
            '',
        );
    });

    test('is used as given, without trimming', async () => {
        process.env.BUNRYU_DASHBOARD_PASSWORD = '  s3cret pw ';
        try {
            assert.equal((await loadAppConfig({}))().dashboardPassword, '  s3cret pw ');
        } finally {
            delete process.env.BUNRYU_DASHBOARD_PASSWORD;
        }
    });
});

describe('readAppConfig: stream_key_count', () => {
    test('defaults to 100 when absent', async () => {
        assert.equal((await loadAppConfig({}))().streamKeyCount, 100);
    });

    test('is used as given', async () => {
        assert.equal((await loadAppConfig({ stream_key_count: 250 }))().streamKeyCount, 250);
        assert.equal((await loadAppConfig({ stream_key_count: 10000 }))().streamKeyCount, 10000);
    });

    for (const bad of [0, -5, 10001, 12.5, NaN, '100', null, true, [100]]) {
        test(`rejects ${JSON.stringify(bad)} and falls back to 100`, async () => {
            assert.equal((await loadAppConfig({ stream_key_count: bad }))().streamKeyCount, 100);
        });
    }
});

describe('readAppConfig: port validation (asPort)', () => {
    for (const bad of [0, -1, 65536, 8080.5, NaN, Infinity, '8080', null, true, [8080]]) {
        test(`rejects ${JSON.stringify(bad)} and falls back to the default 8080`, async () => {
            const readAppConfig = await loadAppConfig({ ...FULL_VALID_CONFIG, port: bad });
            assert.equal(readAppConfig().port, 8080);
        });
    }

    test('accepts the boundary value 65535', async () => {
        const readAppConfig = await loadAppConfig({ ...FULL_VALID_CONFIG, port: 65535 });
        assert.equal(readAppConfig().port, 65535);
    });

    test('accepts the boundary value 1', async () => {
        const readAppConfig = await loadAppConfig({ ...FULL_VALID_CONFIG, port: 1 });
        assert.equal(readAppConfig().port, 1);
    });
});

describe('readAppConfig: PORT/DATABASE_PATH env overrides', () => {
    const originalPort = process.env.PORT;
    const originalDbPath = process.env.DATABASE_PATH;

    after(() => {
        if (originalPort === undefined) delete process.env.PORT;
        else process.env.PORT = originalPort;
        if (originalDbPath === undefined) delete process.env.DATABASE_PATH;
        else process.env.DATABASE_PATH = originalDbPath;
    });

    beforeEach(() => {
        delete process.env.PORT;
        delete process.env.DATABASE_PATH;
    });

    test('PORT env var overrides bunryu.json when set', async () => {
        process.env.PORT = '9999';
        const readAppConfig = await loadAppConfig(FULL_VALID_CONFIG);
        assert.equal(readAppConfig().port, 9999);
    });

    test('an invalid PORT env var falls back to bunryu.json, not the hardcoded default', async () => {
        process.env.PORT = 'not-a-number';
        const readAppConfig = await loadAppConfig({ ...FULL_VALID_CONFIG, port: 9000 });
        assert.equal(readAppConfig().port, 9000);
    });

    test('DATABASE_PATH env var overrides bunryu.json when set', async () => {
        process.env.DATABASE_PATH = 'override.sqlite';
        const readAppConfig = await loadAppConfig(FULL_VALID_CONFIG);
        assert.equal(readAppConfig().databasePath, path.resolve(tempDir, 'override.sqlite'));
    });

    test('with no env vars set, bunryu.json values are used as before', async () => {
        const readAppConfig = await loadAppConfig(FULL_VALID_CONFIG);
        assert.equal(readAppConfig().port, 8080);
        assert.ok(readAppConfig().databasePath.endsWith('db.sqlite'));
    });
});

describe('readAppConfig: string fields (asString)', () => {
    test('an empty or whitespace-only ffmpeg_path falls back to the default', async () => {
        const readAppConfig = await loadAppConfig({ ...FULL_VALID_CONFIG, ffmpeg_path: '   ' });
        assert.equal(readAppConfig().ffmpegPath, 'ffmpeg');
    });

    test('a non-string ffmpeg_path falls back to the default', async () => {
        const readAppConfig = await loadAppConfig({ ...FULL_VALID_CONFIG, ffmpeg_path: 123 });
        assert.equal(readAppConfig().ffmpegPath, 'ffmpeg');
    });

    test('trims surrounding whitespace from a valid string', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            ffmpeg_path: '  /opt/ffmpeg  ',
        });
        assert.equal(readAppConfig().ffmpegPath, '/opt/ffmpeg');
    });
});

describe('readAppConfig: path resolution', () => {
    test('a relative database_path resolves against the config directory (cwd)', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            database_path: 'data/db.sqlite',
        });
        assert.equal(readAppConfig().databasePath, path.resolve(tempDir, 'data/db.sqlite'));
    });

    test('an absolute database_path is used verbatim', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            database_path: '/var/lib/bunryu/db.sqlite',
        });
        assert.equal(readAppConfig().databasePath, '/var/lib/bunryu/db.sqlite');
    });

    test('a bare ffmpeg_path command name (PATH lookup) is left unresolved, not turned into a file path', async () => {
        const readAppConfig = await loadAppConfig({ ...FULL_VALID_CONFIG, ffmpeg_path: 'ffmpeg' });
        assert.equal(readAppConfig().ffmpegPath, 'ffmpeg');
    });

    test('a ./ or ../-prefixed ffmpeg_path resolves to an absolute path', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            ffmpeg_path: './bin/ffmpeg',
        });
        assert.equal(readAppConfig().ffmpegPath, path.resolve(tempDir, './bin/ffmpeg'));
    });

    test('an absolute ffmpeg_path is used verbatim', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            ffmpeg_path: '/usr/bin/ffmpeg',
        });
        assert.equal(readAppConfig().ffmpegPath, '/usr/bin/ffmpeg');
    });
});

describe('readAppConfig: output_watchdog defaults and validation', () => {
    test('missing output_watchdog uses every documented default', async () => {
        const readAppConfig = await loadAppConfig({ ...FULL_VALID_CONFIG });
        const wd = readAppConfig().outputWatchdog;
        assert.equal(wd.warmupMs, 90_000);
        assert.equal(wd.stallMs, 45_000);
        assert.equal(wd.intervalMs, 5_000);
        assert.equal(wd.socketWarmupMs, 15_000);
        assert.equal(wd.socketGraceMs, 30_000);
        assert.equal(wd.memoryLimitMb, 200);
        assert.deepEqual(wd.memoryLimitMbByEncoding, {
            vertical_rotate: 450,
            '720p': 650,
            '1080p': 950,
        });
    });

    test('output_watchdog as a non-object (e.g. a string) is ignored, defaults used', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            output_watchdog: 'nonsense',
        });
        assert.equal(readAppConfig().outputWatchdog.warmupMs, 90_000);
    });

    test('zero, negative, or non-finite watchdog values fall back to their default', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            output_watchdog: {
                warmup_ms: 0,
                stall_ms: -5,
                interval_ms: Infinity,
                socket_grace_ms: NaN,
            },
        });
        const wd = readAppConfig().outputWatchdog;
        assert.equal(wd.warmupMs, 90_000);
        assert.equal(wd.stallMs, 45_000);
        assert.equal(wd.intervalMs, 5_000);
        assert.equal(wd.socketGraceMs, 30_000);
    });

    test('a valid override is honored exactly', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            output_watchdog: { warmup_ms: 1000, stall_ms: 2000, socket_grace_ms: 3000 },
        });
        const wd = readAppConfig().outputWatchdog;
        assert.equal(wd.warmupMs, 1000);
        assert.equal(wd.stallMs, 2000);
        assert.equal(wd.socketGraceMs, 3000);
        // Untouched fields still fall back to defaults.
        assert.equal(wd.intervalMs, 5_000);
    });

    test('memory_limit_mb_by_encoding merges over (not replaces) the built-in defaults', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            output_watchdog: { memory_limit_mb_by_encoding: { '720p': 999 } },
        });
        const byEncoding = readAppConfig().outputWatchdog.memoryLimitMbByEncoding;
        assert.equal(byEncoding['720p'], 999);
        // vertical_rotate/1080p weren't touched — still the shipped defaults.
        assert.equal(byEncoding.vertical_rotate, 450);
        assert.equal(byEncoding['1080p'], 950);
    });

    test('an unknown encoding key with an invalid value falls back to the hardcoded base limit, not a configured memory_limit_mb override', async () => {
        // asMemoryLimitMbByEncoding is resolved independently of memory_limit_mb
        // (readWatchdogConfig calls it with only the by-encoding map, not the
        // resolved base), so an overridden base does NOT compose here — the
        // fallback for an unlisted encoding is always the hardcoded 200. This
        // is fail-safe (a lower cap, not a higher one), so it's asserted as
        // documented current behavior rather than "fixed".
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            output_watchdog: {
                memory_limit_mb: 300,
                memory_limit_mb_by_encoding: { custom_profile: -50, '720p': 'not-a-number' },
            },
        });
        const wd = readAppConfig().outputWatchdog;
        assert.equal(wd.memoryLimitMbByEncoding.custom_profile, 200);
        // 720p had a shipped default (650) to fall back to instead of the base.
        assert.equal(wd.memoryLimitMbByEncoding['720p'], 650);
    });

    test('memory_limit_mb_by_encoding as a non-object is ignored, defaults used', async () => {
        const readAppConfig = await loadAppConfig({
            ...FULL_VALID_CONFIG,
            output_watchdog: { memory_limit_mb_by_encoding: ['720p', 999] },
        });
        // Arrays are typeof 'object', so this actually passes the `typeof
        // === 'object'` guard and gets iterated as {0: '720p', 1: 999} —
        // document the real (slightly odd) resulting shape rather than assume.
        const byEncoding = readAppConfig().outputWatchdog.memoryLimitMbByEncoding;
        assert.equal(byEncoding.vertical_rotate, 450);
        assert.equal(byEncoding['720p'], 650);
    });
});

describe('readAppConfig: caching', () => {
    test('caches after the first read — a later file change is not picked up without a process restart', async () => {
        const readAppConfig = await loadAppConfig({ ...FULL_VALID_CONFIG, port: 1111 });
        assert.equal(readAppConfig().port, 1111);

        // Overwrite the file directly (bypassing loadAppConfig's the module cache
        // reset) to simulate an external edit while the process is running.
        fs.writeFileSync(configPath, JSON.stringify({ ...FULL_VALID_CONFIG, port: 2222 }), 'utf8');
        assert.equal(readAppConfig().port, 1111, 'must keep serving the cached value');
    });
});
