import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createInputState } from "../src/services/inputState.ts";

describe("input state", () => {
  test("an input is ready while it is live and the server that carries it can be read", () => {
    const state = createInputState();

    state.setPipelineState(1, true, "srt");
    assert.equal(state.isLive(1), true);
    assert.equal(state.isReady(1), false);
    assert.equal(state.getProtocol(1), "srt");

    state.setReadable("rtmp", true);
    assert.equal(state.isReady(1), false, "an SRT input is not SRS's");
    state.setReadable("rtmp", false);
    state.setReadable("srt", true);
    assert.equal(state.isReady(1), true);

    state.setPipelineState(1, false, "rtmp");
    assert.equal(state.isLive(1), false);
    assert.equal(state.isReady(1), false);
    assert.equal(state.getProtocol(1), "rtmp");

    state.clearPipeline(1);
    assert.equal(state.isLive(1), false);
    assert.equal(state.isReady(1), false);
    assert.equal(state.getProtocol(1), null);
  });

  test("flags 4K inputs by their larger dimension, including portrait sources", () => {
    const state = createInputState();

    assert.equal(state.isHighRes(1), false);

    state.setInputResolution(1, 3840, 2160);
    assert.equal(state.isHighRes(1), true);

    state.setInputResolution(1, 2160, 3840); // rotated/portrait 4K
    assert.equal(state.isHighRes(1), true);

    state.setInputResolution(1, 1920, 1080);
    assert.equal(state.isHighRes(1), false);

    state.setInputResolution(1, 3840, 2160);
    state.clearPipeline(1);
    assert.equal(state.isHighRes(1), false);

    state.setInputResolution(1, 3840, 2160);
    state.setInputResolution(1, null, null);
    assert.equal(state.isHighRes(1), false);
  });

  test('treats zero or negative dimensions as "no resolution known", not high-res', () => {
    const state = createInputState();

    state.setInputResolution(1, 3840, 2160);
    state.setInputResolution(1, 0, 2160);
    assert.equal(state.isHighRes(1), false);

    state.setInputResolution(1, 3840, 2160);
    state.setInputResolution(1, 3840, -1);
    assert.equal(state.isHighRes(1), false);

    state.setInputResolution(1, 3840, 2160);
    state.setInputResolution(1, 0, 0);
    assert.equal(state.isHighRes(1), false);
  });

  test("isLive/isReady/getProtocol default safely for a pipeline that was never touched", () => {
    const state = createInputState();
    assert.equal(state.isLive(42), false);
    assert.equal(state.isReady(42), false);
    assert.equal(state.getProtocol(42), null);
  });

  test("keepOnly forgets the pipelines that no longer exist, whatever was recorded for them", () => {
    const state = createInputState();
    state.setReadable("srt", true);
    for (const id of [1, 2]) {
      state.setPipelineState(id, true, "srt");
      state.setInputResolution(id, 3840, 2160);
    }

    state.keepOnly(new Set([2]));

    assert.equal(state.isLive(1), false);
    assert.equal(state.isReady(1), false);
    assert.equal(state.getProtocol(1), null);
    assert.equal(state.isHighRes(1), false);
    assert.equal(state.isReady(2), true);
    assert.equal(state.getProtocol(2), "srt");
    assert.equal(state.isHighRes(2), true);
  });
});
