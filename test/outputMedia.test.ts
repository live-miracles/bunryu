import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { deriveOutputMedia } from "../public/ts/core/output-media.ts";
import type { AudioTrackInfo, InputHealth } from "../public/ts/types.ts";

const track = (
  index: number,
  sampleRate: number,
  channels: number,
): AudioTrackInfo => ({
  index,
  codec: "aac",
  sampleRate,
  channels,
  profile: "HE-AAC",
  language: null,
  title: null,
  pid: null,
});

// A 1080p50 input with a mono 44.1 kHz first track and a stereo 48 kHz second one.
const input: Pick<InputHealth, "video" | "audio" | "audioTracks"> = {
  video: {
    codec: "h264",
    profile: "High",
    level: "4.2",
    width: 1920,
    height: 1080,
    fps: 50,
    fieldOrder: "progressive",
  },
  audio: { codec: "aac", sample_rate: 44100, channel: 1, profile: "HE-AAC" },
  audioTracks: [track(0, 44100, 1), track(1, 48000, 2)],
};

const RTMP = "rtmp://a.example/live/x";
const SRT = "srt://a.example:9000";
const REENCODED = {
  codec: "aac",
  profile: "LC",
  channel: 2,
  sample_rate: 48000,
};
const FIRST_TRACK = {
  codec: "aac",
  profile: "HE-AAC",
  channel: 1,
  sample_rate: 44100,
};

describe("output media", () => {
  // src/utils/ffmpeg.ts: 'copy' copies the audio (FLV maps the first track), and a
  // chosen track is re-encoded to AAC stereo 48 kHz, on either protocol.
  test("copy audio sends the input track as it is; a chosen track is re-encoded", () => {
    const audioOf = (url: string, audioEncoding: string) =>
      deriveOutputMedia(input, { url, videoEncoding: "copy", audioEncoding })
        .audio;
    assert.deepEqual(audioOf(RTMP, "copy"), FIRST_TRACK);
    assert.deepEqual(audioOf(SRT, "copy"), FIRST_TRACK);
    assert.deepEqual(audioOf(RTMP, "1"), REENCODED);
    assert.deepEqual(audioOf(SRT, "1"), REENCODED);
    assert.deepEqual(
      deriveOutputMedia(
        { ...input, audioTracks: [] },
        { url: RTMP, videoEncoding: "copy", audioEncoding: "copy" },
      ).audio,
      input.audio,
    );
    assert.equal(audioOf("", "copy"), null);
  });

  test("a vertical encode keeps a source of 30 fps or below", () => {
    for (const [source, sent] of [
      [25, 25],
      [30, 30],
      [60, 30],
      [120, 30],
    ] as const) {
      const media = deriveOutputMedia(
        { ...input, video: { ...input.video!, fps: source } },
        { url: RTMP, videoEncoding: "vertical_blur", audioEncoding: "copy" },
      );
      assert.equal(media.video?.fps, sent);
    }
  });

  test("copy video keeps the input video; an encode profile sets its own size", () => {
    const videoOf = (videoEncoding: string) =>
      deriveOutputMedia(input, {
        url: RTMP,
        videoEncoding,
        audioEncoding: "copy",
      }).video;
    assert.deepEqual(videoOf("copy"), input.video);
    assert.deepEqual(videoOf("720p"), {
      codec: "h264",
      width: 1280,
      height: 720,
      fps: 50,
      fieldOrder: "progressive",
      profile: "",
      level: "",
    });
    // The vertical encodes are 720x1280 and halve a source above 30 fps.
    for (const vertical of ["vertical_rotate", "vertical_blur"]) {
      const video = videoOf(vertical);
      assert.equal(video?.width, 720);
      assert.equal(video?.height, 1280);
      assert.equal(video?.fps, 25);
    }
  });
});
