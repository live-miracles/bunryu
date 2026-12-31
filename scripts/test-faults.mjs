#!/usr/bin/env node
// Fault scenarios for the isolated test stack (scripts/test-stack.sh). Unlike the
// stack's default fake outputs, these push real FFmpeg copy outputs to real local
// destinations, so a destination can really freeze or swallow data:
//
//   freeze     50 healthy outputs + one whose destination is stopped (kill -STOP)
//   blackhole  50 healthy outputs + one whose destination accepts the TCP
//              connection and never reads or answers (the output's -rw_timeout
//              ends each attempt, and the retry back-off paces them)
//   soak       both faults for --minutes N (default 60), sampled every 30 s; fails
//              if memory, file handles or process count keep growing
//   refused    10 healthy outputs + two whose destination refuses connections: the
//              retry back-off, an operator stop after the streak, and recovery once
//              the destination is back
//   churn      10 healthy outputs while outputs are added, started, stopped and
//              deleted in quick succession: no orphan FFmpeg, no leaked handles
//   publisher-drop
//              10 healthy outputs while the input publisher disappears for 3 s and
//              for 25 s: a blip restarts nothing, a longer outage recovers by itself
//              (the destination drops its idle connection after about 5 s, so each
//              output reconnects once)
//   srs-crash  10 healthy outputs while SRS is killed (SIGKILL) and comes back after
//              2 s and after 40 s, the way systemd's Restart=always would restart it
//              (the encoder reconnects too): the control plane stays up, notices and
//              logs it, and every output recovers by itself without a restart storm
//   app-crash  the app is killed (SIGKILL) and comes back after 2 s and after 20 s, next to
//              live RTMP, SRT (with a Switcher) and bonded inputs: SRS, Goryu and every encoder stay connected,
//              and every output runs again by itself, one FFmpeg each
//   goryu-crash
//              Goryu is killed (SIGKILL) and comes back after 2 s and after 40 s, with a
//              plain and a bonded SRT input next to 10 healthy outputs of the RTMP input:
//              those are untouched, the SRT inputs' outputs recover by themselves, one FFmpeg
//              each, without a restart storm
//   protocol-move
//              Goryu stays dead and the encoder of an SRT input moves to RTMP: accepted and
//              ignored, starts nothing; the input is live again with Goryu and an SRT encoder
//   passphrase-reset
//              the SRT passphrase is reset: refused while an output runs, and a live input
//              neither blocks it nor is cut by it; after Goryu's restart only the new one gets
//              in, and the app log never has either
//   full-restart
//              app, SRS and Goryu all go away and the app is back first: every output
//              runs again by itself
//   srt        10 healthy outputs + three SRT outputs: a destination that never
//              answers, an SRT listener that freezes mid-stream, and a receiver that
//              stays connected but stops reading (libsrt ends the first two within
//              seconds on its own; the third is undetectable and harmless)
//   video-stops
//              10 healthy outputs next to an RTMP and an SRT input whose video stops for
//              60 s while the audio goes on: their outputs warn that they stopped moving
//              forward, are not restarted, their inputs turn red, and both
//              clear when the video is back
//   contention 50 healthy outputs while CPU burners saturate the host for
//              --burn-seconds N (default 90): the watchdogs must not fire on a
//              slow but healthy host
//
// Usage:  FAST_WATCHDOG=1 scripts/test-stack.sh start
//         node scripts/test-faults.mjs <scenario> [--minutes N] [--burn-seconds N]
//         scripts/test-stack.sh stop
//
// FAST_WATCHDOG=1 shortens the stall watchdog (20 s warm-up, 15 s stall) so the
// scenarios take minutes; leave it off for `contention`, which is only meaningful
// with the production windows. Needs ~1 GB free for 50 FFmpeg processes (less for
// the 10-output scenarios). Exits 1 if any check fails; each check is printed as
// PASS or FAIL.

import { execFile, execFileSync, spawn } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  APP,
  diagnosticsEvents as allEvents,
  check,
  loggedIn,
  login,
  waitFor as poll,
  api as request,
  results,
  sleep,
} from "./scenario-harness.mjs";
import { DEST_PORT_BASE, PORTS, srtPassphrase, WORK } from "./stack-env.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const { APP_PORT, RTMP_PORT, SRT_PORT, GORYU_STATUS_PORT } = PORTS;
const SHIM = path.join(WORK, "ffmpeg-shim.sh");
// Destination numbers are the last octet of 192.0.2.<N> in the output URL, which
// the stack's ffmpeg shim maps to $WORK/dest-<N>.port.
const DEST_HEALTHY = 1;
const DEST_FROZEN = 2;
const DEST_BLACKHOLE = 3;
const DEST_REFUSED = 4;
const DEST_SRT_SILENT = 5;
const DEST_SRT_FROZEN = 6;
const DEST_SRT_NOTREAD = 7;
const HEALTHY_OUTPUTS = 50;
const SMALL_HEALTHY_OUTPUTS = 10;
const PIPELINE = 1;

let skipped = 0;

// Every wait here is labelled at its call, and polls every 2 s unless it says otherwise.
const waitFor = (what, fn, timeoutMs, everyMs = 2000) =>
  poll(fn, timeoutMs, everyMs);

const api = async (method, route, body) =>
  (await request(method, route, body)).body;

const diagnosticsEvents = (event, outputId, sinceMs) =>
  allEvents(event, sinceMs).filter((e) => !outputId || e.outputId === outputId);

function skip(what, reason) {
  skipped++;
  console.log(`SKIP  ${what}  (${reason})`);
}

// ── app API ─────────────────────────────────────────────────────────────────

async function outputsHealth() {
  const health = await api("GET", "/api/health");
  return health.pipelines[String(PIPELINE)]?.outputs ?? {};
}

// ── processes ───────────────────────────────────────────────────────────────

function processTable() {
  return execFileSync("ps", ["-eo", "pid=,ppid=,rss=,args="], {
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
      return m && { pid: +m[1], ppid: +m[2], rssKb: +m[3], args: m[4] };
    })
    .filter(Boolean);
}

function listenerPid(port) {
  try {
    const out = execFileSync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"], {
      encoding: "utf8",
    });
    return Number(out.split("\n")[0]) || null;
  } catch {
    return null;
  }
}

function fdCount(pid) {
  try {
    return fs.readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    return null;
  }
}

const mb = (kb) => Math.round(kb / 1024);

function sample(destPids) {
  const table = processTable();
  const appPid = listenerPid(APP_PORT);
  const srsPid = listenerPid(RTMP_PORT);
  const rss = (pid) => table.find((p) => p.pid === pid)?.rssKb ?? 0;
  const ffmpegs = table.filter(
    (p) => p.ppid === appPid && p.args.startsWith(SHIM),
  );
  return {
    t: Date.now(),
    appRssMb: mb(rss(appPid)),
    srsRssMb: mb(rss(srsPid)),
    destRssMb: mb(destPids.reduce((sum, pid) => sum + rss(pid), 0)),
    ffmpegCount: ffmpegs.length,
    ffmpegRssMb: mb(ffmpegs.reduce((sum, p) => sum + p.rssKb, 0)),
    appFds: fdCount(appPid),
  };
}

// ── destinations ────────────────────────────────────────────────────────────

const cleanups = [];

function destPort(n) {
  return DEST_PORT_BASE + n;
}

function startDestSrs(n) {
  const port = destPort(n);
  const conf = path.join(WORK, `dest-${n}.conf`);
  fs.writeFileSync(
    conf,
    `pid ${path.join(WORK, `dest-${n}.pid`)};\nlisten ${port};\nmax_connections 1000;\ndaemon off;\n` +
      `srs_log_tank console;\nsrs_log_level warn;\nvhost __defaultVhost__ {\n}\n`,
  );
  const log = fs.openSync(path.join(WORK, `dest-${n}.out`), "w");
  const child = spawn(path.join(REPO, "objs/srs"), ["-c", conf], {
    stdio: ["ignore", log, log],
  });
  cleanups.push(() => {
    try {
      process.kill(child.pid, "SIGCONT");
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  });
  fs.writeFileSync(path.join(WORK, `dest-${n}.port`), String(port));
  return child.pid;
}

// Accepts connections and never reads from them or answers: the kernel completes
// the TCP handshake, so the client's connect succeeds and its writes then block.
function startBlackhole(n) {
  const port = destPort(n);
  const server = net.createServer({ pauseOnConnect: true }, () => {});
  server.listen(port, "127.0.0.1");
  cleanups.push(() => server.close());
  fs.writeFileSync(path.join(WORK, `dest-${n}.port`), String(port));
}

// A destination that refuses connections: the shim pushes to this port, where
// nothing listens, until startDestSrs(DEST_REFUSED) opens it.
function startRefusedDest() {
  fs.writeFileSync(
    path.join(WORK, `dest-${DEST_REFUSED}.port`),
    String(destPort(DEST_REFUSED)),
  );
}

const SRT_STREAMID = "?streamid=srt";

// An SRS whose SRT listener is on destPort(n) (UDP); its RTMP listener is unused.
function startDestSrsSrt(n) {
  const conf = path.join(WORK, `dest-${n}.conf`);
  fs.writeFileSync(
    conf,
    `pid ${path.join(WORK, `dest-${n}.pid`)};\nlisten ${DEST_PORT_BASE + 100 + n};\nmax_connections 100;\n` +
      `daemon off;\nsrs_log_tank console;\nsrs_log_level warn;\n` +
      `srt_server {\n    enabled on;\n    listen ${destPort(n)};\n    connect_timeout 4000;\n` +
      `    peerlatency 300;\n    recvlatency 300;\n    latency 300;\n    default_mode publish;\n}\n` +
      `vhost __defaultVhost__ {\n    srt {\n        enabled on;\n        srt_to_rtmp off;\n    }\n}\n`,
  );
  const log = fs.openSync(path.join(WORK, `dest-${n}.out`), "w");
  const child = spawn(path.join(REPO, "objs/srs"), ["-c", conf], {
    stdio: ["ignore", log, log],
  });
  cleanups.push(() => {
    try {
      process.kill(child.pid, "SIGCONT");
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  });
  fs.writeFileSync(path.join(WORK, `dest-${n}.port`), String(destPort(n)));
  return child.pid;
}

// A UDP socket that is bound and never answers: an SRT connect to it never completes.
function startSilentSrtDest(n) {
  const socket = dgram.createSocket("udp4");
  socket.bind(destPort(n), "127.0.0.1");
  cleanups.push(() => socket.close());
  fs.writeFileSync(path.join(WORK, `dest-${n}.port`), String(destPort(n)));
}

// A libsrt receiver that stays connected but stops consuming: FFmpeg listens on the
// port and writes to a pipe that `sleep` never reads, so it blocks once the pipe is full.
function startNonReadingSrtDest(n) {
  const ffmpeg = path.join(REPO, "objs/ffmpeg");
  const child = spawn(
    "sh",
    [
      "-c",
      `${ffmpeg} -nostdin -loglevel quiet -i "srt://127.0.0.1:${destPort(n)}?mode=listener" ` +
        "-c copy -f mpegts - | sleep 100000",
    ],
    { stdio: "ignore", detached: true },
  );
  // The whole pipeline is one process group; killing only the shell would leave the
  // two ends running.
  cleanups.push(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  });
  fs.writeFileSync(path.join(WORK, `dest-${n}.port`), String(destPort(n)));
}

function cleanup() {
  for (const fn of cleanups.splice(0)) fn();
  for (const n of [
    DEST_HEALTHY,
    DEST_FROZEN,
    DEST_BLACKHOLE,
    DEST_REFUSED,
    DEST_SRT_SILENT,
    DEST_SRT_FROZEN,
    DEST_SRT_NOTREAD,
  ]) {
    fs.rmSync(path.join(WORK, `dest-${n}.port`), { force: true });
  }
}

// ── setup ───────────────────────────────────────────────────────────────────

async function setup({
  frozen = false,
  blackhole = false,
  refused = false,
  srt = false,
  healthy = HEALTHY_OUTPUTS,
}) {
  if (!listenerPid(APP_PORT))
    throw new Error("the test stack is not running (test-stack.sh start)");
  await login();
  await removeSrtPipelines();
  const destPids = [startDestSrs(DEST_HEALTHY)];
  if (frozen) destPids.push(startDestSrs(DEST_FROZEN));
  if (blackhole) startBlackhole(DEST_BLACKHOLE);
  let srtFrozenPid = null;
  if (srt) {
    startSilentSrtDest(DEST_SRT_SILENT);
    srtFrozenPid = startDestSrsSrt(DEST_SRT_FROZEN);
    startNonReadingSrtDest(DEST_SRT_NOTREAD);
  }
  await sleep(1500);

  await api("POST", `/api/pipelines/${PIPELINE}/outputs/stop-all`);
  // Wait on the process table, not on /api/health: right after the previous scenario's
  // destinations were killed, health can show every output as failed and waiting to
  // retry while a retry has already started an FFmpeg, and stop-all only signals them.
  // A DELETE sent then is refused with 409 (an output's FFmpeg is still running).
  const stopped = await waitFor(
    "outputs stopped",
    async () => sample([]).ffmpegCount === 0,
    30_000,
    500,
  );
  if (!stopped)
    throw new Error("FFmpeg processes of the previous scenario did not exit");
  // The app records an exit just after the process is gone, so a 409 may still be seen.
  const cleared = await waitFor(
    "outputs cleared",
    async () => {
      try {
        await api("DELETE", `/api/pipelines/${PIPELINE}/outputs`);
        return true;
      } catch (err) {
        if (String(err.message).includes("-> 409")) return false;
        throw err;
      }
    },
    10_000,
    250,
  );
  if (!cleared)
    throw new Error("the previous scenario’s outputs could not be cleared");
  // /api/health is a shared 5 s poll and output ids repeat between scenarios: until it
  // has dropped the cleared outputs, this scenario's "running" wait and its baseline
  // (start times) would be read from the previous scenario's outputs.
  const listed = await waitFor(
    "cleared outputs leave the health list",
    async () => Object.keys(await outputsHealth()).length === 0,
    15_000,
    500,
  );
  if (!listed)
    throw new Error("health still lists the previous scenario’s outputs");
  // Output ids repeat from one scenario to the next (the 51st output is `1-51` in
  // each), and the stop-all above made the previous scenario's outputs exit just now.
  // Events from here on belong to this scenario's outputs.
  const since = Date.now();

  const outputs = [];
  for (let i = 1; i <= healthy; i++) {
    outputs.push({
      name: `h${String(i).padStart(2, "0")}`,
      url: `rtmp://192.0.2.${DEST_HEALTHY}/live/h${i}`,
    });
  }
  if (frozen)
    outputs.push({
      name: "frozen",
      url: `rtmp://192.0.2.${DEST_FROZEN}/live/frozen`,
    });
  if (blackhole) {
    outputs.push({
      name: "blackhole",
      url: `rtmp://192.0.2.${DEST_BLACKHOLE}/live/blackhole`,
    });
  }
  if (refused) {
    startRefusedDest();
    for (const name of ["refA", "refB"]) {
      outputs.push({
        name,
        url: `rtmp://192.0.2.${DEST_REFUSED}/live/${name}`,
      });
    }
  }
  if (srt) {
    for (const [name, n] of [
      ["srtSilent", DEST_SRT_SILENT],
      ["srtFrozen", DEST_SRT_FROZEN],
      ["srtNoRead", DEST_SRT_NOTREAD],
    ]) {
      outputs.push({ name, url: `srt://192.0.2.${n}:9000${SRT_STREAMID}` });
    }
  }
  const created = await api("POST", `/api/pipelines/${PIPELINE}/outputs/bulk`, {
    outputs,
  });
  const ids = Object.fromEntries(created.map((o) => [o.name, o.id]));
  const healthyIds = created
    .filter((o) => o.name.startsWith("h"))
    .map((o) => o.id);
  await api("POST", `/api/pipelines/${PIPELINE}/outputs/start-all`);

  const ready = await waitFor(
    "healthy outputs running",
    async () => {
      const o = await outputsHealth();
      return healthyIds.every(
        (id) => o[id]?.status === "running" && o[id].bitrateKbps > 0,
      );
    },
    180_000,
  );
  check(`${healthy} healthy outputs reach running with data flowing`, !!ready);
  if (!ready)
    throw new Error(`healthy outputs did not start; see ${WORK}/app.log`);
  return {
    ids,
    healthyIds,
    destPids,
    srtFrozenPid,
    expectedFfmpeg: created.length,
    since,
  };
}

// What each healthy output looked like at the start, to detect any restart.
async function baselineOf(healthyIds) {
  const o = await outputsHealth();
  return new Map(
    healthyIds.map((id) => [
      id,
      { startedAtMs: o[id].startedAtMs, failures: o[id].failures },
    ]),
  );
}

function restartedHealthy(o, baseline) {
  return [...baseline].filter(
    ([id, b]) =>
      o[id]?.status !== "running" ||
      o[id].startedAtMs !== b.startedAtMs ||
      o[id].failures !== b.failures,
  ).length;
}

// ── scenarios ───────────────────────────────────────────────────────────────

async function freeze(ctx) {
  const { ids, healthyIds, destPids, expectedFfmpeg } = ctx;
  await waitFor(
    "frozen output running",
    async () => {
      const o = await outputsHealth();
      return (
        o[ids.frozen]?.status === "running" && o[ids.frozen].bitrateKbps > 0
      );
    },
    60_000,
  );
  await sleep(20_000);
  const baseline = await baselineOf(healthyIds);
  const restartsBefore = diagnosticsEvents("ffmpeg-restart", ids.frozen).length;

  console.log("freezing the frozen output’s destination (SIGSTOP)");
  process.kill(destPids[1], "SIGSTOP");
  const t0 = Date.now();
  let maxFfmpeg = 0;
  let worstHealthy = 0;
  let restartedAt = null;
  while (Date.now() - t0 < 240_000) {
    const o = await outputsHealth();
    maxFfmpeg = Math.max(maxFfmpeg, sample(destPids).ffmpegCount);
    worstHealthy = Math.max(worstHealthy, restartedHealthy(o, baseline));
    if (
      !restartedAt &&
      diagnosticsEvents("ffmpeg-restart", ids.frozen).length > restartsBefore
    ) {
      restartedAt = Date.now();
      console.log(
        `stall watchdog restarted it after ${Math.round((restartedAt - t0) / 1000)} s`,
      );
    }
    if (restartedAt && Date.now() - restartedAt > 20_000) break;
    await sleep(3000);
  }
  check("the stalled output is restarted by the stall watchdog", !!restartedAt);
  check(
    "no healthy output restarted or stopped while it was frozen",
    worstHealthy === 0,
    `worst ${worstHealthy}`,
  );
  check(
    "FFmpeg process count stays bounded",
    maxFfmpeg <= expectedFfmpeg + 1,
    `max ${maxFfmpeg} of ${expectedFfmpeg}`,
  );

  console.log("thawing the destination (SIGCONT)");
  process.kill(destPids[1], "SIGCONT");
  const recovered = await waitFor(
    "frozen output recovers",
    async () => {
      const o = await outputsHealth();
      return (
        o[ids.frozen]?.status === "running" && o[ids.frozen].bitrateKbps > 0
      );
    },
    120_000,
  );
  check(
    "the output recovers by itself once the destination is back",
    !!recovered,
  );
  await sleep(5000);
  check(
    "process count returns to one FFmpeg per output",
    sample(destPids).ffmpegCount === expectedFfmpeg,
    `${sample(destPids).ffmpegCount} of ${expectedFfmpeg}`,
  );
}

async function blackhole(ctx) {
  const { ids, healthyIds, destPids, expectedFfmpeg, since } = ctx;
  const baseline = await baselineOf(healthyIds);
  const t0 = Date.now();
  let maxFfmpeg = 0;
  let worstHealthy = 0;
  let everFlowing = false;
  while (Date.now() - t0 < 150_000) {
    const o = await outputsHealth();
    maxFfmpeg = Math.max(maxFfmpeg, sample(destPids).ffmpegCount);
    worstHealthy = Math.max(worstHealthy, restartedHealthy(o, baseline));
    if (o[ids.blackhole]?.bitrateKbps > 0) everFlowing = true;
    await sleep(3000);
  }
  // The output's own -rw_timeout ends a destination that never answers, well before
  // the stall watchdog's warm-up, so each attempt is an exit followed by a retry.
  const exits = diagnosticsEvents("ffmpeg-exited", ids.blackhole, since);
  const starts = diagnosticsEvents("ffmpeg-started", ids.blackhole, since);
  const startGapsSec = starts
    .slice(1)
    .map((e, i) => (Date.parse(e.ts) - Date.parse(starts[i].ts)) / 1000);
  check("no data ever flows to the black-holed destination", !everFlowing);
  check(
    'the output gives up on it by itself with "Connection timed out", each time',
    exits.length >= 3 &&
      exits.every((e) => /timed out/i.test(e.stderrTail ?? "")),
    `${exits.length} exits`,
  );
  check(
    "the stall watchdog is not what ends it",
    diagnosticsEvents("ffmpeg-restart", ids.blackhole, since).length === 0,
  );
  // An attempt lasts about the 10 s timeout, so a shorter gap would be a spinning loop.
  check(
    "attempts are spaced out, never a tight loop",
    startGapsSec.length >= 2 && startGapsSec.every((g) => g >= 10),
    `gaps ${startGapsSec.map((g) => Math.round(g)).join(", ")} s`,
  );
  check(
    "no healthy output restarted or stopped",
    worstHealthy === 0,
    `worst ${worstHealthy}`,
  );
  check(
    "FFmpeg process count stays bounded",
    maxFfmpeg <= expectedFfmpeg + 1,
    `max ${maxFfmpeg} of ${expectedFfmpeg}`,
  );
}

// Retry delays of src/services/outputs.ts (RETRY_DELAYS_MS, RETRY_JITTER): the wait
// after the n-th failure in a row is the step's delay, shortened by up to 25 %.
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];

async function refused(ctx) {
  const { ids, healthyIds, expectedFfmpeg, since } = ctx;
  const baseline = await baselineOf(healthyIds);
  let maxFfmpeg = 0;
  let worstHealthy = 0;
  console.log("waiting for the refused outputs to fail six times in a row");
  const failing = await waitFor(
    "refused outputs failing",
    async () => {
      const o = await outputsHealth();
      maxFfmpeg = Math.max(maxFfmpeg, sample([]).ffmpegCount);
      worstHealthy = Math.max(worstHealthy, restartedHealthy(o, baseline));
      return o[ids.refA]?.failures >= 6 && o[ids.refB]?.failures >= 6;
    },
    150_000,
    2000,
  );
  check(
    "a refused destination makes the output fail again and again",
    !!failing,
  );

  const retries = diagnosticsEvents("ffmpeg-retry-scheduled", ids.refA, since);
  const inBounds = retries.every((e) => {
    const step =
      RETRY_DELAYS_MS[Math.min(e.attempt - 1, RETRY_DELAYS_MS.length - 1)];
    return e.delayMs >= step * 0.75 - 1 && e.delayMs <= step;
  });
  check(
    "retry waits follow the 1, 2, 4, 8, 16 s back-off, at most a quarter shorter",
    retries.length >= 5 && inBounds,
    retries.map((e) => `${e.attempt}:${e.delayMs}`).join(" "),
  );
  const starts = diagnosticsEvents("ffmpeg-started", ids.refA, since);
  const gapsMs = starts
    .slice(1)
    .map((e, i) => Date.parse(e.ts) - Date.parse(starts[i].ts));
  check(
    "attempts are spaced out, never a tight loop",
    gapsMs.length >= 5 && gapsMs.every((g) => g >= 700),
    `gaps ${gapsMs.join(", ")} ms`,
  );

  console.log("stopping refB by hand after its streak of failures");
  await api("POST", `/api/pipelines/${PIPELINE}/outputs/${ids.refB}/stop`);
  const stopped = await waitFor(
    "stop recorded",
    async () =>
      diagnosticsEvents("job-stopped-after-failures", ids.refB, since).length >
      0,
    15_000,
    1000,
  );
  check(
    'a stop after a streak of failures is recorded as "Stopped after N failed attempts"',
    !!stopped,
  );
  const history = JSON.stringify(
    await api("GET", `/api/pipelines/${PIPELINE}/outputs/${ids.refB}/errors`),
  );
  check("the Error History says so", history.includes("Stopped after"));

  console.log("the destination comes back");
  startDestSrs(DEST_REFUSED);
  const recovered = await waitFor(
    "refA recovers",
    async () => {
      const o = await outputsHealth();
      worstHealthy = Math.max(worstHealthy, restartedHealthy(o, baseline));
      return o[ids.refA]?.status === "running" && o[ids.refA].bitrateKbps > 0;
    },
    60_000,
    2000,
  );
  check(
    "the retrying output recovers by itself once the destination is back",
    !!recovered,
  );
  await sleep(20_000);
  const o = await outputsHealth();
  check(
    "the output stopped by hand stays stopped",
    o[ids.refB]?.status !== "running",
    o[ids.refB]?.status,
  );
  check(
    "no healthy output restarted or stopped",
    worstHealthy === 0,
    `worst ${worstHealthy}`,
  );
  check(
    "FFmpeg process count stays bounded and settles at one per running output",
    maxFfmpeg <= expectedFfmpeg + 1 &&
      sample([]).ffmpegCount === healthyIds.length + 1,
    `max ${maxFfmpeg}, now ${sample([]).ffmpegCount}`,
  );
}

async function churn(ctx) {
  const { healthyIds } = ctx;
  const baseline = await baselineOf(healthyIds);
  const before = sample([]);
  let maxFfmpeg = 0;
  let worstHealthy = 0;
  const apiErrors = [];
  const outputsPath = `/api/pipelines/${PIPELINE}/outputs`;
  const step = async (what, fn) => {
    try {
      await fn();
    } catch (err) {
      apiErrors.push(`${what}: ${err.message}`);
    }
  };
  // Three outputs per round, each ended differently: deleted while still being
  // started, deleted while running, and stopped and then deleted.
  const one = async (name, mode) => {
    let out;
    await step(`create ${name}`, async () => {
      out = await api("POST", outputsPath, {
        name,
        url: `rtmp://192.0.2.${DEST_HEALTHY}/live/${name}`,
      });
    });
    if (!out) return;
    await step(`start ${name}`, () =>
      api("POST", `${outputsPath}/${out.id}/start`),
    );
    await sleep(mode === 0 ? 200 : 2500);
    if (mode === 2)
      await step(`stop ${name}`, () =>
        api("POST", `${outputsPath}/${out.id}/stop`),
      );
    await step(`delete ${name}`, () =>
      api("DELETE", `${outputsPath}/${out.id}`),
    );
  };
  const rounds = 15;
  console.log(
    `${rounds * 3} outputs added, started and removed, three at a time`,
  );
  for (let i = 0; i < rounds; i++) {
    await Promise.all([0, 1, 2].map((mode) => one(`c${i}m${mode}`, mode)));
    const o = await outputsHealth();
    maxFfmpeg = Math.max(maxFfmpeg, sample([]).ffmpegCount);
    worstHealthy = Math.max(worstHealthy, restartedHealthy(o, baseline));
  }
  const settled = await waitFor(
    "FFmpeg count settles",
    async () => sample([]).ffmpegCount === healthyIds.length,
    30_000,
    1000,
  );
  const after = sample([]);
  // /api/health is a shared 5 s poll, so removed outputs may linger for one cycle.
  let left = -1;
  await waitFor(
    "removed outputs leave the health list",
    async () =>
      (left = Object.keys(await outputsHealth()).length) === healthyIds.length,
    15_000,
    1000,
  );
  check(
    "every add, start, stop and delete call succeeded",
    apiErrors.length === 0,
    apiErrors.slice(0, 3).join("; "),
  );
  check(
    "no healthy output restarted or stopped",
    worstHealthy === 0,
    `worst ${worstHealthy}`,
  );
  check(
    "no FFmpeg is left behind by removed outputs",
    !!settled,
    `${after.ffmpegCount} running, ${healthyIds.length} outputs should run`,
  );
  check(
    "removed outputs leave the health list within one poll",
    left === healthyIds.length,
    `${left} listed`,
  );
  check(
    "FFmpeg process count stays bounded",
    maxFfmpeg <= healthyIds.length + 6,
    `max ${maxFfmpeg} with at most 3 churned at a time`,
  );
  check(
    "control-plane file handles return to their starting level",
    after.appFds - before.appFds <= 10,
    `${before.appFds} -> ${after.appFds}`,
  );
  check(
    "control-plane memory grows by under 40 MB",
    after.appRssMb - before.appRssMb < 40,
    `${before.appRssMb} -> ${after.appRssMb} MB`,
  );
}

// The encode of the stack's own publisher (scripts/test-stack.sh).
const ENCODE_ARGS = (
  "-nostdin -nostats -loglevel warning -re -f lavfi -i testsrc=size=640x360:rate=25 -f lavfi -i sine=frequency=440 " +
  "-c:v libx264 -preset ultrafast -tune zerolatency -b:v 800k -g 50 -c:a aac -b:a 64k"
).split(" ");

const rtmpTarget = (key) => [
  "-f",
  "flv",
  `rtmp://127.0.0.1:${RTMP_PORT}/live/${key}`,
];

function publisherArgs() {
  const key = JSON.parse(
    fs.readFileSync(path.join(WORK, "pipe.json"), "utf8"),
  ).streamKey;
  return [...ENCODE_ARGS, ...rtmpTarget(key)];
}

function startPublisher() {
  const log = fs.openSync(path.join(WORK, "pub.log"), "a");
  const child = spawn(path.join(REPO, "objs/ffmpeg"), publisherArgs(), {
    stdio: ["ignore", log, log],
    detached: true,
  });
  child.unref();
  fs.writeFileSync(path.join(WORK, "pub.pid"), String(child.pid));
  return child.pid;
}

function stopPublisher(signal) {
  const pid = Number(fs.readFileSync(path.join(WORK, "pub.pid"), "utf8"));
  process.kill(pid, signal);
}

async function publisherDrop(ctx) {
  const { healthyIds } = ctx;
  // The harness must leave the stack's publisher running whatever happens.
  cleanups.push(() => {
    try {
      if (!listenerPid(RTMP_PORT) || !isPublisherAlive()) startPublisher();
    } catch {
      /* best effort */
    }
  });
  const notFlowing = async () => {
    const o = await outputsHealth();
    return healthyIds.filter(
      (id) => !(o[id]?.status === "running" && o[id].bitrateKbps > 0),
    );
  };
  const inputLive = async () =>
    (await api("GET", "/api/health")).pipelines[PIPELINE]?.input.connected;

  for (const { seconds, signal, strict } of [
    { seconds: 3, signal: "SIGTERM", strict: true },
    { seconds: 25, signal: "SIGKILL", strict: false },
  ]) {
    const baseline = await baselineOf(healthyIds);
    const since = Date.now();
    console.log(`the publisher goes away for ${seconds} s (${signal})`);
    stopPublisher(signal);
    await sleep(seconds * 1000);
    startPublisher();
    await waitFor("input live again", inputLive, 60_000, 1000);
    await sleep(10_000);
    const back = await waitFor(
      "outputs flowing again",
      async () => (await notFlowing()).length === 0,
      90_000,
      2000,
    );
    const o = await outputsHealth();
    const restarted = restartedHealthy(o, baseline);
    const starts = diagnosticsEvents("ffmpeg-started", undefined, since).length;
    check(
      `all outputs carry data again after a ${seconds} s publisher outage`,
      !!back,
      back ? "" : `not flowing: ${(await notFlowing()).join(", ")}`,
    );
    if (strict) {
      check(
        "a 3 s blip restarts no output",
        restarted === 0 && starts === 0,
        `${restarted} restarted, ${starts} FFmpeg starts`,
      );
    } else {
      // Not asserted either way: the destination SRS drops a publisher that sends
      // nothing for about 5 s, so outputs reconnect once when the input returns
      // (a platform ingest does the same). What matters is that recovery is
      // automatic and bounded, with no restart storm.
      console.log(
        `INFO  ${restarted} of ${healthyIds.length} outputs restarted, ${starts} FFmpeg starts`,
      );
      check(
        "recovery does not start more than a few FFmpeg per output",
        starts <= healthyIds.length * 3,
        `${starts} starts`,
      );
    }
    const count = sample([]).ffmpegCount;
    check(
      "FFmpeg count returns to one per output",
      count === healthyIds.length,
      `${count}`,
    );
  }
}

function isPublisherAlive() {
  try {
    process.kill(
      Number(fs.readFileSync(path.join(WORK, "pub.pid"), "utf8")),
      0,
    );
    return true;
  } catch {
    return false;
  }
}

// Starts one of the stack's servers again. The stack has no supervisor, so a scenario plays
// systemd's Restart=always.
function serve(server) {
  execFileSync(path.join(REPO, "scripts/test-stack.sh"), ["serve", server]);
}

async function srsCrash(ctx) {
  const { healthyIds } = ctx;
  // The harness must leave the stack's SRS and publisher running whatever happens.
  cleanups.push(() => {
    try {
      if (!listenerPid(RTMP_PORT)) {
        serve("srs");
        execFileSync("sleep", ["3"]);
      }
      if (!isPublisherAlive()) startPublisher();
    } catch {
      /* best effort */
    }
  });
  const notFlowing = async () => {
    const o = await outputsHealth();
    return healthyIds.filter(
      (id) => !(o[id]?.status === "running" && o[id].bitrateKbps > 0),
    );
  };
  const inputLive = async () =>
    (await api("GET", "/api/health")).pipelines[PIPELINE]?.input.connected;

  for (const { downSeconds, longOutage } of [
    { downSeconds: 2, longOutage: false },
    { downSeconds: 40, longOutage: true },
  ]) {
    const appPid = listenerPid(APP_PORT);
    const before = sample([]);
    const since = Date.now();
    console.log(`SRS is killed (SIGKILL) and restarted after ${downSeconds} s`);
    process.kill(listenerPid(RTMP_PORT), "SIGKILL");

    // The control plane has to keep answering while SRS is gone.
    let healthErrors = 0;
    let sawDown = false;
    const downUntil = Date.now() + downSeconds * 1000;
    while (Date.now() < downUntil) {
      try {
        if (!(await api("GET", "/api/health")).srsReachable) sawDown = true;
      } catch {
        healthErrors++;
      }
      await sleep(1000);
    }
    serve("srs");
    await waitFor("SRS listening", () => listenerPid(RTMP_PORT), 30_000, 500);
    // The encoder reconnects: the stack's publisher exits with its connection.
    if (isPublisherAlive()) stopPublisher("SIGKILL");
    startPublisher();

    const live = await waitFor("input live again", inputLive, 60_000, 1000);
    const back = await waitFor(
      "outputs flowing again",
      async () => (await notFlowing()).length === 0,
      120_000,
      2000,
    );
    await sleep(10_000);
    const after = sample([]);
    const starts = diagnosticsEvents("ffmpeg-started", undefined, since).length;
    const label = `${downSeconds} s SRS outage`;
    check(
      `the control plane keeps answering during a ${label}`,
      listenerPid(APP_PORT) === appPid && healthErrors === 0,
      `${healthErrors} failed health requests`,
    );
    if (longOutage) {
      const transitions = diagnosticsEvents(
        "srs-transition",
        undefined,
        since,
      ).map((e) => e.to);
      check(
        `SRS going down and coming back is noticed and logged`,
        sawDown && transitions.includes("down") && transitions.includes("up"),
        `health saw it down: ${sawDown}, srs-transition: ${transitions.join(", ") || "none"}`,
      );
    }
    check(`the input is live again after a ${label}`, !!live);
    check(
      `all outputs carry data again after a ${label}`,
      !!back,
      back ? "" : `not flowing: ${(await notFlowing()).join(", ")}`,
    );
    // Measured: an output that loses SRS waits for the input to be ready again, so
    // a 40 s outage costs about one start per output, a 2 s one about two.
    console.log(
      `INFO  ${starts} FFmpeg starts for ${healthyIds.length} outputs`,
    );
    check(
      `recovery from a ${label} starts at most 3 FFmpeg per output`,
      starts <= healthyIds.length * 3,
      `${starts} starts`,
    );
    check(
      `FFmpeg count returns to one per output after a ${label}`,
      after.ffmpegCount === healthyIds.length,
      `${after.ffmpegCount}`,
    );
    check(
      `control plane memory and file handles stay flat after a ${label}`,
      after.appRssMb - before.appRssMb < 40 &&
        after.appFds - before.appFds < 20,
      `RSS ${before.appRssMb} -> ${after.appRssMb} MB, fds ${before.appFds} -> ${after.appFds}`,
    );
  }
}

// ── SRT inputs ──────────────────────────────────────────────────────────────

const FAULT_PIPELINE = "Fault_";
const encoders = new Set();
cleanups.push(() => {
  for (const encoder of encoders) encoder.stop();
});

// Why there is no bonded caller, or null. FFmpeg cannot send a bonded input.
function bondedCallerProblem() {
  try {
    execFileSync(path.join(REPO, "scripts/build-bonded-caller.sh"), {
      encoding: "utf8",
      stdio: "pipe",
    });
    return null;
  } catch (err) {
    return String(err.stderr || err.message).trim();
  }
}

// One connection of a test encoder, "rtmp", "srt" or "bonded" (two legs). `ended` turns true
// when the server refuses or drops it.
function startEncoder(
  kind,
  key,
  passphrase = srtPassphrase(),
  input = ENCODE_ARGS,
) {
  const log = fs.openSync(path.join(WORK, `enc-${kind}.log`), "a");
  const ffmpeg = path.join(REPO, "objs/ffmpeg");
  const encoder = {
    ended: false,
    stop() {
      encoders.delete(encoder);
      for (const proc of procs) proc.kill("SIGKILL");
    },
  };
  let procs;
  if (kind === "bonded") {
    const source = spawn(ffmpeg, [...ENCODE_ARGS, "-f", "mpegts", "-"], {
      stdio: ["ignore", "pipe", log],
    });
    const caller = spawn(
      path.join(REPO, "objs/bonded-caller"),
      [
        ...["--port", String(SRT_PORT), "--streamid", key],
        ...["--passphrase", passphrase, "--locals", "127.0.0.1,127.0.0.2"],
      ],
      {
        stdio: ["pipe", log, log],
        env: { ...process.env, LD_LIBRARY_PATH: path.join(REPO, "objs/lib") },
      },
    );
    caller.stdin.on("error", () => {}); // it ended: its exit says so
    source.stdout.pipe(caller.stdin);
    procs = [caller, source];
  } else {
    const target =
      kind === "rtmp"
        ? rtmpTarget(key)
        : [
            "-f",
            "mpegts",
            `srt://127.0.0.1:${SRT_PORT}?streamid=${key}&passphrase=${passphrase}&pbkeylen=16`,
          ];
    procs = [
      spawn(ffmpeg, [...input, ...target], {
        stdio: ["ignore", log, log],
      }),
    ];
  }
  fs.closeSync(log);
  procs[0].on("exit", () => {
    encoder.ended = true;
    encoder.stop();
  });
  encoders.add(encoder);
  return encoder;
}

// An encoder that connects again about a second after its connection ended, as real ones do.
// `drops` counts the connections that ended.
function keepPublishing(kind, key) {
  let current = startEncoder(kind, key);
  let endedAt = null;
  const timer = setInterval(() => {
    if (!current.ended) return;
    if (endedAt === null) {
      endedAt = Date.now();
      encoder.drops += 1;
    }
    if (Date.now() - endedAt < 1000) return;
    endedAt = null;
    current = startEncoder(kind, key);
  }, 250);
  const encoder = {
    drops: 0,
    stop() {
      clearInterval(timer);
      encoders.delete(encoder);
      current.stop();
    },
  };
  encoders.add(encoder);
  return encoder;
}

const inputOf = async (id) =>
  (await api("GET", "/api/health")).pipelines[id]?.input;

// A pipeline with a plain SRT input and one with a bonded one, each with a copy output and two
// that share a 720p encode (which publishes to SRS, so an SRT input's encode needs both servers).
async function setupSrtPipelines({ backup = false } = {}) {
  const kinds = ["srt"];
  const problem = bondedCallerProblem();
  if (problem) skip("the bonded SRT input", problem);
  else kinds.push("bonded");
  const pipelines = [];
  for (const kind of kinds) {
    const { id, streamKey } = await api("POST", "/api/pipelines", {
      name: `${FAULT_PIPELINE}${kind}`,
      mainType: "srt",
      backup: backup && kind === "srt",
    });
    await api("POST", `/api/pipelines/${id}/outputs/bulk`, {
      outputs: ["copy", "720p", "720p"].map((videoEncoding, i) => ({
        name: `${kind}${i + 1}`,
        url: `rtmp://192.0.2.${DEST_HEALTHY}/live/${kind}${i + 1}`,
        videoEncoding,
        audioEncoding: "0",
      })),
    });
    const encoder = keepPublishing(kind, streamKey);
    pipelines.push({ id, key: streamKey, kind, encoder });
  }
  const live = await waitFor(
    "SRT inputs live",
    async () => {
      const { pipelines: health } = await api("GET", "/api/health");
      return pipelines.every(({ id, kind }) => {
        const p = health[id];
        const legs = p?.srtBonding.input.legs.length;
        return p?.input.connected && (kind !== "bonded" || legs === 2);
      });
    },
    30_000,
    1000,
  );
  check(`${kinds.join(" and ")} inputs are live`, !!live);
  for (const { id } of pipelines)
    await api("POST", `/api/pipelines/${id}/outputs/start-all`);
  const flowing = await waitForData(pipelines, 90_000);
  check("their outputs carry data", flowing.ok, flowing.detail);
  if (!live || !flowing.ok) throw new Error("the SRT pipelines did not start");
  return pipelines;
}

// Deletes what setupSrtPipelines made, also after a scenario that was aborted.
async function removeSrtPipelines() {
  for (const encoder of encoders) encoder.stop();
  const { pipelines } = await api("GET", "/api/config");
  for (const { id, name } of pipelines) {
    if (!name.startsWith(FAULT_PIPELINE)) continue;
    await api("POST", `/api/pipelines/${id}/outputs/stop-all`);
    // Refused with 409 until the FFmpeg processes and the shared encode have stopped.
    let refusal = null;
    const removed = await waitFor(
      "pipeline removed",
      () =>
        api("DELETE", `/api/pipelines/${id}`).catch((err) => {
          refusal = err;
          return null;
        }),
      60_000,
      1000,
    );
    if (!removed) throw refusal;
  }
}

// Every output and shared encode of these pipelines, from the last health poll.
async function jobsOf(pipelines) {
  const health = await api("GET", "/api/health");
  return pipelines.flatMap(({ id }) => {
    const { outputs = {}, sharedEncodes = {} } = health.pipelines[id] ?? {};
    return Object.entries({ ...outputs, ...sharedEncodes }).map(([job, o]) => ({
      ...o,
      name: `${id}/${job}`, // a shared encode's own name is not unique
    }));
  });
}

// Waits until each Job's own FFmpeg moves its media on from one health poll (5 s) to the next.
// The status alone would do for an FFmpeg that runs and gets nothing.
async function waitForData(pipelines, timeoutMs) {
  const t0 = Date.now();
  let stuck = [];
  const ok = await waitFor(
    "media moving on",
    async () => {
      const before = await jobsOf(pipelines);
      await sleep(5600);
      const after = await jobsOf(pipelines);
      stuck = after.filter((job) => {
        const was = before.find((b) => b.name === job.name);
        return !(
          job.status === "running" &&
          job.pid === was?.pid &&
          job.lastOutTimeUs > was.lastOutTimeUs
        );
      });
      return after.length > 0 && stuck.length === 0;
    },
    timeoutMs,
    500,
  );
  return {
    ok: !!ok,
    detail: ok
      ? `after ${Math.round((Date.now() - t0) / 1000)} s`
      : `not moving: ${stuck.map((job) => `${job.name} ${job.status}`).join(", ")}`,
  };
}

// The app's FFmpeg processes are exactly those health names, one per output and shared encode.
async function checkOneFfmpegEach(when, pipelines) {
  let detail = "";
  const ok = await waitFor(
    "processes match health",
    async () => {
      const jobs = await jobsOf([{ id: PIPELINE }, ...pipelines]);
      const appPid = listenerPid(APP_PORT);
      const running = processTable()
        .filter((p) => p.ppid === appPid && p.args.startsWith(SHIM))
        .filter((p) => !p.args.includes(" -output_ts_offset ")) // a Switcher
        .map((p) => p.pid);
      detail = `${running.length} processes, ${jobs.length} outputs and shared encodes`;
      return (
        running.length === jobs.length &&
        jobs.every((job) => running.includes(job.pid))
      );
    },
    15_000,
    700,
  );
  check(`exactly one FFmpeg per output ${when}`, !!ok, detail);
}

async function checkUntouched(when, baseline) {
  const restarted = restartedHealthy(await outputsHealth(), baseline);
  check(
    `the RTMP input's outputs were not touched ${when}`,
    restarted === 0,
    `${restarted} of ${baseline.size} restarted`,
  );
}

function killServer(port) {
  const pid = listenerPid(port);
  if (!pid) throw new Error(`nothing listens on port ${port} to kill`);
  process.kill(pid, "SIGKILL");
}

const goryuUp = () =>
  waitFor("Goryu up", () => listenerPid(GORYU_STATUS_PORT), 15_000, 250);

// The harness must leave the stack with its three servers and its publisher whatever happens.
function restoreStackAfterwards() {
  cleanups.push(() => {
    try {
      if (!listenerPid(APP_PORT)) serve("app");
      if (!listenerPid(GORYU_STATUS_PORT)) serve("goryu");
      if (!listenerPid(RTMP_PORT)) {
        serve("srs");
        execFileSync("sleep", ["3"]);
      }
      if (!isPublisherAlive()) startPublisher();
    } catch {
      /* best effort */
    }
  });
}

const appLog = () => fs.readFileSync(path.join(WORK, "app.log"), "utf8");

// As systemd does it with KillMode=mixed: what is left of the app's FFmpeg processes gets a
// SIGKILL, and the app alone is started again. The plain SRT pipeline has backup on, so a
// Switcher that could not say goodbye to Goryu is replaced too.
async function appCrash() {
  restoreStackAfterwards();
  const pipelines = await setupSrtPipelines({ backup: true });
  const all = [{ id: PIPELINE }, ...pipelines];
  const media = () =>
    `${listenerPid(RTMP_PORT)} ${listenerPid(GORYU_STATUS_PORT)}`;
  const drops = () => pipelines.map(({ encoder }) => encoder.drops).join();
  for (const downSeconds of [2, 20]) {
    const label = `${downSeconds} s app outage`;
    const servers = media();
    const dropsBefore = drops();
    const since = Date.now();
    console.log(
      `the app is killed (SIGKILL) and restarted after ${downSeconds} s`,
    );
    killServer(APP_PORT);
    for (const p of processTable()) {
      if (!p.args.startsWith(SHIM)) continue;
      try {
        process.kill(p.pid, "SIGKILL");
      } catch (err) {
        if (err.code !== "ESRCH") throw err; // ended by itself, with the app
      }
    }
    await sleep(downSeconds * 1000);
    serve("app");
    await waitFor("app up", () => listenerPid(APP_PORT), 30_000, 250);
    await login();
    const flowing = await waitForData(all, 90_000);
    check(
      `every output runs again by itself after a ${label}`,
      flowing.ok,
      flowing.detail,
    );
    check(
      `SRS, Goryu and every encoder stayed up through a ${label}`,
      media() === servers && drops() === dropsBefore && isPublisherAlive(),
      `servers ${servers} -> ${media()}, drops ${dropsBefore} -> ${drops()}`,
    );
    await checkOneFfmpegEach(`after a ${label}`, pipelines);
    const jobs = (await jobsOf(all)).length;
    const starts = diagnosticsEvents("ffmpeg-started", undefined, since).length;
    check(
      `recovery from a ${label} starts at most 3 FFmpeg per output`,
      starts <= jobs * 3,
      `${starts} starts for ${jobs} outputs and shared encodes`,
    );
  }
}

async function goryuCrash({ healthyIds }) {
  restoreStackAfterwards();
  const pipelines = await setupSrtPipelines();
  for (const { downSeconds, longOutage } of [
    { downSeconds: 2, longOutage: false },
    { downSeconds: 40, longOutage: true },
  ]) {
    const label = `${downSeconds} s Goryu outage`;
    const baseline = await baselineOf(healthyIds);
    const appPid = listenerPid(APP_PORT);
    const since = Date.now();
    console.log(
      `Goryu is killed (SIGKILL) and restarted after ${downSeconds} s`,
    );
    killServer(GORYU_STATUS_PORT);
    let healthErrors = 0;
    let sawDown = false;
    while (Date.now() < since + downSeconds * 1000) {
      try {
        const { srtRelay } = await api("GET", "/api/health");
        if (srtRelay.status === "failed") sawDown = true;
      } catch {
        healthErrors++;
      }
      await sleep(1000);
    }
    serve("goryu");

    const flowing = await waitForData(pipelines, 120_000);
    await sleep(10_000);
    check(
      `the control plane keeps answering during a ${label}`,
      listenerPid(APP_PORT) === appPid && healthErrors === 0,
      `${healthErrors} failed health requests`,
    );
    if (longOutage) {
      const to = diagnosticsEvents("relay-transition", undefined, since).map(
        (e) => e.to,
      );
      check(
        "Goryu going down and coming back is noticed and logged",
        sawDown && to.includes("failed") && to.includes("running"),
        `health saw it down: ${sawDown}, relay-transition: ${to.join(", ") || "none"}`,
      );
    }
    check(
      `the SRT inputs' outputs carry data again after a ${label}`,
      flowing.ok,
      flowing.detail,
    );
    await checkUntouched(`by a ${label}`, baseline);
    await checkOneFfmpegEach(`after a ${label}`, pipelines);
    // Measured: about one start per output and shared encode, at both lengths.
    const jobs = (await jobsOf(pipelines)).length;
    const starts = diagnosticsEvents("ffmpeg-started", undefined, since).length;
    check(
      `recovery from a ${label} starts at most 3 FFmpeg per output`,
      starts <= jobs * 3,
      `${starts} starts for ${jobs} outputs and shared encodes`,
    );
  }
}

async function protocolMove({ healthyIds }) {
  restoreStackAfterwards();
  const pipelines = await setupSrtPipelines();
  const baseline = await baselineOf(healthyIds);
  const [moving] = pipelines;
  const ignoredIssue = async () => {
    const { verdicts } = await api("GET", "/api/health");
    return verdicts.inputs[moving.id].issues.find(
      (i) => i.code === "ignored-publisher",
    )?.severity;
  };
  const shows = (severity) =>
    waitFor(
      `ignored publisher: ${severity}`,
      async () => (await ignoredIssue()) === severity,
      20_000,
      1000,
    );

  console.log("Goryu is killed; the plain SRT encoder moves to RTMP");
  killServer(GORYU_STATUS_PORT);
  moving.encoder.stop();
  const overRtmp = startEncoder("rtmp", moving.key);
  check(
    "the encoder is accepted and ignored: a warning, as the SRT input was live when last read",
    !!(await shows("warning")),
  );
  // Past the first retries, made before a poll had seen that Goryu is gone.
  await sleep(6000);
  const since = Date.now();
  await sleep(15_000);
  const starts = diagnosticsEvents("ffmpeg-started", undefined, since).length;
  const input = await inputOf(moving.id);
  check(
    "it stays connected, nothing reads it and nothing is started",
    !overRtmp.ended && !input.connected && starts === 0,
    `${starts} FFmpeg starts; connected ${input.connected}`,
  );

  console.log("Goryu is back, without the SRT encoder and then with it");
  serve("goryu");
  await goryuUp();
  check(
    "with Goryu readable and no SRT encoder it is an error",
    !!(await shows("error")),
  );
  const back = Date.now();
  keepPublishing("srt", moving.key);
  const flowing = await waitForData(pipelines, 90_000);
  check("every output carries data again", flowing.ok, flowing.detail);
  check(
    "the pipeline is live over SRT, with the RTMP encoder still ignored",
    (await inputOf(moving.id)).isSrt &&
      !overRtmp.ended &&
      !!(await shows("warning")),
  );
  const jobs = (await jobsOf(pipelines)).length;
  const restarts = diagnosticsEvents("ffmpeg-started", undefined, back).length;
  check(
    "the recovery starts at most 3 FFmpeg per output",
    restarts <= jobs * 3,
    `${restarts} starts for ${jobs} outputs and shared encodes`,
  );
  await checkOneFfmpegEach("after the move", pipelines);
  await checkUntouched("by the move", baseline);
}

async function passphraseReset() {
  restoreStackAfterwards();
  const pipelines = await setupSrtPipelines();
  const old = srtPassphrase();
  const reset = () =>
    api("POST", "/api/settings/reset-srt-passphrase").then(
      () => "accepted",
      (err) => err.message,
    );
  const whileRunning = await reset();
  check(
    "the reset is refused while outputs are running",
    whileRunning.includes("-> 409") && srtPassphrase() === old,
    whileRunning,
  );

  console.log("the outputs are stopped, the inputs stay live");
  for (const { id } of [{ id: PIPELINE }, ...pipelines])
    await api("POST", `/api/pipelines/${id}/outputs/stop-all`);
  const drops = () => pipelines.map(({ encoder }) => encoder.drops).join();
  const dropsBefore = drops();
  let answer = "";
  await waitFor(
    "reset accepted",
    async () => (answer = await reset()) === "accepted",
    60_000,
    1000,
  );
  const renewed = srtPassphrase();
  check(
    "it is accepted once the outputs are stopped, and Goryu's config has a new passphrase",
    answer === "accepted" && renewed !== old && renewed.length >= 10,
    answer,
  );
  await sleep(3000);
  check(
    "the live SRT inputs stay connected",
    drops() === dropsBefore,
    `drops ${dropsBefore} -> ${drops()}`,
  );
  for (const { encoder } of pipelines) encoder.stop();
  stopPublisher("SIGTERM");

  console.log("Goryu restarts");
  killServer(GORYU_STATUS_PORT);
  await sleep(1000);
  serve("goryu");
  await goryuUp();
  await sleep(1000);
  for (const { kind, key } of pipelines) {
    const refused = startEncoder(kind, key, old);
    check(
      `the old passphrase is refused (${kind})`,
      !!(await waitFor("refusal", () => refused.ended, 10_000, 100)),
    );
    refused.stop();
  }
  for (const { kind, key } of pipelines) keepPublishing(kind, key);
  const live = await waitFor(
    "live with the new passphrase",
    async () => {
      const inputs = await Promise.all(pipelines.map((p) => inputOf(p.id)));
      return inputs.every((input) => input.connected && input.isSrt);
    },
    30_000,
    1000,
  );
  check("the new one is accepted", !!live);
  startPublisher();
  for (const { id } of [{ id: PIPELINE }, ...pipelines])
    await api("POST", `/api/pipelines/${id}/outputs/start-all`);
  const flowing = await waitForData([{ id: PIPELINE }, ...pipelines], 90_000);
  check("every output carries data again", flowing.ok, flowing.detail);
  await checkOneFfmpegEach("after the reset", pipelines);
  const log = appLog();
  check(
    "neither passphrase is in the app log",
    !log.includes(old) && !log.includes(renewed),
  );
}

async function fullRestart() {
  restoreStackAfterwards();
  const pipelines = await setupSrtPipelines();
  console.log("the app, SRS and Goryu stop; the app comes back first");
  const since = Date.now();
  process.kill(listenerPid(APP_PORT), "SIGTERM");
  killServer(RTMP_PORT);
  killServer(GORYU_STATUS_PORT);
  const gone = await waitFor(
    "everything gone",
    () =>
      !listenerPid(APP_PORT) &&
      !processTable().some((p) => p.args.startsWith(SHIM)),
    30_000,
    500,
  );
  check("the app takes its FFmpeg processes with it", !!gone);
  serve("app");
  const ready = await waitFor(
    "app ready",
    async () => {
      try {
        return (await fetch(`${APP}/api/ready`)).ok;
      } catch {
        return false;
      }
    },
    30_000,
    500,
  );
  check(
    "the app is ready with both media servers down",
    !!ready && !listenerPid(RTMP_PORT) && !listenerPid(GORYU_STATUS_PORT),
  );
  await login();
  await sleep(6000); // one health poll with neither server up
  serve("srs");
  serve("goryu");
  await waitFor("SRS listening", () => listenerPid(RTMP_PORT), 30_000, 500);
  if (isPublisherAlive()) stopPublisher("SIGKILL");
  startPublisher();

  const all = [{ id: PIPELINE }, ...pipelines];
  const flowing = await waitForData(all, 120_000);
  check("every output runs again by itself", flowing.ok, flowing.detail);
  await checkOneFfmpegEach("after the restart", pipelines);
  const jobs = (await jobsOf(all)).length;
  const starts = diagnosticsEvents("ffmpeg-started", undefined, since).length;
  check(
    "the restart starts at most 3 FFmpeg per output",
    starts <= jobs * 3,
    `${starts} starts for ${jobs} outputs and shared encodes`,
  );
}

async function contention(ctx, burnSeconds) {
  const { healthyIds, expectedFfmpeg } = ctx;
  let stallMs = "?";
  try {
    stallMs = JSON.parse(
      fs.readFileSync(path.join(WORK, "bunryu.json"), "utf8"),
    ).output_watchdog.stall_ms;
  } catch {
    /* the watchdog setting is only printed */
  }
  console.log(
    `stall window ${stallMs} ms; ${os.cpus().length} CPU burners for ${burnSeconds} s`,
  );
  const baseline = await baselineOf(healthyIds);
  const since = Date.now();
  const burners = [];
  for (let i = 0; i < os.cpus().length; i++) {
    burners.push(
      spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }),
    );
  }
  cleanups.push(() => {
    for (const b of burners) b.kill("SIGKILL");
  });

  let worstHealthy = 0;
  let maxFfmpeg = 0;
  let slowestApiMs = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < burnSeconds * 1000) {
    const started = Date.now();
    let o;
    try {
      o = await outputsHealth();
    } catch (err) {
      console.log(`INFO  health call failed under load: ${err.message}`);
      slowestApiMs = 15_000;
      continue;
    }
    slowestApiMs = Math.max(slowestApiMs, Date.now() - started);
    maxFfmpeg = Math.max(maxFfmpeg, sample([]).ffmpegCount);
    worstHealthy = Math.max(worstHealthy, restartedHealthy(o, baseline));
    await sleep(2000);
  }
  const load = os.loadavg()[0];
  for (const b of burners) b.kill("SIGKILL");
  await sleep(5000);

  const restarts = diagnosticsEvents("ffmpeg-restart", undefined, since);
  check(
    "no output is restarted by a watchdog while the host is saturated",
    restarts.length === 0,
    restarts
      .map((e) => `${e.outputId}:${e.reason}`)
      .slice(0, 3)
      .join("; "),
  );
  check(
    "no healthy output restarted or stopped",
    worstHealthy === 0,
    `worst ${worstHealthy}`,
  );
  check(
    "the API keeps answering under load",
    slowestApiMs < 5000,
    `slowest ${slowestApiMs} ms, load average ${load.toFixed(1)} on ${os.cpus().length} CPUs`,
  );
  check(
    "FFmpeg process count stays at one per output",
    maxFfmpeg <= expectedFfmpeg && sample([]).ffmpegCount === expectedFfmpeg,
    `max ${maxFfmpeg} of ${expectedFfmpeg}`,
  );
}

// SRT destinations get no -rw_timeout: libsrt ends a dead one itself (a connect that
// never completes after about 4 s, a peer that goes silent after its 5 s idle timeout).
// A receiver that stays connected but stops reading cannot be told from a working one.
async function srtFaults(ctx) {
  const { ids, healthyIds, srtFrozenPid, expectedFfmpeg, since } = ctx;
  const baseline = await baselineOf(healthyIds);
  let worstHealthy = 0;
  let maxFfmpeg = 0;
  const observe = async () => {
    const o = await outputsHealth();
    worstHealthy = Math.max(worstHealthy, restartedHealthy(o, baseline));
    maxFfmpeg = Math.max(maxFfmpeg, sample([]).ffmpegCount);
    return o;
  };
  const flowing = async (id) => {
    const o = await observe();
    return o[id]?.status === "running" && o[id].bitrateKbps > 0;
  };

  const ready = await waitFor(
    "SRT outputs flowing",
    async () =>
      (await flowing(ids.srtFrozen)) && (await flowing(ids.srtNoRead)),
    90_000,
    2000,
  );
  check("SRT outputs to a listening destination carry data", !!ready);
  const readyAt = Date.now();
  const noRead = (await outputsHealth())[ids.srtNoRead];

  console.log("the destination that never answers fails and is retried");
  const exits = await waitFor(
    "srtSilent exits",
    async () => {
      await observe();
      const e = diagnosticsEvents("ffmpeg-exited", ids.srtSilent, since);
      return e.length >= 3 ? e : null;
    },
    90_000,
    2000,
  );
  const silentExits =
    exits ?? diagnosticsEvents("ffmpeg-exited", ids.srtSilent, since);
  check(
    "libsrt ends an SRT destination that never answers by itself, every time",
    silentExits.length >= 3 &&
      silentExits.every(
        (e) => !e.watchdog && /Input\/output error/.test(e.stderrTail ?? ""),
      ),
    `${silentExits.length} exits, longest ${Math.max(...silentExits.map((e) => e.ranMs ?? 0))} ms`,
  );
  const starts = diagnosticsEvents("ffmpeg-started", ids.srtSilent, since);
  const gapsMs = starts
    .slice(1)
    .map((e, i) => Date.parse(e.ts) - Date.parse(starts[i].ts));
  check(
    "attempts are spaced out, never a tight loop",
    gapsMs.length >= 2 && gapsMs.every((g) => g >= 3000),
    `gaps ${gapsMs.join(", ")} ms`,
  );

  console.log("freezing the SRT listener (SIGSTOP)");
  const frozenAt = Date.now();
  process.kill(srtFrozenPid, "SIGSTOP");
  const ended = await waitFor(
    "srtFrozen exits",
    async () => {
      await observe();
      return (
        diagnosticsEvents("ffmpeg-exited", ids.srtFrozen, frozenAt)[0] ?? null
      );
    },
    40_000,
    1000,
  );
  const endedAfterS = ended ? (Date.parse(ended.ts) - frozenAt) / 1000 : null;
  check(
    "a frozen SRT listener ends the output within 20 s, without a watchdog",
    !!ended && endedAfterS <= 20 && !ended.watchdog,
    ended ? `${endedAfterS.toFixed(1)} s` : "no exit",
  );
  check(
    "the failure is an I/O error from libsrt",
    /Input\/output error/.test(ended?.stderrTail ?? ""),
  );
  await sleep(15_000);
  await observe();
  console.log("thawing the SRT listener (SIGCONT)");
  process.kill(srtFrozenPid, "SIGCONT");
  const recovered = await waitFor(
    "srtFrozen recovers",
    () => flowing(ids.srtFrozen),
    90_000,
    2000,
  );
  check("the output recovers by itself once the listener is back", !!recovered);

  // The receiver that stopped reading has been connected for a while by now; make it
  // at least a minute so the check means something.
  await sleep(Math.max(0, readyAt + 60_000 - Date.now()));
  const o = await observe();
  check(
    "a receiver that stays connected but stops reading goes unnoticed and is not restarted",
    o[ids.srtNoRead]?.status === "running" &&
      o[ids.srtNoRead].startedAtMs === noRead.startedAtMs &&
      o[ids.srtNoRead].failures === noRead.failures,
    `${o[ids.srtNoRead]?.status}, failures ${o[ids.srtNoRead]?.failures}`,
  );
  check(
    "no healthy output restarted or stopped",
    worstHealthy === 0,
    `worst ${worstHealthy}`,
  );
  check(
    "FFmpeg process count stays bounded",
    maxFfmpeg <= expectedFfmpeg + 1,
    `max ${maxFfmpeg} of ${expectedFfmpeg}`,
  );
}

// A clip whose video stops between these seconds while its audio goes on.
const GAP_CLIP = { seconds: 180, from: 45, to: 105 };

// Not execFileSync: the seconds it blocks leave the API connection stale, and the next call fails.
async function makeGapClip() {
  const clip = path.join(WORK, "video-stops.mkv");
  const { seconds, from, to } = GAP_CLIP;
  await promisify(execFile)(path.join(REPO, "objs/ffmpeg"), [
    ...["-nostdin", "-loglevel", "error", "-y"],
    ...["-f", "lavfi", "-i"],
    `testsrc=size=640x360:rate=25:duration=${seconds}`,
    ...["-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`],
    "-filter_complex",
    `[0:v]select='not(between(t,${from},${to}))'[v]`,
    ...["-map", "[v]", "-map", "1:a", "-fps_mode", "passthrough"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency"],
    ...["-b:v", "800k", "-g", "50", "-c:a", "aac", "-b:a", "64k", clip],
  ]);
  return clip;
}

async function videoStops({ healthyIds }) {
  const clip = await makeGapClip();
  // The muxer of the replay must not hold the audio back while it waits for video.
  const replay = [
    ...["-nostdin", "-nostats", "-loglevel", "warning", "-re", "-i", clip],
    ...["-map", "0", "-c", "copy"],
    ...["-max_interleave_delta", "500000", "-flush_packets", "1"],
  ];
  const baseline = await baselineOf(healthyIds);
  const since = Date.now();
  const pipelines = [];
  for (const kind of ["rtmp", "srt"]) {
    const { id, streamKey } = await api("POST", "/api/pipelines", {
      name: `${FAULT_PIPELINE}gap-${kind}`,
      mainType: kind,
    });
    const [output] = await api("POST", `/api/pipelines/${id}/outputs/bulk`, {
      outputs: [
        {
          name: `gap-${kind}`,
          url: `rtmp://192.0.2.${DEST_HEALTHY}/live/gap-${kind}`,
          audioEncoding: "0",
        },
      ],
    });
    // Padded to a constant bitrate, as SDI encoders do: only the media shows the fault.
    startEncoder(kind, streamKey, undefined, [
      ...replay,
      ...(kind === "srt" ? ["-muxrate", "2M"] : []),
    ]);
    pipelines.push({ id, kind, outputId: output.id });
  }
  for (const { id } of pipelines)
    await api("POST", `/api/pipelines/${id}/outputs/start-all`);
  const flowing = await waitForData(pipelines, 30_000);
  check("the outputs carry data before the video stops", flowing.ok);
  if (!flowing.ok) throw new Error(`no data to begin with: ${flowing.detail}`);

  const healthOf = async ({ id, outputId }) =>
    (await api("GET", "/api/health")).pipelines[id]?.outputs[outputId];
  const inputVerdict = async ({ id }) =>
    (await api("GET", "/api/health")).verdicts.inputs[id];
  const warned = (o) => /Stopped moving forward/.test(o?.warningReason ?? "");
  await Promise.all(
    pipelines.map(async (pipeline) => {
      const { kind, outputId } = pipeline;
      const startedAtMs = (await healthOf(pipeline))?.startedAtMs;
      const warning = await waitFor(
        `${kind} warning`,
        async () => {
          const o = await healthOf(pipeline);
          return warned(o) ? o : null;
        },
        100_000,
      );
      check(
        `the ${kind} output warns while the video is gone, without a restart`,
        !!warning && warning.startedAtMs === startedAtMs,
        warning ? "" : "no warning",
      );
      const inputProblem = await waitFor(
        `${kind} input error`,
        async () => {
          const verdict = await inputVerdict(pipeline);
          return verdict?.status === "error" ? verdict : null;
        },
        30_000,
      );
      check(
        `the ${kind} input turns red while its video is gone`,
        !!inputProblem,
        inputProblem ? inputProblem.issues[0]?.message : "not red",
      );
      const ended = await waitFor(
        `${kind} warning ends`,
        async () =>
          diagnosticsEvents("ffmpeg-warning-ended", outputId, since).find(
            (e) => e.kind === "position",
          ) ?? null,
        90_000,
      );
      check(
        `the ${kind} warning clears when the video is back`,
        ended?.reason === "cleared",
        ended
          ? `after ${Math.round(ended.durationMs / 1000)} s, ${ended.reason}`
          : "still on",
      );
      const recovered = await waitFor(
        `${kind} input good`,
        async () => (await inputVerdict(pipeline))?.status === "good",
        60_000,
      );
      check(`the ${kind} input is good again after that`, !!recovered);
    }),
  );
  const healthyWarnings = diagnosticsEvents(
    "ffmpeg-warning-started",
    undefined,
    since,
  ).filter((e) => e.kind === "position" && healthyIds.includes(e.outputId));
  check(
    "no healthy output got the warning",
    healthyWarnings.length === 0,
    `${healthyWarnings.length}`,
  );
  await checkUntouched("by the other inputs' video stopping", baseline);
}

function slopePerHour(points) {
  // Least-squares slope of value over time, in units per hour.
  const n = points.length;
  const mx = points.reduce((s, p) => s + p.x, 0) / n;
  const my = points.reduce((s, p) => s + p.y, 0) / n;
  const num = points.reduce((s, p) => s + (p.x - mx) * (p.y - my), 0);
  const den = points.reduce((s, p) => s + (p.x - mx) ** 2, 0);
  return den === 0 ? 0 : (num / den) * 3_600_000;
}

async function soak(ctx, minutes) {
  const { healthyIds, destPids, expectedFfmpeg } = ctx;
  const baseline = await baselineOf(healthyIds);
  const csvPath = path.join(WORK, "soak.csv");
  fs.writeFileSync(
    csvPath,
    "elapsed_s,app_rss_mb,srs_rss_mb,dest_rss_mb,ffmpeg_count,ffmpeg_rss_mb,app_fds,healthy_restarted\n",
  );
  const t0 = Date.now();
  const samples = [];
  let worstHealthy = 0;
  let frozenNow = false;
  let nextToggle = t0 + 5 * 60_000;
  console.log(`soak for ${minutes} min; samples in ${csvPath}`);
  while (Date.now() - t0 < minutes * 60_000) {
    if (Date.now() >= nextToggle) {
      frozenNow = !frozenNow;
      process.kill(destPids[1], frozenNow ? "SIGSTOP" : "SIGCONT");
      console.log(`${frozenNow ? "froze" : "thawed"} the frozen destination`);
      nextToggle += 150_000;
    }
    const o = await outputsHealth();
    const s = sample(destPids);
    const bad = restartedHealthy(o, baseline);
    worstHealthy = Math.max(worstHealthy, bad);
    samples.push(s);
    fs.appendFileSync(
      csvPath,
      `${Math.round((s.t - t0) / 1000)},${s.appRssMb},${s.srsRssMb},${s.destRssMb},${s.ffmpegCount},${s.ffmpegRssMb},${s.appFds},${bad}\n`,
    );
    await sleep(30_000);
  }
  if (frozenNow) process.kill(destPids[1], "SIGCONT");

  const warm = samples.filter((s) => s.t - t0 >= 10 * 60_000);
  check(
    "no healthy output restarted or stopped during the soak",
    worstHealthy === 0,
    `worst ${worstHealthy}`,
  );
  check(
    "FFmpeg process count stays bounded",
    Math.max(...samples.map((s) => s.ffmpegCount)) <= expectedFfmpeg + 1,
    `max ${Math.max(...samples.map((s) => s.ffmpegCount))} of ${expectedFfmpeg}`,
  );
  if (warm.length < 20) {
    console.log(
      "SKIP  growth checks need a soak of 20+ minutes (10 min warm-up, then 20 samples)",
    );
    return;
  }
  const growth = (key) =>
    slopePerHour(warm.map((s) => ({ x: s.t, y: s[key] })));
  const app = growth("appRssMb");
  const srs = growth("srsRssMb");
  const fds = growth("appFds");
  check(
    "control-plane memory growth is under 50 MB/h after warm-up",
    app < 50,
    `${app.toFixed(1)} MB/h`,
  );
  check(
    "SRS memory growth is under 50 MB/h after warm-up",
    srs < 50,
    `${srs.toFixed(1)} MB/h`,
  );
  check(
    "control-plane file handles grow by under 20/h after warm-up",
    fds < 20,
    `${fds.toFixed(1)}/h`,
  );
}

// ── main ────────────────────────────────────────────────────────────────────

const scenario = process.argv[2];
const numberArg = (name, fallback) => {
  const idx = process.argv.indexOf(name);
  return idx > 0 ? Number(process.argv[idx + 1]) : fallback;
};
const minutes = numberArg("--minutes", 60);
const burnSeconds = numberArg("--burn-seconds", 90);
const SCENARIOS = [
  "freeze",
  "blackhole",
  "soak",
  "refused",
  "churn",
  "publisher-drop",
  "srs-crash",
  "app-crash",
  "goryu-crash",
  "protocol-move",
  "passphrase-reset",
  "full-restart",
  "srt",
  "video-stops",
  "contention",
];
const FIFTY_OUTPUTS = ["freeze", "blackhole", "soak", "contention"];
if (!SCENARIOS.includes(scenario) || !(minutes > 0) || !(burnSeconds > 0)) {
  console.error(
    `usage: node scripts/test-faults.mjs ${SCENARIOS.join("|")} [--minutes N] [--burn-seconds N]`,
  );
  process.exit(2);
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    cleanup();
    process.exit(130);
  });
}

try {
  const ctx = await setup({
    frozen: ["freeze", "soak"].includes(scenario),
    blackhole: ["blackhole", "soak"].includes(scenario),
    refused: scenario === "refused",
    srt: scenario === "srt",
    healthy: FIFTY_OUTPUTS.includes(scenario)
      ? HEALTHY_OUTPUTS
      : SMALL_HEALTHY_OUTPUTS,
  });
  if (scenario === "freeze") await freeze(ctx);
  else if (scenario === "blackhole") await blackhole(ctx);
  else if (scenario === "soak") await soak(ctx, minutes);
  else if (scenario === "refused") await refused(ctx);
  else if (scenario === "churn") await churn(ctx);
  else if (scenario === "publisher-drop") await publisherDrop(ctx);
  else if (scenario === "srs-crash") await srsCrash(ctx);
  else if (scenario === "app-crash") await appCrash();
  else if (scenario === "goryu-crash") await goryuCrash(ctx);
  else if (scenario === "protocol-move") await protocolMove(ctx);
  else if (scenario === "passphrase-reset") await passphraseReset();
  else if (scenario === "full-restart") await fullRestart();
  else if (scenario === "srt") await srtFaults(ctx);
  else if (scenario === "video-stops") await videoStops(ctx);
  else await contention(ctx, burnSeconds);
} catch (err) {
  console.error(
    `scenario aborted: ${err instanceof Error ? err.message : err}`,
  );
  results.push(false);
} finally {
  cleanup();
}
try {
  if (loggedIn()) await removeSrtPipelines();
} catch (err) {
  console.error(`the scenario's pipelines were not removed: ${err.message}`);
  results.push(false);
}
const failed = results.filter((ok) => !ok).length;
console.log(
  `${results.length - failed}/${results.length} checks passed${skipped > 0 ? `, ${skipped} skipped` : ""}`,
);
process.exit(failed === 0 ? 0 : 1);
