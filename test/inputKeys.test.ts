import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  inputStreamName,
  matchStreamName,
  PIPELINE_INPUTS,
} from "../src/utils/inputKeys.ts";

const pipelines = [
  { id: 1, streamKey: "aaaa" },
  { id: 2, streamKey: "bbbb" },
];

describe("input stream names", () => {
  test("an input's stream name is the pipeline's key with main_ or back_ in front", () => {
    assert.equal(inputStreamName("aaaa", "main"), "main_aaaa");
    assert.equal(inputStreamName("aaaa", "backup"), "back_aaaa");
    assert.deepEqual([...PIPELINE_INPUTS], ["main", "backup"]);
  });

  test("a name is matched to its pipeline and which of its three forms it is", () => {
    assert.deepEqual(matchStreamName(pipelines, "aaaa"), {
      pipeline: pipelines[0],
      form: "plain",
    });
    assert.deepEqual(matchStreamName(pipelines, "main_bbbb"), {
      pipeline: pipelines[1],
      form: "main",
    });
    assert.deepEqual(matchStreamName(pipelines, "back_bbbb"), {
      pipeline: pipelines[1],
      form: "backup",
    });
  });

  test("a name that is not exactly a key or a key with one prefix matches nothing", () => {
    for (const name of [
      "",
      "aaa",
      "_aaaa",
      "other_aaaa",
      "main_main_aaaa",
      "Main_aaaa",
      "backup_aaaa",
      "main2_aaaa",
      "aaaa_main",
      "main_cccc",
    ]) {
      assert.equal(matchStreamName(pipelines, name), undefined, name);
    }
  });
});
