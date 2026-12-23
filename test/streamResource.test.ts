import assert from "node:assert/strict";
import { test } from "node:test";
import { extractStreamResource } from "../src/utils/srs.ts";

test("extractStreamResource reads a plain SRT stream id as SRS does", () => {
  assert.equal(extractStreamResource("key01"), "live/key01");
  assert.equal(extractStreamResource("live/key01"), "live/key01");
  assert.equal(extractStreamResource("key01?token=x"), "live/key01");
  assert.equal(
    extractStreamResource("srt://h:1?mode=caller&streamid=key01&latency=200"),
    "live/key01",
  );
  assert.equal(
    extractStreamResource("srt://h:1?streamid=live/key01"),
    "live/key01",
  );
  // SRS takes what is before the first slash as the app.
  assert.equal(extractStreamResource("internal/x"), "internal/x");
});

test("extractStreamResource reads the r= resource of a #!:: stream id", () => {
  assert.equal(
    extractStreamResource("#!::r=live/key01,m=publish"),
    "live/key01",
  );
  assert.equal(extractStreamResource("#!::r=/live/key01"), "live/key01");
  assert.equal(
    extractStreamResource("srt://h:1?mode=caller&streamid=#!::r=live/key01"),
    "live/key01",
  );
});

test("extractStreamResource also reads a percent-encoded stream id", () => {
  assert.equal(
    extractStreamResource("%23%21%3A%3Ar%3Dlive%2Fkey01%2Cm%3Dpublish"),
    "live/key01",
  );
  assert.equal(extractStreamResource("live%2Fkey01"), "live/key01");
});

test("extractStreamResource gives null when there is no resource", () => {
  assert.equal(extractStreamResource(""), null);
  assert.equal(extractStreamResource("#!::m=publish"), null);
  assert.equal(extractStreamResource("srt://h:1?mode=caller"), null);
});
