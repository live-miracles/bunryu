import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { classifyAddress } from "../src/utils/hostAddress.ts";

describe("classifyAddress", () => {
  test("classifies loopback, link-local/unspecified and ordinary addresses", () => {
    const c = classifyAddress;
    assert.equal(c("127.0.0.1"), "loopback");
    assert.equal(c("::1"), "loopback");
    assert.equal(c("::ffff:127.0.0.1"), "loopback");
    assert.equal(c("169.254.169.254"), "blocked");
    assert.equal(c("::ffff:169.254.169.254"), "blocked");
    assert.equal(c("fe80::1"), "blocked");
    assert.equal(c("0.0.0.0"), "blocked");
    assert.equal(c("::"), "blocked");
    assert.equal(c("100.100.100.200"), "blocked");
    assert.equal(c("8.8.8.8"), "other");
  });

  test("private LAN ranges are deliberately allowed", () => {
    for (const ip of [
      "10.1.2.3",
      "172.16.5.5",
      "192.168.1.20",
      "fd12:3456::1",
    ]) {
      assert.equal(classifyAddress(ip), "other", ip);
    }
  });
});
