import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { rejectedVia, rejectedWhy } from "../public/ts/core/rejected.ts";
import type { RejectedPublish } from "../public/ts/types.ts";

function entry(overrides: Partial<RejectedPublish>): RejectedPublish {
  return {
    label: "key01",
    kind: "publish",
    reason: "unknown",
    protocol: "rtmp",
    ip: null,
    attempts: 1,
    lastAttemptAgoMs: 0,
    streams: 1,
    streamsCapped: false,
    ...overrides,
  };
}

describe("rejected attempt source", () => {
  test("names the remote address of an RTMP or direct SRT encoder", () => {
    assert.equal(
      rejectedVia(entry({ ip: "203.0.113.7" })),
      "RTMP from 203.0.113.7",
    );
    assert.equal(
      rejectedVia(entry({ protocol: "srt", ip: "203.0.113.7" })),
      "SRT from 203.0.113.7",
    );
    assert.equal(rejectedVia(entry({ ip: null })), "RTMP");
  });

  test("SRT from loopback is reported as coming via the relay", () => {
    for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1", null]) {
      assert.equal(
        rejectedVia(entry({ protocol: "srt", ip })),
        "SRT (via relay)",
      );
    }
  });

  test("returns plain text; escaping is left to the renderer", () => {
    assert.equal(rejectedVia(entry({ ip: "<b>" })), "RTMP from <b>");
  });
});

describe("rejected attempt explanation", () => {
  test("explains each publish rejection reason", () => {
    assert.match(
      rejectedWhy(entry({ reason: "assigned" })),
      /assigned to a pipeline/,
    );
    assert.match(
      rejectedWhy(entry({ reason: "unknown" })),
      /wrong secret, or the key was regenerated or its pipeline deleted/,
    );
    assert.match(
      rejectedWhy(entry({ reason: "unrecognized" })),
      /not a stream key \(a typo, or a key cut short\)/,
    );
    assert.match(
      rejectedWhy(entry({ reason: "backup-off" })),
      /Backup is off for this pipeline.*normal key, not to back_…/,
    );
    assert.match(
      rejectedWhy(entry({ reason: "switcher" })),
      /swch_… is reserved for this server’s Switcher/,
    );
  });

  test("an SRT attempt that sent no stream key says what an encoder should send", () => {
    const hint = /SRT stream ID is the stream key alone/;
    const play = rejectedWhy(
      entry({ kind: "play", protocol: "srt", reason: "unknown" }),
    );
    assert.match(play, hint);
    // The relay's hook refuses too, before SRS sees anything.
    assert.doesNotMatch(play, /SRS/);
    assert.match(play, /wrong secret/);
    // What the relay refuses for its form is listed as unrecognized.
    assert.match(
      rejectedWhy(entry({ protocol: "srt", reason: "unrecognized" })),
      hint,
    );
    assert.doesNotMatch(
      rejectedWhy(entry({ protocol: "rtmp", reason: "unrecognized" })),
      hint,
    );
  });
});
