// Real ffmpeg on an input whose video stops for 12 s while the audio goes on, which left a
// shared encode's audio and video apart until a manual restart
// (fail-reports/2026-12-19-video-gap-av-desync-shared-encode.md). The args come from
// buildFfmpegArgs, so this fails if an ffmpeg upgrade changes the warnings or the progress
// reports that utils/avDesync.ts recognises the fault by.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, describe, test } from "node:test";

import {
  createAvDesyncTracker,
  noteDiscontinuity,
  noteOutputReport,
  stuckDesyncMs,
} from "../src/utils/avDesync.ts";
import { buildFfmpegArgs } from "../src/utils/ffmpeg.ts";

const probe = spawnSync("ffmpeg", ["-version"]);
const skip =
  !probe.error && probe.status === 0
    ? false
    : "ffmpeg is not available on PATH";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-video-gap-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// The input is read this much faster than realtime, and the clock scaled to match.
const FASTER = 10;

// The args of an SRT-to-RTMP output, reading a file and writing to fd 3.
function fileArgs(input: string): string[] {
  const args = buildFfmpegArgs("srt://in:10008", "rtmp://out/live/key", "0");
  args[args.indexOf("-i") + 1] = input;
  args[args.length - 1] = "pipe:3";
  for (let i = args.indexOf("-rw_timeout"); i >= 0; ) {
    args.splice(i, 2);
    i = args.indexOf("-rw_timeout");
  }
  args[args.indexOf("-readrate") + 1] = String(FASTER);
  args[args.indexOf("-stats_period") + 1] = String(3 / FASTER);
  return args;
}

describe("video gap, real ffmpeg", { skip }, () => {
  test("an output left out of sync by a 12 s video gap is recognised", async () => {
    const input = path.join(dir, "gap.ts");
    const made = spawnSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=25"],
      ...["-f", "lavfi", "-i", "sine", "-t", "38"],
      ...["-vf", "select=not(between(t\\,4\\,16))", "-fps_mode"],
      ...["passthrough", "-c:v", "libx264", "-g", "25", "-c:a", "aac"],
      ...["-f", "mpegts", input],
    ]);
    assert.equal(made.status, 0, String(made.stderr));

    const tracker = createAvDesyncTracker();
    const startedAt = performance.now();
    const now = () => (performance.now() - startedAt) * FASTER;
    let apartMs: number | null = null;
    let size = 0;
    const proc = spawn("ffmpeg", fileArgs(input), {
      stdio: ["ignore", "pipe", "pipe", fs.openSync(path.join(dir, "o"), "w")],
    });
    assert.ok(proc.stdout && proc.stderr);
    createInterface(proc.stdout).on("line", (line) => {
      const [key, value] = line.split("=");
      if (key === "total_size") size = Number(value);
      if (key !== "out_time_ms" || Number.isNaN(Number(value))) return;
      noteOutputReport(tracker, now(), Number(value), size);
      apartMs ??= stuckDesyncMs(tracker, now());
    });
    createInterface(proc.stderr).on("line", (line) =>
      noteDiscontinuity(tracker, now(), line),
    );
    const [code] = await once(proc, "close");

    assert.equal(code, 0);
    assert.ok(
      apartMs !== null && Math.abs(apartMs - 12_000) < 500,
      `recognised as ${apartMs} ms apart: ${JSON.stringify(tracker)}`,
    );
  });
});
