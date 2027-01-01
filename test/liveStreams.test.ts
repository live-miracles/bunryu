import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createLiveStreams } from "../src/services/liveStreams.ts";
import type { SrsStream } from "../src/utils/srs.ts";
import { fakeSrtRelay } from "./helpers/fakeSrtRelay.ts";

// Only the fields read of SRS's larger record.
const published = (name: string, cid: string) =>
  ({ app: "live", name, publish: { active: true, cid } }) as SrsStream;

describe("since when an RTMP encoder publishes", () => {
  test("from the first poll that saw it, through a poll SRS did not answer, and again for a new publisher", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1000 });
    const live = createLiveStreams(fakeSrtRelay());
    const poll = (streams: SrsStream[] | null) => {
      live.update({ streams, clients: [] });
      t.mock.timers.tick(5000);
      return live.input("key01", "rtmp").stream?.sinceMs;
    };
    assert.equal(poll([published("key01", "a")]), 1000);
    assert.equal(
      poll([published("key01", "a"), published("back_key01", "b")]),
      1000,
    );
    assert.equal(live.input("back_key01", "rtmp").stream?.sinceMs, 6000);
    assert.equal(poll(null), undefined, "not known to be live");
    assert.equal(poll([published("key01", "a")]), 1000);
    assert.equal(poll([published("key01", "c")]), 21_000, "a reconnect");
    assert.equal(poll([]), undefined);
    assert.equal(poll([published("key01", "c")]), 31_000);
  });
});
