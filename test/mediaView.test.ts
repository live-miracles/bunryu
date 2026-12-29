import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filePreviewId,
  formatClock,
  formatLength,
  formatLines,
  parseStartTime,
  previewPath,
  shortName,
  uploadStep,
  videoChoices,
  videoFormatHtml,
} from "../public/ts/core/media.ts";
import type { MediaFile } from "../public/ts/types.ts";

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

test("a video's length reads in one line, and its format as video and audio", () => {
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
  assert.deepEqual(
    formatLines({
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
    ["1920x1080 50fps H.264 High", "AAC 48 kHz stereo · 2 tracks"],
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

test("a start time is shown as hh:mm:ss", () => {
  assert.equal(formatClock(3725), "01:02:05");
  assert.equal(formatClock(0), "00:00:00");
});

test("the video choices are the folder's videos by name, and a chosen one that is missing", () => {
  const file = (name: string, over: Partial<MediaFile> = {}): MediaFile => ({
    name,
    size: 1,
    modifiedAt: 0,
    video: true,
    probe: null,
    durationSec: null,
    probeError: null,
    recording: false,
    pipelines: [],
    ...over,
  });
  const files = [
    file("b.mp4", { probeError: "moov atom not found" }),
    file("notes.txt", { video: false }),
    file("a.mp4"),
  ];
  assert.deepEqual(videoChoices(files, "a.mp4"), [
    { name: "a.mp4", label: "a.mp4" },
    { name: "b.mp4", label: "b.mp4 (cannot be read)" },
  ]);
  assert.deepEqual(
    videoChoices(files, "gone.mp4").map((c) => c.label)[0],
    "gone.mp4 (missing)",
  );
});

test("the Video tab shows the chosen video's format as the live input's stream specification", () => {
  assert.equal(videoFormatHtml(null), "", "no video, or no probe yet");
  const html = videoFormatHtml({
    probe: {
      video: {
        codec: "H264",
        profile: "High",
        level: "4.2",
        width: 1920,
        height: 1080,
        fps: 50,
      },
      audio: { codec: "AAC", sample_rate: 48000, channel: 2, profile: "LC" },
      audioTracks: [],
    },
    durationSec: 3723,
    probeError: null,
  });
  assert.match(html, />Video<.*>H264 1920x1080 50fps High L4\.2</);
  assert.match(html, />Audio<.*>Track 1: /);
  assert.match(html, />Length<.*>1:02:03</);
  const unreadable = videoFormatHtml({
    probe: null,
    durationSec: null,
    probeError: "moov atom <not> found",
  });
  assert.match(unreadable, /Cannot be read: moov atom &lt;not&gt; found/);
});

test("a long video name is cut in the middle, keeping its extension", () => {
  assert.equal(shortName("short.mp4", 11), "short.mp4");
  assert.equal(shortName("abcdefghij-2026.mp4", 11), "abcde…6.mp4");
});
