import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import type { Response } from "express";
import type { Db } from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import type { HealthVerdicts } from "../utils/healthVerdicts.ts";
import {
  encodeJobId,
  outputJobId,
  recordingJobId,
  switcherJobId,
} from "../utils/jobId.ts";
import type { HealthSnapshot } from "./health.ts";
import type { MetricSample } from "./resourceUsage.ts";
import type { InputLegHistory } from "./srtLinks.ts";

// The support bundle (GLOSSARY.md): one archive with everything on this server that explains
// a failure, streamed to the browser. It is not redacted, so what goes in is a list of what to
// include, never a dump: the database file, settings, sessions, config files and process
// environments stay out (docs/3-operations/6-security-review.md).
//
// Log contents are never held in this process: each host command writes to a file in a private
// folder by itself, and `tar` reads that folder and the diagnostics files. Every child runs at
// the lowest CPU priority, so a bundle takes no CPU an output needs.

export interface SupportBundleLimits {
  journalMs: number;
  commandMs: number;
  stallMs: number;
}

const DEFAULT_LIMITS: SupportBundleLimits = {
  // The parts are collected side by side and the answer starts after the last one, so this is
  // also the longest wait for it: under the 100 s a Cloudflare Tunnel waits for a first byte.
  journalMs: 60_000,
  commandMs: 10_000,
  // How long a download may go without passing on a byte: long enough for a network drop the
  // browser recovers from, short enough that a dead one soon frees the only slot.
  stallMs: 60_000,
};

// How long to wait for a killed child to be gone. One stuck in the kernel (a dying disk) never
// exits, and must not hold the only slot for ever.
const KILL_GRACE_MS = 2_000;
const STDERR_TAIL_CHARS = 2_000;

const DIAGNOSTICS_FILE = /^diagnostics-.*\.jsonl$/;

type Health = HealthSnapshot & { verdicts: HealthVerdicts };

export interface SupportBundleDeps {
  db: Pick<
    Db,
    | "getSetting"
    | "listPipelines"
    | "listPipelineGroups"
    | "listOutputs"
    | "getJobHistory"
    | "getPipelineLogs"
  >;
  getHealth: () => Health;
  getMetricsHistory: () => MetricSample[];
  getLegHistory: (pipelineId: number) => InputLegHistory[];
  readVersions: () => Promise<
    Record<"app" | "commit" | "srs" | "srtRelay" | "ffmpeg" | "node", string>
  >;
  diagnostics: DiagnosticsLogger;
  diagnosticsDir: string;
  // The private temporary folder. A fixed path holding one bundle at a time, so what a crash
  // left there is deleted at the next start and never adds up.
  workDir: string;
  // The environment of every child process.
  env: NodeJS.ProcessEnv;
  // Only for tests, which cannot wait as long as production does.
  limits?: Partial<SupportBundleLimits>;
}

export interface SupportBundles {
  // Prepares a bundle and answers the request with it, or with an error. False, with nothing
  // sent, while another one is being prepared or downloaded.
  send(res: Response): Promise<boolean>;
  // Ends the bundle under way: its children are killed and its folder is gone on return.
  shutdown(): void;
}

type CancelReason = "disconnected" | "stalled" | "shutdown";

interface HostCommand {
  part: string;
  command: string[];
  gzip?: true;
}

// `--all`: without it journalctl cuts long lines and replaces those with colour codes (SRS) by
// "blob data". `--reverse`: one that runs out of time then lacks its oldest lines, not the
// incident.
const JOURNALCTL = [
  "journalctl",
  "--no-pager",
  "--all",
  "--reverse",
  "--output=short-iso-precise",
];

// Every command works as the unprivileged service user. None may print a process environment:
// `systemctl show` names its properties for that reason (`Environment` is one).
const HOST_COMMANDS: HostCommand[] = [
  ...["srs", "goryu", "bunryu"].map(
    (name): HostCommand => ({
      part: `journal/${name}.log.gz`,
      command: [...JOURNALCTL, "-u", `${name}.service`],
      gzip: true,
    }),
  ),
  {
    part: "journal/kernel.log.gz",
    // Not `-k`, which means this boot only.
    command: [...JOURNALCTL, "_TRANSPORT=kernel"],
    gzip: true,
  },
  { part: "system/uptime.txt", command: ["uptime"] },
  {
    part: "system/processes.txt",
    command: [
      "ps",
      "-ww",
      "-e",
      "-o",
      "pid,ppid,user:20,ni,stat,lstart,etime,time,pcpu,pmem,rss,vsz,nlwp,args",
    ],
  },
  { part: "system/memory.txt", command: ["cat", "/proc/meminfo"] },
  {
    part: "system/disk.txt",
    // Local filesystems only: a dead network mount would hang it.
    command: [
      "df",
      "--local",
      "--output=source,fstype,size,used,avail,pcent,itotal,iused,ipcent,target",
    ],
  },
  {
    part: "system/services.txt",
    command: [
      "systemctl",
      "show",
      "--no-pager",
      `--property=${[
        "Id",
        "LoadState",
        "ActiveState",
        "SubState",
        "Result",
        "NRestarts",
        "MainPID",
        "ExecMainStartTimestamp",
        "ExecMainExitTimestamp",
        "ExecMainCode",
        "ExecMainStatus",
        "ActiveEnterTimestamp",
        "InactiveEnterTimestamp",
        "MemoryCurrent",
        "MemoryPeak",
        "TasksCurrent",
      ].join(",")}`,
      "srs.service",
      "goryu.service",
      "bunryu.service",
    ],
  },
  { part: "system/sockets.txt", command: ["ss", "-tuanpim"] },
  {
    part: "system/network-interfaces.txt",
    command: ["ip", "-s", "-s", "link"],
  },
  // Absolute counters, zeros included, without the history file nstat keeps by default.
  { part: "system/network-protocols.txt", command: ["nstat", "-asz"] },
];

// The state files. Each names the fields it takes, so a column or a health field added later
// is in a bundle only once somebody has decided that it may be.
type StateDeps = Pick<
  SupportBundleDeps,
  "db" | "getHealth" | "getMetricsHistory"
>;

function pick<T, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<T, K>;
}

interface StateFile {
  part: string;
  read: (deps: StateDeps) => unknown;
}

const STATE_FILES: StateFile[] = [
  {
    part: "state/pipelines.json",
    read: ({ db }) =>
      db
        .listPipelines()
        .map((p) =>
          pick(p, [
            "id",
            "name",
            "streamKey",
            "groupId",
            "backup",
            "mainType",
            "backupType",
            "autoSwitch",
            "onAir",
          ]),
        ),
  },
  {
    part: "state/pipeline-groups.json",
    read: ({ db }) =>
      db.listPipelineGroups().map((g) => pick(g, ["id", "name", "position"])),
  },
  {
    part: "state/outputs.json",
    read: ({ db }) =>
      db
        .listOutputs()
        .map((o) =>
          pick(o, [
            "id",
            "pipelineId",
            "name",
            "desiredState",
            "videoEncoding",
            "url",
            "audioEncoding",
            "watchUrl",
            "lastError",
          ]),
        ),
  },
  { part: "state/histories.json", read: readHistories },
  {
    part: "state/pipeline-logs.json",
    read: ({ db }) =>
      db
        .listPipelines()
        .flatMap((p) => db.getPipelineLogs(p.id))
        .map((l) => pick(l, ["id", "pipelineId", "ts", "event", "message"])),
  },
  {
    part: "state/health.json",
    read: ({ getHealth }) =>
      pick(getHealth(), [
        "generatedAt",
        "srsReachable",
        "srtRelay",
        "hostAlerts",
        "configRev",
        "pipelines",
        "verdicts",
      ]),
  },
  {
    // What the dashboard's charts show: finer than the once-a-minute diagnostics snapshot.
    part: "state/metrics-history.json",
    read: ({ getMetricsHistory }) =>
      getMetricsHistory().map((s) =>
        pick(s, ["ts", "cpu", "ramUsed", "ramTotal", "rxBps", "txBps"]),
      ),
  },
];

// The Histories of the outputs, and of the Switchers and the shared encodes there are now.
function readHistories({ db, getHealth }: StateDeps): unknown {
  const jobIds = [
    ...db.listOutputs().map((o) => outputJobId(o.id)),
    ...db.listPipelines().map((p) => switcherJobId(p.id)),
    ...db.listPipelines().map((p) => recordingJobId(p.id)),
    ...Object.values(getHealth().pipelines).flatMap((p) =>
      Object.keys(p.sharedEncodes).map(encodeJobId),
    ),
  ];
  return jobIds
    .map((jobId) => ({
      jobId,
      records: db
        .getJobHistory(jobId)
        .map((r) =>
          pick(r, [
            "ts",
            "kind",
            "message",
            "failedAttempts",
            "count",
            "lastTs",
            "recoveredTs",
          ]),
        ),
    }))
    .filter(({ records }) => records.length > 0);
}

interface CollectedPart {
  part: string;
  bytes: number;
  // What a command that succeeded complained about, such as a journal it may not read in full.
  warning?: string;
}

interface FailedPart {
  part: string;
  reason: string;
  // Set when the part is in the bundle with what was read before it failed.
  bytes?: number;
}

interface Parts {
  collected: CollectedPart[];
  failed: FailedPart[];
}

const MAX_SERVER_NAME_CHARS = 60;

// Server-local time, like the journals' and the diagnostics files' names.
function bundleName(serverName: string | null, now: Date): string {
  const server = (serverName ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .slice(0, MAX_SERVER_NAME_CHARS)
    .replace(/^[-.]+|[-.]+$/g, "");
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()];
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()];
  return [
    "bunryu-support",
    ...(server ? [server] : []),
    ...date.map(pad),
    time.map(pad).join("_"),
    "CONTAINS-SECRETS",
  ].join("-");
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface ChildResult {
  // Null when it ended as it should.
  error: string | null;
  stderr: string;
}

interface Child {
  stdout: Readable | null;
  // Never rejects.
  ended: Promise<ChildResult>;
}

// One command at the lowest CPU priority, in a process group of its own so that killing it
// also kills what it started (gzip). It is killed when `signal` aborts or after `limitMs`.
function startChild(
  command: string[],
  {
    env,
    stdout,
    signal,
    limitMs = null,
    okCodes = [0],
  }: {
    env: NodeJS.ProcessEnv;
    stdout: number | "pipe";
    signal: AbortSignal;
    limitMs?: number | null;
    okCodes?: number[];
  },
): Child {
  signal.throwIfAborted();
  const child = spawn("nice", ["-n", "19", ...command], {
    env,
    detached: true,
    stdio: ["ignore", stdout, "pipe"],
  });
  const ended = new Promise<ChildResult>((resolve) => {
    let stderr = "";
    let killedFor: string | null = null;
    let over = false;
    let limitTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    const end = (error: string | null) => {
      if (over) return;
      over = true;
      clearTimeout(limitTimer);
      clearTimeout(graceTimer);
      signal.removeEventListener("abort", onAbort);
      resolve({ error, stderr: stderr.trim() });
    };
    const kill = (reason: string) => {
      if (over || killedFor !== null) return;
      killedFor = reason;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // It has just exited by itself: its `close` event is on its way.
      }
      // Whoever reads its output stops too, even if the child cannot be killed.
      child.stdout?.destroy();
      graceTimer = setTimeout(() => end(reason), KILL_GRACE_MS);
    };
    const onAbort = () => kill("cancelled");
    signal.addEventListener("abort", onAbort);
    if (limitMs !== null)
      limitTimer = setTimeout(
        () => kill(`timed out after ${limitMs / 1000} s`),
        limitMs,
      );

    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-STDERR_TAIL_CHARS);
    });
    child.on("error", (err) => end(err.message));
    child.on("close", (code, killSignal) => {
      if (killedFor !== null) end(killedFor);
      else if (code !== null && okCodes.includes(code)) end(null);
      else
        end(
          `${code === null ? `killed by ${killSignal}` : `exit code ${code}`}: ${stderr.trim() || "no error output"}`,
        );
    });
  });
  return { stdout: child.stdout, ended };
}

export function createSupportBundles(deps: SupportBundleDeps): SupportBundles {
  const { diagnostics, diagnosticsDir, workDir, env } = deps;
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  // The one slot: set while a bundle is prepared or downloaded.
  let active: { cancel(reason: CancelReason): void } | null = null;

  // Never throws: a folder that stays is no reason to break a download that worked. The next
  // bundle tries again, and fails if it still cannot.
  function removeWorkDir(): void {
    try {
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      const error = errorText(err);
      console.error(`[support-bundle] could not delete ${workDir}: ${error}`);
      diagnostics.event("support-bundle-cleanup-failed", { workDir, error });
    }
  }

  // What a crash or a SIGKILL in the middle of a bundle left there.
  removeWorkDir();

  // Runs a command with its output going straight to `file`.
  async function runToFile(
    { command, gzip }: HostCommand,
    file: string,
    signal: AbortSignal,
  ): Promise<ChildResult> {
    const out = await fsp.open(file, "wx", 0o600);
    try {
      return await startChild(
        gzip
          ? ["bash", "-o", "pipefail", "-c", '"$@" | gzip', "bash", ...command]
          : command,
        {
          env,
          stdout: out.fd,
          signal,
          limitMs: gzip ? limits.journalMs : limits.commandMs,
        },
      ).ended;
    } finally {
      await out.close();
    }
  }

  async function collectCommand(
    hostCommand: HostCommand,
    folder: string,
    parts: Parts,
    signal: AbortSignal,
  ): Promise<void> {
    const { part } = hostCommand;
    const file = path.join(folder, part);
    try {
      const { error, stderr } = await runToFile(hostCommand, file, signal);
      const { size: bytes } = await fsp.stat(file);
      if (error === null) {
        parts.collected.push({
          part,
          bytes,
          ...(stderr ? { warning: stderr } : {}),
        });
      } else if (bytes > 0) {
        parts.failed.push({ part, reason: error, bytes });
      } else {
        parts.failed.push({ part, reason: error });
        await fsp.rm(file);
      }
    } catch (err) {
      parts.failed.push({ part, reason: errorText(err) });
    }
  }

  async function collectState(
    { part, read }: StateFile,
    folder: string,
    parts: Parts,
  ): Promise<void> {
    try {
      const text = JSON.stringify(read(deps), null, 2);
      await fsp.writeFile(path.join(folder, part), text, { mode: 0o600 });
      parts.collected.push({ part, bytes: Buffer.byteLength(text) });
    } catch (err) {
      parts.failed.push({ part, reason: errorText(err) });
    }
  }

  // One file per pipeline that has any, written one after the other: a day of samples for
  // every link in one go would hold up the control plane.
  async function collectLegHistories(
    folder: string,
    parts: Parts,
    signal: AbortSignal,
  ): Promise<void> {
    let pipelines: ReturnType<StateDeps["db"]["listPipelines"]>;
    try {
      pipelines = deps.db.listPipelines();
    } catch (err) {
      parts.failed.push({ part: "state/leg-history", reason: errorText(err) });
      return;
    }
    for (const { id } of pipelines) {
      if (signal.aborted) return;
      const legs = deps.getLegHistory(id);
      if (legs.length === 0) continue;
      const read = () =>
        legs.map(({ input, ip, port, samples }) => ({
          input,
          ip,
          port,
          samples: samples.map((s) =>
            pick(s, ["ts", "lossTotal", "dropTotal"]),
          ),
        }));
      await collectState(
        { part: `state/leg-history-${id}.json`, read },
        folder,
        parts,
      );
    }
  }

  // The diagnostics files go in as links, which tar follows: no copy is made, and a file that
  // the retention deletes before tar gets to it is one tar only warns about.
  async function linkDiagnostics(folder: string, parts: Parts): Promise<void> {
    let names: string[];
    try {
      names = await fsp.readdir(diagnosticsDir);
    } catch (err) {
      parts.failed.push({ part: "diagnostics", reason: errorText(err) });
      return;
    }
    for (const name of names.filter((n) => DIAGNOSTICS_FILE.test(n))) {
      const part = `diagnostics/${name}`;
      const target = path.join(diagnosticsDir, name);
      try {
        await fsp.access(target, fs.constants.R_OK);
        const { size } = await fsp.stat(target);
        await fsp.symlink(target, path.join(folder, part));
        parts.collected.push({ part, bytes: size });
      } catch (err) {
        parts.failed.push({ part, reason: errorText(err) });
      }
    }
  }

  // A version that could not be read comes as "unknown".
  async function collectVersions(
    parts: Parts,
  ): Promise<Record<string, string> | null> {
    try {
      const { app, commit, srs, srtRelay, ffmpeg, node } =
        await deps.readVersions();
      const versions = {
        bunryu: app,
        commit,
        srs,
        goryu: srtRelay,
        ffmpeg,
        node,
      };
      for (const [name, version] of Object.entries(versions))
        if (version === "unknown")
          parts.failed.push({
            part: `versions.${name}`,
            reason: "the version could not be read",
          });
      return versions;
    } catch (err) {
      parts.failed.push({ part: "versions", reason: errorText(err) });
      return null;
    }
  }

  // Fills the folder, and `parts` with what became of each part. A part that fails is noted
  // and the others go on.
  async function collect(
    folder: string,
    now: Date,
    parts: Parts,
    signal: AbortSignal,
  ): Promise<void> {
    removeWorkDir();
    // Not recursive: it must be a new folder, for this user only.
    await fsp.mkdir(workDir, { mode: 0o700 });
    for (const dir of ["", "diagnostics", "journal", "state", "system"])
      await fsp.mkdir(path.join(folder, dir), { mode: 0o700 });

    await linkDiagnostics(folder, parts);
    signal.throwIfAborted();
    const [versions] = await Promise.all([
      collectVersions(parts),
      ...HOST_COMMANDS.map((c) => collectCommand(c, folder, parts, signal)),
      ...STATE_FILES.map((f) => collectState(f, folder, parts)),
      collectLegHistories(folder, parts, signal),
    ]);
    signal.throwIfAborted();
    await fsp.writeFile(
      path.join(folder, "manifest.json"),
      JSON.stringify(
        {
          versions,
          createdAt: now.toISOString(),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...parts,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  }

  // Streams the archive into the response, all but its end: only the caller, once tar has
  // succeeded, may end it normally. Exit code 1 is tar's "some files differ": one grew while it
  // was read or was deleted before it was. Anything worse is 2.
  async function archive(
    name: string,
    res: Response,
    abort: AbortController,
    onProgress: () => void,
  ): Promise<{ bytes: number; warnings: string }> {
    const { signal } = abort;
    const tar = startChild(["tar", "-czhf", "-", "-C", workDir, name], {
      env,
      stdout: "pipe",
      signal,
      okCodes: [0, 1],
    });
    let bytes = 0;
    try {
      for await (const chunk of tar.stdout ?? []) {
        signal.throwIfAborted();
        if (!res.headersSent) {
          res.writeHead(200, {
            "Content-Type": "application/gzip",
            "Content-Disposition": `attachment; filename="${name}.tar.gz"`,
          });
        }
        if (!res.write(chunk)) await once(res, "drain", { signal });
        bytes += chunk.length;
        onProgress();
      }
      const { error, stderr } = await tar.ended;
      signal.throwIfAborted();
      if (error !== null) throw new Error(`tar: ${error}`);
      return { bytes, warnings: stderr };
    } catch (err) {
      abort.abort();
      await tar.ended;
      throw err;
    }
  }

  return {
    async send(res) {
      if (active) return false;
      const now = new Date();
      const abort = new AbortController();
      const parts: Parts = { collected: [], failed: [] };
      let stallTimer: NodeJS.Timeout | undefined;
      // A bundle has one ending, the first: the events after it are its consequences.
      let over = false;
      const end = (
        outcome: "completed" | "failed" | "cancelled",
        fields: Record<string, unknown>,
      ): boolean => {
        if (over) return false;
        over = true;
        clearTimeout(stallTimer);
        diagnostics.event(`support-bundle-${outcome}`, {
          durationMs: Date.now() - now.getTime(),
          failedParts: parts.failed,
          ...fields,
        });
        return true;
      };
      const cancel = (reason: CancelReason) => {
        if (!end("cancelled", { reason })) return;
        abort.abort();
        res.destroy();
      };
      active = { cancel };
      res.on("close", () => {
        if (!res.writableFinished) cancel("disconnected");
      });

      let failure: unknown = null;
      try {
        const name = bundleName(deps.db.getSetting("serverName"), now);
        diagnostics.event("support-bundle-started", { name });
        const folder = path.join(workDir, name);
        await collect(folder, now, parts, abort.signal);
        stallTimer = setTimeout(() => cancel("stalled"), limits.stallMs);
        const { bytes, warnings } = await archive(name, res, abort, () =>
          stallTimer?.refresh(),
        );
        const finished = once(res, "finish", { signal: abort.signal });
        res.end();
        await finished;
        end("completed", {
          bytes,
          ...(warnings ? { warnings } : {}),
        });
      } catch (err) {
        failure = err;
      }
      removeWorkDir();
      active = null;

      if (failure !== null && end("failed", { error: errorText(failure) })) {
        console.error("[support-bundle] failed:", failure);
        // Broken off, so that a truncated archive never looks complete.
        if (res.headersSent) res.destroy();
        else
          res.status(500).json({
            error:
              "The support bundle could not be prepared. The reason is in the server's log.",
          });
      }
      return true;
    },

    shutdown() {
      if (!active) return;
      active.cancel("shutdown");
      removeWorkDir();
    },
  };
}
