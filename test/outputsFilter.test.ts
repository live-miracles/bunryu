import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  matchesOutputFilter,
  noMatchingOutputsText,
  outputTabsHtml,
} from "../public/ts/core/outputs-filter.ts";

describe("matchesOutputFilter", () => {
  const youtube = {
    name: "YouTube EN",
    url: "rtmp://a.rtmp.youtube.com/live2/key",
  };
  const plain = { hasIssue: false, active: false };

  test("matches the name or the destination, ignoring case", () => {
    assert.equal(
      matchesOutputFilter(youtube, plain, "youtube en", "all"),
      true,
    );
    assert.equal(
      matchesOutputFilter(youtube, plain, "RTMP.YOUTUBE", "all"),
      true,
    );
    assert.equal(matchesOutputFilter(youtube, plain, "twitch", "all"), false);
  });

  test("an output without a destination is found by name only", () => {
    const rendition = { name: "Shared", url: null };
    assert.equal(matchesOutputFilter(rendition, plain, "shared", "all"), true);
    assert.equal(matchesOutputFilter(rendition, plain, "null", "all"), false);
  });

  test("Issues keeps an output with an issue, Active one that is active", () => {
    const parkedWithAdvice = { hasIssue: true, active: false };
    const running = { hasIssue: false, active: true };
    assert.equal(
      matchesOutputFilter(youtube, parkedWithAdvice, "", "issues"),
      true,
    );
    assert.equal(
      matchesOutputFilter(youtube, parkedWithAdvice, "", "active"),
      false,
    );
    assert.equal(matchesOutputFilter(youtube, running, "", "issues"), false);
    assert.equal(matchesOutputFilter(youtube, running, "", "active"), true);
    assert.equal(matchesOutputFilter(youtube, plain, "", "all"), true);
  });

  test("the tab and the query must both match", () => {
    const failing = { hasIssue: true, active: true };
    assert.equal(
      matchesOutputFilter(youtube, failing, "twitch", "issues"),
      false,
    );
    assert.equal(
      matchesOutputFilter(youtube, failing, "youtube", "active"),
      true,
    );
  });
});

describe("outputTabsHtml", () => {
  test("counts what each tab keeps and marks the chosen one", () => {
    const html = outputTabsHtml("active", [
      { hasIssue: true, active: true },
      { hasIssue: true, active: false },
      { hasIssue: false, active: true },
      { hasIssue: false, active: false },
    ]);
    assert.match(html, /All <span[^>]*>4</);
    assert.match(html, /Active <span[^>]*>2</);
    assert.match(html, /Issues <span[^>]*>2</);
    assert.match(html, /data-outputs-filter="active" aria-selected="true"/);
    assert.match(html, /data-outputs-filter="issues" aria-selected="false"/);
  });
});

describe("noMatchingOutputsText", () => {
  test("names the filter that hid everything", () => {
    assert.equal(
      noMatchingOutputsText(" yt ", "all"),
      "No outputs match “yt”.",
    );
    assert.equal(
      noMatchingOutputsText("", "issues"),
      "No outputs with issues.",
    );
    assert.equal(
      noMatchingOutputsText("yt", "issues"),
      "No outputs with issues match “yt”.",
    );
    assert.equal(noMatchingOutputsText("", "active"), "No active outputs.");
  });
});
