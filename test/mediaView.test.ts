import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filePreviewId,
  formatLength,
  formatSummary,
  parseStartTime,
  previewPath,
  uploadStep,
} from "../public/ts/core/media.ts";

test("a start time is hh:mm:ss, mm:ss or seconds", () => {
  for (const [text, seconds] of [
    ["", 0],
    ["90", 90],
    ["1:30", 90],
    ["01:02:03", 3723],
  ] as const) {
    assert.equal(parseStartTime(text), seconds, text);
  }
  for (const text of ["-1", "1:99", "1:2:3:4", "abc"]) {
    assert.equal(parseStartTime(text), null, text);
  }
});

test("a video's length and format read in one line", () => {
  assert.equal(formatLength(3723.4), "1:02:03");
  assert.equal(formatLength(59), "0:59");
  assert.equal(formatLength(null), "—");
  const track = {
    index: 0,
    codec: "aac",
    sampleRate: 48000,
    channels: 2,
    profile: "LC",
    language: null,
    title: null,
    pid: null,
  };
  assert.equal(
    formatSummary({
      video: {
        codec: "h264",
        profile: "High",
        level: "4.2",
        width: 1920,
        height: 1080,
        fps: 50,
      },
      audio: { codec: "aac", sample_rate: 48000, channel: 2, profile: "LC" },
      audioTracks: [track, { ...track, index: 1 }],
    }),
    "1920x1080 50fps H.264 High · AAC 48 kHz stereo · 2 tracks",
  );
});

test("a preview's routes are a pipeline's or a video's", () => {
  assert.equal(previewPath("7"), "/api/pipelines/7/preview");
  assert.equal(
    previewPath(filePreviewId("a b#.ts")),
    "/api/media/files/a%20b%23.ts/preview",
  );
});

test("an upload chunk is sent again only while that can help", () => {
  assert.equal(uploadStep(200, undefined, 0, 10), "next");
  assert.equal(uploadStep(409, 20, 10, 10), "next");
  assert.equal(uploadStep(409, 10, 10, 10), "retry");
  assert.equal(uploadStep(409, 30, 10, 10), "fail");
  assert.equal(uploadStep(409, undefined, 0, 10), "fail");
  assert.equal(uploadStep(0, undefined, 0, 10), "retry");
  assert.equal(uploadStep(502, undefined, 0, 10), "retry");
  assert.equal(uploadStep(507, undefined, 0, 10), "fail");
});
