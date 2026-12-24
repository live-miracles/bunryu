import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { InputProtocol } from "../src/services/inputState.ts";
import { createInputState } from "../src/services/inputState.ts";
import { createPipelineSource } from "../src/services/pipelineSource.ts";
import type { SwitcherStream } from "../src/services/switcher.ts";

const plain = {
  id: 1,
  streamKey: "key01",
  backup: false,
  onAir: "main" as const,
  mainType: "rtmp" as InputProtocol,
  backupType: "rtmp" as InputProtocol,
};
const withBackup = { ...plain, backup: true };

function setup(switcherStream: SwitcherStream | null) {
  const inputState = createInputState();
  inputState.setReadable("rtmp", true);
  inputState.setReadable("srt", true);
  return {
    inputState,
    pipelineSource: createPipelineSource(inputState, () => switcherStream),
  };
}

describe("pipeline source", () => {
  test("without backup the outputs read the main input, over its type", () => {
    const { inputState, pipelineSource } = setup(null);
    assert.equal(pipelineSource.isReady(1), false);
    assert.equal(pipelineSource.stream(plain).name, "key01");
    assert.match(pipelineSource.stream(plain).url, /^rtmp:.*live\/key01$/);

    inputState.setPipelineState(1, true, "srt");
    assert.equal(pipelineSource.isReady(1), true);
    assert.match(
      pipelineSource.stream({ ...plain, mainType: "srt" }).url,
      /^srt:.*streamid=key01&/,
    );
    assert.equal(pipelineSource.waitsForSwitcher(1), false);
  });

  test("a shared encode of an SRT input also needs SRS, where it publishes", () => {
    const { inputState, pipelineSource } = setup(null);
    inputState.setPipelineState(1, true, "srt");
    assert.equal(pipelineSource.isReadyForSharedEncode(1), true);
    inputState.setReadable("rtmp", false);
    assert.equal(pipelineSource.isReady(1), true, "what reads it directly");
    assert.equal(pipelineSource.isReadyForSharedEncode(1), false);
  });

  test("with backup they read the Switcher stream, over what the Switcher publishes", () => {
    const { inputState, pipelineSource } = setup({
      input: "main",
      protocol: "srt",
      startedAtMs: 1,
      ready: true,
    });
    inputState.setPipelineState(1, true, "rtmp");
    assert.equal(pipelineSource.stream(withBackup).name, "swch_key01");
    assert.match(
      pipelineSource.stream(withBackup).url,
      /^srt:.*streamid=swch_key01&/,
    );
    assert.equal(pipelineSource.isReady(1), true);
  });

  test("with backup it is ready only while the on-air input is live and the Switcher carries it", () => {
    const carried: SwitcherStream = {
      input: "main",
      protocol: "rtmp",
      startedAtMs: 1,
      ready: true,
    };
    const { inputState, pipelineSource } = setup(carried);
    assert.equal(pipelineSource.isReady(1), false, "the input is down");
    assert.equal(
      pipelineSource.waitsForSwitcher(1),
      false,
      "that is not the Switcher",
    );

    inputState.setPipelineState(1, true, "rtmp");
    carried.ready = false;
    assert.equal(pipelineSource.isReady(1), false);
    assert.equal(pipelineSource.waitsForSwitcher(1), true);
  });
});
