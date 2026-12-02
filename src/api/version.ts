import childProcess from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Express } from 'express';
import { readAppConfig } from '../utils/appConfig.ts';
import { fetchSrsVersion } from '../utils/srs.ts';
import { ffmpegEnv } from '../utils/ffmpeg.ts';
import { readUdpBufferCeilings } from '../utils/procStats.ts';

const VERSION_EXEC_TIMEOUT_MS = 3000;
const SRT_RELAY_BIN_CANDIDATES = ['/usr/local/bin/goryu', './objs/goryu'];
const SRT_RELAY_LIB_DIR_CANDIDATES = ['/usr/local/lib/bunryu-srt', './objs/lib'];

function exec(cmd: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve) => {
        childProcess.execFile(
            cmd,
            args,
            { timeout: VERSION_EXEC_TIMEOUT_MS, cwd, env },
            // A failed command (e.g. git outside a checkout) reports nothing, so the
            // caller shows "unknown" instead of the command's error text.
            (err, stdout, stderr) => {
                resolve(err ? '' : (stdout || stderr).trim());
            },
        );
    });
}

export function readAppVersion(): string {
    try {
        const pkgPath = path.join(import.meta.dirname, '..', '..', 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        return pkg.version ?? 'unknown';
    } catch {
        return 'unknown';
    }
}

function readOsRelease(): string {
    try {
        const content = fs.readFileSync('/etc/os-release', 'utf8');
        const match = content.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
        return match?.[1] ?? os.type();
    } catch {
        return os.type();
    }
}

function readCpuModel(): string {
    try {
        return os.cpus()[0]?.model.replace(/\s+/g, ' ').trim() || 'unknown';
    } catch {
        return 'unknown';
    }
}

async function getSrtRelayVersion(): Promise<string> {
    const bin = SRT_RELAY_BIN_CANDIDATES.find((candidate) => fs.existsSync(candidate));
    if (!bin) return 'unknown';

    // The minimal environment FFmpeg gets: the app's own variables (an initial
    // dashboard password in the Docker image) never reach another binary.
    const env = ffmpegEnv();
    const libDir = SRT_RELAY_LIB_DIR_CANDIDATES.find((candidate) => fs.existsSync(candidate));
    if (libDir) {
        env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${libDir}:${env.LD_LIBRARY_PATH}` : libDir;
    }
    const version = await exec(bin, ['--version'], undefined, env);
    return version || 'unknown';
}

interface VersionResult {
    app: string;
    commit: string;
    srs: string;
    srtRelay: string;
    ffmpeg: string;
    node: string;
    os: string;
    kernel: string;
    cpuModel: string;
}

// Read on every request, not cached with the rest: the sysctl can change while we run.
type VersionResponse = VersionResult & ReturnType<typeof readUdpBufferCeilings>;

let cached: VersionResult | null = null;

function withLiveFields(result: VersionResult): VersionResponse {
    return { ...result, ...readUdpBufferCeilings() };
}

export function registerVersionApi(app: Express): void {
    app.get('/api/version', async (_req, res) => {
        if (cached) return res.json(withLiveFields(cached));

        const [commitLine, commitDate, srs, srtRelay, ffmpegOut] = await Promise.all([
            exec('git', ['log', '-1', '--format=%h %s'], undefined, ffmpegEnv()),
            // Format in the server's local timezone, matching journald/log output.
            exec(
                'git',
                ['log', '-1', '--date=format-local:%Y-%m-%d %H:%M', '--format=%cd'],
                undefined,
                ffmpegEnv(),
            ),
            fetchSrsVersion(),
            getSrtRelayVersion(),
            exec(readAppConfig().ffmpegPath, ['-version'], undefined, ffmpegEnv()),
        ]);

        const ffmpegLine = ffmpegOut.split('\n')[0] ?? '';
        const ffmpeg = ffmpegLine.replace(/^ffmpeg version /, '').split(' ')[0] || 'unknown';

        const result: VersionResult = {
            app: readAppVersion(),
            commit: commitDate ? `${commitDate} ${commitLine}` : commitLine || 'unknown',
            srs: srs ?? 'unknown',
            srtRelay,
            ffmpeg,
            node: process.version,
            os: readOsRelease(),
            kernel: os.release(),
            cpuModel: readCpuModel(),
        };
        // SRS starts after this server is ready, so an early request can find it down:
        // ask again next time instead of showing "unknown" until a restart.
        if (srs !== null) cached = result;
        return res.json(withLiveFields(result));
    });
}
