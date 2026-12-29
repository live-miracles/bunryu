import assert from "node:assert/strict";
import { test } from "node:test";
import { errnoCode, shortError } from "../src/utils/errors.ts";

test("errnoCode reads the code of a failed system call only", () => {
  const err = Object.assign(new Error("gone"), { code: "ENOENT" });
  assert.equal(errnoCode(err), "ENOENT");
  assert.equal(errnoCode(new Error("plain")), null);
  assert.equal(errnoCode({ code: "ENOENT" }), null);
  assert.equal(errnoCode("ENOENT"), null);
});

test("shortError keeps the last line, cut to 200 characters", () => {
  assert.equal(shortError("first\nlast line\n"), "last line");
  const long = shortError("x".repeat(300));
  assert.equal(long.length, 200);
  assert.ok(long.endsWith("..."));
});
