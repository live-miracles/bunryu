import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  inputStreamName,
  isOnAirInput,
  isVideoMode,
  matchStreamName,
  onAirStreamName,
  PIPELINE_INPUTS,
  switcherStreamName,
  videoFallbackInput,
} from "../src/utils/inputKeys.ts";

const pipelines = [
  { id: 1, streamKey: "aaaa" },
  { id: 2, streamKey: "bbbb" },
];

describe("input stream names", () => {
  test("the main input is on the plain key, the backup input and the Switcher stream have a prefix", () => {
    assert.equal(inputStreamName("aaaa", "main"), "aaaa");
    assert.equal(inputStreamName("aaaa", "backup"), "back_aaaa");
    assert.equal(switcherStreamName("aaaa"), "swch_aaaa");
    assert.deepEqual([...PIPELINE_INPUTS], ["main", "backup"]);
  });

  test("the on-air stream is the on-air input's own, and the main input's without backup", () => {
    const on = { streamKey: "aaaa", backup: true };
    assert.equal(onAirStreamName({ ...on, onAir: "main" }), "aaaa");
    assert.equal(onAirStreamName({ ...on, onAir: "backup" }), "back_aaaa");
    assert.equal(
      onAirStreamName({ ...on, backup: false, onAir: "backup" }),
      "aaaa",
    );
  });

  test("a name is matched to its pipeline and which of its three names it is", () => {
    for (const [name, form] of [
      ["bbbb", "main"],
      ["back_bbbb", "backup"],
      ["swch_bbbb", "switcher"],
    ]) {
      assert.deepEqual(matchStreamName(pipelines, name), {
        pipeline: pipelines[1],
        form,
      });
    }
  });

  test("a name that is not exactly a key or a key with one prefix matches nothing", () => {
    for (const name of [
      "",
      "aaa",
      "_aaaa",
      "other_aaaa",
      "main_aaaa",
      "back_back_aaaa",
      "Back_aaaa",
      "backup_aaaa",
      "back2_aaaa",
      "aaaa_back",
      "swch_cccc",
    ]) {
      assert.equal(matchStreamName(pipelines, name), undefined, name);
    }
  });
});

describe("the live input that replaces the video", () => {
  test("is main, or backup when only backup publishes", () => {
    const live = (inputs: string[]) => (input: string) =>
      inputs.includes(input);
    assert.equal(videoFallbackInput(live(["main", "backup"])), "main");
    assert.equal(videoFallbackInput(live(["main"])), "main");
    assert.equal(videoFallbackInput(live(["backup"])), "backup");
    assert.equal(videoFallbackInput(live([])), "main");
  });
});

describe("the request guards", () => {
  test("take only the names they list", () => {
    for (const value of ["main", "backup", "video"])
      assert.equal(isOnAirInput(value), true, value);
    for (const value of ["Main", "", null, 1, undefined])
      assert.equal(isOnAirInput(value), false, String(value));
    assert.equal(isVideoMode("loop"), true);
    assert.equal(isVideoMode("once"), true);
    assert.equal(isVideoMode("LOOP"), false);
    assert.equal(isVideoMode(null), false);
  });
});
