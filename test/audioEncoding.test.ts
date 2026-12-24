import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  audioEncodingLabel,
  joinAudioEncoding,
  splitAudioEncoding,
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
