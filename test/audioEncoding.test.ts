import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  audioEncodingLabel,
  channelChoices,
  joinAudioEncoding,
  splitAudioEncoding,
  trackChoices,
} from "../public/ts/core/audio-encoding.ts";

describe("the output form's track and channel", () => {
  test("a saved value survives opening and saving the form", () => {
    for (const saved of ["copy", "0", "3", "0c0", "12c7", "0,1"]) {
      const { track, channel } = splitAudioEncoding(saved);
      assert.equal(joinAudioEncoding(track, channel), saved);
    }
  });

  test("copy and a track list take no channel", () => {
    assert.equal(joinAudioEncoding("copy", "1"), "copy");
    assert.equal(joinAudioEncoding("0,1", "1"), "0,1");
  });
});

test("the label counts tracks and channels from 1", () => {
  assert.equal(audioEncodingLabel("copy"), "");
  assert.equal(audioEncodingLabel("1"), "T2");
  assert.equal(audioEncodingLabel("1c0"), "T2 Ch1");
  assert.equal(audioEncodingLabel("0,1"), "T1+T2");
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
