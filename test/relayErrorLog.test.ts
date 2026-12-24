import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RelayErrorRecord } from "../src/utils/relayErrorLog.ts";
import {
  createRelayErrorLog,
  RELAY_ERROR_DIAGNOSTICS_INTERVAL_MS,
  RELAY_ERROR_FRESH_MS,
  RELAY_ERROR_MERGE_WINDOW_MS,
  relayErrorSignature,
  relayErrorText,
} from "../src/utils/relayErrorLog.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const T0 = 10_000_000;

// The record a poll produced, which a test that reads its fields expects to exist.
function recorded(record: RelayErrorRecord | null): RelayErrorRecord {
  assert.ok(record, "expected the poll to produce a record");
  return record;
}

const inputError = (port: number, reason = "Connection was broken") =>
  `Input error from peer 203.0.113.9:${port}: ${reason}`;
const timeout = (port: number) => inputError(port, "Connection timed out");

describe("relay error text", () => {
  test("drops the stream id, which holds the key", () => {
    assert.equal(
      relayErrorText(
        "Input error from peer 203.0.113.9:4000 streamid=key01_secret: Connection was broken",
      ),
      "Input error from peer 203.0.113.9:4000: Connection was broken",
    );
  });

  test("the same failure has one signature whatever the peer port", () => {
    assert.equal(
      relayErrorSignature(inputError(40123)),
      relayErrorSignature(inputError(51888)),
    );
    assert.notEqual(
      relayErrorSignature(timeout(40123)),
      relayErrorSignature(inputError(40123)),
    );
  });
});

describe("relay error log", () => {
  test("records an error once and merges its repeats into that line", () => {
    const log = createRelayErrorLog();
    const first = recorded(log.observe(1, T0, timeout(1000), T0));
    assert.equal(first.kind, "new");
    log.setLogId(1, 42);

    // The same poll again: nothing new.
    assert.equal(log.observe(1, T0 + 5 * SECOND, timeout(1000), T0), null);

    const second = recorded(
      log.observe(1, T0 + 10 * SECOND, timeout(2000), T0 + 3 * SECOND),
    );
    assert.equal(second.kind, "repeat");
    assert.equal(second.logId, 42);
    assert.equal(second.count, 2);
    assert.match(second.message, /\(seen 2 times over 3 s\)$/);

    const later = recorded(
      log.observe(1, T0 + 5 * MINUTE, timeout(16000), T0 + 5 * MINUTE),
    );
    assert.equal(later.count, 3);
    assert.match(later.message, /\(seen 3 times over 5 min\)$/);
  });

  test("a different error is a new line, and the old one is not merged back into", () => {
    const log = createRelayErrorLog();
    log.observe(1, T0, timeout(1000), T0);
    log.setLogId(1, 1);
    const other = recorded(
      log.observe(1, T0 + 5 * SECOND, inputError(40123), T0 + 4 * SECOND),
    );
    assert.equal(other.kind, "new");
    log.setLogId(1, 2);
    // The timeout returns: the open episode is the broken connection, so a new line.
    assert.equal(
      recorded(log.observe(1, T0 + 10 * SECOND, timeout(1000), T0 + 8 * SECOND))
        .kind,
      "new",
    );
  });

  test("an error that returns after the merge window is a new line", () => {
    const log = createRelayErrorLog();
    log.observe(1, T0, timeout(1000), T0);
    log.setLogId(1, 1);
    const again = recorded(
      log.observe(
        1,
        T0 + RELAY_ERROR_MERGE_WINDOW_MS + MINUTE,
        timeout(1000),
        T0 + RELAY_ERROR_MERGE_WINDOW_MS + MINUTE,
      ),
    );
    assert.equal(again.kind, "new");
  });

  test("a retry after the session restarted (error cleared) still merges", () => {
    const log = createRelayErrorLog();
    log.observe(1, T0, inputError(40123), T0);
    log.setLogId(1, 7);
    assert.equal(log.observe(1, T0 + 5 * SECOND, null, null), null);
    const again = recorded(
      log.observe(1, T0 + 30 * SECOND, inputError(40999), T0 + 25 * SECOND),
    );
    assert.equal(again.kind, "repeat");
    assert.equal(again.logId, 7);
  });

  test("does not log an old error that was already there when the dashboard started", () => {
    const log = createRelayErrorLog();
    const old = T0 - RELAY_ERROR_FRESH_MS - SECOND;
    assert.equal(log.observe(1, T0, timeout(1000), old), null);
    assert.equal(
      log.observe(1, T0 + 5 * SECOND, timeout(1000), old),
      null,
      "and not on later polls",
    );
    // A fresh one right after is recorded.
    assert.equal(
      recorded(log.observe(1, T0 + 10 * SECOND, timeout(2000), T0 + 8 * SECOND))
        .kind,
      "new",
    );
    // A fresh error on the first poll is recorded.
    assert.equal(
      recorded(
        createRelayErrorLog().observe(2, T0, timeout(1000), T0 - 2 * SECOND),
      ).kind,
      "new",
    );
  });

  test("diagnostics get the first occurrence and then one repeat a minute at most", () => {
    const log = createRelayErrorLog();
    assert.equal(
      recorded(log.observe(1, T0, timeout(1000), T0)).diagnostics,
      true,
    );
    log.setLogId(1, 1);
    let count = 0;
    for (let t = 16 * SECOND; t <= 3 * MINUTE; t += 16 * SECOND) {
      if (recorded(log.observe(1, T0 + t, timeout(16000), T0 + t)).diagnostics)
        count++;
    }
    // About 11 repeats a minute... only about one a minute reaches diagnostics.
    assert.ok(count >= 2 && count <= 4, `got ${count}`);
    assert.ok(RELAY_ERROR_DIAGNOSTICS_INTERVAL_MS >= MINUTE);
  });

  test("pipelines are independent and deleted ones are forgotten", () => {
    const log = createRelayErrorLog();
    log.observe(1, T0, timeout(1000), T0);
    assert.equal(recorded(log.observe(2, T0, timeout(1000), T0)).kind, "new");
    log.keepOnly(new Set([2]));
    // Pipeline 1 starts afresh: an old error is not logged as new.
    assert.equal(log.observe(1, T0 + MINUTE, timeout(1000), T0), null);
  });
});
