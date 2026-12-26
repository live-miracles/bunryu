import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { srtPassphraseResetBlock } from "../public/ts/core/pipeline.ts";
import type { PipelineView } from "../public/ts/types.ts";

type Out = { desiredState: "running" | "stopped"; status: string };
const stopped: Out = { desiredState: "stopped", status: "stopped" };

// Only the fields the rule reads; the cast is here once, not at every use.
const pipeline = (outs: Out[], renditions: Out[] = []): PipelineView =>
  ({ outs, renditions }) as unknown as PipelineView;

describe("srtPassphraseResetBlock", () => {
  test("allows a reset before health has loaded, with no pipelines, or with everything idle", () => {
    assert.equal(srtPassphraseResetBlock([]), null);
    assert.equal(
      srtPassphraseResetBlock([
        pipeline([stopped, stopped], [stopped]),
        pipeline([]),
      ]),
      null,
    );
  });

  test("blocks on an output in use, shared encodes included, like the server", () => {
    assert.equal(
      srtPassphraseResetBlock([
        pipeline(
          [
            { desiredState: "running", status: "stopped" },
            { desiredState: "stopped", status: "failed" },
          ],
          [{ desiredState: "running", status: "running" }],
        ),
      ]),
      "3 outputs not stopped. Stop all outputs before resetting.",
    );
  });

  test("counts outputs across pipelines", () => {
    const running: Out = { desiredState: "running", status: "running" };
    assert.equal(
      srtPassphraseResetBlock([pipeline([running]), pipeline([stopped])]),
      "1 output not stopped. Stop all outputs before resetting.",
    );
    assert.equal(
      srtPassphraseResetBlock([pipeline([running]), pipeline([running])]),
      "2 outputs not stopped. Stop all outputs before resetting.",
    );
  });
});
