#!/usr/bin/env node
// Backup input acceptance on the isolated test stack (scripts/test-stack.sh): a pipeline with
// backup on, two real encoders on its names (`<key>` and `back_<key>`), real copy outputs and a
// shared encode on the Switcher stream (`swch_<key>`), and the real Switcher between them.
//
//   switch    N manual switches (default 8) both ways between two inputs of one format:
//             every output and the shared encode keep their FFmpeg (same pid, same start
//             time), the Switcher stream is absent from SRS for about a second per switch, and
//             the pipeline log has the switches and no input offline/online lines
//   mismatch  a backup input of another resolution: the Advice shows, a switch is refused
//             until confirmRestart, and the running outputs restart once
//   srt       a backup input of type SRT while main is RTMP: the same, for a protocol mismatch
//   ignored   an encoder on the protocol that is not the input's type, on the on-air input and
//             on the standby one, connecting, leaving and returning: shown and recorded, and
//             nothing restarts
//   auto      automatic switching, with a backup of another resolution, one over SRT and one
//             of both: the main encoder stops, the pipeline switches by itself, every running
//             output restarts once and the stopped one stays stopped (about 5 minutes)
//   drop      the on-air encoder stops and starts again: the Switcher idles (no failure) and
//             runs again when the input publishes; the standby input doing the same raises its alert
//             and restarts nothing
//   crash     the Switcher's FFmpeg is killed while the input is live: only it restarts
//   toggle    backup off and on again: refused while outputs run, and the main encoder keeps its
//             connection to SRS throughout; with backup off the backup encoder stays connected,
//             unread, and its next connection is refused
//   srtswap   both inputs over SRT, so a switch is a swap inside one protocol and restarts nothing:
//             the same checks as `switch` with SRT readers (their stream is absent for about
//             2 s, the cut is mid-GOP), and the first switch after which an output lost its
//             FFmpeg is named (the spike lost every SRT reader once in 56 switches); run it
//             with --switches 20 or more
//   both      a backup input that differs in protocol and in resolution at once: the same, and
//             each running output restarts once, not once for each rule
//   video     the video input, from clips this writes in the media folder in the encoders'
//             format: N/2 round trips main, video (looped), main keep every FFmpeg; a video
//             played once returns to main by itself with no Switcher failure; a video of
//             another resolution is refused until confirmRestart, and the outputs restart once
//             on the switch to it and once on the switch back; a video deleted while on air
//             puts main back, and a switch to it is refused
//   videocrash  the video input failing, on a pipeline with both inputs over SRT (where a damaged
//             .mp4 fails at the damage): a damaged file gives way to main once it keeps failing,
//             with a warning; a killed Switcher resumes the video where it stopped; with no
//             encoder live and Goryu down for 12 s, the video is not left and plays again
//
// Usage:  scripts/test-stack.sh start
//         node scripts/test-switch.mjs [switch|mismatch|ignored|srt|srtswap|both|drop|crash|toggle|video|videocrash|auto|all] [--switches N]
//         scripts/test-stack.sh stop
//
// The stack's own pipeline 1 is left alone; this creates its own. Exits 1 if a check fails, 2 if the setup never comes up.

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  api,
  check,
  diagnosticsEvents,
  login,
  results,
  sleep,
  waitFor,
} from "./scenario-harness.mjs";
import { PORTS, srtPassphrase, WORK } from "./stack-env.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const FFMPEG = path.join(REPO, "objs/ffmpeg");
const SRS_API = `http://127.0.0.1:${PORTS.API_PORT}`;
const RTMP = `rtmp://127.0.0.1:${PORTS.RTMP_PORT}`;
const SRT = `srt://127.0.0.1:${PORTS.SRT_PORT}`;
const GORYU_STATUS = `http://127.0.0.1:${PORTS.GORYU_STATUS_PORT}/status`;
const POLL_WAIT_MS = 6000;

const args = process.argv.slice(2);
const scenario =
  args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--switches") ??
  "all";
const switchesAt = args.indexOf("--switches");
const switches = switchesAt >= 0 ? Number(args[switchesAt + 1]) : 8;

// ── processes: the encoders ─────────────────────────────────────────────────

const encoders = new Set();

// An encoder publishing a test pattern to `name` on the stack. Same settings but the
// pattern, size and protocol, so two of them match unless a test says otherwise.
function encoder(name, { size = "640x360", pattern = "testsrc", srt = false }) {
  const target = srt
    ? `${SRT}?streamid=${name}&passphrase=${srtPassphrase()}&pbkeylen=16`
    : `${RTMP}/live/${name}`;
  const proc = spawn(
    FFMPEG,
    [
      "-nostats",
      "-loglevel",
      "warning",
      "-re",
      "-f",
      "lavfi",
      "-i",
      `${pattern}=size=${size}:rate=25`,
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-tune",
      "zerolatency",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "50",
      "-keyint_min",
      "50",
      "-sc_threshold",
      "0",
      "-b:v",
      "800k",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-ac",
      "2",
      "-f",
      srt ? "mpegts" : "flv",
      target,
    ],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  encoders.add(proc);
  proc.once("exit", () => encoders.delete(proc));
  return proc;
}

// Ends an encoder and waits for the health poll to see its input gone.
async function stopEncoder(proc) {
  if (proc.exitCode === null) {
    const exited = new Promise((resolve) => proc.once("exit", resolve));
    proc.kill("SIGTERM");
    await exited;
  }
  await sleep(POLL_WAIT_MS);
}

// While it exists every output runs the real FFmpeg (scripts/test-stack.sh). A second run at the
// same time, on a pipeline of its own, leaves it to the first.
const REAL_OUTPUTS = path.join(WORK, "real-outputs");
const ownsRealOutputs = !fs.existsSync(REAL_OUTPUTS);

function stopEverything() {
  for (const proc of encoders) proc.kill("SIGKILL");
  if (ownsRealOutputs) fs.rmSync(REAL_OUTPUTS, { force: true });
}
process.on("exit", stopEverything);
process.on("SIGINT", () => process.exit(130));

// ── what the stack shows ────────────────────────────────────────────────────

let pipelineId = 0;
let streamKey = "";
// Whether the backup input's type is SRT, as last set.
let backupSrt = false;

async function pipelineHealth() {
  const { body } = await api("GET", "/api/health");
  return body.pipelines[String(pipelineId)];
}

// Each output's FFmpeg (pid and start time), shared encodes included.
function outputSnapshot(health) {
  return Object.fromEntries(
    Object.entries({ ...health.outputs, ...health.sharedEncodes }).map(
      ([id, o]) => [
        id,
        { pid: o.pid, startedAtMs: o.startedAtMs, status: o.status },
      ],
    ),
  );
}

function sameFfmpegs(before, after) {
  return Object.keys(before).every(
    (id) =>
      after[id]?.pid === before[id].pid &&
      after[id]?.startedAtMs === before[id].startedAtMs &&
      after[id]?.status === "running",
  );
}

async function settled(to) {
  return waitFor(
    async () => {
      const h = await pipelineHealth();
      const s = h.switcher;
      return s?.input === to &&
        s.state === "running" &&
        h.input.connected &&
        Object.values(h.outputs).every((o) => o.status === "running")
        ? h
        : null;
    },
    30_000,
    500,
  );
}

// Every output running. After a restart that rebuilds a shared encode its readers wait for it
// (status "stopped", state "waiting") and start again a few seconds later, so a check that wants
// them running waits for that instead of sampling once.
async function allRunning(timeoutMs = 40_000) {
  return waitFor(
    async () => {
      const h = await pipelineHealth();
      return Object.values(h.outputs).every((o) => o.status === "running")
        ? h
        : null;
    },
    timeoutMs,
    500,
  );
}

// The names published now on the server of a protocol: Goryu has the SRT streams, SRS the RTMP ones.
async function liveNames(srt) {
  const res = await fetch(srt ? GORYU_STATUS : `${SRS_API}/api/v1/streams/`, {
    signal: AbortSignal.timeout(2000),
  });
  const body = await res.json();
  return srt
    ? body.streamStates.filter((s) => s.inputActive).map((s) => s.streamId)
    : body.streams.filter((s) => s.publish?.active).map((s) => s.name);
}

// How long the Switcher stream was absent from its server, each time (ms), sampled every 50 ms.
function watchSwitcherStream(srt) {
  const gaps = [];
  let absentSince = null;
  let stopped = false;
  const done = (async () => {
    while (!stopped) {
      try {
        const live = (await liveNames(srt)).includes(`swch_${streamKey}`);
        if (!live && absentSince === null) absentSince = Date.now();
        if (live && absentSince !== null) {
          gaps.push(Date.now() - absentSince);
          absentSince = null;
        }
      } catch {
        /* server busy: skip a sample */
      }
      await sleep(50);
    }
  })();
  return {
    gaps,
    async stop() {
      stopped = true;
      await done;
    },
  };
}

// ── set up ──────────────────────────────────────────────────────────────────

async function setUp({ srt = false } = {}) {
  await login();
  const created = await api("POST", "/api/pipelines", {
    name: `Switch_Test${srt ? "_SRT" : ""}_${Date.now() % 100000}`,
    mainType: srt ? "srt" : "rtmp",
    backup: true,
  });
  backupSrt = srt;
  pipelineId = created.body.id;
  streamKey = created.body.streamKey;
  // Every output runs the real FFmpeg and reads the Switcher stream (the shim discards its output).
  fs.writeFileSync(REAL_OUTPUTS, "");
  for (const [i, videoEncoding] of [
    "copy",
    "copy",
    "copy",
    "720p",
    "720p",
  ].entries()) {
    await api("POST", `/api/pipelines/${pipelineId}/outputs`, {
      name: `Out_${i + 1}`,
      url: `rtmp://192.0.2.10/live/switch${i + 1}`,
      videoEncoding,
    });
  }
  const main = encoder(streamKey, { pattern: "testsrc", srt });
  const backup = encoder(`back_${streamKey}`, { pattern: "testsrc2", srt });
  const live = await waitFor(async () => {
    const h = await pipelineHealth();
    return h?.switcher?.state === "running" && h.input.connected ? h : null;
  }, 60_000);
  check(
    "the Switcher starts on the main input and the pipeline is live",
    !!live,
  );
  await api("POST", `/api/pipelines/${pipelineId}/outputs/start-all`);
  const running = await waitFor(async () => {
    const h = await pipelineHealth();
    const outs = Object.values(h.outputs);
    return outs.length >= 5 && outs.every((o) => o.status === "running")
      ? h
      : null;
  }, 60_000);
  check(
    "every output and the shared encode run on the Switcher stream",
    !!running,
    running
      ? `${Object.keys(running.outputs).length} FFmpegs`
      : "outputs did not all start",
  );
  if (!live || !running) {
    // Every later check would fail for this reason alone, so say so and stop. An RTMP input that
    // SRS accepts but serves no media for is a known SRS fault (fail-reports/2026-11-30-srs-...):
    // run it again.
    console.log(
      "SETUP FAILED: the pipeline never went live with its outputs running (ffprobe timeouts in the " +
        "diagnostics mean SRS served no media for an input, a known fault); run it again",
    );
    process.exit(2);
  }
  await sleep(10_000);
  return { main, backup };
}

// ── scenarios ───────────────────────────────────────────────────────────────

// N switches both ways between two inputs of one protocol and format. `maxGapMs` is what the
// Switcher stream may be absent at a switch (SRT: about 2 s, with no GOP cache).
async function scenarioSwitch({
  label = "one format",
  maxGapMs = 3000,
  srt = false,
} = {}) {
  console.log(`\n== ${switches} switches between inputs of ${label} ==`);
  const since = Date.now();
  const before = outputSnapshot(await pipelineHealth());
  const watcher = watchSwitcherStream(srt);
  let to = "backup";
  let failedSwitches = 0;
  let firstLost = 0;
  for (let i = 1; i <= switches; i++) {
    const res = await api(
      "POST",
      `/api/pipelines/${pipelineId}/switch`,
      { to },
      [409],
    );
    if (res.status !== 200 || res.body.outputsRestart) failedSwitches++;
    if (!(await settled(to))) failedSwitches++;
    await sleep(POLL_WAIT_MS);
    if (
      !firstLost &&
      !sameFfmpegs(before, outputSnapshot(await pipelineHealth()))
    )
      firstLost = i;
    to = to === "backup" ? "main" : "backup";
  }
  await watcher.stop();
  const health = await pipelineHealth();
  const after = outputSnapshot(health);
  check(
    `${switches} switches answered 200 with no output restart, and each settled`,
    failedSwitches === 0,
    `${failedSwitches} failed`,
  );
  check(
    `the on-air input is ${srt ? "SRT" : "RTMP"}`,
    health.input.isSrt === srt,
    `isSrt ${health.input.isSrt}`,
  );
  check(
    "every output and the shared encode kept the same FFmpeg",
    sameFfmpegs(before, after),
    firstLost
      ? `an output lost its FFmpeg at switch ${firstLost}`
      : `${Object.keys(before).length} FFmpegs`,
  );
  const gaps = watcher.gaps;
  console.log(
    `     Switcher stream absent per switch (ms): ${gaps.join(", ")}`,
  );
  check(
    `the Switcher stream was absent only briefly at each switch (max under ${maxGapMs / 1000} s)`,
    gaps.length > 0 && Math.max(...gaps) < maxGapMs,
    gaps.length ? `max ${Math.max(...gaps)} ms` : "no gap seen",
  );
  const logs = (await api("GET", `/api/pipelines/${pipelineId}/logs`)).body;
  const count = (event) => logs.filter((l) => l.event === event).length;
  check(
    "the pipeline log records each switch",
    count("switched") === switches,
    `${count("switched")} switched`,
  );
  check(
    "the input never went offline and came back",
    count("offline") === 0 && count("online") <= 1,
    `${count("offline")} offline, ${count("online")} online`,
  );
  const exits = diagnosticsEvents("ffmpeg-exited", since).filter(
    (e) => e.pipelineId === pipelineId || Object.hasOwn(before, e.outputId),
  );
  check("no output FFmpeg exited", exits.length === 0, `${exits.length} exits`);
  check(
    "the Switcher never failed",
    health.switcher.failures === 0,
    `${health.switcher.starts} processes started`,
  );
  const history = (
    await api("GET", `/api/pipelines/${pipelineId}/switcher/history`)
  ).body.history;
  check(
    "the Switcher History holds the switches",
    history.some((e) => e.message.startsWith("Switched from")),
    `${history.length} entries`,
  );
}

// Switch to the backup input with outputs running, which restarts them: refused without
// confirmRestart, accepted with it, the outputs restarted once.
async function mismatchSwitch(label, advicePattern) {
  // The format part of the advice waits for the other input's probe.
  const advice = await waitFor(async () => {
    const text = (await pipelineHealth()).inputMismatch ?? "";
    return advicePattern.test(text) ? text : null;
  }, 40_000);
  check(
    `${label}: the pipeline shows the Advice`,
    !!advice,
    advice ?? "no matching advice",
  );
  const before = outputSnapshot(await pipelineHealth());
  const since = Date.now();
  const refused = await api(
    "POST",
    `/api/pipelines/${pipelineId}/switch`,
    { to: "backup" },
    [409],
  );
  check(
    `${label}: the switch is refused until confirmed`,
    refused.status === 409 &&
      refused.body.reason === "needs-confirmation" &&
      refused.body.outputsRestart === true,
    refused.body?.reason,
  );
  check(
    `${label}: nothing changed while it was refused`,
    (await pipelineHealth()).switcher.input === "main",
  );
  const done = await api("POST", `/api/pipelines/${pipelineId}/switch`, {
    to: "backup",
    confirmRestart: true,
  });
  check(
    `${label}: the confirmed switch says outputs restart`,
    done.status === 200 && done.body.outputsRestart === true,
  );
  const settledHealth = await settled("backup");
  check(
    `${label}: the backup input is on air and every output runs`,
    !!settledHealth,
  );
  // The restart waits for the Switcher to carry the new input, so for a later health poll; then
  // two more polls, in which nothing may restart a second time.
  const ids = Object.keys(before);
  await waitFor(async () => {
    const now = outputSnapshot(await pipelineHealth());
    return ids.every((id) => now[id]?.pid && now[id].pid !== before[id].pid);
  }, 40_000);
  await sleep(POLL_WAIT_MS * 2);
  await allRunning();
  const after = outputSnapshot(await pipelineHealth());
  const restarted = ids.filter((id) => after[id]?.pid !== before[id].pid);
  const startsByOutput = {};
  // Every Job logs ffmpeg-started; the Switcher's and the shared encode's have no outputId.
  for (const e of diagnosticsEvents("ffmpeg-started", since)) {
    if (!Object.hasOwn(before, e.outputId)) continue;
    startsByOutput[e.outputId] = (startsByOutput[e.outputId] ?? 0) + 1;
  }
  const maxStarts = Math.max(0, ...Object.values(startsByOutput));
  console.log(
    `     FFmpegs restarted: ${restarted.length} of ${ids.length}; starts per output: ${JSON.stringify(startsByOutput)}`,
  );
  check(
    `${label}: the running outputs restarted, each once`,
    restarted.length === ids.length && maxStarts === 1,
    `max ${maxStarts} starts`,
  );
  check(
    `${label}: every output runs again`,
    Object.values(after).every((o) => o.status === "running"),
  );
}

// Main on air again, whatever the inputs: confirmed, since they may differ.
async function returnToMain() {
  const before = outputSnapshot(await pipelineHealth());
  const { body } = await api("POST", `/api/pipelines/${pipelineId}/switch`, {
    to: "main",
    confirmRestart: true,
  });
  await settled("main");
  // Inputs that differ restart the outputs, a few seconds after the Switcher has settled. A
  // scenario that compares FFmpegs must not start from the ones about to go.
  if (body.outputsRestart) {
    const ids = Object.keys(before).filter((id) => before[id].pid);
    const restarted = await waitFor(async () => {
      const now = outputSnapshot(await pipelineHealth());
      return ids.every(
        (id) =>
          now[id]?.status === "running" &&
          (now[id].pid !== before[id].pid ||
            now[id].startedAtMs !== before[id].startedAtMs),
      );
    }, 60_000);
    if (!restarted)
      check("back on main, every output restarted and runs again", false);
  }
  await sleep(POLL_WAIT_MS);
}

// Changes the backup input's type, which needs the outputs stopped, and runs them again.
async function setBackupType(srt) {
  const save = () =>
    api(
      "POST",
      `/api/pipelines/${pipelineId}`,
      { backupType: srt ? "srt" : "rtmp" },
      [409],
    );
  check(
    "a change of the input type is refused while outputs run",
    (await save()).status === 409,
  );
  await api("POST", `/api/pipelines/${pipelineId}/outputs/stop-all`);
  // A shared encode stops just after its last output.
  const saved = await waitFor(
    async () => (await save()).status === 200,
    60_000,
    2000,
  );
  check("it is saved once they are stopped", !!saved);
  backupSrt = srt;
  await api("POST", `/api/pipelines/${pipelineId}/outputs/start-all`);
  check("the outputs run again on the main input", !!(await allRunning()));
}

async function scenarioIgnored(backup) {
  console.log("\n== encoders on the protocol that is not the input's type ==");
  await returnToMain();
  const since = Date.now();
  const before = outputSnapshot(await allRunning());
  const issueOf = async (input) => {
    const { body } = await api("GET", "/api/health");
    const verdict = body.verdicts.backupInputs[pipelineId][input];
    return verdict.issues.find((i) => i.code === "ignored-publisher");
  };
  const shows = (input, severity) =>
    waitFor(
      async () => ((await issueOf(input))?.severity ?? null) === severity,
      20_000,
    );
  const say = async (input) => (await issueOf(input))?.message ?? "nothing";

  const onMain = () => encoder(streamKey, { pattern: "smptebars", srt: true });
  let stray = onMain();
  check(
    "beside the on-air encoder it is a warning",
    !!(await shows("main", "warning")),
    await say("main"),
  );
  await stopEncoder(stray);
  check("which ends when it leaves", !!(await shows("main", null)));
  stray = onMain();
  check("and returns with it", !!(await shows("main", "warning")));
  await stopEncoder(stray);

  await stopEncoder(backup);
  stray = encoder(`back_${streamKey}`, {
    pattern: "smptebars",
    srt: !backupSrt,
  });
  check(
    "alone on the standby input it is an error of that input",
    !!(await shows("backup", "error")),
    await say("backup"),
  );
  check(
    "which does not become live, so there is nothing to switch to",
    (await pipelineHealth()).inputs.backup.input.connected === false,
  );
  await stopEncoder(stray);
  const again = encoder(`back_${streamKey}`, {
    pattern: "testsrc2",
    srt: backupSrt,
  });
  await sleep(POLL_WAIT_MS * 2);
  const health = await pipelineHealth();
  check(
    "every output and the shared encode kept the same FFmpeg",
    sameFfmpegs(before, outputSnapshot(health)) && !health.input.isSrt,
  );
  const count = (event) =>
    diagnosticsEvents(event, since).filter((e) => e.pipelineId === pipelineId)
      .length;
  check(
    "each episode is one start and one end in the diagnostics",
    count("ignored-publisher-started") === 3 &&
      count("ignored-publisher-ended") === 3,
    `${count("ignored-publisher-started")} started, ${count("ignored-publisher-ended")} ended`,
  );
  return again;
}

async function scenarioMismatch(backup) {
  console.log("\n== backup input of another resolution ==");
  await returnToMain();
  await stopEncoder(backup);
  const other = encoder(`back_${streamKey}`, {
    size: "320x180",
    pattern: "testsrc2",
    srt: backupSrt,
  });
  await mismatchSwitch("format mismatch", /differ in format/);
  return other;
}

async function scenarioSrt(backup) {
  console.log("\n== backup input over SRT while main is RTMP ==");
  await returnToMain();
  await stopEncoder(backup);
  if (!backupSrt) await setBackupType(true);
  const other = encoder(`back_${streamKey}`, {
    pattern: "testsrc2",
    srt: true,
  });
  await mismatchSwitch("protocol mismatch", /differ in protocol/);
  // And back to the RTMP main input: the protocol changes the other way.
  const since = Date.now();
  await returnToMain();
  const health = (await allRunning()) ?? (await pipelineHealth());
  const starts = diagnosticsEvents("ffmpeg-started", since).length;
  check(
    "protocol mismatch: switching back to RTMP leaves every output running",
    Object.values(health.outputs).every((o) => o.status === "running") &&
      !health.input.isSrt,
    `${starts} FFmpeg starts; outputs ${Object.values(health.outputs)
      .map((o) => o.status)
      .join(",")}; isSrt ${health.input.isSrt}`,
  );
  return other;
}

async function scenarioBoth(backup) {
  console.log("\n== backup input over SRT and of another resolution ==");
  await returnToMain();
  await stopEncoder(backup);
  if (!backupSrt) await setBackupType(true);
  const other = encoder(`back_${streamKey}`, {
    size: "320x180",
    pattern: "testsrc2",
    srt: true,
  });
  await mismatchSwitch(
    "protocol and format mismatch",
    /differ in protocol .* and format/,
  );
  return other;
}

// Automatic switching from a main input that stops to a backup that differs: nobody confirms,
// each running output restarts once and a stopped one is left alone.
async function scenarioAuto(main, backup) {
  const name = `Switch_Test_${pipelineId}`;
  const setAuto = (backupType) =>
    api(
      "POST",
      `/api/pipelines/${pipelineId}`,
      { name, autoSwitch: true, backupType },
      [409],
    );
  let other = backup;
  for (const [label, options, pattern] of [
    ["format", { size: "320x180" }, /differ in format/],
    ["protocol", { srt: true }, /differ in protocol/],
    [
      "protocol and format",
      { srt: true, size: "320x180" },
      /differ in protocol .* and format/,
    ],
  ]) {
    console.log(`\n== automatic switch, ${label} difference ==`);
    await returnToMain();
    await stopEncoder(other);
    other = encoder(`back_${streamKey}`, { pattern: "testsrc2", ...options });
    // The setting changes only with no output in use; a shared encode stops just after its last.
    await api("POST", `/api/pipelines/${pipelineId}/outputs/stop-all`);
    check(
      "automatic switching is turned on",
      !!(await waitFor(
        async () =>
          (await setAuto(options.srt ? "srt" : "rtmp")).status === 200,
        60_000,
        2000,
      )),
    );
    await api("POST", `/api/pipelines/${pipelineId}/outputs/start-all`);
    const stoppedId = Object.keys((await pipelineHealth()).outputs)[0];
    await api("POST", `/api/pipelines/${pipelineId}/outputs/${stoppedId}/stop`);
    const advised = await waitFor(async () => {
      const h = await pipelineHealth();
      return pattern.test(h.inputMismatch ?? "") ? h : null;
    }, 40_000);
    check(`${label}: the pipeline shows the Advice`, !!advised);
    const running = Object.keys((await pipelineHealth()).outputs).filter(
      (id) => id !== stoppedId,
    );
    await waitFor(async () => {
      const h = await pipelineHealth();
      return running.every((id) => h.outputs[id].status === "running");
    }, 40_000);
    const before = outputSnapshot(await pipelineHealth());
    const since = Date.now();
    main.kill("SIGTERM");
    const switched = await waitFor(
      async () => (await pipelineHealth()).switcher.input === "backup",
      60_000,
    );
    check(`${label}: the pipeline switched by itself`, !!switched);
    await waitFor(async () => {
      const now = outputSnapshot(await pipelineHealth());
      return running.every(
        (id) => now[id].pid && now[id].pid !== before[id].pid,
      );
    }, 60_000);
    await sleep(POLL_WAIT_MS * 3);
    const health = await pipelineHealth();
    const starts = {};
    for (const e of diagnosticsEvents("ffmpeg-started", since)) {
      if (!Object.hasOwn(before, e.outputId)) continue;
      starts[e.outputId] = (starts[e.outputId] ?? 0) + 1;
    }
    console.log(`     starts per output: ${JSON.stringify(starts)}`);
    check(
      `${label}: each running output restarted exactly once`,
      running.every((id) => starts[id] === 1),
    );
    check(
      `${label}: every running output runs again`,
      running.every((id) => health.outputs[id].status === "running"),
    );
    check(
      `${label}: the stopped output stayed stopped`,
      health.outputs[stoppedId].status === "stopped" && !starts[stoppedId],
      health.outputs[stoppedId].status,
    );
    const logs = (await api("GET", `/api/pipelines/${pipelineId}/logs`)).body;
    const line = logs.find(
      (l) => l.event === "switched_auto" && l.ts >= since,
    )?.message;
    check(
      `${label}: the pipeline log says the outputs restart and why`,
      /outputs restart/.test(line ?? "") && pattern.test(line ?? ""),
      line,
    );
    main = encoder(streamKey, { pattern: "testsrc" });
    await sleep(POLL_WAIT_MS * 2);
    check(
      `${label}: the returning main input is not switched back to`,
      (await pipelineHealth()).switcher.input === "backup",
    );
  }
}

// The on-air encoder goes away: FFmpeg of the Switcher ends with its input, which is the input
// leaving and no failure of the Switcher.
async function scenarioDrop(main) {
  console.log("\n== the on-air input drops and comes back ==");
  await returnToMain();
  await stopEncoder(main);
  // FFmpeg ends with its input, or is stopped by the poll that sees the input gone; either
  // way the Switcher is idle, the input is reported down and nothing failed.
  const dropped = await waitFor(async () => {
    const h = await pipelineHealth();
    return h.switcher.state === "idle" && !h.input.connected ? h : null;
  }, 30_000);
  check(
    "the Switcher is idle, not failing, and the input is reported down",
    !!dropped && dropped.switcher.failures === 0,
    dropped ? `${dropped.switcher.failures} failures` : "never went idle",
  );
  const again = encoder(streamKey, { pattern: "testsrc" });
  const back = await settled("main");
  check(
    "the Switcher runs again, with no failure streak, once the input publishes",
    !!back && back.switcher.failures === 0,
    back ? `${back.switcher.starts} processes started` : "did not settle",
  );
  return again;
}

// The standby encoder goes away and returns: nothing happens to what is on air.
async function scenarioStandby(backup) {
  console.log("\n== the standby input drops and comes back ==");
  await returnToMain();
  const before = outputSnapshot(await allRunning());
  const { pid } = (await pipelineHealth()).switcher;
  const droppedAlert = (h) =>
    h.alerts.find((alert) => alert.code === "standby-input-dropped");
  await stopEncoder(backup);
  const raised = await waitFor(
    async () => droppedAlert(await pipelineHealth()),
    20_000,
  );
  check(
    "the pipeline has an error alert that the standby input stopped",
    raised?.severity === "error",
    raised?.message ?? "no alert",
  );
  const again = encoder(`back_${streamKey}`, {
    pattern: "testsrc2",
    srt: backupSrt,
  });
  await sleep(POLL_WAIT_MS * 2);
  const health = await pipelineHealth();
  check(
    "the alert ends once the standby input publishes again",
    !droppedAlert(health),
  );
  check(
    "the standby input dropping and returning restarted nothing",
    sameFfmpegs(before, outputSnapshot(health)) && health.switcher.pid === pid,
  );
  return again;
}

async function scenarioCrash() {
  console.log(
    "\n== the Switcher's FFmpeg is killed while the input is live ==",
  );
  await returnToMain();
  const before = outputSnapshot(await allRunning());
  const { pid } = (await pipelineHealth()).switcher;
  const since = Date.now();
  process.kill(pid, "SIGKILL");
  const back = await waitFor(async () => {
    const h = await pipelineHealth();
    return h.switcher.pid && h.switcher.pid !== pid && h.input.connected
      ? h
      : null;
  }, 30_000);
  check("a new Switcher process runs", !!back, `pid ${pid} killed`);
  await sleep(POLL_WAIT_MS * 2);
  check(
    "every output and the shared encode kept the same FFmpeg",
    sameFfmpegs(before, outputSnapshot(await pipelineHealth())),
  );
  const logs = (await api("GET", `/api/pipelines/${pipelineId}/logs`)).body;
  check(
    "the input was never reported offline",
    !logs.some((l) => l.event === "offline" && l.ts >= since),
  );
}

// A published RTMP stream as SRS lists it: `publish.cid` numbers the connection publishing it,
// `clients` counts that one and every reader.
async function rtmpStream(name) {
  const res = await fetch(`${SRS_API}/api/v1/streams/`);
  const { streams } = await res.json();
  return streams.find((s) => s.name === name && s.publish?.active);
}

async function scenarioToggle(backup) {
  console.log("\n== backup off and on again ==");
  await returnToMain();
  const publisher = (await rtmpStream(streamKey))?.publish.cid;
  const name = `Switch_Test_${pipelineId}`;
  const set = (on) =>
    api("POST", `/api/pipelines/${pipelineId}`, { name, backup: on }, [409]);
  check(
    "turning backup off is refused while outputs run",
    (await set(false)).status === 409,
  );
  await api("POST", `/api/pipelines/${pipelineId}/outputs/stop-all`);
  // A shared encode stops just after its last output.
  const off = await waitFor(
    async () => (await set(false)).status === 200,
    60_000,
    2000,
  );
  check("it is turned off once they are stopped", !!off);
  await sleep(POLL_WAIT_MS);
  const unread = await rtmpStream(`back_${streamKey}`);
  check(
    "the backup encoder stays connected, and nothing reads it",
    backup.exitCode === null && unread?.clients === 1,
    unread ? `${unread.clients} clients` : "not published",
  );
  await stopEncoder(backup);
  const refused = encoder(`back_${streamKey}`, { pattern: "testsrc2" });
  check(
    "its next connection is refused",
    !!(await waitFor(() => refused.exitCode !== null, 15_000)),
  );
  await api("POST", `/api/pipelines/${pipelineId}/outputs/start-all`);
  const direct = await allRunning();
  check(
    "the outputs run on the main input itself",
    !!direct && !direct.switcher && direct.input.connected,
  );
  await api("POST", `/api/pipelines/${pipelineId}/outputs/stop-all`);
  const on = await waitFor(
    async () => (await set(true)).status === 200,
    60_000,
    2000,
  );
  await api("POST", `/api/pipelines/${pipelineId}/outputs/start-all`);
  check(
    "with backup on again the outputs run on the Switcher",
    !!on && !!(await settled("main")),
  );
  check(
    "the main encoder kept its connection throughout",
    !!publisher && (await rtmpStream(streamKey))?.publish.cid === publisher,
  );
  // The later scenarios of `all` start from a publishing backup encoder.
  const again = encoder(`back_${streamKey}`, { pattern: "testsrc2" });
  check(
    "with backup on the backup encoder is accepted again",
    !!(await waitFor(
      async () => (await pipelineHealth()).inputs.backup.input.connected,
      20_000,
    )),
  );
  return again;
}

// ── the video input ─────────────────────────────────────────────────────────

const MEDIA = path.join(WORK, "media");

// A clip in the media folder, in the encoders' format unless `size` says otherwise.
async function writeClip(name, { seconds, size = "640x360" }) {
  fs.mkdirSync(MEDIA, { recursive: true });
  const proc = spawn(
    FFMPEG,
    [
      "-nostats",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=${size}:rate=25:duration=${seconds}`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=880:sample_rate=48000:duration=${seconds}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-tune",
      "zerolatency",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "50",
      "-b:v",
      "800k",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-ac",
      "2",
      "-movflags",
      "+faststart",
      path.join(MEDIA, name),
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const code = await new Promise((resolve) => proc.once("exit", resolve));
  if (code !== 0) throw new Error(`could not write the clip ${name}`);
}

async function setVideo(video, videoMode = "loop", videoStartSec = 0) {
  return api(
    "POST",
    `/api/pipelines/${pipelineId}`,
    { video, videoMode, videoStartSec },
    [409],
  );
}

// The health poll has probed the chosen video: no longer missing, and compared with main.
async function videoProbed(mismatch) {
  return waitFor(
    async () => {
      const h = await pipelineHealth();
      return !h.videoMissing && (h.videoMismatch !== null) === mismatch
        ? h
        : null;
    },
    30_000,
    1000,
  );
}

// The Switcher carries `to` with every output running.
async function carries(to, timeoutMs = 30_000) {
  return waitFor(
    async () => {
      const h = await pipelineHealth();
      return h.switcher?.input === to &&
        h.switcher.state === "running" &&
        Object.values(h.outputs).every((o) => o.status === "running")
        ? h
        : null;
    },
    timeoutMs,
    500,
  );
}

async function switcherHistory() {
  return (await api("GET", `/api/pipelines/${pipelineId}/switcher/history`))
    .body.history;
}

async function scenarioVideo() {
  await returnToMain();
  await writeClip("slate.mp4", { seconds: 20 });
  await writeClip("short.mp4", { seconds: 8 });
  await writeClip("big.mp4", { seconds: 20, size: "1280x720" });

  const rounds = Math.max(1, Math.floor(switches / 2));
  console.log(`\n== ${rounds} round trips main, video (looped), main ==`);
  check(
    "the looped video is saved",
    (await setVideo("slate.mp4")).status === 200,
  );
  check(
    "the video is probed and matches the main input",
    !!(await videoProbed(false)),
  );
  let since = Date.now();
  const before = outputSnapshot(await allRunning());
  const watcher = watchSwitcherStream(false);
  let failed = 0;
  const onVideoMs = [];
  for (let i = 0; i < rounds; i++) {
    for (const to of ["video", "main"]) {
      const asked = Date.now();
      const res = await api(
        "POST",
        `/api/pipelines/${pipelineId}/switch`,
        { to },
        [409],
      );
      if (res.status !== 200 || res.body.outputsRestart) failed++;
      if (!(await carries(to))) failed++;
      if (to === "video") onVideoMs.push(Date.now() - asked);
      // Longer than the 20 s clip on the first trip, so the loop wraps once.
      await sleep(i === 0 && to === "video" ? 25_000 : POLL_WAIT_MS);
    }
  }
  await watcher.stop();
  let health = await pipelineHealth();
  check(
    `${rounds * 2} switches answered 200 with no output restart, and each settled`,
    failed === 0,
    `${failed} failed`,
  );
  console.log(
    `     time to carry the video (ms): ${onVideoMs.join(", ")}; Switcher stream absent per switch (ms): ${watcher.gaps.join(", ")}`,
  );
  check(
    "every output and the shared encode kept the same FFmpeg",
    sameFfmpegs(before, outputSnapshot(health)),
    `${Object.keys(before).length} FFmpegs`,
  );
  check(
    "the Switcher stream was absent only briefly at each switch (max under 3 s)",
    watcher.gaps.length > 0 && Math.max(...watcher.gaps) < 3000,
    watcher.gaps.length ? `max ${Math.max(...watcher.gaps)} ms` : "no gap seen",
  );
  const exits = diagnosticsEvents("ffmpeg-exited", since).filter((e) =>
    Object.hasOwn(before, e.outputId),
  );
  check("no output FFmpeg exited", exits.length === 0, `${exits.length} exits`);
  check(
    "the Switcher never failed, and the looped video wrapped without a restart",
    health.switcher.failures === 0,
    `${health.switcher.starts} processes started`,
  );

  console.log("\n== a video played once, from 00:00:02 ==");
  check(
    "play once is saved",
    (await setVideo("short.mp4", "once", 2)).status === 200,
  );
  await videoProbed(false);
  since = Date.now();
  const startsBefore = (await pipelineHealth()).switcher.starts;
  await api("POST", `/api/pipelines/${pipelineId}/switch`, { to: "video" });
  const played = !!(await carries("video"));
  const back = await waitFor(
    async () => {
      const h = await pipelineHealth();
      return h.switcher?.input === "main" && h.switcher.state === "running"
        ? h
        : null;
    },
    30_000,
    250,
  );
  check(
    "the video plays, then main is back on air by itself",
    played && !!back,
    back ? `${Date.now() - since} ms after the switch` : "still on video",
  );
  await sleep(POLL_WAIT_MS);
  health = await pipelineHealth();
  const ended = (await switcherHistory()).find((e) =>
    e.message.includes("played to its end"),
  );
  check(
    "History has the end of the video, and no Switcher failure",
    !!ended && health.switcher.failures === 0,
    ended?.message ?? "no entry",
  );
  check(
    "every output and the shared encode kept the same FFmpeg",
    sameFfmpegs(before, outputSnapshot(health)),
    `${health.switcher.starts - startsBefore} Switcher processes started`,
  );

  console.log("\n== a video of another resolution ==");
  await setVideo("big.mp4");
  const mismatch = await videoProbed(true);
  check("the mismatch is shown", !!mismatch, mismatch?.videoMismatch ?? "none");
  const refused = await api(
    "POST",
    `/api/pipelines/${pipelineId}/switch`,
    { to: "video" },
    [409],
  );
  check(
    "the switch is refused until confirmed",
    refused.status === 409 && refused.body.reason === "needs-confirmation",
    refused.body?.error,
  );
  const ids = Object.keys(before);
  const restartedFrom = async (from) =>
    waitFor(
      async () => {
        const now = outputSnapshot(await pipelineHealth());
        return ids.every(
          (id) => now[id]?.status === "running" && now[id].pid !== from[id].pid,
        )
          ? now
          : null;
      },
      60_000,
      1000,
    );
  const confirmed = await api("POST", `/api/pipelines/${pipelineId}/switch`, {
    to: "video",
    confirmRestart: true,
  });
  const onBig = confirmed.status === 200 && (await restartedFrom(before));
  check("confirmed, every output restarts on the video", !!onBig);
  const backFromBig = await api(
    "POST",
    `/api/pipelines/${pipelineId}/switch`,
    { to: "main" },
    [409],
  );
  check(
    "the switch back is refused until confirmed too",
    backFromBig.status === 409 &&
      backFromBig.body.reason === "needs-confirmation",
  );
  await api("POST", `/api/pipelines/${pipelineId}/switch`, {
    to: "main",
    confirmRestart: true,
  });
  const onMain = onBig && (await restartedFrom(onBig));
  check("confirmed, every output restarts on main", !!onMain);

  console.log("\n== the video deleted while on air ==");
  await setVideo("slate.mp4");
  await videoProbed(false);
  await allRunning();
  await api("POST", `/api/pipelines/${pipelineId}/switch`, { to: "video" });
  await carries("video");
  since = Date.now();
  fs.rmSync(path.join(MEDIA, "slate.mp4"));
  const left = await waitFor(
    async () => {
      const h = await pipelineHealth();
      return h.switcher?.input === "main" && h.switcher.state === "running"
        ? h
        : null;
    },
    30_000,
    250,
  );
  const event = diagnosticsEvents("switcher-video-left", since).find(
    (e) => e.pipelineId === pipelineId && e.why === "missing",
  );
  check(
    "main is back on air, with a diagnostics event",
    !!left && !!event,
    left ? `${Date.now() - since} ms after the delete` : "still on video",
  );
  const missing = await waitFor(
    async () => (await pipelineHealth()).videoMissing,
    15_000,
  );
  const toMissing = await api(
    "POST",
    `/api/pipelines/${pipelineId}/switch`,
    { to: "video" },
    [409],
  );
  check(
    "the video shows as missing, and a switch to it is refused",
    !!missing && toMissing.status === 409,
    toMissing.body?.error,
  );
  await setVideo(null);
}

// The video input failing, on the SRT pipeline.
async function scenarioVideoCrash() {
  console.log("\n== a damaged video over SRT ==");
  await writeClip("damaged.mp4", { seconds: 12 });
  await writeClip("long.mp4", { seconds: 90 });
  const file = path.join(MEDIA, "damaged.mp4");
  const bytes = fs.readFileSync(file);
  bytes.fill(0, Math.floor(bytes.length * 0.5), Math.floor(bytes.length * 0.6));
  fs.writeFileSync(file, bytes);
  const start = await allRunning();
  const before = outputSnapshot(start);
  const copies = Object.fromEntries(
    Object.entries(before).filter(
      ([id]) => start.outputs[id]?.renditionId === null,
    ),
  );
  await setVideo("damaged.mp4");
  let since = Date.now();
  await api("POST", `/api/pipelines/${pipelineId}/switch`, {
    to: "video",
    confirmRestart: true,
  });
  await waitFor(
    async () => (await pipelineHealth()).switcher?.onAir === "video",
    15_000,
  );
  const left = await waitFor(async () => {
    const h = await pipelineHealth();
    return h.switcher.onAir === "main" &&
      h.switcher.state === "running" &&
      h.alerts.some((a) => a.code === "video-failed")
      ? h
      : null;
  }, 45_000);
  check(
    "it gives way to main, with a warning",
    !!left,
    left?.alerts.find((a) => a.code === "video-failed").message,
  );
  check(
    "main has no failures of its own",
    left?.switcher.failures === 0 && left.switcher.lastError === null,
  );
  const mine = (e) => e.pipelineId === pipelineId;
  const retried = diagnosticsEvents("switcher-video-retried", since).filter(
    mine,
  );
  check(
    "it was resumed at the damage first",
    retried.length >= 2 && retried.every((e) => e.fromSec > 3),
    retried.map((e) => e.fromSec).join(", "),
  );
  // The stream is silent for 7 to 9 s. SRS may cut the shared encode's publish for that, or not
  // (known issues), and it then takes about 20 s until its readers are back.
  await sleep(25_000);
  const after = outputSnapshot(await allRunning());
  check(
    "every copy output kept the same FFmpeg",
    Object.keys(copies).length > 0 && sameFfmpegs(copies, after),
    `${Object.keys(copies).length} outputs`,
  );
  const cuts = diagnosticsEvents("ffmpeg-exited", since).filter(
    (e) => e.encodeId && Object.hasOwn(before, e.encodeId),
  );
  check(
    "the shared encode runs, restarted at most once and only for the cut publish",
    Object.values(after).every((o) => o.status === "running") &&
      cuts.length <= 1 &&
      cuts.every((e) => e.code === 224),
    cuts.map((e) => `exit ${e.code}`).join(", ") || "not cut",
  );

  console.log("\n== the Switcher is killed while a video plays ==");
  await setVideo("long.mp4", "once");
  await api("POST", `/api/pipelines/${pipelineId}/switch`, {
    to: "video",
    confirmRestart: true,
  });
  await carries("video");
  await sleep(8000);
  const { pid } = (await pipelineHealth()).switcher;
  since = Date.now();
  process.kill(pid, "SIGKILL");
  const resumed = await waitFor(async () => {
    const h = await pipelineHealth();
    return h.switcher.pid && h.switcher.pid !== pid ? h : null;
  }, 20_000);
  const [at] = diagnosticsEvents("switcher-video-retried", since).filter(mine);
  check(
    "the video resumes where it stopped",
    resumed?.switcher.onAir === "video" && at?.fromSec > 3,
    `at ${at?.fromSec} s`,
  );

  console.log("\n== no encoder live, and Goryu down for 12 s ==");
  for (const proc of encoders) proc.kill("SIGKILL");
  await sleep(POLL_WAIT_MS);
  since = Date.now();
  const goryu = execFileSync(
    "lsof",
    ["-ti", `tcp:${PORTS.GORYU_STATUS_PORT}`, "-sTCP:LISTEN"],
    { encoding: "utf8" },
  );
  process.kill(Number(goryu.trim()), "SIGKILL");
  await sleep(12_000);
  execFileSync(path.join(REPO, "scripts/test-stack.sh"), ["serve", "goryu"]);
  const again = await waitFor(async () => {
    const h = await pipelineHealth();
    return h.switcher.state === "running" &&
      h.switcher.startedAtMs > since + 12_000 &&
      h.switcher.bitrateKbps > 0
      ? h
      : null;
  }, 40_000);
  check(
    "the video is still on air and plays again",
    again?.switcher.onAir === "video",
    diagnosticsEvents("switcher-video-retried", since)
      .filter(mine)
      .map((e) => `failure ${e.failures}: from ${e.fromSec} s`)
      .join("; "),
  );
  check(
    "it was never left",
    !diagnosticsEvents("switcher-video-left", since).some(mine),
  );
}

// ── main ────────────────────────────────────────────────────────────────────

// Both inputs over SRT is a pipeline of its own: the pipeline of the other scenarios has an RTMP
// main, and a pipeline's outputs keep one protocol.
async function scenarioSrtSwap() {
  await login();
  await api("POST", `/api/pipelines/${pipelineId}/outputs/stop-all`);
  for (const proc of encoders) proc.kill("SIGKILL");
  await waitFor(async () => {
    const h = await pipelineHealth();
    return Object.values(h.outputs).every((o) => o.status === "stopped")
      ? h
      : null;
  }, 30_000);
  // A shared encode stops just after its last output, and a pipeline with one still stopping is
  // not deleted yet (409).
  const deleted = await waitFor(
    async () =>
      (await api("DELETE", `/api/pipelines/${pipelineId}`, undefined, [409]))
        .status === 200,
    60_000,
    2000,
  );
  check("the RTMP pipeline is deleted before the SRT one starts", !!deleted);
  await setUp({ srt: true });
  await scenarioSwitch({ label: "SRT", maxGapMs: 5000, srt: true });
}

const srtOnly = scenario === "srtswap" || scenario === "videocrash";
let { main, backup } = await setUp({ srt: srtOnly });
if (scenario === "switch" || scenario === "all") await scenarioSwitch();
if (scenario === "mismatch" || scenario === "all")
  backup = await scenarioMismatch(backup);
if (scenario === "ignored" || scenario === "all")
  backup = await scenarioIgnored(backup);
// Before the backup input becomes SRT: toggle watches the backup stream on SRS.
if (scenario === "toggle" || scenario === "all")
  backup = await scenarioToggle(backup);
if (scenario === "srt" || scenario === "all")
  backup = await scenarioSrt(backup);
if (scenario === "both" || scenario === "all")
  backup = await scenarioBoth(backup);
if (scenario === "drop" || scenario === "all") {
  main = await scenarioDrop(main);
  backup = await scenarioStandby(backup);
}
if (scenario === "crash" || scenario === "all") await scenarioCrash();
if (scenario === "video" || scenario === "all") await scenarioVideo();
if (scenario === "auto") await scenarioAuto(main, backup);
if (scenario === "srtswap")
  await scenarioSwitch({ label: "SRT", maxGapMs: 5000, srt: true });
if (scenario === "all") await scenarioSrtSwap();
if (scenario === "videocrash" || scenario === "all") await scenarioVideoCrash();
console.log(
  `\n${results.filter(Boolean).length} of ${results.length} checks passed`,
);
stopEverything();
process.exit(results.every(Boolean) ? 0 : 1);
