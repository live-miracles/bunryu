import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createLegHistory } from "../public/ts/core/leg-history.ts";
import { CHART_HISTORY_MS } from "../public/ts/core/metrics-history.ts";
import type { LegHistoryData, LegHistorySeries } from "../public/ts/types.ts";

const BASE = 100 * 60 * 60 * 1000;

const series = (
  ip: string,
  timestamps: number[],
  port = 5000,
  input: LegHistorySeries["input"] = "main",
  link = 1,
): LegHistorySeries => ({
  input,
  link,
  ip,
  port,
  samples: timestamps.map((ts) => ({ ts, lossTotal: 0, dropTotal: 0 })),
});

// One fetch the code under test has made; the test settles it when it chooses.
interface PendingCall {
  id: string;
  after?: number;
  resolve: (data: LegHistoryData | null) => void;
  reject: (error: unknown) => void;
}

function harness() {
  const calls: PendingCall[] = [];
  const history = createLegHistory({
    fetch: (id, after) =>
      new Promise((resolve, reject) =>
        calls.push({ id, after, resolve, reject }),
      ),
  });
  // A refresh answered at once with these legs.
  const load = async (id: string, legs: LegHistorySeries[]) => {
    const outcome = history.refresh(id);
    calls.at(-1)?.resolve({ pipelineId: Number(id), legs });
    return outcome;
  };
  const stamps = (id: string) =>
    Object.fromEntries(
      (history.legs(id) ?? []).map((l) => [l.ip, l.samples.map((s) => s.ts)]),
    );
  return { history, calls, load, stamps };
}

describe("leg history", () => {
  test("fetches everything first, then only what is newer than the latest sample of any leg", async () => {
    const { history, calls, load, stamps } = harness();
    assert.equal(history.legs("1"), null);
    assert.equal(
      await load("1", [
        series("10.0.0.1", [BASE, BASE + 5000]),
        series("10.0.0.2", [BASE]),
      ]),
      "ok",
    );
    // The first leg is back on another port; the second has nothing new.
    await load("1", [
      series("10.0.0.1", [BASE + 5000, BASE + 10_000], 6000),
      series("10.0.0.2", []),
    ]);
    assert.deepEqual(
      calls.map((c) => c.after),
      [undefined, BASE + 5000],
    );
    assert.deepEqual(stamps("1"), {
      "10.0.0.1": [BASE, BASE + 5000, BASE + 10_000],
      "10.0.0.2": [BASE],
    });
  });

  test("the two inputs' legs from one address stay apart", async () => {
    const { history, load } = harness();
    const both = (ts: number) => [
      series("10.0.0.1", [ts]),
      series("10.0.0.1", [ts], 7000, "backup"),
    ];
    await load("1", both(BASE));
    await load("1", both(BASE + 5000));
    assert.deepEqual(
      history.legs("1")?.map((l) => [l.input, l.samples.map((s) => s.ts)]),
      [
        ["main", [BASE, BASE + 5000]],
        ["backup", [BASE, BASE + 5000]],
      ],
    );
    // Backup turned off: the server no longer lists its legs.
    await load("1", [series("10.0.0.1", [])]);
    assert.deepEqual(
      history.legs("1")?.map((l) => l.input),
      ["main"],
    );
  });

  test("two legs from one address stay apart", async () => {
    const { history, load } = harness();
    const both = (ts: number) => [
      series("10.0.0.1", [ts], 5000),
      series("10.0.0.1", [ts], 7000, "main", 2),
    ];
    await load("1", both(BASE));
    await load("1", both(BASE + 5000));
    assert.deepEqual(
      history.legs("1")?.map((l) => [l.link, l.samples.map((s) => s.ts)]),
      [
        [1, [BASE, BASE + 5000]],
        [2, [BASE, BASE + 5000]],
      ],
    );
  });

  test("drops the samples, and then the legs, older than the server keeps", async () => {
    const { load, stamps } = harness();
    await load("1", [
      series("10.0.0.1", [BASE, BASE + 5000]),
      series("10.0.0.2", [BASE]),
    ]);
    const newest = BASE + 5000 + CHART_HISTORY_MS;
    await load("1", [series("10.0.0.1", [newest])]);
    assert.deepEqual(stamps("1"), { "10.0.0.1": [BASE + 5000, newest] });
  });

  test("a failed refresh keeps what was loaded", async () => {
    const { history, calls, load, stamps } = harness();
    await load("1", [series("10.0.0.1", [BASE])]);
    const refused = history.refresh("1");
    calls.at(-1)?.resolve(null);
    assert.equal(await refused, "failed");
    const broken = history.refresh("1");
    calls.at(-1)?.reject(new Error("offline"));
    assert.equal(await broken, "failed");
    assert.deepEqual(stamps("1"), { "10.0.0.1": [BASE] });
  });

  test("a response for a pipeline no longer open is dropped", async () => {
    const { history, calls, load, stamps } = harness();
    const slow = history.refresh("1");
    await load("2", [series("10.0.0.2", [BASE])]);
    calls[0].resolve({ pipelineId: 1, legs: [series("10.0.0.1", [BASE])] });
    assert.equal(await slow, "superseded");
    assert.equal(history.legs("1"), null);
    assert.deepEqual(stamps("2"), { "10.0.0.2": [BASE] });
  });

  test("a poll does not fetch again while the last fetch is under way", async () => {
    const { history, calls } = harness();
    void history.refresh("1");
    assert.equal(await history.refresh("1"), "superseded");
    assert.equal(calls.length, 1);
  });
});
