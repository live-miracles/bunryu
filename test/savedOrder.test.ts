import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileOrder } from "../public/ts/core/pipeline.ts";

test("a drag that knows only the drawn rows keeps the pipelines of a collapsed group, with their outputs' order", () => {
  const saved = [
    { id: 2, outs: [] },
    { id: 1, outs: [13, 11, 12] },
    { id: 3, outs: [] },
    { id: 4, outs: [] },
  ];
  // Pipelines 1 and 2 are in the collapsed group; 4 was dragged above 3, and 9 is gone.
  assert.deepEqual(
    reconcileOrder(saved, ["4", "9", "3"], (e) => String(e.id)),
    [
      { id: 4, outs: [] },
      { id: 3, outs: [] },
      { id: 2, outs: [] },
      { id: 1, outs: [13, 11, 12] },
    ],
  );
});
