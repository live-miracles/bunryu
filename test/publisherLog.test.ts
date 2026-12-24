import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { describePublisherSource } from "../src/utils/publisherLog.ts";

// Once per publisher: test/health.test.ts.
describe("describePublisherSource", () => {
  const peer = { ip: "203.0.113.9", port: 40123 };

  test("an RTMP publisher by the address SRS reports", () => {
    const rtmp = { protocol: "rtmp", publisherIp: "198.51.100.4" } as const;
    assert.equal(describePublisherSource(rtmp, null), "rtmp from 198.51.100.4");
    assert.equal(
      describePublisherSource({ ...rtmp, publisherIp: null }, null),
      null,
      "no address, no line",
    );
  });

  test("an SRT publisher by its address and port; a bonded group is left to the leg log", () => {
    const srt = { protocol: "srt", publisherIp: peer.ip } as const;
    assert.equal(
      describePublisherSource(srt, peer),
      "srt via relay from 203.0.113.9:40123",
    );
    assert.equal(
      describePublisherSource({ ...srt, publisherIp: null }, null),
      null,
    );
  });
});
