import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AUDIO_BITRATES,
  adjustedAudioEncoding,
  audioEncodingLabel,
  channelChoices,
  joinAudioEncoding,
  splitAudioEncoding,
  trackChoices,
} from "../public/ts/core/audio-encoding.ts";
import {
  audioEncodingForInputChange,
  validateAudioEncoding,
} from "../src/utils/ffmpeg.ts";

describe("the output form's track and channel", () => {
  test("a saved value survives opening and saving the form", () => {
    for (const saved of ["copy", "0", "3b96", "0c0", "12c7b320", "0,1b192"]) {
      const { reencode, track, channel, bitrate } = splitAudioEncoding(saved);
      const read = reencode
        ? joinAudioEncoding(track, channel, bitrate)
        : "copy";
      assert.equal(read, saved);
    }
  });

  test("turning re-encode on for copied audio starts at Track 1 and 160 kbps", () => {
    const { reencode, track, channel, bitrate } = splitAudioEncoding("copy");
    assert.equal(reencode, false);
    assert.equal(joinAudioEncoding(track, channel, bitrate), "0");
    assert.equal(bitrate, 160);
  });

  test("the server takes every bitrate the form offers, and stores it as sent", () => {
    for (const bitrate of AUDIO_BITRATES) {
      const value = joinAudioEncoding("1", "0", bitrate);
      assert.equal(validateAudioEncoding(value), value);
    }
  });

  test("a track list takes no channel", () => {
    assert.equal(joinAudioEncoding("0,1", "1", 160), "0,1");
  });
});

describe("adjustedAudioEncoding", () => {
  const rtmp = (current: string, types: ("srt" | "rtmp")[]) =>
    adjustedAudioEncoding(current, true, types, false);

  test("to RTMP from an SRT input, copy becomes Track 1", () => {
    assert.equal(rtmp("copy", ["srt"]), "0");
    assert.equal(rtmp("copy", ["rtmp", "srt"]), "0");
    for (const chosen of ["0b192", "1", "2c0"])
      assert.equal(rtmp(chosen, ["srt"]), chosen);
  });

  test("to RTMP from an RTMP input, only Track 1 without a channel becomes copy", () => {
    assert.equal(rtmp("0", ["rtmp"]), "copy");
    assert.equal(rtmp("0b256", ["rtmp"]), "copy");
    for (const chosen of ["copy", "1", "0c1", "0c1b192"])
      assert.equal(rtmp(chosen, ["rtmp"]), chosen);
  });

  test("to SRT, Track 1 goes back to copy only as the destination changes from RTMP", () => {
    for (const types of [["srt"], ["rtmp"]] as const) {
      assert.equal(adjustedAudioEncoding("0", false, types, true), "copy");
      assert.equal(adjustedAudioEncoding("0", false, types, false), "0");
      assert.equal(adjustedAudioEncoding("1", false, types, true), "1");
    }
  });

  test("with no input known, nothing changes", () => {
    for (const current of ["copy", "0"])
      assert.equal(rtmp(current, []), current);
  });

  test("an input type change on the server follows the same rule", () => {
    for (const url of ["rtmp://h/app/k", "srt://h:1"]) {
      for (const current of ["copy", "0", "0b192", "1", "0c1", "0,1"]) {
        for (const srt of [true, false]) {
          assert.equal(
            audioEncodingForInputChange(current, url, srt),
            adjustedAudioEncoding(
              current,
              !url.startsWith("srt://"),
              [srt ? "srt" : "rtmp"],
              false,
            ),
            `${current} to ${url} with ${srt ? "SRT" : "RTMP"}`,
          );
        }
      }
    }
  });
});

test("the label counts tracks and channels from 1 and names the bitrate", () => {
  assert.equal(audioEncodingLabel("copy"), "");
  assert.equal(audioEncodingLabel("1"), "T2 160k");
  assert.equal(audioEncodingLabel("1c0b192"), "T2 Ch1 192k");
  assert.equal(audioEncodingLabel("0,1b96"), "T1+T2 96k");
});

describe("the tracks and channels the output form offers", () => {
  test("Track 1 and two channels until the probe finds more", () => {
    assert.deepEqual(trackChoices([], "copy"), [0]);
    assert.deepEqual(
      trackChoices([{ index: 0 }, { index: 2 }], "0"),
      [0, 1, 2],
    );
    assert.deepEqual(channelChoices(undefined, ""), [0, 1]);
    assert.deepEqual(channelChoices(1, "0"), [0, 1]);
    assert.deepEqual(channelChoices(3, ""), [0, 1, 2]);
  });

  test("a saved one beyond them is added, so saving keeps it", () => {
    assert.deepEqual(trackChoices([], "7"), [0, 7]);
    assert.deepEqual(channelChoices(undefined, "5"), [0, 1, 5]);
    // A track list is its own option, not a track.
    assert.deepEqual(trackChoices([], "0,3"), [0]);
  });
});
