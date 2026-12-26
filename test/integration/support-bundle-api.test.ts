// The support bundle, requested over HTTP and unpacked. Only the commands that read the host
// are fakes: small scripts that come first on the PATH the bundle's child processes get. tar,
// gzip and cat are the real ones.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import zlib from "node:zlib";
import express from "express";
import {
  initializePassword,
  registerAuthApi,
  requireAuth,
} from "../../src/api/auth.ts";
import { registerSupportBundleApi } from "../../src/api/supportBundle.ts";
import { createDb } from "../../src/db/index.ts";
import {
  createSupportBundles,
  type SupportBundleLimits,
} from "../../src/services/supportBundle.ts";
import { outputJobId } from "../../src/utils/jobId.ts";

const PASSWORD = "correct horse battery staple";
const KEY_VAULT_TOKEN = "fake-key-vault-token";
const DESTINATION = "rtmp://live.example.com/app/fake-destination-key";
const TODAYS_FILE = "diagnostics-2026-12-23.jsonl";
const OLDER_FILE = "diagnostics-2026-12-22.1.jsonl";

const LEG_HISTORY = [
  {
    input: "main" as const,
    ip: "192.0.2.10",
    port: 5000,
    samples: [{ ts: 1, lossTotal: 3, dropTotal: null }],
  },
];
const METRIC_SAMPLE = {
  ts: 1,
  cpu: 42,
  ramUsed: 1,
  ramTotal: 2,
  rxBps: 3,
  txBps: 4,
};

const REAL_TAR = execFileSync("sh", ["-c", "command -v tar"]).toString().trim();

// What each host command prints. Like the real one, `journalctl -k` knows this boot only.
const HOST_COMMANDS: Record<string, string> = {
  journalctl: `case "$*" in
  *--reverse*srs.service*) echo "srs newest"; echo "srs oldest" ;;
  *goryu.service*) echo "goryu line" ;;
  *bunryu.service*) echo "bunryu line" ;;
  *_TRANSPORT=kernel*) echo "out of memory, previous boot"; echo "this boot" ;;
  *) echo "this boot" ;;
esac`,
  uptime: 'echo "up 3 days"',
  ps: 'echo "PID ARGS"; echo "4242 ffmpeg -i in"',
  df: 'echo "Filesystem Avail"',
  systemctl: 'echo "ActiveState=active"',
  ss: 'echo "ESTAB"',
  ip: 'echo "eth0 errors 0"',
  nstat: 'echo "UdpRcvbufErrors 0"',
};

interface Event {
  event: string;
  fields: Record<string, unknown>;
}

interface Options {
  // Scripts that replace the default ones above.
  commands?: Record<string, string>;
  limits?: Partial<SupportBundleLimits>;
  serverName?: string | null;
  ffmpegVersion?: string;
}

async function createHarness(
  t: TestContext,
  {
    commands = {},
    limits,
    serverName = "Main stage / 2",
    ffmpegVersion = "n7.1.4",
  }: Options = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-bundle-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const setCommand = (name: string, script: string) =>
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
  for (const [name, script] of Object.entries({
    ...HOST_COMMANDS,
    ...commands,
  }))
    setCommand(name, script);
  const diagnosticsDir = path.join(root, "diagnostics");
  fs.mkdirSync(diagnosticsDir);
  fs.writeFileSync(path.join(diagnosticsDir, TODAYS_FILE), '{"event":"a"}\n');
  fs.writeFileSync(path.join(diagnosticsDir, OLDER_FILE), '{"event":"b"}\n');

  // What a control plane killed in the middle of a bundle leaves behind.
  const workDir = path.join(root, "support-bundle");
  fs.mkdirSync(workDir);
  fs.writeFileSync(path.join(workDir, "leftover"), "");

  const db = createDb(path.join(root, "db.sqlite"));
  if (serverName !== null) db.setSetting("serverName", serverName);
  db.setSetting(
    "keyVault",
    JSON.stringify({
      url: "https://vault.example.com",
      token: KEY_VAULT_TOKEN,
      hashSecret: "fake-hash-secret",
    }),
  );
  await initializePassword(db, PASSWORD);

  const events: Event[] = [];
  const bundles = createSupportBundles({
    db,
    getHealth: () => ({
      generatedAt: "2026-12-23T10:00:00.000Z",
      srsReachable: true,
      srtRelay: {
        status: "running",
        pid: 1,
        startedAtMs: 1,
        lastError: null,
        port: 10081,
      },
      hostAlerts: [],
      configRev: 1,
      pipelines: {},
      verdicts: { inputs: {}, outputs: {}, backupInputs: {} },
    }),
    getMetricsHistory: () => [METRIC_SAMPLE],
    getLegHistory: () => LEG_HISTORY,
    readVersions: () =>
      Promise.resolve({
        app: "3.3.0",
        commit: "abc1234",
        srs: "6.0.1",
        srtRelay: "3.6.0",
        ffmpeg: ffmpegVersion,
        node: "v26.0.0",
      }),
    diagnostics: {
      event: (event, fields = {}) => void events.push({ event, fields }),
      close: () => Promise.resolve(),
    },
    diagnosticsDir,
    workDir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    limits,
  });

  const app = express();
  app.use(express.json());
  registerAuthApi(app, db);
  app.use("/api", requireAuth);
  registerSupportBundleApi(app, bundles);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => {
    bundles.shutdown();
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0];

  return {
    root,
    db,
    events,
    bundles,
    diagnosticsDir,
    workDir,
    cookie,
    setCommand,
    url: `${base}/api/support-bundle`,
    get: (init: RequestInit = {}) =>
      fetch(`${base}/api/support-bundle`, { headers: { cookie }, ...init }),
    // Waits until the bundle under way is over, then shows that nothing is left of it (no
    // child, no temporary folder) and that the next one works.
    async assertCleanedUp(childPids: number[] = []) {
      await waitFor(() => events.length > 1 && !fs.existsSync(workDir));
      for (const pid of childPids) await waitFor(() => !isRunning(pid));
      for (const [name, script] of Object.entries({
        ...HOST_COMMANDS,
        tar: `exec ${REAL_TAR} "$@"`,
      }))
        setCommand(name, script);
      const next = await fetch(`${base}/api/support-bundle`, {
        headers: { cookie },
      });
      await unpack(t, next);
    },
    eventNames: () => events.map((e) => e.event),
  };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "timed out waiting");
    await delay(10);
  }
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

// A journalctl that never ends and says so: the bundle stays in its collecting phase, before
// any byte of the answer.
const HANGING_JOURNALCTL = 'echo $$ >> "$(dirname "$0")/pids"; exec sleep 60';

async function hangingPids(harness: Harness): Promise<number[]> {
  const file = path.join(harness.root, "bin", "pids");
  const read = () =>
    fs.existsSync(file)
      ? fs.readFileSync(file, "utf8").trim().split("\n").map(Number)
      : [];
  await waitFor(() => read().length === 4);
  return read();
}

// Diagnostics that gzip cannot shrink and that no socket buffer holds.
function addLargeDiagnostics(harness: Harness): void {
  fs.writeFileSync(
    path.join(harness.diagnosticsDir, "diagnostics-2026-12-21.jsonl"),
    randomBytes(16 * 1024 * 1024),
  );
}

// Starts a download and reads none of it.
function downloadUnread(harness: Harness): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    http
      .get(
        harness.url,
        { headers: { cookie: harness.cookie }, agent: false },
        (res) => {
          res.on("error", () => {});
          resolve(res);
        },
      )
      .on("error", reject);
  });
}

// The archive of a 200 answer, unpacked: its one top-level folder and every file in it by path.
async function unpack(t: TestContext, res: Response) {
  assert.equal(res.status, 200);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-unpack-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("tar", ["-xzf", "-", "-C", dir], {
    input: Buffer.from(await res.arrayBuffer()),
  });
  const [top, ...others] = fs.readdirSync(dir);
  assert.deepEqual(others, [], "one top-level folder");
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(dir, top), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    const content = fs.readFileSync(full);
    files[path.relative(path.join(dir, top), full)] = (
      full.endsWith(".gz") ? zlib.gunzipSync(content) : content
    ).toString("utf8");
  }
  return { top, files, manifest: JSON.parse(files["manifest.json"]) };
}

describe("support bundle", () => {
  test("a signed-in user downloads one archive with every part", async (t) => {
    const harness = await createHarness(t);
    const { db } = harness;
    const [group] = db.replacePipelineGroups([{ name: "Hall" }]);
    const pipeline = db.createPipeline({ name: "Stage", groupId: group.id });
    const output = db.createOutput({
      pipelineId: pipeline.id,
      name: "Main feed",
      url: DESTINATION,
    });
    db.addJobHistory(outputJobId(output.id), "Connection refused", "crash");
    db.appendPipelineLog(pipeline.id, "online", "Input online");

    const res = await harness.get();
    const { top, files, manifest } = await unpack(t, res);

    assert.equal(res.headers.get("content-type"), "application/gzip");
    assert.match(
      top,
      /^bunryu-support-Main-stage-2-\d{4}-\d\d-\d\d-\d\d_\d\d_\d\d-CONTAINS-SECRETS$/,
    );
    assert.equal(
      res.headers.get("content-disposition"),
      `attachment; filename="${top}.tar.gz"`,
    );
    assert.deepEqual(Object.keys(files).sort(), [
      `diagnostics/${OLDER_FILE}`,
      `diagnostics/${TODAYS_FILE}`,
      "journal/bunryu.log.gz",
      "journal/goryu.log.gz",
      "journal/kernel.log.gz",
      "journal/srs.log.gz",
      "manifest.json",
      "state/health.json",
      "state/histories.json",
      `state/leg-history-${pipeline.id}.json`,
      "state/metrics-history.json",
      "state/outputs.json",
      "state/pipeline-groups.json",
      "state/pipeline-logs.json",
      "state/pipelines.json",
      "system/disk.txt",
      "system/memory.txt",
      "system/network-interfaces.txt",
      "system/network-protocols.txt",
      "system/processes.txt",
      "system/services.txt",
      "system/sockets.txt",
      "system/uptime.txt",
    ]);

    assert.equal(files[`diagnostics/${TODAYS_FILE}`], '{"event":"a"}\n');
    assert.equal(files["journal/srs.log.gz"], "srs newest\nsrs oldest\n");
    assert.equal(files["journal/goryu.log.gz"], "goryu line\n");
    assert.equal(files["journal/bunryu.log.gz"], "bunryu line\n");
    assert.match(files["journal/kernel.log.gz"], /previous boot/);
    assert.match(files["system/processes.txt"], /4242 ffmpeg/);

    assert.equal(
      JSON.parse(files["state/pipelines.json"])[0].streamKey,
      pipeline.streamKey,
    );
    assert.equal(
      JSON.parse(files["state/pipeline-groups.json"])[0].name,
      "Hall",
    );
    assert.equal(JSON.parse(files["state/outputs.json"])[0].url, DESTINATION);
    const [history] = JSON.parse(files["state/histories.json"]);
    assert.equal(history.jobId, `output:${output.id}`);
    assert.equal(history.records[0].message, "Connection refused");
    assert.equal(
      JSON.parse(files["state/pipeline-logs.json"])[0].message,
      "Input online",
    );
    assert.equal(JSON.parse(files["state/health.json"]).srsReachable, true);

    assert.deepEqual(JSON.parse(files["state/metrics-history.json"]), [
      METRIC_SAMPLE,
    ]);
    assert.deepEqual(
      JSON.parse(files[`state/leg-history-${pipeline.id}.json`]),
      LEG_HISTORY,
    );

    assert.deepEqual(manifest.versions, {
      bunryu: "3.3.0",
      commit: "abc1234",
      srs: "6.0.1",
      goryu: "3.6.0",
      ffmpeg: "n7.1.4",
      node: "v26.0.0",
    });
    assert.ok(Date.parse(manifest.createdAt));
    assert.equal(
      manifest.timeZone,
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    assert.deepEqual(manifest.failed, []);
    assert.deepEqual(
      manifest.collected.map((p: { part: string }) => p.part).sort(),
      Object.keys(files)
        .filter((f) => f !== "manifest.json")
        .sort(),
    );

    // What a bundle must never hold.
    const everything = Object.values(files).join("\n");
    const passwordHash = db.getSetting("dashboardPasswordHash");
    assert.ok(passwordHash);
    for (const secret of [
      passwordHash,
      KEY_VAULT_TOKEN,
      "fake-hash-secret",
      harness.cookie.split("=")[1],
      ...db.listSessions(),
    ])
      assert.ok(!everything.includes(secret));

    assert.deepEqual(harness.eventNames(), [
      "support-bundle-started",
      "support-bundle-completed",
    ]);
    const { fields } = harness.events[1];
    assert.equal(fields.bytes, Number(fields.bytes));
    assert.deepEqual(fields.failedParts, []);
    assert.equal(fs.existsSync(harness.workDir), false);
  });

  test("a request without a session is refused and starts nothing", async (t) => {
    const harness = await createHarness(t);

    const res = await harness.get({ headers: {} });

    assert.equal(res.status, 401);
    assert.deepEqual(harness.events, []);
  });

  test("without a server name the filename leaves it out", async (t) => {
    const harness = await createHarness(t, { serverName: null });

    const { top } = await unpack(t, await harness.get());

    assert.match(top, /^bunryu-support-\d{4}-\d\d-\d\d-/);
  });

  test("a part that fails or times out is in the manifest and the rest is still there", async (t) => {
    const harness = await createHarness(t, {
      commands: {
        journalctl: `case "$*" in
  *srs.service*) exec sleep 60 ;;
  *goryu.service*) echo "not seeing messages from other users" >&2 ;;
esac`,
        systemctl: 'echo "no bus" >&2; exit 1',
        df: 'echo "/dev/sda1 1000"; echo "/mnt: denied" >&2; exit 1',
      },
      limits: { journalMs: 3000 },
      ffmpegVersion: "unknown",
    });

    const { files, manifest } = await unpack(t, await harness.get());

    const failed = new Map<string, string>(
      manifest.failed.map((f: { part: string; reason: string }) => [
        f.part,
        f.reason,
      ]),
    );
    assert.match(failed.get("journal/srs.log.gz") ?? "", /timed out after 3 s/);
    assert.match(
      failed.get("system/services.txt") ?? "",
      /exit code 1.*no bus/,
    );
    assert.equal("system/services.txt" in files, false);
    assert.match(failed.get("versions.ffmpeg") ?? "", /could not be read/);
    // What a failed command did print is kept.
    assert.match(failed.get("system/disk.txt") ?? "", /denied/);
    assert.match(files["system/disk.txt"], /sda1/);
    // A journal that says it is incomplete does not pass for a complete one.
    assert.match(
      manifest.collected.find(
        (p: { part: string }) => p.part === "journal/goryu.log.gz",
      ).warning,
      /not seeing messages/,
    );
    assert.match(files["system/processes.txt"], /4242/);
    assert.ok(files["state/outputs.json"]);
    assert.deepEqual(
      harness.events.at(-1)?.fields.failedParts,
      manifest.failed,
    );
  });

  test("a missing diagnostics folder costs only the diagnostics", async (t) => {
    const harness = await createHarness(t);
    fs.rmSync(harness.diagnosticsDir, { recursive: true });

    const { files, manifest } = await unpack(t, await harness.get());

    assert.deepEqual(
      manifest.failed.map((f: { part: string }) => f.part),
      ["diagnostics"],
    );
    assert.ok(files["journal/srs.log.gz"]);
  });

  test("a diagnostics file deleted or growing meanwhile is no failure", async (t) => {
    const harness = await createHarness(t, {
      commands: {
        tar: `dir=$(dirname "$0")/../diagnostics
rm "$dir/${OLDER_FILE}"
(while :; do echo '{"event":"more"}' >> "$dir/${TODAYS_FILE}"; done) &
appender=$!
${REAL_TAR} "$@"
status=$?
kill $appender
exit $status`,
      },
    });

    const { files } = await unpack(t, await harness.get());

    assert.equal(`diagnostics/${OLDER_FILE}` in files, false);
    assert.match(files[`diagnostics/${TODAYS_FILE}`], /^{"event":"a"}\n/);
    assert.equal(harness.eventNames().at(-1), "support-bundle-completed");
  });

  test("a folder a crash left behind is deleted at startup", async (t) => {
    const harness = await createHarness(t);

    assert.equal(fs.existsSync(harness.workDir), false);
  });

  test("a second request while one is being prepared gets 409", async (t) => {
    const harness = await createHarness(t, {
      commands: { journalctl: HANGING_JOURNALCTL },
    });
    const abort = new AbortController();
    const first = harness.get({ signal: abort.signal }).catch(() => null);
    await hangingPids(harness);

    const second = await harness.get();

    assert.equal(second.status, 409);
    assert.match((await second.json()).error, /already being prepared/);
    assert.deepEqual(harness.eventNames(), ["support-bundle-started"]);
    abort.abort();
    await first;
    await harness.assertCleanedUp();
  });

  test("a disconnect while it is being prepared stops the children", async (t) => {
    const harness = await createHarness(t, {
      commands: { journalctl: HANGING_JOURNALCTL },
    });
    const abort = new AbortController();
    const request = harness.get({ signal: abort.signal }).catch(() => null);
    const pids = await hangingPids(harness);

    abort.abort();
    await request;

    await harness.assertCleanedUp(pids);
    assert.equal(harness.events[1].event, "support-bundle-cancelled");
    assert.equal(harness.events[1].fields.reason, "disconnected");
  });

  test("a disconnect during the download ends the bundle", async (t) => {
    const harness = await createHarness(t);
    addLargeDiagnostics(harness);
    const res = await downloadUnread(harness);
    assert.deepEqual(harness.eventNames(), ["support-bundle-started"]);

    res.destroy();

    await harness.assertCleanedUp();
    assert.equal(harness.events[1].event, "support-bundle-cancelled");
    assert.equal(harness.events[1].fields.reason, "disconnected");
  });

  test("a download that makes no progress is ended", async (t) => {
    const harness = await createHarness(t, { limits: { stallMs: 2000 } });
    addLargeDiagnostics(harness);
    const res = await downloadUnread(harness);

    await harness.assertCleanedUp();

    assert.equal(harness.events[1].event, "support-bundle-cancelled");
    assert.equal(harness.events[1].fields.reason, "stalled");
    res.resume();
    await waitFor(() => res.destroyed);
    assert.equal(res.complete, false);
  });

  test("a shutdown stops the children and removes the folder before it returns", async (t) => {
    const harness = await createHarness(t, {
      commands: { journalctl: HANGING_JOURNALCTL },
    });
    const request = harness.get().catch(() => null);
    const pids = await hangingPids(harness);

    harness.bundles.shutdown();

    assert.equal(fs.existsSync(harness.workDir), false);
    assert.equal(harness.events[1].event, "support-bundle-cancelled");
    assert.equal(harness.events[1].fields.reason, "shutdown");
    for (const pid of pids) await waitFor(() => !isRunning(pid));
    await request;
    harness.bundles.shutdown();
    assert.equal(harness.events.length, 2);
  });

  test("an archiving failure breaks the download", async (t) => {
    t.mock.method(console, "error", () => {});
    const harness = await createHarness(t, {
      commands: {
        tar: `${REAL_TAR} "$@" | head -c 1000; echo "read error" >&2; exit 2`,
      },
    });

    const res = await harness.get();

    assert.equal(res.status, 200);
    await assert.rejects(res.arrayBuffer());
    assert.equal(harness.events[1].event, "support-bundle-failed");
    assert.match(String(harness.events[1].fields.error), /read error/);
    await harness.assertCleanedUp();
  });

  test("a failure before the first byte is answered as an error", async (t) => {
    t.mock.method(console, "error", () => {});
    const harness = await createHarness(t, { commands: { tar: "exit 2" } });

    const archiving = await harness.get();
    const setting = t.mock.method(harness.db, "getSetting", () => {
      throw new Error("database is locked");
    });
    const starting = await harness.get();
    setting.mock.restore();

    for (const res of [archiving, starting]) {
      assert.equal(res.status, 500);
      assert.equal(res.headers.get("content-disposition"), null);
      assert.match((await res.json()).error, /support bundle/);
    }
    await harness.assertCleanedUp();
  });
});
