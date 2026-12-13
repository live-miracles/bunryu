import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ConfigPastePlan,
  ExistingPipeline,
} from "../public/ts/core/config-payload.ts";
import {
  configPasteMessage,
  configToCopy,
  parseConfigPayload,
  planConfigPaste,
  planHasWork,
} from "../public/ts/core/config-payload.ts";

const out = (url: string, name = "Out") => ({
  name,
  videoEncoding: "copy",
  url,
  audioEncoding: "copy",
  watchUrl: "",
});

const none = { groups: [], pipelines: [] };
const plainBackup = { backup: false, autoSwitch: false };

// planConfigPaste and parseConfigPayload answer with a value or { error }. A test that
// expects the value gets it narrowed here, and one that expects the refusal reads its text.
const planOf = (
  ...args: Parameters<typeof planConfigPaste>
): ConfigPastePlan => {
  const plan = planConfigPaste(...args);
  assert.ok(!("error" in plan), "the paste was refused");
  return plan;
};
// A pipeline this instance has: no group, no outputs, backup off and idle unless a test says.
const existing = (
  id: string,
  name: string,
  over: Partial<ExistingPipeline> = {},
): ExistingPipeline => ({
  id,
  name,
  groupId: null,
  urls: [],
  backup: false,
  autoSwitch: false,
  inUse: false,
  ...over,
});
const errorOf = (result: object): string =>
  "error" in result && typeof result.error === "string" ? result.error : "";

describe("configToCopy", () => {
  test("lists the groups in order and each pipeline with its group name and outputs", () => {
    const config = configToCopy(
      [
        { id: 2, name: "Evening", position: 1 },
        { id: 1, name: "Morning", position: 0 },
      ],
      [
        { name: "A", groupId: 1, ...plainBackup, outs: [out("rtmp://h/a")] },
        { name: "B", groupId: null, ...plainBackup, outs: [] },
      ],
    );
    assert.deepEqual(config.groups, ["Morning", "Evening"]);
    assert.equal(config.pipelines[0].group, "Morning");
    assert.equal(config.pipelines[1].group, null);
    assert.equal(config.pipelines[0].outputs.length, 1);
  });

  test("leaves out shared encodes", () => {
    const config = configToCopy(
      [],
      [
        {
          name: "A",
          groupId: null,
          ...plainBackup,
          outs: [
            out("rtmp://h/a"),
            out("rtmp://127.0.0.1:31935/internal/r1_720p_a1"),
          ],
        },
      ],
    );
    assert.deepEqual(
      config.pipelines[0].outputs.map((o) => o.url),
      ["rtmp://h/a"],
    );
  });
});

describe("parseConfigPayload", () => {
  test("round-trips what Copy makes", () => {
    const config = configToCopy(
      [{ id: 1, name: "Morning", position: 0 }],
      [{ name: "A", groupId: 1, ...plainBackup, outs: [out("rtmp://h/a")] }],
    );
    assert.deepEqual(parseConfigPayload(JSON.stringify(config)), { config });
  });

  test("round-trips the backup input settings, and a pipeline without them has backup off", () => {
    const config = configToCopy(
      [],
      [
        {
          name: "A",
          groupId: null,
          backup: true,
          autoSwitch: true,
          outs: [],
        },
        { name: "B", groupId: null, ...plainBackup, outs: [] },
      ],
    );
    assert.deepEqual(
      config.pipelines.map((p) => [p.backup, p.autoSwitch]),
      [
        [true, true],
        [false, false],
      ],
    );
    assert.deepEqual(parseConfigPayload(JSON.stringify(config)), { config });
    const bare = parseConfigPayload(
      JSON.stringify({ pipelines: [{ name: "A" }] }),
    );
    assert.ok("config" in bare);
    assert.deepEqual(
      [bare.config.pipelines[0].backup, bare.config.pipelines[0].autoSwitch],
      [false, false],
    );
  });

  test("the on-air input is not part of a copy, and auto-switch without backup is dropped", () => {
    const parsed = parseConfigPayload(
      JSON.stringify({
        pipelines: [
          { name: "A", backup: false, autoSwitch: true, onAir: "backup" },
        ],
      }),
    );
    assert.ok("config" in parsed);
    assert.deepEqual(parsed.config.pipelines[0], {
      name: "A",
      group: null,
      backup: false,
      autoSwitch: false,
      outputs: [],
    });
  });

  test("refuses a backup setting that is not true or false", () => {
    for (const bad of [
      { backup: "yes" },
      { backup: 1 },
      { backup: true, autoSwitch: "on" },
    ]) {
      assert.ok(
        "error" in
          parseConfigPayload(
            JSON.stringify({ pipelines: [{ name: "A", ...bad }] }),
          ),
        JSON.stringify(bad),
      );
    }
  });

  test("adds a pipeline's group that the list leaves out", () => {
    const parsed = parseConfigPayload(
      JSON.stringify({
        pipelines: [{ name: "A", group: " Morning ", outputs: [] }],
      }),
    );
    assert.ok("config" in parsed);
    assert.deepEqual(parsed.config.groups, ["Morning"]);
  });

  test("refuses what is not a configuration", () => {
    for (const text of [
      "nope",
      "[]",
      '{"a":1}',
      '{"pipelines":[]}',
      '{"pipelines":[5]}',
    ]) {
      assert.ok("error" in parseConfigPayload(text), text);
    }
  });

  test("refuses a name that is empty, too long or twice in the clipboard", () => {
    const pipelines = (list: unknown[]) => JSON.stringify({ pipelines: list });
    assert.ok("error" in parseConfigPayload(pipelines([{ name: " " }])));
    assert.ok(
      "error" in parseConfigPayload(pipelines([{ name: "x".repeat(81) }])),
    );
    assert.match(
      errorOf(parseConfigPayload(pipelines([{ name: "A" }, { name: "a" }]))),
      /twice/,
    );
  });

  test("refuses a bad output, naming nothing partially", () => {
    const bad = JSON.stringify({
      pipelines: [{ name: "A", outputs: [{ url: "x" }] }],
    });
    assert.ok("error" in parseConfigPayload(bad));
  });
});

describe("planConfigPaste", () => {
  const config = {
    groups: ["Morning", "Evening"],
    pipelines: [
      {
        name: "Main",
        group: "Morning",
        ...plainBackup,
        outputs: [out("rtmp://h/1"), out("rtmp://h/2")],
      },
      {
        name: "Side",
        group: "Evening",
        ...plainBackup,
        outputs: [out("rtmp://h/3")],
      },
      { name: "Plain", group: null, ...plainBackup, outputs: [] },
    ],
  };

  test("creates the groups and pipelines an empty instance lacks, however many", () => {
    const plan = planOf(config, none);
    assert.deepEqual(plan.newGroups, ["Morning", "Evening"]);
    assert.deepEqual(
      plan.pipelines.map((p) => [p.name, p.existingId, p.setGroup]),
      [
        ["Main", null, "Morning"],
        ["Side", null, "Evening"],
        ["Plain", null, null],
      ],
    );
    const many = planOf(
      {
        groups: [],
        pipelines: Array.from({ length: 150 }, (_, i) => ({
          name: `P${i}`,
          group: null,
          ...plainBackup,
          outputs: [],
        })),
      },
      none,
    );
    assert.equal(many.pipelines.length, 150);
    assert.ok(many.pipelines.every((p) => p.existingId === null));
  });

  test("matches groups and pipelines by name ignoring case and creates only the rest", () => {
    const plan = planOf(config, {
      groups: [{ id: 7, name: "morning" }],
      pipelines: [existing("p1", "MAIN", { groupId: 7 })],
    });
    assert.deepEqual(plan.newGroups, ["Evening"]);
    assert.equal(plan.pipelines[0].existingId, "p1");
    assert.equal(plan.pipelines[0].name, "MAIN");
    assert.deepEqual(
      plan.pipelines.slice(1).map((p) => p.existingId),
      [null, null],
    );
  });

  test("an existing pipeline keeps its group, or gets the pasted one when it has none", () => {
    const plan = planOf(config, {
      groups: [
        { id: 1, name: "Other" },
        { id: 2, name: "Evening" },
      ],
      pipelines: [
        existing("p1", "Main", { groupId: 1 }),
        existing("p2", "Side"),
      ],
    });
    assert.equal(plan.pipelines[0].setGroup, null);
    assert.equal(plan.pipelines[1].setGroup, "Evening");
  });

  test("adds only outputs with a destination the existing pipeline lacks, counting the rest", () => {
    const plan = planOf(config, {
      groups: [],
      pipelines: [existing("p1", "Main", { urls: ["rtmp://h/1"] })],
    });
    assert.deepEqual(
      plan.pipelines[0].outputs.map((o) => o.url),
      ["rtmp://h/2"],
    );
    assert.equal(plan.pipelines[0].skippedOutputs, 1);
  });

  describe("backup input settings", () => {
    const pasted = (backup: boolean, autoSwitch: boolean) => ({
      groups: [],
      pipelines: [{ name: "A", group: null, backup, autoSwitch, outputs: [] }],
    });

    test("a new pipeline is created with the pasted settings", () => {
      const plan = planOf(pasted(true, true), none);
      assert.deepEqual(plan.pipelines[0].backup, {
        backup: true,
        autoSwitch: true,
      });
    });

    test("an existing pipeline that is idle gets the pasted settings when they differ", () => {
      const plan = planOf(pasted(true, false), {
        groups: [],
        pipelines: [existing("p", "A")],
      });
      assert.deepEqual(plan.pipelines[0].backup, {
        backup: true,
        autoSwitch: false,
      });
      assert.equal(plan.pipelines[0].backupSkipped, false);
      assert.equal(planHasWork(plan), true);
    });

    test("an existing pipeline with the same settings is left alone", () => {
      const plan = planOf(pasted(true, true), {
        groups: [],
        pipelines: [existing("p", "A", { backup: true, autoSwitch: true })],
      });
      assert.equal(plan.pipelines[0].backup, null);
      assert.equal(plan.pipelines[0].backupSkipped, false);
      assert.equal(planHasWork(plan), false);
    });

    test("an existing pipeline whose outputs are in use keeps its settings, and the paste says so", () => {
      const plan = planOf(pasted(true, false), {
        groups: [],
        pipelines: [existing("p", "A", { inUse: true })],
      });
      assert.equal(plan.pipelines[0].backup, null);
      assert.equal(plan.pipelines[0].backupSkipped, true);
      assert.equal(planHasWork(plan), false);
    });
  });

  test("refuses a paste that would pass the group limit, before changing anything", () => {
    const many = {
      groups: Array.from({ length: 51 }, (_, i) => `G${i}`),
      pipelines: [],
    };
    assert.match(errorOf(planConfigPaste(many, none)), /at most 50/);
  });
});

describe("planHasWork and configPasteMessage", () => {
  test("a paste of what is already here has no work", () => {
    const plan = planOf(
      {
        groups: ["G"],
        pipelines: [
          {
            name: "A",
            group: "G",
            ...plainBackup,
            outputs: [out("rtmp://h/1")],
          },
        ],
      },
      {
        groups: [{ id: 1, name: "G" }],
        pipelines: [existing("p", "A", { groupId: 1, urls: ["rtmp://h/1"] })],
      },
    );
    assert.equal(planHasWork(plan), false);
  });

  test("warns about skipped outputs and failures, and says what was done and that new pipelines have their own keys", () => {
    const base = {
      groupsCreated: 0,
      pipelinesCreated: 0,
      pipelinesGrouped: 0,
      outputsAdded: 0,
      outputsSkipped: 0,
      backupChanged: 0,
      backupSkipped: 0,
      failed: 0,
    };
    const ok = configPasteMessage({
      ...base,
      pipelinesCreated: 2,
      groupsCreated: 1,
      outputsAdded: 3,
    });
    assert.equal(ok.tone, "success");
    assert.match(
      ok.text,
      /created 2 pipelines, created 1 group, added 3 outputs/,
    );
    assert.match(ok.text, /Each new pipeline has a stream key of its own/);
    assert.equal(
      configPasteMessage({ ...base, outputsSkipped: 1 }).tone,
      "warning",
    );
    assert.match(
      configPasteMessage({ ...base, failed: 1 }).text,
      /1 step failed/,
    );
    const changed = configPasteMessage({ ...base, backupChanged: 2 });
    assert.equal(changed.tone, "success");
    assert.match(changed.text, /changed the backup input of 2 pipelines/);
    const kept = configPasteMessage({ ...base, backupSkipped: 1 });
    assert.equal(kept.tone, "warning");
    assert.match(
      kept.text,
      /Left the backup input of 1 pipeline as it is because its outputs are in use/,
    );
  });
});
