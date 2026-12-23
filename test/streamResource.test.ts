import assert from "node:assert/strict";
import { test } from "node:test";
import { readSrtStreamId as dashboardRead } from "../public/ts/core/srt.ts";
import { extractStreamResource } from "../src/utils/srs.ts";
import { readSrtStreamId } from "../src/utils/srtStreamId.ts";
import { SRT_STREAM_IDS } from "./helpers/srtStreamIds.ts";

test("extractStreamResource and the dashboard's copy read a stream id as SRS 7 does", () => {
  for (const { id, resource, publish } of SRT_STREAM_IDS) {
    assert.equal(extractStreamResource(id), resource, id);
    const read = resource === null ? null : { resource, publish };
    assert.deepEqual(readSrtStreamId(id), read, id);
    assert.deepEqual(dashboardRead(id), read, `dashboard: ${id}`);
  }
});

test("a stream id in an SRT URL ends at the next URL parameter", () => {
  for (const [url, resource] of [
    ["srt://h:1?mode=caller&streamid=key01&latency=200", "live/key01"],
    ["srt://h:1?streamid=#!::r=live/key01,m=publish", "live/key01"],
    ["srt://h:1?streamid=#!::m=publish&r=live/key01", null],
    ["srt://h:1?mode=caller", null],
  ] as const) {
    assert.equal(extractStreamResource(url), resource, url);
    assert.equal(dashboardRead(url)?.resource ?? null, resource, url);
  }
});
