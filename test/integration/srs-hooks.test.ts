import assert from "node:assert/strict";
import childProcess from "node:child_process";
import type { TestContext } from "node:test";
import { describe, test } from "node:test";
import express from "express";
import {
  registerRejectedPublishesApi,
  registerSrsHooks,
  registerSrsLogsApi,
} from "../../src/api/srs.ts";
import type { SrsEvent } from "../../src/services/health.ts";
import { createInputState } from "../../src/services/inputState.ts";
import type { PipelineInputs } from "../../src/services/pipelineInputs.ts";
import { createRejectedPublishes } from "../../src/services/rejectedPublishes.ts";
import type { Db, Output, PipelineInput } from "../../src/types.ts";
import { createBoundedKicker } from "../../src/utils/boundedKick.ts";
import { kickSrsClientsByStreams } from "../../src/utils/srs.ts";
import { dispatch } from "../helpers/http.ts";

type Body = Record<string, unknown>;

// The fields of a rejected-publish entry that these tests look an entry up by.
interface RejectedEntry {
  label: string;
  reason: string;
}

// `backupKeys` are the assigned keys whose pipeline has backup on.
function createHarness(
  assignedKeys: string[],
  outputs: Output[] = [],
  backupKeys: string[] = [],
) {
  const app = express();
  const calls = { listPipelines: 0, listOutputs: 0 };
  let configRev = 1;
  const db = {
    getConfigRev: () => configRev,
    listOutputs: () => {
      calls.listOutputs++;
      return outputs;
    },
    listPipelines: () => {
      calls.listPipelines++;
      return assignedKeys.map((streamKey, index) => ({
        id: index + 1,
        name: `Pipeline ${index + 1}`,
        streamKey,
        groupId: null,
        backup: backupKeys.includes(streamKey),
        autoSwitch: false,
        onAir: "main" as const,
      }));
    },
  };
  const inputState = createInputState();
  // What the health poll saw of each pipeline's main and backup inputs: a test sets it.
  const liveInputs = new Map<string, "rtmp" | "srt">();
  const pipelineInputs: Pick<PipelineInputs, "isLive" | "getProtocol"> = {
    isLive: (id, input) => liveInputs.has(`${id}/${input}`),
    getProtocol: (id, input) => liveInputs.get(`${id}/${input}`) ?? null,
  };
  const rejectedPublishes = createRejectedPublishes();
  // `why` is the one field a test reads as text.
  const events: Array<
    { event: string; why?: string } & Record<string, unknown>
  > = [];
  const diagnostics = {
    event: (event: string, fields: Record<string, unknown> = {}) =>
      events.push({ event, ...fields }),
    close: async () => {},
  };
  // Each kick sweep's names, sorted; holdKicks() keeps the next sweep running until released.
  const kicks: string[][] = [];
  let kickGate: Promise<void> = Promise.resolve();
  const kick = async (streams: ReadonlySet<string>) => {
    kicks.push([...streams].sort());
    await kickGate;
  };
  // The fake has the three methods the hooks call; the rest of Db is not needed.
  registerSrsHooks(
    app,
    db as unknown as Db,
    inputState,
    pipelineInputs,
    createBoundedKicker(kick),
    rejectedPublishes,
    diagnostics,
  );
  registerRejectedPublishesApi(app, rejectedPublishes);
  return {
    calls,
    bumpConfigRev: () => {
      configRev++;
    },
    rejected: () => dispatch(app, "GET", "/api/rejected-publishes"),
    publish: (body: Body) => dispatch(app, "POST", "/api/srs/on_publish", body),
    play: (body: Body) => dispatch(app, "POST", "/api/srs/on_play", body),
    ready: () => dispatch(app, "GET", "/api/ready"),
    inputState,
    setInputLive: (
      pipelineId: number,
      input: PipelineInput,
      protocol: "rtmp" | "srt",
    ) => liveInputs.set(`${pipelineId}/${input}`, protocol),
    events,
    kicks,
    holdKicks: () => {
      let release!: () => void;
      kickGate = new Promise((resolve) => (release = resolve));
      return () => {
        kickGate = Promise.resolve();
        release();
      };
    },
  };
}

// Lets every pending sweep (and the one a released sweep starts next) finish.
async function settleKicks(): Promise<void> {
  for (let i = 0; i < 10; i++)
    await new Promise((resolve) => setImmediate(resolve));
}

describe("SRS publish hook integration", () => {
  test("the hook listener does not serve readiness (that stays on the dashboard port)", async () => {
    const harness = createHarness([]);

    await assert.rejects(harness.ready());
  });

  test('a non-IP "ip" never reaches logs or the dashboard list (no log forging)', async (t) => {
    const lines: string[] = [];
    t.mock.method(console, "log", (...args: unknown[]) =>
      lines.push(args.join(" ")),
    );
    const harness = createHarness([]);
    const forged =
      "6.6.6.6\n[srs-hook] allowed publish from 10.0.0.1: key01_<redacted>";

    const res = await harness.publish({
      app: "live",
      stream: "key01_deadbeef",
      ip: forged,
    });
    const rejected = await harness.rejected();

    assert.equal(res.status, 403);
    assert.ok(lines.length > 0);
    assert.ok(
      lines.every((l) => !l.includes("\n")),
      "no embedded newline in any log line",
    );
    assert.ok(lines.every((l) => !l.includes("allowed publish")));
    assert.equal(rejected.body.rejected[0].ip, null);
  });

  test("an invalid ip on a play is treated as non-loopback and refused (fail closed)", async () => {
    const harness = createHarness([]);

    const res = await harness.play({
      app: "live",
      stream: "key01_good",
      ip: "127.0.0.1\nx",
    });

    assert.equal(res.status, 403);
  });

  test("allows an assigned stream key", async () => {
    const harness = createHarness(["key01_good"]);

    const res = await harness.publish({ app: "live", stream: "key01_good" });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { code: 0 });
  });

  test("rejects an assigned stream key published to an app other than live", async () => {
    const harness = createHarness(["key01_good"]);

    for (const app of ["Live", "stream", undefined]) {
      const res = await harness.publish({
        app,
        stream: "key01_good",
        ip: "203.0.113.5",
      });
      assert.equal(res.status, 403, String(app));
    }
    const [entry] = (await harness.rejected()).body.rejected;
    assert.equal(entry.label, "key01");
    assert.equal(entry.reason, "assigned");
  });

  test("rejects a stream key that is no pipeline's", async () => {
    const harness = createHarness(["key01_good"]);

    const res = await harness.publish({ app: "live", stream: "key99_bad" });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("records a rejected key, listing only its label", async () => {
    const harness = createHarness(["key01_good"]);
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await harness.publish({
        app: "live",
        stream: "key02_old",
        tcUrl: "srt://127.0.0.1/live",
        ip: "127.0.0.1",
      });
      await harness.publish({
        app: "live",
        stream: "key02_old",
        ip: "127.0.0.1",
      });
    } finally {
      console.log = origLog;
    }

    const res = await harness.rejected();
    assert.equal(res.body.rejected.length, 1);
    const [entry] = res.body.rejected;
    assert.equal(entry.label, "key02");
    assert.equal(entry.reason, "unknown");
    assert.equal(entry.protocol, "rtmp");
    assert.equal(entry.attempts, 2);
    assert.ok(!JSON.stringify(res.body).includes("old"));
    // Repeats are throttled; the logged line carries the full stream name.
    const rejectedLogs = logs.filter((l) => l.includes("rejected publish"));
    assert.equal(rejectedLogs.length, 1);
    assert.ok(rejectedLogs[0].includes('"key02_old"'));
  });

  test("flags a stale key (right label, wrong secret) as unknown, a longer label too", async () => {
    const harness = createHarness(["key01_good"]);

    await harness.publish({
      app: "live",
      stream: "key01_old",
      ip: "203.0.113.5",
    });

    await harness.publish({ app: "live", stream: "key100_old" });

    const { rejected } = (await harness.rejected()).body as {
      rejected: (RejectedEntry & { ip: string | null })[];
    };
    assert.deepEqual(rejected.map((e) => e.label).sort(), ["key01", "key100"]);
    const stale = rejected.find((e) => e.label === "key01");
    assert.equal(stale?.reason, "unknown");
    assert.equal(stale?.ip, "203.0.113.5");
  });

  test("lists names that are not shaped like a stream key only as an aggregate", async () => {
    const harness = createHarness(["key01_good"]);

    const res = await harness.publish({ app: "live", stream: "random-name" });

    assert.equal(res.status, 403);
    const { rejected } = (await harness.rejected()).body;
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason, "unrecognized");
    assert.equal(rejected[0].label, "");
    assert.ok(!JSON.stringify(rejected).includes("random-name"));
  });

  test("records and logs a publish with no stream name instead of failing silently", async () => {
    const harness = createHarness(["key01_good"]);
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    let res;
    try {
      res = await harness.publish({
        app: "live",
        tcUrl: "srt://127.0.0.1/live",
      });
    } finally {
      console.log = origLog;
    }

    assert.equal(res.status, 400);
    assert.ok(logs.some((l) => l.includes("missing stream name")));
    const { rejected } = (await harness.rejected()).body;
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].protocol, "srt");
    assert.equal(rejected[0].reason, "unrecognized");
  });

  test("allowed publishes are not listed as rejected", async () => {
    const harness = createHarness(["key01_good"]);

    await harness.publish({ app: "live", stream: "key01_good" });

    assert.deepEqual((await harness.rejected()).body, {
      rejected: [],
      omitted: 0,
    });
  });

  test("records a rejected outside play (e.g. SRT id missing m=publish) apart from publishes", async () => {
    const harness = createHarness(["key01_good"]);
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    let res;
    try {
      res = await harness.play({
        app: "live",
        stream: "key01_good",
        ip: "203.0.113.5",
        tcUrl: "srt://203.0.113.9/live",
      });
      await harness.play({
        app: "live",
        stream: "abc",
        ip: "203.0.113.5",
        tcUrl: "srt://x/live",
      });
    } finally {
      console.log = origLog;
    }

    assert.equal(res.status, 403);
    const { rejected } = (await harness.rejected()).body;
    assert.equal(rejected.length, 2);
    const keyed = rejected.find((r: RejectedEntry) => r.label === "key01");
    assert.equal(keyed.kind, "play");
    assert.equal(keyed.reason, "assigned");
    assert.equal(keyed.protocol, "srt");
    const aggregate = rejected.find(
      (r: RejectedEntry) => r.reason === "unrecognized",
    );
    assert.equal(aggregate.kind, "play");
    assert.ok(!JSON.stringify(rejected).includes("good"));
    assert.ok(!JSON.stringify(rejected).includes("abc"));
    assert.ok(
      logs.some(
        (l) => l.includes("rejected play") && l.includes('"key01_good"'),
      ),
    );
    assert.ok(
      logs.some((l) => l.includes("rejected play") && l.includes('"abc"')),
    );
  });

  test("a long attacker-chosen stream or app name is cut short in logs and diagnostics", async (t) => {
    const harness = createHarness(["key01_good"]);
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));
    const long = `key07_${"x".repeat(60_000)}`;

    await harness.publish({ app: "live", stream: long, ip: "203.0.113.5" });
    await harness.publish({
      app: "y".repeat(60_000),
      stream: "key01_good",
      ip: "203.0.113.5",
    });
    await harness.play({ app: "live", stream: long, ip: "203.0.113.5" });

    assert.equal(lines.length, 3);
    for (const line of lines) assert.ok(line.length < 500, line.slice(0, 200));
    assert.ok(
      lines[0].includes(`"key07_xxx`) && lines[0].includes("60006 chars"),
    );
    assert.ok(
      lines[2].includes("rejected play") && lines[2].includes("60006 chars"),
    );
    const rejected = harness.events.filter(
      (e) => e.event === "publish-rejected",
    );
    assert.equal(rejected.length, 2);
    for (const e of rejected) assert.ok(JSON.stringify(e).length < 500);
  });

  test("loopback plays (the app own ffmpeg) are allowed and not recorded", async () => {
    const harness = createHarness(["key01_good"]);

    const res = await harness.play({
      app: "live",
      stream: "key01_good",
      ip: "127.0.0.1",
    });

    assert.equal(res.status, 200);
    assert.deepEqual((await harness.rejected()).body, {
      rejected: [],
      omitted: 0,
    });
  });

  test("does not query the DB per rejected play for key labelling", async () => {
    const harness = createHarness(["key01_good"]);

    for (let i = 0; i < 50; i++) {
      await harness.play({
        app: "live",
        stream: "key01_good",
        ip: "203.0.113.5",
      });
    }
    // One rebuild of the key set for all 50.
    assert.equal(harness.calls.listPipelines, 1);

    // A config change (e.g. a regenerated key) refreshes the labelling.
    harness.bumpConfigRev();
    await harness.play({
      app: "live",
      stream: "key01_good",
      ip: "203.0.113.5",
    });
    assert.equal(harness.calls.listPipelines, 2);
  });

  test("names that are not key-shaped never trigger a key lookup", async () => {
    const harness = createHarness(["key01_good"]);
    const before = harness.calls.listPipelines;

    for (let i = 0; i < 20; i++) {
      await harness.publish({
        app: "live",
        stream: `junk-${i}`,
        ip: "203.0.113.5",
      });
      await harness.play({
        app: "live",
        stream: `junk-${i}`,
        ip: "203.0.113.5",
      });
    }

    // Only the publish path's own pipeline lookup, once per publish.
    assert.equal(harness.calls.listPipelines - before, 20);
  });

  test("caps the rows returned and reports how many were left out", async () => {
    const harness = createHarness(["key01_good"]);

    for (let i = 10; i < 50; i++) {
      await harness.publish({
        app: "live",
        stream: `key${i}_x`,
        ip: "203.0.113.5",
      });
    }

    const { rejected, omitted } = (await harness.rejected()).body;
    assert.equal(rejected.length, 25);
    assert.equal(omitted, 15);
  });

  test("rejects a cross-protocol publish to an already-live pipeline", async () => {
    const harness = createHarness(["key01_good"]);
    harness.inputState.setPipelineState(1, true, "rtmp");

    const res = await harness.publish({
      app: "live",
      stream: "key01_good",
      tcUrl: "srt://10.0.0.1/live",
    });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("a retried cross-protocol publish is logged once per window, with diagnostics", async (t) => {
    const harness = createHarness(["key01_good"]);
    harness.inputState.setPipelineState(1, true, "rtmp");
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));

    for (let i = 0; i < 5; i += 1) {
      await harness.publish({
        app: "live",
        stream: "key01_good",
        tcUrl: "srt://10.0.0.1/live",
        ip: "127.0.0.1",
      });
    }

    assert.equal(
      lines.filter((l) => l.includes("already live via rtmp")).length,
      1,
    );
    const rejected = harness.events.filter(
      (e) => e.event === "publish-rejected",
    );
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].pipelineId, 1);
    assert.equal(rejected[0].protocol, "srt");
    assert.match(rejected[0].why ?? "", /already live via rtmp/);
  });

  test("repeated allowed publishes on one pipeline are logged once per window, with a count", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const harness = createHarness(["key01_good"]);
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));
    const publish = () =>
      harness.publish({ app: "live", stream: "key01_good", ip: "203.0.113.5" });

    for (let i = 0; i < 4; i += 1) await publish();
    t.mock.timers.tick(10_000);
    await publish();

    const allowed = lines.filter((l) => l.includes("allowed publish"));
    assert.equal(allowed.length, 2);
    assert.match(
      allowed[1],
      /3 more allowed publishes for pipeline 1 were not logged/,
    );
    assert.equal(
      harness.events.filter((e) => e.event === "publish-allowed").length,
      2,
    );
  });

  test("an allowed publish is recorded in diagnostics", async () => {
    const harness = createHarness(["key01_good"]);

    await harness.publish({
      app: "live",
      stream: "key01_good",
      ip: "203.0.113.5",
    });

    const allowed = harness.events.filter((e) => e.event === "publish-allowed");
    assert.equal(allowed.length, 1);
    assert.equal(allowed[0].pipelineId, 1);
    assert.equal(allowed[0].protocol, "rtmp");
    assert.equal(allowed[0].ip, "203.0.113.5");
  });

  test("allows a same-protocol republish to an already-live pipeline (reconnect)", async () => {
    const harness = createHarness(["key01_good"]);
    harness.inputState.setPipelineState(1, true, "rtmp");

    const res = await harness.publish({
      app: "live",
      stream: "key01_good",
      tcUrl: "rtmp://10.0.0.1/live",
    });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { code: 0 });
  });

  test("allows a publish to a currently-idle pipeline regardless of protocol", async () => {
    const harness = createHarness(["key01_good"]);

    const res = await harness.publish({
      app: "live",
      stream: "key01_good",
      tcUrl: "srt://10.0.0.1/live",
    });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { code: 0 });
  });

  test("rejects a publish with no stream field at all", async () => {
    const harness = createHarness(["key01_good"]);

    const res = await harness.publish({ app: "live" });

    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { code: 400 });
  });

  test("rejects a publish with an empty-string stream", async () => {
    const harness = createHarness(["key01_good"]);

    const res = await harness.publish({ app: "live", stream: "" });

    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { code: 400 });
  });

  test("rejecting a publish with no hookApp does not crash (skips the kick call)", async () => {
    const harness = createHarness(["key01_good"]);

    const res = await harness.publish({ stream: "key99_bad" });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("rejects a very long, non-matching stream value without crashing", async () => {
    const harness = createHarness(["key01_good"]);
    const longStream = "x".repeat(10_000);

    const res = await harness.publish({ app: "live", stream: longStream });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("a stream key match is case-sensitive and exact (no substring/prefix match)", async () => {
    const harness = createHarness(["key01_good"]);

    for (const stream of ["KEY01_GOOD", "key01_goodextra", "key01_goo"]) {
      const res = await harness.publish({ app: "live", stream });
      assert.equal(res.status, 403);
    }
  });

  test("debounces repeated kicks for the same app/stream, but not across different streams", async () => {
    const harness = createHarness(["key01_good"]);

    await harness.publish({ app: "live", stream: "key99_bad" });
    await harness.publish({ app: "live", stream: "key99_bad" });
    await harness.publish({ app: "live", stream: "key99_bad" });
    await harness.publish({ app: "live", stream: "key98_bad" });
    await settleKicks();

    assert.deepEqual(harness.kicks.flat().sort(), [
      "live/key98_bad",
      "live/key99_bad",
    ]);
  });

  // Public RTMP lets anyone send a flood of distinct stream names, and each sweep lists
  // every SRS client. One sweep at a time: the names refused meanwhile share the next.
  test("runs one kick sweep at a time, and the names refused during it share the next one", async () => {
    const harness = createHarness(["key01_good"]);
    const release = harness.holdKicks();

    await harness.publish({ app: "live", stream: "key99_bad" });
    for (const stream of ["key98_bad", "key97_bad", "key96_bad"]) {
      await harness.publish({ app: "live", stream });
    }
    assert.deepEqual(harness.kicks, [["live/key99_bad"]]);

    release();
    await settleKicks();

    assert.deepEqual(harness.kicks, [
      ["live/key99_bad"],
      ["live/key96_bad", "live/key97_bad", "live/key98_bad"],
    ]);
  });
});

// Every stream name x backup setting x where it comes from x protocol. The relay forwards
// SRT from loopback, so `loopback` is also how a bonded encoder arrives.
describe("SRS publish hook: backup input keys", () => {
  const KEY = "key01_good";
  const FROM = {
    outside: "203.0.113.5",
    loopback: "127.0.0.1",
    loopback6: "::1",
  } as const;
  const BACKUP_OFF_WHY = /backup is off for this pipeline/;
  const BACKUP_ON_WHY = /backup is on: publish to `_main` or `_backup`/;

  function body(
    stream: string,
    from: keyof typeof FROM,
    protocol: "rtmp" | "srt",
  ) {
    return {
      app: "live",
      stream,
      ip: FROM[from],
      tcUrl: protocol === "srt" ? "srt://127.0.0.1/live" : "rtmp://x/live",
    };
  }

  for (const protocol of ["rtmp", "srt"] as const) {
    for (const from of ["outside", "loopback", "loopback6"] as const) {
      const where = `${protocol} from ${from}`;

      test(`backup off: the plain key is accepted, _main and _backup are refused (${where})`, async () => {
        const harness = createHarness([KEY]);

        assert.equal(
          (await harness.publish(body(KEY, from, protocol))).status,
          200,
        );
        for (const input of ["main", "backup"]) {
          const res = await harness.publish(
            body(`${KEY}_${input}`, from, protocol),
          );
          assert.equal(res.status, 403, input);
        }
        const refused = harness.events.filter(
          (e) => e.event === "publish-rejected",
        );
        assert.equal(refused.length, 1, "one entry per key label, one log");
        assert.match(refused[0].why ?? "", BACKUP_OFF_WHY);
        const [entry] = (await harness.rejected()).body.rejected;
        assert.equal(entry.reason, "backup-off");
        assert.equal(entry.label, "key01");
      });

      test(`backup on: _main and _backup are accepted from anywhere (${where})`, async () => {
        const harness = createHarness([KEY], [], [KEY]);

        for (const input of ["main", "backup"]) {
          const res = await harness.publish(
            body(`${KEY}_${input}`, from, protocol),
          );
          assert.equal(res.status, 200, input);
          assert.deepEqual(res.body, { code: 0 });
        }
        assert.deepEqual((await harness.rejected()).body.rejected, []);
      });

      test(`backup on: the plain key is accepted from loopback only (${where})`, async () => {
        const harness = createHarness([KEY], [], [KEY]);

        const res = await harness.publish(body(KEY, from, protocol));

        if (from === "outside") {
          assert.equal(res.status, 403);
          const [entry] = (await harness.rejected()).body.rejected;
          assert.equal(entry.reason, "backup-on");
          assert.equal(entry.label, "key01");
          const refused = harness.events.find(
            (e) => e.event === "publish-rejected",
          );
          assert.match(refused?.why ?? "", BACKUP_ON_WHY);
        } else {
          assert.equal(res.status, 200);
          assert.deepEqual((await harness.rejected()).body.rejected, []);
        }
      });
    }
  }

  test("a publish with no ip is not loopback (fail closed)", async () => {
    const harness = createHarness([KEY], [], [KEY]);

    const res = await harness.publish({ app: "live", stream: KEY });

    assert.equal(res.status, 403);
  });

  test("only the exact suffixes are inputs; anything else is an unknown key", async () => {
    const harness = createHarness([KEY], [], [KEY]);

    for (const stream of [
      `${KEY}_`,
      `${KEY}_other`,
      `${KEY}_Main`,
      `${KEY}_main_main`,
      `${KEY}_main2`,
    ]) {
      const res = await harness.publish(body(stream, "outside", "rtmp"));
      assert.equal(res.status, 403, stream);
    }
    const [entry] = (await harness.rejected()).body.rejected;
    assert.equal(entry.reason, "unknown");
  });

  test("another pipeline's key with a suffix is not accepted for this one", async () => {
    const harness = createHarness([KEY, "key02_other"], [], [KEY]);

    const res = await harness.publish(
      body("key02_other_main", "outside", "rtmp"),
    );

    assert.equal(res.status, 403, "pipeline 2 has backup off");
  });

  test("a refused backup publish is kicked like any other refused key", async () => {
    const harness = createHarness([KEY]);

    await harness.publish(body(`${KEY}_main`, "outside", "rtmp"));
    await settleKicks();

    assert.deepEqual(harness.kicks, [[`live/${KEY}_main`]]);
  });

  test("the protocol rule applies to each input on its own", async () => {
    const harness = createHarness([KEY], [], [KEY]);
    harness.setInputLive(1, "main", "rtmp");

    const crossed = await harness.publish(
      body(`${KEY}_main`, "outside", "srt"),
    );
    const sameProtocol = await harness.publish(
      body(`${KEY}_main`, "outside", "rtmp"),
    );
    const otherInput = await harness.publish(
      body(`${KEY}_backup`, "outside", "srt"),
    );

    assert.equal(crossed.status, 403);
    assert.equal(sameProtocol.status, 200);
    assert.equal(otherInput.status, 200, "backup is not live: any protocol");
    const refused = harness.events.filter(
      (e) => e.event === "publish-rejected",
    );
    assert.match(refused[0].why ?? "", /main input already live via rtmp/);
  });

  test("the Switcher may swap the plain key to the other protocol; without backup a live key may not", async () => {
    // Backup on: the plain key is the Switcher's. Switching to an input that publishes the
    // other protocol is a publish of the other protocol on a key the 5 s poll still shows
    // live, which must not be refused.
    const on = createHarness([KEY], [], [KEY]);
    on.setInputLive(1, "main", "srt");
    on.inputState.setPipelineState(1, true, "rtmp");
    const swapped = await on.publish(body(KEY, "loopback", "srt"));
    assert.equal(swapped.status, 200);

    // Backup off: an encoder cannot take a live key over by another protocol.
    const off = createHarness([KEY]);
    off.inputState.setPipelineState(1, true, "rtmp");
    const crossed = await off.publish(body(KEY, "loopback", "srt"));
    assert.equal(crossed.status, 403);
  });

  test("a play of an input stream name from outside is listed against its pipeline's label", async () => {
    const harness = createHarness([KEY], [], [KEY]);

    await harness.play({
      app: "live",
      stream: `${KEY}_backup`,
      ip: "203.0.113.5",
    });

    const [entry] = (await harness.rejected()).body.rejected;
    assert.equal(entry.kind, "play");
    assert.equal(entry.reason, "assigned");
  });

  test("allowed publishes of each input are logged on their own", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const harness = createHarness([KEY], [], [KEY]);
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));

    await harness.publish(body(`${KEY}_main`, "outside", "rtmp"));
    await harness.publish(body(`${KEY}_backup`, "outside", "rtmp"));

    const allowed = lines.filter((l) => l.includes("allowed publish"));
    assert.equal(allowed.length, 2);
  });
});

describe("kickSrsClientsByStreams", () => {
  test("lists the clients once and disconnects only those on the given streams", async (t) => {
    const clients = [
      { id: "c1", app: "live", stream: "key97_bad" },
      { id: "c2", app: "live", stream: "key96_bad" },
      { id: "c3", app: "live", stream: "key01_good" },
      { id: "c4", app: "other", stream: "key97_bad" },
    ];
    let listings = 0;
    const deleted: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (url: string, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          deleted.push(url.slice(url.lastIndexOf("/") + 1));
          return { ok: true, json: async () => ({}) };
        }
        listings += 1;
        return { ok: true, json: async () => ({ clients }) };
      },
    );

    await kickSrsClientsByStreams(
      new Set(["live/key97_bad", "live/key96_bad"]),
    );

    assert.equal(listings, 1);
    assert.deepEqual(deleted.sort(), ["c1", "c2"]);
  });
});

describe("SRS publish hook: internal app (shared encodes)", () => {
  const rendition = (overrides: Partial<Output> = {}): Output => ({
    id: "1-2",
    pipelineId: 1,
    seq: 2,
    name: "r1_720p",
    watchUrl: "",
    lastError: null,
    hasErrorHistory: false,
    desiredState: "running",
    url: "rtmp://127.0.0.1:21935/internal/r1_720p_a0",
    videoEncoding: "720p",
    audioEncoding: "0",
    ...overrides,
  });
  const publish = (
    harness: ReturnType<typeof createHarness>,
    overrides: Body = {},
  ) =>
    harness.publish({
      app: "internal",
      stream: "r1_720p_a0",
      ip: "127.0.0.1",
      tcUrl: "rtmp://127.0.0.1:21935/internal",
      ...overrides,
    });

  test("accepts a loopback publish for a running rendition", async () => {
    const harness = createHarness(["key01_good"], [rendition()]);

    const res = await publish(harness);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { code: 0 });
  });

  test("accepts IPv6 and mapped-IPv4 loopback", async () => {
    const harness = createHarness(["key01_good"], [rendition()]);

    for (const ip of ["::1", "::ffff:127.0.0.1", "127.0.0.5"]) {
      const res = await publish(harness, { ip });
      assert.equal(res.status, 200, ip);
    }
  });

  test("rejects a publish from a non-loopback address without touching the DB", async () => {
    const harness = createHarness(["key01_good"], [rendition()]);

    const res = await publish(harness, { ip: "203.0.113.9" });

    assert.equal(res.status, 403);
    assert.equal(harness.calls.listOutputs, 0);
  });

  test("rejects an unknown stream name", async () => {
    const harness = createHarness(["key01_good"], [rendition()]);

    const res = await publish(harness, { stream: "r1_1080p_a0" });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("rejects a rendition whose desired state is stopped", async () => {
    const harness = createHarness(
      ["key01_good"],
      [rendition({ desiredState: "stopped" })],
    );

    const res = await publish(harness);

    assert.equal(res.status, 403);
  });

  test("rejects a stream that is not a rendition row (a user output with the same URL tail)", async () => {
    const harness = createHarness(
      ["key01_good"],
      [rendition({ url: "rtmp://example.com/internal/r1_720p_a0" })],
    );

    const res = await publish(harness);

    assert.equal(res.status, 403);
  });

  test("rejects a pipeline key published under the internal app", async () => {
    const harness = createHarness(["key01_good"], [rendition()]);

    const res = await publish(harness, { stream: "key01_good" });

    assert.equal(res.status, 403);
  });

  test("rejects an SRT publish into the internal app even from loopback", async () => {
    const harness = createHarness(["key01_good"], [rendition()]);

    const res = await publish(harness, { tcUrl: "srt://127.0.0.1:10080" });

    assert.equal(res.status, 403);
  });

  test("a rejected internal publish is recorded and listed", async () => {
    const harness = createHarness(["key01_good"], [rendition()]);

    await publish(harness, { stream: "bogus", ip: "203.0.113.9" });
    const list = await harness.rejected();

    assert.equal(list.body.rejected.length + list.body.omitted > 0, true);
  });

  test("the live app behaves as before when renditions exist", async () => {
    const harness = createHarness(["key01_good"], [rendition()]);

    const ok = await harness.publish({ app: "live", stream: "key01_good" });
    const bad = await harness.publish({ app: "live", stream: "r1_720p_a0" });

    assert.equal(ok.status, 200);
    assert.equal(bad.status, 403);
    assert.equal(harness.calls.listOutputs, 0);
  });
});

describe("SRS play hook integration", () => {
  test("allows plays from loopback (app ffmpeg pulls)", async () => {
    const harness = createHarness(["key01_good"]);

    for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const res = await harness.play({ app: "live", stream: "key01_good", ip });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { code: 0 });
    }
  });

  test("rejects plays from any non-loopback address", async () => {
    const harness = createHarness(["key01_good"]);

    for (const ip of [
      "203.0.113.5",
      "10.0.0.4",
      "::ffff:203.0.113.5",
      undefined,
    ]) {
      const res = await harness.play({ app: "live", stream: "key01_good", ip });
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { code: 403 });
    }
  });

  test("rejects an ip that merely starts with a loopback-like prefix but is not localhost", async () => {
    const harness = createHarness(["key01_good"]);

    // '127' without the trailing dot must not match the '127.' prefix check.
    for (const ip of ["1270.0.0.1", "127", "::ffff:127", "localhost"]) {
      const res = await harness.play({ app: "live", stream: "key01_good", ip });
      assert.equal(res.status, 403);
    }
  });

  test("loopback plays succeed even with no stream field (hook does not validate stream on play)", async () => {
    const harness = createHarness(["key01_good"]);

    const res = await harness.play({ app: "live", ip: "127.0.0.1" });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { code: 0 });
  });
});

describe("SRS logs API integration", () => {
  function createLogsHarness(
    t: TestContext,
    {
      execError,
      execOutput = "",
    }: { execError?: Error; execOutput?: string } = {},
  ) {
    const app = express();
    const events: SrsEvent[] = [
      { source: "srs", type: "recovered", message: "test event", ts: 1 },
    ];
    t.mock.method(
      childProcess,
      "execFile",
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        queueMicrotask(() => cb(execError ?? null, execOutput, ""));
      },
    );
    registerSrsLogsApi(app, () => events);
    return {
      events,
      get: () => dispatch(app, "GET", "/api/srs-logs"),
    };
  }

  test("returns app-level srs events alongside empty log tails when journalctl is unavailable", async (t) => {
    const harness = createLogsHarness(t, {
      execError: new Error("journalctl: command not found"),
    });

    const res = await harness.get();

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.events, harness.events);
    assert.deepEqual(res.body.srs, { lines: [], source: "none" });
    assert.deepEqual(res.body.dashboard, { lines: [], source: "none" });
    assert.deepEqual(res.body.relay, { lines: [], source: "none" });
  });

  test("parses non-empty journal output into lines with source=journal", async (t) => {
    const harness = createLogsHarness(t, {
      execOutput: "line one\nline two\n\n",
    });

    const res = await harness.get();

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.srs, {
      lines: ["line one", "line two"],
      source: "journal",
    });
    assert.deepEqual(res.body.dashboard, {
      lines: ["line one", "line two"],
      source: "journal",
    });
  });

  test("blank-only journal output is treated as no logs (source=none)", async (t) => {
    const harness = createLogsHarness(t, { execOutput: "\n\n   \n" });

    const res = await harness.get();

    assert.deepEqual(res.body.srs, { lines: [], source: "none" });
  });
});
