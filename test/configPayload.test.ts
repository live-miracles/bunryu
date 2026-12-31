import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ConfigPastePlan,
  ExistingPipeline,
} from "../public/ts/core/config-payload.ts";
import {
  configPasteMessage,
  configPasteSummary,
  configToCopy,
  groupPasteSummary,
  groupToCopy,
  parseConfigPayload,
  planConfigPaste,
  planGroupPaste,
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
const plainInputs = {
  mainType: "srt",
  backup: false,
  backupType: "srt",
  autoSwitch: false,
  video: null,
  videoMode: "loop",
  videoStartSec: 0,
} as const;
// No video input.
const noVideo = { video: null, videoMode: "loop", videoStartSec: 0 } as const;
// The input types a pasted pipeline has to say.
const types = { mainType: "srt", backupType: "srt" } as const;

const parsePasted = (text: string) =>
  parseConfigPayload(text, ["copy", "720p"]);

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
  ...plainInputs,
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
        { name: "A", groupId: 1, ...plainInputs, outs: [out("rtmp://h/a")] },
        { name: "B", groupId: null, ...plainInputs, outs: [] },
      ],
    );
    assert.deepEqual(config.groups, ["Morning", "Evening"]);
    assert.equal(config.pipelines[0].group, "Morning");
    assert.equal(config.pipelines[1].group, null);
    assert.equal(config.pipelines[0].outputs.length, 1);
  });
});

describe("parseConfigPayload", () => {
  test("round-trips what Copy makes", () => {
    const config = configToCopy(
      [{ id: 1, name: "Morning", position: 0 }],
      [{ name: "A", groupId: 1, ...plainInputs, outs: [out("rtmp://h/a")] }],
    );
    // An empty watch link reads as none, like any blank field.
    const { watchUrl: _empty, ...read } = out("rtmp://h/a");
    assert.deepEqual(parsePasted(JSON.stringify(config)), {
      config: {
        ...config,
        pipelines: [{ ...config.pipelines[0]!, outputs: [read] }],
      },
    });
  });

  test("round-trips the input settings, and a pipeline without them has backup off", () => {
    const config = configToCopy(
      [],
      [
        {
          name: "A",
          groupId: null,
          mainType: "rtmp",
          backup: true,
          backupType: "srt",
          autoSwitch: true,
          ...noVideo,
          outs: [],
        },
        { name: "B", groupId: null, ...plainInputs, outs: [] },
      ],
    );
    assert.deepEqual(
      config.pipelines.map((p) => [
        p.mainType,
        p.backup,
        p.backupType,
        p.autoSwitch,
      ]),
      [
        ["rtmp", true, "srt", true],
        ["srt", false, "srt", false],
      ],
    );
    assert.deepEqual(parsePasted(JSON.stringify(config)), { config });
    const bare = parsePasted(
      JSON.stringify({ pipelines: [{ name: "A", ...types }] }),
    );
    assert.ok("config" in bare);
    assert.deepEqual(
      [bare.config.pipelines[0].backup, bare.config.pipelines[0].autoSwitch],
      [false, false],
    );
  });

  test("the on-air input is not part of a copy, and auto-switch without backup is dropped", () => {
    const parsed = parsePasted(
      JSON.stringify({
        pipelines: [
          {
            name: "A",
            mainType: "rtmp",
            backupType: "srt",
            backup: false,
            autoSwitch: true,
            onAir: "backup",
          },
        ],
      }),
    );
    assert.ok("config" in parsed);
    assert.deepEqual(parsed.config.pipelines[0], {
      name: "A",
      group: null,
      mainType: "rtmp",
      backup: false,
      backupType: "rtmp",
      autoSwitch: false,
      ...noVideo,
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
          parsePasted(
            JSON.stringify({ pipelines: [{ name: "A", ...types, ...bad }] }),
          ),
        JSON.stringify(bad),
      );
    }
  });

  test("refuses a pipeline without its input types, or with another word for one", () => {
    const parse = (fields: object) =>
      errorOf(
        parsePasted(
          JSON.stringify({ pipelines: [{ name: "Hall", ...fields }] }),
        ),
      );
    assert.match(parse({}), /does not say the input types of "Hall"/);
    assert.match(parse({ mainType: "srt" }), /does not say the input types/);
    assert.match(
      parse({ ...types, mainType: "auto" }),
      /input types of "Hall" must be "srt" or "rtmp"/,
    );
  });

  test("adds a pipeline's group that the list leaves out", () => {
    const parsed = parsePasted(
      JSON.stringify({
        pipelines: [{ name: "A", ...types, group: " Morning ", outputs: [] }],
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
      assert.ok("error" in parsePasted(text), text);
    }
  });

  test("refuses a name that is empty, too long or twice in the clipboard", () => {
    const pipelines = (list: unknown[]) => JSON.stringify({ pipelines: list });
    assert.ok("error" in parsePasted(pipelines([{ name: " " }])));
    assert.ok("error" in parsePasted(pipelines([{ name: "x".repeat(81) }])));
    assert.match(
      errorOf(
        parsePasted(
          pipelines([
            { name: "A", ...types },
            { name: "a", ...types },
          ]),
        ),
      ),
      /twice/,
    );
  });

  test("refuses a bad output, naming nothing partially", () => {
    const bad = JSON.stringify({
      pipelines: [{ name: "A", ...types, outputs: [{ url: "x" }] }],
    });
    assert.match(errorOf(parsePasted(bad)), /^Pipeline "A": /);
    const outputs = [{ url: "rtmp://h/a", videoEncoding: "480p" }];
    const unknown = JSON.stringify({
      pipelines: [{ name: "A", ...types, outputs }],
    });
    assert.equal(
      errorOf(parsePasted(unknown)),
      'Pipeline "A": Pasted output: "480p" is not a video encoding.',
    );
  });

  test("an output needs only its URL: unnamed ones are numbered per pipeline", () => {
    const parsed = parsePasted(
      JSON.stringify({
        pipelines: [
          { name: "A", ...types, outputs: ["rtmp://h/a", "rtmp://h/b"] },
          { name: "B", ...types, outputs: [{ url: "rtmp://h/c" }] },
        ],
      }),
    );
    assert.ok("config" in parsed);
    const plan = planOf(parsed.config, {
      groups: [],
      pipelines: [existing("1", "A", { urls: ["rtmp://h/a"] })],
    });
    assert.deepEqual(
      plan.pipelines.map((p) => p.outputs),
      [[out("rtmp://h/b", "Output 2")], [out("rtmp://h/c", "Output 1")]],
    );
  });
});

describe("planConfigPaste", () => {
  const config = {
    groups: ["Morning", "Evening"],
    pipelines: [
      {
        name: "Main",
        group: "Morning",
        ...plainInputs,
        outputs: [out("rtmp://h/1"), out("rtmp://h/2")],
      },
      {
        name: "Side",
        group: "Evening",
        ...plainInputs,
        outputs: [out("rtmp://h/3")],
      },
      { name: "Plain", group: null, ...plainInputs, outputs: [] },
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
          ...plainInputs,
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

  describe("input settings", () => {
    const pasted = (backup: boolean, autoSwitch: boolean) => ({
      groups: [],
      pipelines: [
        {
          name: "A",
          group: null,
          ...types,
          backup,
          autoSwitch,
          ...noVideo,
          outputs: [],
        },
      ],
    });

    test("a new pipeline is created with the pasted settings", () => {
      const plan = planOf(pasted(true, true), none);
      assert.deepEqual(plan.pipelines[0].inputs, {
        ...types,
        backup: true,
        autoSwitch: true,
        ...noVideo,
      });
    });

    test("an existing pipeline that is idle gets the pasted settings when they differ", () => {
      const plan = planOf(pasted(true, false), {
        groups: [],
        pipelines: [existing("p", "A")],
      });
      assert.deepEqual(plan.pipelines[0].inputs, {
        ...types,
        backup: true,
        autoSwitch: false,
        ...noVideo,
      });
      assert.equal(plan.pipelines[0].inputsSkipped, false);
      assert.equal(planHasWork(plan), true);
    });

    test("an existing pipeline of another type gets the pasted one", () => {
      const plan = planOf(pasted(false, false), {
        groups: [],
        pipelines: [
          existing("p", "A", { mainType: "rtmp", backupType: "rtmp" }),
        ],
      });
      assert.equal(plan.pipelines[0].inputs?.mainType, "srt");
    });

    test("an existing pipeline with the same settings is left alone", () => {
      const plan = planOf(pasted(true, true), {
        groups: [],
        pipelines: [existing("p", "A", { backup: true, autoSwitch: true })],
      });
      assert.equal(plan.pipelines[0].inputs, null);
      assert.equal(plan.pipelines[0].inputsSkipped, false);
      assert.equal(planHasWork(plan), false);
    });

    test("the video input is pasted with backup, and a pipeline with another video gets it", () => {
      const slate = {
        video: "slate.mp4",
        videoMode: "once",
        videoStartSec: 90,
      } as const;
      const parsed = parsePasted(
        JSON.stringify({
          pipelines: [{ name: "A", ...types, backup: true, ...slate }],
        }),
      );
      assert.ok("config" in parsed);
      const plan = planOf(parsed.config, {
        groups: [],
        pipelines: [existing("p", "A", { backup: true })],
      });
      assert.deepEqual(plan.pipelines[0].inputs, {
        ...types,
        backup: true,
        autoSwitch: false,
        ...slate,
      });
    });

    test("there is no video input without backup, and a looped video keeps its start time", () => {
      const parse = (fields: object) => {
        const parsed = parsePasted(
          JSON.stringify({ pipelines: [{ name: "A", ...types, ...fields }] }),
        );
        assert.ok("config" in parsed);
        const [p] = parsed.config.pipelines;
        return [p.video, p.videoMode, p.videoStartSec];
      };
      assert.deepEqual(parse({ video: "slate.mp4", videoMode: "once" }), [
        null,
        "loop",
        0,
      ]);
      assert.deepEqual(
        parse({ backup: true, video: "slate.mp4", videoStartSec: 30 }),
        ["slate.mp4", "loop", 30],
      );
      assert.match(
        errorOf(
          parsePasted(
            JSON.stringify({
              pipelines: [{ name: "A", ...types, videoMode: "shuffle" }],
            }),
          ),
        ),
        /video input of "A"/,
      );
    });

    test("an existing pipeline whose outputs are in use keeps its settings, and the paste says so", () => {
      const plan = planOf(pasted(true, false), {
        groups: [],
        pipelines: [existing("p", "A", { inUse: true })],
      });
      assert.equal(plan.pipelines[0].inputs, null);
      assert.equal(plan.pipelines[0].inputsSkipped, true);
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
  test("Settings' Paste asks with what it adds and changes, and nothing else", () => {
    const pasted = (name: string, group: string | null, urls: string[]) => ({
      name,
      group,
      ...plainInputs,
      outputs: urls.map((url) => out(url)),
    });
    const config = {
      groups: ["Day"],
      pipelines: [
        pasted("New", "Day", ["rtmp://h/1", "rtmp://h/2"]),
        pasted("Here", "Day", ["rtmp://h/3"]),
      ],
    };
    const here = existing("1", "Here", { urls: ["rtmp://h/3"], backup: true });
    assert.equal(
      configPasteSummary(planOf(config, { groups: [], pipelines: [here] })),
      "Add 1 group, 1 pipeline, 2 outputs.\nPut 1 pipeline in a group.\nChange the input settings of 1 pipeline.",
    );
    assert.equal(
      configPasteSummary(
        planOf(
          { groups: [], pipelines: [pasted("Here", null, ["rtmp://h/4"])] },
          { groups: [], pipelines: [existing("1", "Here")] },
        ),
      ),
      "Add 1 output.",
    );
  });

  test("a paste of what is already here has no work", () => {
    const plan = planOf(
      {
        groups: ["G"],
        pipelines: [
          {
            name: "A",
            group: "G",
            ...plainInputs,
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
      inputsChanged: 0,
      inputsSkipped: 0,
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
    const changed = configPasteMessage({ ...base, inputsChanged: 2 });
    assert.equal(changed.tone, "success");
    assert.match(changed.text, /changed the input settings of 2 pipelines/);
    const kept = configPasteMessage({ ...base, inputsSkipped: 1 });
    assert.equal(kept.tone, "warning");
    assert.match(
      kept.text,
      /Left the input settings of 1 pipeline as it is because its outputs are in use/,
    );
  });
});

describe("a group's Copy and Paste", () => {
  const evening = { id: 2, name: "Evening", position: 1 };
  const pasted = (name: string, ...urls: string[]) => ({
    name,
    group: "Morning",
    ...plainInputs,
    outputs: urls.map((url) => out(url)),
  });
  const plan = (
    names: ReturnType<typeof pasted>[],
    pipelines: ExistingPipeline[],
  ) =>
    planGroupPaste(
      { groups: ["Morning"], pipelines: names },
      evening,
      pipelines,
    );

  test("copies the group and only its pipelines, in Settings' form", () => {
    const config = groupToCopy(evening, [
      { name: "A", groupId: 2, ...plainInputs, outs: [out("rtmp://h/a")] },
      { name: "B", groupId: 1, ...plainInputs, outs: [] },
    ]);
    assert.deepEqual(config.groups, ["Evening"]);
    assert.deepEqual(
      config.pipelines.map((p) => [p.name, p.group]),
      [["A", "Evening"]],
    );
    assert.ok(!("error" in parsePasted(JSON.stringify(config))));
  });

  // Each pasted pipeline's name after the paste, and the one it is added to, if any.
  const names = (p: ConfigPastePlan) =>
    p.pipelines.map((x) => [x.name, x.existingId]);

  test("creates every pipeline in the group, under a free name", () => {
    const made = plan(
      [pasted("A", "rtmp://h/a"), pasted("B")],
      [existing("1", "a", { groupId: 1 })],
    );
    assert.deepEqual(made.newGroups, []);
    assert.deepEqual(
      made.pipelines.map((p) => [p.name, p.existingId, p.setGroup]),
      [
        ["A (2)", null, "Evening"],
        ["B", null, "Evening"],
      ],
    );
    assert.equal(made.pipelines[0].outputs.length, 1);
  });

  test("counts a numbered name on, and leaves a pasted name that is free", () => {
    const taken = (...list: string[]) =>
      list.map((name, i) => existing(String(i), name, { groupId: 1 }));
    assert.deepEqual(names(plan([pasted("A (2)")], taken("A", "A (2)"))), [
      ["A (3)", null],
    ]);
    assert.deepEqual(names(plan([pasted("A"), pasted("A (2)")], taken("A"))), [
      ["A (3)", null],
      ["A (2)", null],
    ]);
    // A year is part of the name.
    assert.deepEqual(names(plan([pasted("A (2026)")], taken("A (2026)"))), [
      ["A (2026) (2)", null],
    ]);
  });

  test("a numbered name stays within the name limit", () => {
    const long = "x".repeat(80);
    const made = plan([pasted(long)], [existing("1", long)]);
    assert.equal(made.pipelines[0].name, `${"x".repeat(76)} (2)`);
  });

  test("a second paste finds the first one's pipelines and adds no duplicate", () => {
    const long = "x".repeat(80);
    const urls = ["rtmp://h/a"];
    const again = plan(
      [pasted("A", "rtmp://h/a"), pasted(long, "rtmp://h/a")],
      [
        existing("1", "A", { groupId: 1, urls }),
        existing("2", "A (3)", { groupId: 2, urls }),
        existing("3", long, { groupId: 1, urls }),
        existing("4", `${"x".repeat(76)} (2)`, { groupId: 2, urls }),
      ],
    );
    assert.deepEqual(names(again), [
      ["A (3)", "2"],
      [`${"x".repeat(76)} (2)`, "4"],
    ]);
    assert.equal(planHasWork(again), false);
  });

  test("two pasted pipelines are never added to one", () => {
    const a = ["rtmp://h/a"];
    const made = plan(
      [pasted("A", ...a), pasted("A (2)", ...a)],
      [
        existing("1", "A", { groupId: 1 }),
        existing("2", "A (2)", { groupId: 2, urls: a }),
      ],
    );
    assert.deepEqual(names(made), [
      ["A (3)", null],
      ["A (2)", "2"],
    ]);
  });

  test("a pipeline only named alike is not taken for a copy", () => {
    const made = plan(
      [pasted("Hall (1)", "rtmp://h/one")],
      [
        existing("1", "Hall (1)", { groupId: 1 }),
        existing("2", "Hall (2)", { groupId: 2, urls: ["rtmp://h/two"] }),
      ],
    );
    assert.deepEqual(names(made), [["Hall (3)", null]]);
  });

  test("asks naming what it creates and what it adds to", () => {
    const summary = groupPasteSummary(
      plan(
        [pasted("A", "rtmp://h/new"), pasted("B")],
        [existing("1", "A", { groupId: 2 })],
      ),
    );
    assert.equal(
      summary,
      'New pipelines: "B".\nAdded to pipelines already here: "A".',
    );
  });
});
