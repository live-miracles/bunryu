import assert from "node:assert/strict";

// Waits for a condition instead of a fixed time, so a busy machine makes a test slower, not red.
export async function waitFor(
  condition: () => boolean,
  ms = 10_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "timed out waiting for the condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
