import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { srtPassphraseResetBlock } from "../public/ts/core/pipeline.ts";
import type { PipelineView } from "../public/ts/types.ts";

type Out = { desiredState: "running" | "stopped"; status: string };
const stopped: Out = { desiredState: "stopped", status: "stopped" };

// Only the fields the rule reads; the cast is here once, not at every use.
const pipeline = (
  live: boolean,
  outs: Out[],
  renditions: Out[] = [],
): PipelineView =>
  ({ input: { connected: live }, outs, renditions }) as unknown as PipelineView;

describe("srtPassphraseResetBlock", () => {
  test("allows a reset before health has loaded, with no pipelines, or with everything idle", () => {
    assert.equal(srtPassphraseResetBlock([]), null);
    assert.equal(
      srtPassphraseResetBlock([
        pipeline(false, [stopped, stopped], [stopped]),
        pipeline(false, []),
      ]),
      null,
    );
  });

  test("blocks on a live input", () => {
    assert.equal(
      srtPassphraseResetBlock([pipeline(true, [stopped])]),
      "1 input live. Stop them before resetting.",
    );
  });

  test("blocks on an output in use, shared encodes included, like the server", () => {
    assert.equal(
      srtPassphraseResetBlock([
        pipeline(
          false,
          [
            { desiredState: "running", status: "stopped" },
            { desiredState: "stopped", status: "failed" },
          ],
          [{ desiredState: "running", status: "running" }],
        ),
      ]),
      "3 outputs not stopped. Stop them before resetting.",
    );
  });

  test("counts inputs and outputs across pipelines", () => {
    assert.equal(
      srtPassphraseResetBlock([
        pipeline(true, [{ desiredState: "running", status: "running" }]),
        pipeline(true, [stopped]),
      ]),
      "2 inputs live, 1 output not stopped. Stop them before resetting.",
    );
  });
});
