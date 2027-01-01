import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  wantRunning,
  wantStopped,
} from "../src/services/outputDesiredState.ts";
import type { OutputService, OutputStats } from "../src/services/outputs.ts";
import type { Db } from "../src/types.ts";

// One log for both the database and the process, so a test reads the order they were called in.
// The fakes implement only the methods each function under test calls. The database fake
// returns nothing where the real method returns the row, so it is cast to its Pick<Db> once.
type DesiredState = "running" | "stopped";

function harness({
  startFails = false,
  dbFailsOn = null,
}: {
  startFails?: boolean;
  dbFailsOn?: DesiredState | null;
} = {}) {
  const log: string[] = [];
  const db = {
    setOutputDesiredState(id: string, state: DesiredState) {
      log.push(`db:${id}:${state}`);
      if (dbFailsOn === state) throw new Error("db down");
    },
  } as unknown as Pick<Db, "setOutputDesiredState">;
  const outputService: Pick<OutputService, "start" | "stop" | "getStats"> = {
    getStats: () => ({ status: "stopped" }) as OutputStats,
    start(id: number, options?: { byUser?: boolean }) {
      log.push(`start:${id}:${options?.byUser ? "user" : "auto"}`);
      if (startFails) throw new Error("Invalid output URL");
    },
    stop(id: number) {
      log.push(`stop:${id}`);
    },
  };
  return { log, db, outputService };
}

describe("wantRunning", () => {
  test("marks the output desired-running before it starts it", () => {
    const h = harness();
    wantRunning(h.db, h.outputService, 1, { byUser: true });
    assert.deepEqual(h.log, ["db:1:running", "start:1:user"]);
  });

  test("puts the output back to desired-stopped and rethrows when the start fails", () => {
    const h = harness({ startFails: true });
    assert.throws(
      () => wantRunning(h.db, h.outputService, 1),
      /Invalid output URL/,
    );
    assert.deepEqual(h.log, ["db:1:running", "start:1:auto", "db:1:stopped"]);
  });

  test("reports the start error even when the rollback write also fails", () => {
    const h = harness({ startFails: true, dbFailsOn: "stopped" });
    assert.throws(
      () => wantRunning(h.db, h.outputService, 1),
      /Invalid output URL/,
    );
  });

  test("does not start an output it could not mark desired-running", () => {
    const h = harness({ dbFailsOn: "running" });
    assert.throws(() => wantRunning(h.db, h.outputService, 1), /db down/);
    assert.deepEqual(h.log, ["db:1:running"]);
  });
});

describe("wantStopped", () => {
  const running = { id: 1, desiredState: "running" } as const;

  test("leaves an output that is stopped already alone, so its History keeps why it was failing", () => {
    const h = harness();
    wantStopped(h.db, h.outputService, { id: 1, desiredState: "stopped" });
    assert.deepEqual(h.log, []);
  });

  test("marks the output desired-stopped before it stops the process", () => {
    const h = harness();
    wantStopped(h.db, h.outputService, running);
    assert.deepEqual(h.log, ["db:1:stopped", "stop:1"]);
  });

  test("does not touch the process when the database write fails", () => {
    const h = harness({ dbFailsOn: "stopped" });
    assert.throws(() => wantStopped(h.db, h.outputService, running), /db down/);
    assert.deepEqual(h.log, ["db:1:stopped"]);
  });
});
