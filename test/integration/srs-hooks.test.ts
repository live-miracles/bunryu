import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { describe, test } from "node:test";
import express from "express";
import { jsonErrorHandler } from "../../src/api/errors.ts";
import {
  registerRejectedPublishesApi,
  registerSrsHooks,
  registerSrsLogsApi,
} from "../../src/api/srs.ts";
import type { SrsEvent } from "../../src/services/health.ts";
import { createInputState } from "../../src/services/inputState.ts";
import type { PipelineInputs } from "../../src/services/pipelineInputs.ts";
import { createRejectedPublishes } from "../../src/services/rejectedPublishes.ts";
import type { Db, PipelineInput } from "../../src/types.ts";
import { createBoundedKicker } from "../../src/utils/boundedKick.ts";
import { kickSrsClientsByStreams } from "../../src/utils/srs.ts";
import { dispatch } from "../helpers/http.ts";

// Stream keys are 32 hex characters; a rejected one is listed by its first 4.
const hexKey = (head: string, fill = "0") => head + fill.repeat(28);
const GOOD = hexKey("a1a1");
const STALE = hexKey("a1a1", "f"); // the good key's first 4, another secret
const OLD = hexKey("b2b2");
const OLD2 = hexKey("c3c3");
const UNKNOWN = hexKey("e5e5");
const OTHER = hexKey("b2b2", "1");
const BAD96 = hexKey("d4d5");
const BAD97 = hexKey("d4d6");
const BAD98 = hexKey("d4d7");
const BAD99 = hexKey("d4d8");

type Body = Record<string, unknown>;

// The fields of a rejected-publish entry that these tests look an entry up by.
interface RejectedEntry {
  label: string;
  reason: string;
}

// `backupKeys` are the assigned keys whose pipeline has backup on.
function createHarness(
  assignedKeys: string[],
  // The internal streams the shared encodes serve (those that are wanted now).
  servedStreams: string[] = [],
  backupKeys: string[] = [],
) {
  // Parsed and failing as the hook listener in index.ts does.
  const app = express();
  app.use(express.json());
  const calls = { listPipelines: 0, servesStream: 0 };
  let configRev = 1;
  const db = {
    getConfigRev: () => configRev,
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
    {
      servesStream: (name) => {
        calls.servesStream++;
        return servedStreams.includes(name);
      },
    },
    rejectedPublishes,
    diagnostics,
  );
  registerRejectedPublishesApi(app, rejectedPublishes);
  app.use(jsonErrorHandler);
  return {
    app,
    db,
    goryu: (body: Body) => dispatch(app, "POST", "/api/goryu/on_publish", body),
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
    const forged = "6.6.6.6\n[srs-hook] allowed publish from 10.0.0.1: a1a1…";

    const res = await harness.publish({
      app: "live",
      stream: UNKNOWN,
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
      stream: GOOD,
      ip: "127.0.0.1\nx",
    });

    assert.equal(res.status, 403);
  });

  test("allows an assigned stream key", async () => {
    const harness = createHarness([GOOD]);

    const res = await harness.publish({ app: "live", stream: GOOD });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { code: 0 });
  });

  test("rejects an assigned stream key published to an app other than live", async () => {
    const harness = createHarness([GOOD]);

    for (const app of ["Live", "stream", undefined]) {
      const res = await harness.publish({
        app,
        stream: GOOD,
        ip: "203.0.113.5",
      });
      assert.equal(res.status, 403, String(app));
    }
    const [entry] = (await harness.rejected()).body.rejected;
    assert.equal(entry.label, "a1a1…");
    assert.equal(entry.reason, "assigned");
  });

  test("rejects a stream key that is no pipeline's", async () => {
    const harness = createHarness([GOOD]);

    const res = await harness.publish({ app: "live", stream: BAD99 });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("records a rejected key, listing only its label", async () => {
    const harness = createHarness([GOOD]);
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await harness.publish({
        app: "live",
        stream: OLD,
        tcUrl: "srt://127.0.0.1/live",
        ip: "127.0.0.1",
      });
      await harness.publish({
        app: "live",
        stream: OLD,
        ip: "127.0.0.1",
      });
    } finally {
      console.log = origLog;
    }

    const res = await harness.rejected();
    assert.equal(res.body.rejected.length, 1);
    const [entry] = res.body.rejected;
    assert.equal(entry.label, "b2b2…");
    assert.equal(entry.reason, "unknown");
    assert.equal(entry.protocol, "rtmp");
    assert.equal(entry.attempts, 2);
    assert.ok(!JSON.stringify(res.body).includes(OLD));
    // Repeats are throttled; the logged line carries the full stream name.
    const rejectedLogs = logs.filter((l) => l.includes("rejected publish"));
    assert.equal(rejectedLogs.length, 1);
    assert.ok(rejectedLogs[0].includes(OLD));
  });

  test("flags a stale key (right label, wrong secret) as unknown, a longer label too", async () => {
    const harness = createHarness([GOOD]);

    await harness.publish({
      app: "live",
      stream: STALE,
      ip: "203.0.113.5",
    });

    await harness.publish({ app: "live", stream: OLD2 });

    const { rejected } = (await harness.rejected()).body as {
      rejected: (RejectedEntry & { ip: string | null })[];
    };
    assert.deepEqual(rejected.map((e) => e.label).sort(), ["a1a1…", "c3c3…"]);
    const stale = rejected.find((e) => e.label === "a1a1…");
    assert.equal(stale?.reason, "unknown");
    assert.equal(stale?.ip, "203.0.113.5");
  });

  test("lists names that are not shaped like a stream key only as an aggregate", async () => {
    const harness = createHarness([GOOD]);

    const res = await harness.publish({ app: "live", stream: "random-name" });

    assert.equal(res.status, 403);
    const { rejected } = (await harness.rejected()).body;
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason, "unrecognized");
    assert.equal(rejected[0].label, "");
    assert.ok(!JSON.stringify(rejected).includes("random-name"));
  });

  test("records and logs a publish with no stream name instead of failing silently", async () => {
    const harness = createHarness([GOOD]);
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
    const harness = createHarness([GOOD]);

    await harness.publish({ app: "live", stream: GOOD });

    assert.deepEqual((await harness.rejected()).body, {
      rejected: [],
      omitted: 0,
    });
  });

  test("records a rejected outside play (e.g. SRT id missing m=publish) apart from publishes", async () => {
    const harness = createHarness([GOOD]);
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    let res;
    try {
      res = await harness.play({
        app: "live",
        stream: GOOD,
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
    const keyed = rejected.find((r: RejectedEntry) => r.label === "a1a1…");
    assert.equal(keyed.kind, "play");
    assert.equal(keyed.reason, "assigned");
    assert.equal(keyed.protocol, "srt");
    const aggregate = rejected.find(
      (r: RejectedEntry) => r.reason === "unrecognized",
    );
    assert.equal(aggregate.kind, "play");
    assert.ok(!JSON.stringify(rejected).includes(GOOD));
    assert.ok(!JSON.stringify(rejected).includes("abc"));
    assert.ok(
      logs.some((l) => l.includes("rejected play") && l.includes(GOOD)),
    );
    assert.ok(
      logs.some((l) => l.includes("rejected play") && l.includes('"abc"')),
    );
  });

  test("a long attacker-chosen stream or app name is cut short in logs and diagnostics", async (t) => {
    const harness = createHarness([GOOD]);
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));
    const long = "f".repeat(60_006);

    await harness.publish({ app: "live", stream: long, ip: "203.0.113.5" });
    await harness.publish({
      app: "y".repeat(60_000),
      stream: GOOD,
      ip: "203.0.113.5",
    });
    await harness.play({ app: "live", stream: long, ip: "203.0.113.5" });

    assert.equal(lines.length, 3);
    for (const line of lines) assert.ok(line.length < 500, line.slice(0, 200));
    assert.ok(lines[0].includes(`"ffff`) && lines[0].includes("60006 chars"));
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
    const harness = createHarness([GOOD]);

    const res = await harness.play({
      app: "live",
      stream: GOOD,
      ip: "127.0.0.1",
    });

    assert.equal(res.status, 200);
    assert.deepEqual((await harness.rejected()).body, {
      rejected: [],
      omitted: 0,
    });
  });

  test("does not query the DB per rejected play for key labelling", async () => {
    const harness = createHarness([GOOD]);

    for (let i = 0; i < 50; i++) {
      await harness.play({
        app: "live",
        stream: GOOD,
        ip: "203.0.113.5",
      });
    }
    // One rebuild of the key set for all 50.
    assert.equal(harness.calls.listPipelines, 1);

    // A config change (e.g. a regenerated key) refreshes the labelling.
    harness.bumpConfigRev();
    await harness.play({
      app: "live",
      stream: GOOD,
      ip: "203.0.113.5",
    });
    assert.equal(harness.calls.listPipelines, 2);
  });

  test("names that are not key-shaped never trigger a key lookup", async () => {
    const harness = createHarness([GOOD]);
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
    const harness = createHarness([GOOD]);

    for (let i = 10; i < 50; i++) {
      await harness.publish({
        app: "live",
        stream: hexKey(`ab${i}`),
        ip: "203.0.113.5",
      });
    }

    const { rejected, omitted } = (await harness.rejected()).body;
    assert.equal(rejected.length, 25);
    assert.equal(omitted, 15);
  });

  test("rejects a cross-protocol publish to an already-live pipeline", async () => {
    const harness = createHarness([GOOD]);
    harness.inputState.setPipelineState(1, true, "rtmp");

    const res = await harness.publish({
      app: "live",
      stream: GOOD,
      tcUrl: "srt://10.0.0.1/live",
    });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("a retried cross-protocol publish is logged once per window, with diagnostics", async (t) => {
    const harness = createHarness([GOOD]);
    harness.inputState.setPipelineState(1, true, "rtmp");
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));

    for (let i = 0; i < 5; i += 1) {
      await harness.publish({
        app: "live",
        stream: GOOD,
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
    const harness = createHarness([GOOD]);
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));
    const publish = () =>
      harness.publish({ app: "live", stream: GOOD, ip: "203.0.113.5" });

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
    const harness = createHarness([GOOD]);

    await harness.publish({
      app: "live",
      stream: GOOD,
      ip: "203.0.113.5",
    });

    const allowed = harness.events.filter((e) => e.event === "publish-allowed");
    assert.equal(allowed.length, 1);
    assert.equal(allowed[0].pipelineId, 1);
    assert.equal(allowed[0].protocol, "rtmp");
    assert.equal(allowed[0].ip, "203.0.113.5");
  });

  test("allows a same-protocol republish to an already-live pipeline (reconnect)", async () => {
    const harness = createHarness([GOOD]);
    harness.inputState.setPipelineState(1, true, "rtmp");

    const res = await harness.publish({
      app: "live",
      stream: GOOD,
      tcUrl: "rtmp://10.0.0.1/live",
    });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { code: 0 });
  });

  test("allows a publish to a currently-idle pipeline regardless of protocol", async () => {
    const harness = createHarness([GOOD]);

    const res = await harness.publish({
      app: "live",
      stream: GOOD,
      tcUrl: "srt://10.0.0.1/live",
    });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { code: 0 });
  });

  test("rejects a publish with no stream field at all", async () => {
    const harness = createHarness([GOOD]);

    const res = await harness.publish({ app: "live" });

    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { code: 400 });
  });

  test("rejects a publish with an empty-string stream", async () => {
    const harness = createHarness([GOOD]);

    const res = await harness.publish({ app: "live", stream: "" });

    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { code: 400 });
  });

  test("rejecting a publish with no hookApp does not crash (skips the kick call)", async () => {
    const harness = createHarness([GOOD]);

    const res = await harness.publish({ stream: BAD99 });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("rejects a very long, non-matching stream value without crashing", async () => {
    const harness = createHarness([GOOD]);
    const longStream = "x".repeat(10_000);

    const res = await harness.publish({ app: "live", stream: longStream });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("a stream key match is case-sensitive and exact (no substring/prefix match)", async () => {
    const harness = createHarness([GOOD]);

    for (const stream of [GOOD.toUpperCase(), `${GOOD}0`, GOOD.slice(0, -1)]) {
      const res = await harness.publish({ app: "live", stream });
      assert.equal(res.status, 403);
    }
  });

  test("debounces repeated kicks for the same app/stream, but not across different streams", async () => {
    const harness = createHarness([GOOD]);

    await harness.publish({ app: "live", stream: BAD99 });
    await harness.publish({ app: "live", stream: BAD99 });
    await harness.publish({ app: "live", stream: BAD99 });
    await harness.publish({ app: "live", stream: BAD98 });
    await settleKicks();

    assert.deepEqual(harness.kicks.flat().sort(), [
      `live/${BAD98}`,
      `live/${BAD99}`,
    ]);
  });

  // Public RTMP lets anyone send a flood of distinct stream names, and each sweep lists
  // every SRS client. One sweep at a time: the names refused meanwhile share the next.
  test("runs one kick sweep at a time, and the names refused during it share the next one", async () => {
    const harness = createHarness([GOOD]);
    const release = harness.holdKicks();

    await harness.publish({ app: "live", stream: BAD99 });
    for (const stream of [BAD98, BAD97, BAD96]) {
      await harness.publish({ app: "live", stream });
    }
    assert.deepEqual(harness.kicks, [[`live/${BAD99}`]]);

    release();
    await settleKicks();

    assert.deepEqual(harness.kicks, [
      [`live/${BAD99}`],
      [`live/${BAD96}`, `live/${BAD97}`, `live/${BAD98}`],
    ]);
  });
});

// Every stream name x backup setting x where it comes from x protocol. The relay forwards
// SRT from loopback, so `loopback` is also how a bonded encoder arrives.
describe("SRS publish hook: backup input keys", () => {
  const KEY = GOOD;
  const FROM = {
    outside: "203.0.113.5",
    loopback: "127.0.0.1",
    loopback6: "::1",
  } as const;
  const BACKUP_OFF_WHY = /backup is off for this pipeline/;
  const SWITCHER_WHY = /this name is the Switcher's/;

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

      test(`the plain key is the main input, backup on or off (${where})`, async () => {
        for (const backupKeys of [[], [KEY]]) {
          const harness = createHarness([KEY], [], backupKeys);
          const res = await harness.publish(body(KEY, from, protocol));
          assert.equal(res.status, 200);
          assert.deepEqual(res.body, { code: 0 });
        }
      });

      test(`the back_ name is accepted only while backup is on (${where})`, async () => {
        const on = createHarness([KEY], [], [KEY]);
        const accepted = await on.publish(body(`back_${KEY}`, from, protocol));
        assert.equal(accepted.status, 200);

        const off = createHarness([KEY]);
        const refused = await off.publish(body(`back_${KEY}`, from, protocol));
        assert.equal(refused.status, 403);
        assert.match(
          off.events.find((e) => e.event === "publish-rejected")?.why ?? "",
          BACKUP_OFF_WHY,
        );
        const [entry] = (await off.rejected()).body.rejected;
        assert.deepEqual(
          [entry.label, entry.reason],
          ["back_a1a1…", "backup-off"],
        );
      });

      test(`the swch_ name is accepted only from loopback while backup is on (${where})`, async () => {
        for (const backupKeys of [[], [KEY]]) {
          const harness = createHarness([KEY], [], backupKeys);
          const res = await harness.publish(
            body(`swch_${KEY}`, from, protocol),
          );
          if (backupKeys.length > 0 && from !== "outside") {
            assert.equal(res.status, 200);
            assert.deepEqual((await harness.rejected()).body.rejected, []);
            continue;
          }
          assert.equal(res.status, 403);
          assert.match(
            harness.events.find((e) => e.event === "publish-rejected")?.why ??
              "",
            SWITCHER_WHY,
          );
          const [entry] = (await harness.rejected()).body.rejected;
          assert.deepEqual(
            [entry.label, entry.reason],
            ["swch_a1a1…", "switcher"],
          );
          // A kick goes by name: with backup on it would hit the pipeline's own Switcher.
          assert.deepEqual(
            harness.kicks,
            backupKeys.length > 0 ? [] : [[`live/swch_${KEY}`]],
          );
        }
      });
    }
  }

  test("a publish with no ip is not loopback (fail closed)", async () => {
    const harness = createHarness([KEY], [], [KEY]);

    const res = await harness.publish({ app: "live", stream: `swch_${KEY}` });

    assert.equal(res.status, 403);
  });

  test("only the exact prefixes are a pipeline's names; anything else is not a stream key", async () => {
    const harness = createHarness([KEY], [], [KEY]);

    for (const stream of [
      `_${KEY}`,
      `other_${KEY}`,
      `main_${KEY}`,
      `Back_${KEY}`,
      `back_back_${KEY}`,
      `backup_${KEY}`,
      `${KEY}_back`,
    ]) {
      const res = await harness.publish(body(stream, "outside", "rtmp"));
      assert.equal(res.status, 403, stream);
    }
    const [entry] = (await harness.rejected()).body.rejected;
    assert.equal(entry.reason, "unrecognized");
  });

  test("another pipeline's key with a prefix is not accepted for this one", async () => {
    const harness = createHarness([KEY, OTHER], [], [KEY]);

    const res = await harness.publish(body(`back_${OTHER}`, "outside", "rtmp"));

    assert.equal(res.status, 403, "pipeline 2 has backup off");
  });

  test("a refused backup publish is kicked like any other refused key", async () => {
    const harness = createHarness([KEY]);

    await harness.publish(body(`back_${KEY}`, "outside", "rtmp"));
    await settleKicks();

    assert.deepEqual(harness.kicks, [[`live/back_${KEY}`]]);
  });

  test("the protocol rule applies to each input on its own", async () => {
    const harness = createHarness([KEY], [], [KEY]);
    harness.setInputLive(1, "main", "rtmp");
    // The pipeline's own state is the on-air input's: here the backup's, over SRT.
    harness.inputState.setPipelineState(1, true, "srt");

    const crossed = await harness.publish(body(KEY, "outside", "srt"));
    const sameProtocol = await harness.publish(body(KEY, "outside", "rtmp"));
    const otherInput = await harness.publish(
      body(`back_${KEY}`, "outside", "srt"),
    );

    assert.equal(crossed.status, 403);
    assert.equal(sameProtocol.status, 200);
    assert.equal(otherInput.status, 200, "backup is not live: any protocol");
    const refused = harness.events.filter(
      (e) => e.event === "publish-rejected",
    );
    assert.match(refused[0].why ?? "", /^already live via rtmp/);
  });

  test("the Switcher may publish its stream over another protocol than the last time; a live key may not change it", async () => {
    // A switch to an input that publishes the other protocol: the 5 s poll still shows the
    // old state, and refusing the publish would leave the outputs without a stream.
    const on = createHarness([KEY], [], [KEY]);
    on.setInputLive(1, "main", "rtmp");
    on.inputState.setPipelineState(1, true, "rtmp");
    const swapped = await on.publish(body(`swch_${KEY}`, "loopback", "srt"));
    assert.equal(swapped.status, 200);

    const off = createHarness([KEY]);
    off.inputState.setPipelineState(1, true, "rtmp");
    const crossed = await off.publish(body(KEY, "loopback", "srt"));
    assert.equal(crossed.status, 403);
  });

  test("a play of an input stream name from outside is listed against its pipeline's label", async () => {
    const harness = createHarness([KEY], [], [KEY]);

    await harness.play({
      app: "live",
      stream: `back_${KEY}`,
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

    await harness.publish(body(KEY, "outside", "rtmp"));
    await harness.publish(body(`back_${KEY}`, "outside", "rtmp"));

    const allowed = lines.filter((l) => l.includes("allowed publish"));
    assert.equal(allowed.length, 2);
  });
});

// What Goryu asks before it accepts an encoder, and again before it reconnects a stream.
// It reads the status alone: 200 allows, 403 refuses (and ends a running session).
describe("Goryu publish hook", () => {
  const ask = (streamid: string, ip = "203.0.113.5") => ({ streamid, ip });
  const publishId = (name: string) => `#!::r=live/${name},m=publish`;

  test("allows a pipeline's key", async () => {
    const harness = createHarness([GOOD]);

    const res = await harness.goryu(ask(publishId(GOOD)));

    assert.equal(res.status, 200);
  });

  test("allows what SRS takes as a publish, whatever the parameter order", async () => {
    const harness = createHarness([GOOD]);

    for (const id of [
      `#!::m=publish,r=live/${GOOD}`,
      `#!::u=bridge,m=PUBLISH,h=encoder.example,r=live/${GOOD}`,
      `#!::r=live/${GOOD}?token=x,m=publish`,
      // SRS's default app is live, and `h` is its older spelling of `r`.
      `#!::r=${GOOD},m=publish`,
      `#!::h=live/${GOOD},m=publish`,
      `#!::h=encoder.example/live/${GOOD},m=publish`,
      // A slash in another parameter matters only when the resource has none, and
      // `h` is not one of those parameters; the last value of a repeated one wins.
      `#!::r=live/${GOOD},m=publish,u=a/b`,
      `#!::r=${GOOD},m=publish,u=bridge`,
      `#!::r=${GOOD},m=publish,h=encoder.example/live`,
      `#!::r=${GOOD},m=publish,u=a/b,u=c`,
    ]) {
      assert.equal((await harness.goryu(ask(id))).status, 200, id);
    }
  });

  // SRS appends the other parameters to the resource before it splits off the app.
  test("refuses a key without an app when another parameter has a slash, as SRS does", async () => {
    const harness = createHarness([GOOD]);

    for (const id of [
      `#!::r=${GOOD},m=publish,u=a/b`,
      `#!::u=a/b,m=publish,r=${GOOD}`,
      `#!::r=${GOOD},m=publish,a/b=1`,
      `#!::r=${GOOD}?token=a/b,m=publish`,
    ]) {
      assert.equal((await harness.goryu(ask(id))).status, 403, id);
    }
    assert.match(harness.events[0].why ?? "", /is not live/);
    const [entry] = (await harness.rejected()).body.rejected;
    assert.deepEqual([entry.label, entry.kind], ["a1a1…", "publish"]);
  });

  test("refuses what SRS takes as a play request, listing it as one", async () => {
    for (const id of [
      `#!::r=live/${GOOD}`,
      `#!::r=live/${GOOD},m=request`,
      `#!::r=live/${GOOD},m=publish,m=request`,
      `#!::r=live/${GOOD},m=push`,
      `live/${GOOD}`,
      `publish:live/${GOOD}`,
      GOOD,
      "",
    ]) {
      const harness = createHarness([GOOD]);

      assert.equal((await harness.goryu(ask(id))).status, 403, id);
      const [entry] = (await harness.rejected()).body.rejected;
      assert.equal(entry.kind, "play", id);
    }
  });

  test("lists a stream id that lacks m=publish under its key", async () => {
    const harness = createHarness([GOOD]);

    await harness.goryu(ask(`#!::r=live/${GOOD}`));

    const [entry] = (await harness.rejected()).body.rejected;
    assert.deepEqual([entry.label, entry.reason], ["a1a1…", "assigned"]);
  });

  test("refuses an unknown key and lists the encoder's address, without kicking anything", async () => {
    const harness = createHarness([GOOD]);

    const res = await harness.goryu(ask(publishId(UNKNOWN), "198.51.100.7"));
    await settleKicks();

    assert.equal(res.status, 403);
    const [entry] = (await harness.rejected()).body.rejected;
    assert.deepEqual(
      [entry.label, entry.reason, entry.kind, entry.protocol, entry.ip],
      ["e5e5…", "unknown", "publish", "srt", "198.51.100.7"],
    );
    assert.deepEqual(harness.kicks, []);
  });

  test("refuses a pipeline's key on an app other than live", async () => {
    const harness = createHarness([GOOD]);

    for (const app of ["internal", "Live", "stream", ""]) {
      const res = await harness.goryu(ask(`#!::r=${app}/${GOOD},m=publish`));
      assert.equal(res.status, 403, app);
    }
    assert.match(harness.events[0].why ?? "", /is not live/);
    await settleKicks();
    assert.deepEqual(harness.kicks, []);
  });

  test("takes back_ only while backup is on", async () => {
    const on = createHarness([GOOD], [], [GOOD]);
    assert.equal((await on.goryu(ask(publishId(`back_${GOOD}`)))).status, 200);

    const off = createHarness([GOOD]);
    assert.equal((await off.goryu(ask(publishId(`back_${GOOD}`)))).status, 403);
    await settleKicks();
    assert.deepEqual(off.kicks, []);
  });

  test("takes swch_ only from an encoder on this host, while backup is on", async () => {
    const id = publishId(`swch_${GOOD}`);
    const on = createHarness([GOOD], [], [GOOD]);
    assert.equal((await on.goryu(ask(id, "127.0.0.1"))).status, 200);
    assert.equal((await on.goryu(ask(id, "203.0.113.5"))).status, 403);

    const off = createHarness([GOOD]);
    assert.equal((await off.goryu({ streamid: id })).status, 403, "no ip");
    assert.equal((await off.goryu(ask(id, "127.0.0.1"))).status, 403);
    await settleKicks();
    assert.deepEqual(off.kicks, []);
  });

  // Without the address the rule cannot be applied, and 403 would end a running session.
  test("answers swch_ without a usable ip with 400 while backup is on", async (t) => {
    t.mock.method(console, "log", () => {});
    const id = publishId(`swch_${GOOD}`);
    const harness = createHarness([GOOD], [], [GOOD]);

    for (const body of [{ streamid: id }, { streamid: id, ip: "relay" }]) {
      assert.equal((await harness.goryu(body)).status, 400);
    }
    // No other name needs the address.
    const res = await harness.goryu({ streamid: publishId(GOOD) });
    assert.equal(res.status, 200);
  });

  test("names itself in the log line of a refusal", async (t) => {
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));
    const harness = createHarness([]);

    await harness.goryu(ask(publishId(UNKNOWN)));
    await harness.goryu(ask(`#!::r=live/${OTHER}`));
    await harness.publish({ app: "live", stream: OLD });

    assert.deepEqual(
      lines.map((line) => line.split(" from ")[0]),
      [
        "[goryu-hook] rejected publish",
        "[goryu-hook] rejected play",
        "[srs-hook] rejected publish",
      ],
    );
  });

  test("leaves the cross-protocol rule to SRS's hook", async () => {
    const harness = createHarness([GOOD]);
    harness.inputState.setPipelineState(1, true, "rtmp");

    assert.equal((await harness.goryu(ask(publishId(GOOD)))).status, 200);
  });

  test("throttles the log of a retrying encoder and cuts a long name", async (t) => {
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));
    const harness = createHarness([]);
    const long = `#!::r=live/${"x".repeat(5000)},m=publish`;

    await harness.goryu(ask(long, "6.6.6.6\nforged"));
    await harness.goryu(ask(long));

    assert.equal(lines.length, 1);
    assert.ok(lines[0].length < 500 && !lines[0].includes("forged"));
  });

  // Anything but 403: Goryu refuses a new publisher, and keeps a running one.
  test("answers a body it cannot use with 400, never 403", async (t) => {
    const lines: string[] = [];
    t.mock.method(console, "log", (line: unknown) => lines.push(String(line)));
    const harness = createHarness([GOOD], [], [GOOD]);
    for (const body of [
      {},
      { streamid: 5 },
      { ip: "127.0.0.1" },
      { streamid: publishId(`swch_${GOOD}`) },
      { streamid: publishId(`swch_${GOOD}`) },
    ]) {
      assert.equal((await harness.goryu(body)).status, 400);
    }

    const server = harness.app.listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/goryu/on_publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `{"streamid": "${publishId(GOOD)}`,
    });
    assert.equal(res.status, 400);

    // One line per kind of fault however often it repeats, and never the key.
    assert.equal(lines.length, 3, lines.join("\n"));
    assert.ok(lines.every((l) => l.startsWith("[goryu-hook]")));
    assert.ok(lines.every((l) => !l.includes(GOOD)));
  });

  test("answers an internal error with 500, never 403", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const harness = createHarness([GOOD]);
    t.mock.method(harness.db, "listPipelines", () => {
      throw new Error("database is locked");
    });

    const res = await harness.goryu(ask(publishId(GOOD)));

    assert.equal(res.status, 500);
    assert.equal(errors.mock.callCount(), 1);
  });
});

describe("kickSrsClientsByStreams", () => {
  test("lists the clients once and disconnects only those on the given streams", async (t) => {
    // As SRS 6 lists them: `stream` is an id of its own and there is no `app`.
    const client = (id: string, app: string, name: string) => ({
      id,
      stream: `vid-${id}`,
      tcUrl: `rtmp://127.0.0.1:1935/${app}`,
      url: `/${app}/${name}`,
      name,
    });
    const clients = [
      client("c1", "live", BAD97),
      client("c2", "live", BAD96),
      client("c3", "live", GOOD),
      client("c4", "other", BAD97),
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

    await kickSrsClientsByStreams(new Set([`live/${BAD97}`, `live/${BAD96}`]));

    assert.equal(listings, 1);
    assert.deepEqual(deleted.sort(), ["c1", "c2"]);
  });
});

describe("SRS publish hook: internal app (shared encodes)", () => {
  const SERVED = ["r1_720p_a0"];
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
    const harness = createHarness([GOOD], SERVED);

    const res = await publish(harness);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { code: 0 });
  });

  test("accepts IPv6 and mapped-IPv4 loopback", async () => {
    const harness = createHarness([GOOD], SERVED);

    for (const ip of ["::1", "::ffff:127.0.0.1", "127.0.0.5"]) {
      const res = await publish(harness, { ip });
      assert.equal(res.status, 200, ip);
    }
  });

  test("rejects a publish from a non-loopback address without touching the DB", async () => {
    const harness = createHarness([GOOD], SERVED);

    const res = await publish(harness, { ip: "203.0.113.9" });

    assert.equal(res.status, 403);
    assert.deepEqual(harness.kicks, [], "a kick would hit the real encode");
    assert.equal(harness.calls.servesStream, 0);
  });

  test("rejects an unknown stream name", async () => {
    const harness = createHarness([GOOD], SERVED);

    const res = await publish(harness, { stream: "r1_1080p_a0" });

    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 403 });
  });

  test("rejects an encode that is not wanted now", async () => {
    const harness = createHarness([GOOD], []);

    const res = await publish(harness);

    assert.equal(res.status, 403);
  });

  test("rejects a pipeline key published under the internal app", async () => {
    const harness = createHarness([GOOD], SERVED);

    const res = await publish(harness, { stream: GOOD });

    assert.equal(res.status, 403);
  });

  test("rejects an SRT publish into the internal app even from loopback", async () => {
    const harness = createHarness([GOOD], SERVED);

    const res = await publish(harness, { tcUrl: "srt://127.0.0.1:10080" });

    assert.equal(res.status, 403);
  });

  test("a rejected internal publish is recorded and listed", async () => {
    const harness = createHarness([GOOD], SERVED);

    await publish(harness, { stream: "bogus", ip: "203.0.113.9" });
    const list = await harness.rejected();

    assert.equal(list.body.rejected.length + list.body.omitted > 0, true);
  });

  test("the live app behaves as before when renditions exist", async () => {
    const harness = createHarness([GOOD], SERVED);

    const ok = await harness.publish({ app: "live", stream: GOOD });
    const bad = await harness.publish({ app: "live", stream: "r1_720p_a0" });

    assert.equal(ok.status, 200);
    assert.equal(bad.status, 403);
    assert.equal(harness.calls.servesStream, 0);
  });
});

describe("SRS play hook integration", () => {
  test("allows plays from loopback (app ffmpeg pulls)", async () => {
    const harness = createHarness([GOOD]);

    for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const res = await harness.play({ app: "live", stream: GOOD, ip });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { code: 0 });
    }
  });

  test("rejects plays from any non-loopback address", async () => {
    const harness = createHarness([GOOD]);

    for (const ip of [
      "203.0.113.5",
      "10.0.0.4",
      "::ffff:203.0.113.5",
      undefined,
    ]) {
      const res = await harness.play({ app: "live", stream: GOOD, ip });
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { code: 403 });
    }
  });

  test("rejects an ip that merely starts with a loopback-like prefix but is not localhost", async () => {
    const harness = createHarness([GOOD]);

    // '127' without the trailing dot must not match the '127.' prefix check.
    for (const ip of ["1270.0.0.1", "127", "::ffff:127", "localhost"]) {
      const res = await harness.play({ app: "live", stream: GOOD, ip });
      assert.equal(res.status, 403);
    }
  });

  test("loopback plays succeed even with no stream field (hook does not validate stream on play)", async () => {
    const harness = createHarness([GOOD]);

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
      // What the kernel journal query (refused RTMP connections) gets instead.
      // By default no line matches when journalctl fails, so no error is printed.
      kernel = execError
        ? { error: Object.assign(new Error("exit 1"), { code: 1 }) }
        : { stdout: execOutput },
    }: {
      execError?: Error;
      execOutput?: string;
      kernel?: { error?: Error; stdout?: string; stderr?: string };
    } = {},
  ) {
    const app = express();
    const events: SrsEvent[] = [
      { source: "srs", type: "recovered", message: "test event", ts: 1 },
    ];
    const kernelArgs: string[][] = [];
    t.mock.method(
      childProcess,
      "execFile",
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        if (!args.includes("-k")) {
          queueMicrotask(() => cb(execError ?? null, execOutput, ""));
          return;
        }
        kernelArgs.push(args);
        queueMicrotask(() =>
          cb(kernel.error ?? null, kernel.stdout ?? "", kernel.stderr ?? ""),
        );
      },
    );
    registerSrsLogsApi(app, () => events);
    return {
      events,
      kernelArgs,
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

  test("lists refused RTMP connections from the kernel journal, oldest first", async (t) => {
    const harness = createLogsHarness(t, {
      kernel: { stdout: "newest refusal\nolder refusal\n" },
    });

    const res = await harness.get();

    assert.deepEqual(res.body.refused, {
      lines: ["older refusal", "newest refusal"],
      source: "journal",
    });
    const [args = []] = harness.kernelArgs;
    assert.equal(
      args[args.indexOf("--grep") + 1],
      "bunryu rtmp connection limit",
    );
    assert.equal(args[args.indexOf("-n") + 1], "200");
    assert.ok(args.includes("--reverse"));
  });

  test("no refused connection is not an error, though journalctl exits 1", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const harness = createLogsHarness(t, {
      kernel: { error: Object.assign(new Error("exit 1"), { code: 1 }) },
    });

    const res = await harness.get();

    assert.deepEqual(res.body.refused, { lines: [], source: "none" });
    assert.equal(errors.mock.callCount(), 0);
  });

  test("reports a kernel journal that cannot be read, and logs it once a minute", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const harness = createLogsHarness(t, {
      kernel: {
        error: Object.assign(new Error("Command failed"), { code: 1 }),
        stderr: "Failed to open journal: Permission denied\n",
      },
    });

    const res = await harness.get();
    await harness.get();

    assert.deepEqual(res.body.refused, {
      lines: [],
      source: "none",
      error: "Failed to open journal: Permission denied",
    });
    assert.equal(errors.mock.callCount(), 1);
    assert.match(
      String(errors.mock.calls[0]?.arguments[0]),
      /refused RTMP connections.*Permission denied/,
    );
  });

  test("logs once when the kernel journal can be read again", async (t) => {
    t.mock.method(console, "error", () => {});
    const logs = t.mock.method(console, "log", () => {});
    const kernel: { error?: Error } = { error: new Error("timed out") };
    const harness = createLogsHarness(t, { kernel });

    await harness.get();
    await harness.get();
    delete kernel.error;
    await harness.get();
    await harness.get();

    assert.equal(logs.mock.callCount(), 1);
    assert.match(
      String(logs.mock.calls[0]?.arguments[0]),
      /recovered after 2 failed reads/,
    );
  });
});
