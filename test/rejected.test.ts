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
  test("names the protocol and the remote address", () => {
    assert.equal(
      rejectedVia(entry({ ip: "203.0.113.7" })),
      "RTMP from 203.0.113.7",
    );
    assert.equal(
      rejectedVia(entry({ protocol: "srt", ip: "203.0.113.7" })),
      "SRT from 203.0.113.7",
    );
    assert.equal(rejectedVia(entry({ ip: null })), "RTMP");
    assert.equal(rejectedVia(entry({ protocol: "srt", ip: null })), "SRT");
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
    // An id of another form is listed as unrecognized.
    assert.match(
      rejectedWhy(entry({ protocol: "srt", reason: "unrecognized" })),
      hint,
    );
    assert.doesNotMatch(
      rejectedWhy(entry({ protocol: "rtmp", reason: "unrecognized" })),
      hint,
    );
  });

  test("a refused play is told apart from a publish", () => {
    const play = rejectedWhy(entry({ kind: "play", reason: "unknown" }));
    assert.match(play, /play request, not a publish/);
    assert.match(play, /wrong secret/);
    assert.doesNotMatch(play, /SRT/);
  });
});
