import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  inputStreamName,
  matchStreamName,
  PIPELINE_INPUTS,
} from "../src/utils/inputKeys.ts";

const pipelines = [
  { id: 1, streamKey: "key01_aaaa" },
  { id: 2, streamKey: "key02_bbbb" },
];

describe("input stream names", () => {
  test("an input's stream name is the pipeline's key with the input as suffix", () => {
    assert.equal(inputStreamName("key01_aaaa", "main"), "key01_aaaa_main");
    assert.equal(inputStreamName("key01_aaaa", "backup"), "key01_aaaa_backup");
    assert.deepEqual([...PIPELINE_INPUTS], ["main", "backup"]);
  });

  test("a name is matched to its pipeline and which of its three forms it is", () => {
    assert.deepEqual(matchStreamName(pipelines, "key01_aaaa"), {
      pipeline: pipelines[0],
      form: "plain",
    });
    assert.deepEqual(matchStreamName(pipelines, "key02_bbbb_main"), {
      pipeline: pipelines[1],
      form: "main",
    });
    assert.deepEqual(matchStreamName(pipelines, "key02_bbbb_backup"), {
      pipeline: pipelines[1],
      form: "backup",
    });
  });

  test("a name that is not exactly a key or a key with one suffix matches nothing", () => {
    for (const name of [
      "",
      "key01_aaa",
      "key01_aaaa_",
      "key01_aaaa_other",
      "key01_aaaa_main_main",
      "key01_aaaa_Main",
      "key01_aaaa_main2",
      "x_key01_aaaa",
      "key03_cccc_main",
    ]) {
      assert.equal(matchStreamName(pipelines, name), undefined, name);
    }
  });
});
