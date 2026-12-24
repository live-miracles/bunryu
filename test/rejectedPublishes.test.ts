import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createRejectedPublishes } from "../src/services/rejectedPublishes.ts";

// A stream key is 32 hex characters; the store keeps only the first 4.
const key = (head: string, fill = "0") => head + fill.repeat(28);

function clockedStore() {
  let t = 1_000_000;
  const store = createRejectedPublishes(() => t);
  return {
    store,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("rejected publishes store", () => {
  test("keeps one entry per key label (its first 4 hex characters) and counts attempts", () => {
    const { store, advance } = clockedStore();
    store.record(key("a1a1"), "unknown", "srt", "127.0.0.1", "publish");
    advance(1000);
    store.record(key("a1a1"), "unknown", "srt", "127.0.0.1", "publish");
    store.record(key("b2b2"), "unknown", "rtmp", "203.0.113.1", "publish");

    const list = store.list();
    assert.equal(list.length, 2);
    const k1 = list.find((e) => e.label === "a1a1…");
    assert.ok(k1);
    assert.equal(k1.attempts, 2);
    assert.equal(k1.reason, "unknown");
    assert.equal(list.find((e) => e.label === "b2b2…")?.reason, "unknown");
  });

  test("a refused back_ or swch_ name is listed by its prefix and first 4 hex characters, never the rest", () => {
    const { store } = clockedStore();
    store.record(
      `back_${key("a1a1", "f")}`,
      "backup-off",
      "srt",
      "203.0.113.5",
      "publish",
    );
    store.record(
      `swch_${key("b2b2", "f")}`,
      "switcher",
      "rtmp",
      "203.0.113.6",
      "publish",
    );

    const list = store.list();
    assert.deepEqual(list.map((e) => [e.label, e.reason]).sort(), [
      ["back_a1a1…", "backup-off"],
      ["swch_b2b2…", "switcher"],
    ]);
    assert.ok(!JSON.stringify(list).includes("ffff"));
  });

  test("lists the most recent attempt first with its age", () => {
    const { store, advance } = clockedStore();
    store.record(key("a1a1"), "unknown", "rtmp", null, "publish");
    advance(5000);
    store.record(key("b2b2"), "unknown", "rtmp", null, "publish");
    advance(2000);

    const list = store.list();
    assert.deepEqual(
      list.map((e) => [e.label, e.lastAttemptAgoMs]),
      [
        ["b2b2…", 2000],
        ["a1a1…", 7000],
      ],
    );
  });

  test("drops entries that have not retried within the retention window", () => {
    const { store, advance } = clockedStore();
    store.record(key("a1a1"), "unknown", "rtmp", null, "publish");
    advance(5 * 60_000 + 1);
    assert.deepEqual(store.list(), []);
  });

  test("throttles repeated log lines per label and reports the suppressed count", () => {
    const { store, advance } = clockedStore();
    const first = store.record(key("a1a1"), "unknown", "srt", null, "publish");
    assert.equal(first.shouldLog, true);
    for (let i = 0; i < 5; i++) {
      advance(1000);
      assert.equal(
        store.record(key("a1a1"), "unknown", "srt", null, "publish").shouldLog,
        false,
      );
    }
    // A different key still logs immediately.
    assert.equal(
      store.record(key("b2b2"), "unknown", "srt", null, "publish").shouldLog,
      true,
    );
    advance(60_000);
    const again = store.record(key("a1a1"), "unknown", "srt", null, "publish");
    assert.equal(again.shouldLog, true);
    assert.equal(again.suppressed, 5);
  });

  test("folds all non-key names into one aggregate entry per protocol, without the name", () => {
    const { store } = clockedStore();
    const first = store.record(
      "whatever",
      "unknown",
      "rtmp",
      "203.0.113.9",
      "publish",
    );
    assert.equal(first.shouldLog, true);
    assert.equal(
      store.record("another", "unknown", "rtmp", null, "publish").shouldLog,
      false,
    );
    store.record("", "unknown", "srt", "127.0.0.1", "publish");
    for (let i = 0; i < 500; i++)
      store.record(`junk-${i}`, "unknown", "rtmp", null, "publish");

    const list = store.list();
    assert.equal(list.length, 2);
    const rtmp = list.find((e) => e.protocol === "rtmp");
    assert.ok(rtmp);
    assert.equal(rtmp.reason, "unrecognized");
    assert.equal(rtmp.label, "");
    assert.equal(rtmp.attempts, 502);
    assert.equal(rtmp.streams, 100);
    assert.equal(rtmp.streamsCapped, true);
    assert.equal(list.find((e) => e.protocol === "srt")?.streams, 1);
    assert.ok(!JSON.stringify(list).includes("whatever"));
    assert.ok(!JSON.stringify(list).includes("junk"));
  });

  test("counts distinct unrecognized names, not attempts, and ages them out", () => {
    const { store, advance } = clockedStore();
    for (let i = 0; i < 20; i++) {
      store.record("typo-a", "unknown", "srt", null, "publish");
      store.record("typo-b", "unknown", "srt", null, "publish");
      advance(1000);
    }
    let [entry] = store.list();
    assert.equal(entry.attempts, 40);
    assert.equal(entry.streams, 2);
    assert.equal(entry.streamsCapped, false);

    // typo-b stops retrying; typo-a keeps going, so only it stays counted.
    for (let i = 0; i < 6 * 60; i++) {
      store.record("typo-a", "unknown", "srt", null, "publish");
      advance(1000);
    }
    [entry] = store.list();
    assert.equal(entry.streams, 1);
  });

  test("only exactly 32 lowercase hex characters, with or without an input prefix, is key-shaped", () => {
    const { store } = clockedStore();
    for (const name of [
      key("a1a1").slice(0, -1),
      `${key("a1a1")}0`,
      key("A1A1"),
      `backup_${key("a1a1")}`,
      `${key("a1a1")}_main`,
    ])
      store.record(name, "unknown", "rtmp", null, "publish");
    store.record(`back_${key("a1a1")}`, "unknown", "rtmp", null, "publish");
    assert.deepEqual(
      store
        .list()
        .map((e) => [e.label, e.reason])
        .sort(),
      [
        ["", "unrecognized"],
        ["back_a1a1…", "unknown"],
      ],
    );
  });

  test("a key label always counts as one stream", () => {
    const { store } = clockedStore();
    store.record(key("a1a1"), "unknown", "srt", null, "publish");
    store.record(key("a1a1", "b"), "unknown", "srt", null, "publish");
    const [entry] = store.list();
    assert.equal(entry.streams, 1);
    assert.equal(entry.streamsCapped, false);
  });

  test("keeps play and publish rejections of the same key as separate entries", () => {
    const { store } = clockedStore();
    store.record(key("a1a1"), "unknown", "srt", null, "publish");
    const play = store.record(
      key("a1a1"),
      "assigned",
      "srt",
      "203.0.113.7",
      "play",
    );
    assert.equal(play.shouldLog, true);

    const list = store.list();
    assert.equal(list.length, 2);
    assert.equal(list.find((e) => e.kind === "publish")?.reason, "unknown");
    const playEntry = list.find((e) => e.kind === "play");
    assert.ok(playEntry);
    assert.equal(playEntry.reason, "assigned");
    assert.equal(playEntry.label, "a1a1…");
  });

  test("aggregates unrecognized play names separately from publish names", () => {
    const { store } = clockedStore();
    store.record("abc", "unknown", "srt", null, "play");
    store.record("abd", "unknown", "srt", null, "play");
    store.record("abe", "unknown", "srt", null, "publish");

    const list = store.list();
    assert.equal(list.length, 2);
    const play = list.find((e) => e.kind === "play");
    assert.ok(play);
    assert.equal(play.reason, "unrecognized");
    assert.equal(play.streams, 2);
    assert.equal(list.find((e) => e.kind === "publish")?.streams, 1);
  });

  test("stays bounded under a flood of distinct key labels", () => {
    const { store } = clockedStore();
    for (let i = 0; i < 1000; i++)
      store.record(
        key(i.toString(16).padStart(4, "0")),
        "unknown",
        "rtmp",
        null,
        "publish",
      );
    assert.ok(store.list().length <= 200);
  });
});

describe("rejected publishes suppressed-count flush", () => {
  test("reports the suppressed count once the window ends even if the attempts stop", () => {
    let t = 1_000_000;
    const lines: string[] = [];
    const store = createRejectedPublishes(
      () => t,
      (line) => lines.push(line),
    );
    assert.equal(
      store.record(key("a1a1"), "unknown", "srt", "127.0.0.1", "publish")
        .shouldLog,
      true,
    );
    for (let i = 0; i < 3; i += 1) {
      t += 1000;
      store.record(key("a1a1"), "unknown", "srt", "127.0.0.1", "publish");
    }
    // The attempts stop; the dashboard's next list() runs the prune.
    t += 61_000;
    store.list();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /3 more rejected publish attempts for a1a1…/);
    // Flushed once, not again on the next prune.
    t += 61_000;
    store.list();
    assert.equal(lines.length, 1);
  });

  test("counts each hook's held-back attempts under its own name", () => {
    let t = 1_000_000;
    const lines: string[] = [];
    const store = createRejectedPublishes(
      () => t,
      (line) => lines.push(line),
    );
    const refuse = () =>
      store.record(key("a1a1"), "unknown", "srt", null, "publish");
    refuse();
    assert.equal(
      store.record(key("a1a1"), "unknown", "rtmp", null, "publish").shouldLog,
      true,
    );
    refuse();
    t += 61_000;
    store.list();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[goryu-hook\] 1 more rejected publish attempts/);
  });
});
