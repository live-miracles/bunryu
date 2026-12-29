import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatClock, recordingBadge } from "../public/ts/core/recording.ts";
import type { RecordingView } from "../public/ts/types.ts";
import {
  buildRecordingArgs,
  isOutputFfmpegArgs,
  isRecordingFfmpegArgs,
  isSwitcherFfmpegArgs,
} from "../src/utils/ffmpeg.ts";
import {
  recordingFileStem,
  recordingPattern,
  recordingTime,
  stoppedForDisk,
  uniqueRecordingStem,
} from "../src/utils/recording.ts";

describe("recording file names", () => {
  test("keep the pipeline's name, without what a file name cannot hold", () => {
    assert.equal(recordingFileStem("Main Stage 100%"), "Main Stage 100%");
    assert.equal(recordingFileStem("a/b\0c"), "a_bc");
    assert.equal(recordingFileStem(".hidden"), "_hidden");
    assert.equal(recordingFileStem("\0"), "recording");
    // Cut on a character, under the file system's 255 bytes with the date added.
    assert.equal(recordingFileStem("é".repeat(200)), "é".repeat(100));
  });

  test("two names that make one stem are told apart by the pipeline id", () => {
    const all = [
      { id: 1, name: "a/b" },
      { id: 2, name: "A_B" },
      { id: 3, name: "c" },
    ];
    assert.equal(uniqueRecordingStem(all[0], all), "a_b_1");
    assert.equal(uniqueRecordingStem(all[1], all), "A_B_2");
    assert.equal(uniqueRecordingStem(all[2], all), "c");
  });

  const at = new Date(2026, 11, 29, 9, 5, 7);

  test("the pattern escapes % so strftime reads only the date fields", () => {
    assert.equal(
      recordingPattern("/data/50%/media", "100%d", at, () => false),
      "/data/50%%/media/100%%d_%Y-%m-%d_%H-%M-%S.ts",
    );
  });

  test("a process started in the second of a file that exists never reopens its name", () => {
    assert.equal(recordingTime(at), "2026-12-29_09-05-07");
    const files = new Set(["a_2026-12-29_09-05-07.ts"]);
    assert.equal(
      recordingPattern("/media", "a", at, (name) => files.has(name)),
      "/media/a_%Y-%m-%d_%H-%M-%S-2.ts",
    );
    files.add("a_2026-12-29_09-05-07-2.ts");
    assert.equal(
      recordingPattern("/media", "a", at, (name) => files.has(name)),
      "/media/a_%Y-%m-%d_%H-%M-%S-3.ts",
    );
    assert.equal(
      recordingPattern("/media", "a", new Date(2026, 11, 29, 9, 5, 8), (name) =>
        files.has(name),
      ),
      "/media/a_%Y-%m-%d_%H-%M-%S.ts",
      "the next second is free",
    );
  });
});

describe("recording FFmpeg arguments", () => {
  const args = buildRecordingArgs(
    "rtmp://127.0.0.1/live/key",
    "file:/media/a_%Y.ts",
    60,
  );

  test("copy every track into MPEG-TS files, split as often as asked or never", () => {
    const unsplit = buildRecordingArgs("rtmp://in", "file:/a.ts", 0).join(" ");
    assert.match(unsplit, /-segment_time 315360000 /);
    const line = args.join(" ");
    assert.match(line, /-i rtmp:\/\/127\.0\.0\.1\/live\/key .*-map 0 -c copy/);
    assert.match(
      line,
      /-f segment -segment_time 3600 -segment_format mpegts -segment_format_options flush_packets=1 -reset_timestamps 1 -strftime 1 file:\/media\/a_%Y\.ts$/,
    );
  });

  test("are told apart from the other FFmpegs, to end orphans", () => {
    assert.equal(isRecordingFfmpegArgs(args), true);
    assert.equal(isOutputFfmpegArgs(args), false);
    assert.equal(isSwitcherFfmpegArgs(args), false);
  });
});

describe("the disk rule", () => {
  test("stops at 95% and resumes only below 90%", () => {
    assert.equal(stoppedForDisk(false, 94.9), false);
    assert.equal(stoppedForDisk(false, 95), true);
    assert.equal(stoppedForDisk(true, 92), true);
    assert.equal(stoppedForDisk(true, 90), true);
    assert.equal(stoppedForDisk(true, 89.9), false);
    assert.equal(stoppedForDisk(false, 92), false);
  });

  test("an unreadable disk changes nothing", () => {
    assert.equal(stoppedForDisk(true, null), true);
    assert.equal(stoppedForDisk(false, null), false);
  });
});

describe("the header's recording badge", () => {
  const view = (over: Partial<RecordingView>): RecordingView =>
    ({
      state: "recording",
      startedAtMs: 1000,
      verdict: { status: "good", issues: [] },
      ...over,
    }) as RecordingView;

  test("shows the running time while recording", () => {
    assert.equal(formatClock(3_723_999), "01:02:03");
    assert.equal(recordingBadge(view({}), 62_000)?.text, "REC 00:01:01");
  });

  test("says what keeps it from recording, and nothing with Record off", () => {
    assert.equal(
      recordingBadge(view({ state: "waiting" }), 0)?.text,
      "Record on, waiting",
    );
    assert.equal(
      recordingBadge(view({ state: "disk-full" }), 0)?.status,
      "error",
    );
    assert.equal(recordingBadge(null, 0), null);
  });
});
