import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, test } from "node:test";

const require = createRequire(import.meta.url);

// The parts of a DOM element the dashboard code touches; a test adds the others it needs.
interface FakeElement {
  value: string;
  checked: boolean;
  textContent: string;
  innerHTML: string;
  disabled: boolean;
  title: string;
  classList: {
    add(c: string): unknown;
    remove(c: string): unknown;
    toggle(c: string, force?: boolean): unknown;
    contains(c: string): boolean;
  };
  close?: () => void;
  showModal?: () => unknown;
  focus?: () => void;
}

function fakeElement(value = ""): FakeElement {
  const classes = new Set<string>();
  return {
    value,
    checked: false,
    textContent: "",
    innerHTML: "",
    disabled: false,
    title: "",
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
  };
}

// The page's document, window and fetch are replaced by fakes, set through this untyped view.
const globals = globalThis as unknown as Record<string, unknown>;
const settle = () => new Promise((resolve) => setImmediate(resolve));

// The input settings of a new pipeline.
const PLAIN = {
  mainType: "srt",
  backup: false,
  backupType: "srt",
  autoSwitch: false,
};

describe("the Add Pipeline form", () => {
  let elements: Record<string, FakeElement>;
  let requests: { url: string; method: string; body: unknown }[];
  let urlParams: string[];
  let refused: boolean;
  let refuseVideo: boolean;
  let modalOpened: number;
  let modalClosed: number;
  const realDocument = globals.document;
  const realFetch = globals.fetch;
  const realWindow = globals.window;

  const toast = () => elements["error-msg"].textContent;
  const editor = () =>
    require("../public/ts/features/editor.ts") as typeof import("../public/ts/features/editor.ts");

  beforeEach(() => {
    elements = {
      "pipe-name-input": Object.assign(fakeElement("Leftover"), { focus() {} }),
      "pipe-modal-title": fakeElement(),
      "pipe-group-select": fakeElement(),
      "pipe-main-type-select": fakeElement(),
      "pipe-backup-input": fakeElement(),
      "pipe-backup-type-select": fakeElement(),
      "pipe-backup-fields": fakeElement(),
      "pipe-input-types-note": fakeElement(),
      "pipe-auto-switch-input": fakeElement(),
      "pipe-backup-hint": fakeElement(),
      "pipe-backup-box": fakeElement(),
      "pipe-video-fields": fakeElement(),
      "pipe-video-file": fakeElement(),
      "pipe-video-mode": fakeElement("loop"),
      "pipe-video-start": fakeElement(),
      "pipe-video-format": fakeElement(),
      "recording-pipe-id-input": fakeElement(),
      "recording-split-input": fakeElement(),
      "recording-save-btn": fakeElement(),
      "recording-history-btn": fakeElement(),
      "error-msg": fakeElement(),
      "error-alert": fakeElement(),
    };
    elements["error-alert"].classList.add("hidden");
    modalOpened = 0;
    modalClosed = 0;
    elements["edit-pipe-modal"] = Object.assign(fakeElement(), {
      showModal: () => modalOpened++,
      close: () => modalClosed++,
      addEventListener() {},
    });
    elements["recording-modal"] = Object.assign(fakeElement(), {
      showModal: () => modalOpened++,
      close: () => modalClosed++,
      addEventListener() {},
    });
    globals.document = {
      getElementById: (id: string) => elements[id] ?? null,
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {},
      title: "",
    };
    urlParams = [];
    globals.window = {
      location: { search: "", href: "http://localhost/" },
      history: {
        pushState: (_s: unknown, _t: string, url: URL) =>
          urlParams.push(url.search),
      },
      addEventListener() {},
    };
    requests = [];
    refused = false;
    refuseVideo = false;
    // Only the pipeline saves are answered; the refresh after one never settles.
    globals.fetch = (
      url: unknown,
      opts: { method?: string; body?: string },
    ) => {
      const path = String(url);
      if (path === "/api/media") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            files: [],
            diskUsedPercent: null,
            uploadsRefused: false,
          }),
        });
      }
      if (opts.method !== "POST" || !/^\/api\/pipelines(\/\d+)?$/.test(path)) {
        return new Promise(() => {});
      }
      requests.push({
        url: path,
        method: "POST",
        body: JSON.parse(opts.body ?? "{}"),
      });
      if (refused || (refuseVideo && opts.body?.includes('"video"'))) {
        return Promise.resolve({
          ok: false,
          status: 409,
          json: async () => ({
            error: 'A pipeline named "Stage" already exists',
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 201,
        json: async () => ({ id: 12 }),
      });
    };
    const { state } =
      require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
    state.pipelines = [{ id: "1" }] as typeof state.pipelines;
    state.config.groups = [{ id: 5, name: "Main", position: 0 }];
  });

  afterEach(() => {
    globals.document = realDocument;
    globals.fetch = realFetch;
    globals.window = realWindow;
  });

  test("the + button opens an empty form with no group", () => {
    editor().openAddPipeline();

    assert.equal(modalOpened, 1);
    assert.equal(elements["pipe-modal-title"].textContent, "Add Pipeline");
    assert.equal(elements["pipe-name-input"].value, "");
    assert.match(elements["pipe-group-select"].innerHTML, /value="" selected/);
    assert.equal(requests.length, 0);
  });

  test("Save creates a pipeline with the name, group and type, opens it from any view and closes the form", async () => {
    globals.window = Object.assign({}, globals.window, {
      location: { search: "?view=logs", href: "http://localhost/?view=logs" },
    });
    editor().openAddPipeline();
    elements["pipe-main-type-select"].value = "srt";
    elements["pipe-name-input"].value = "  Stage ";
    elements["pipe-group-select"].value = "5";

    void editor().submitPipelineForm();
    await settle();

    assert.deepEqual(requests, [
      {
        url: "/api/pipelines",
        method: "POST",
        body: { name: "Stage", groupId: 5, ...PLAIN },
      },
    ]);
    assert.deepEqual(urlParams, ["?p=12"]);
    assert.equal(modalClosed, 1);
  });

  test("a blank name is marked and nothing is created", async () => {
    editor().openAddPipeline();
    elements["pipe-name-input"].value = "   ";

    await editor().submitPipelineForm();

    assert.ok(elements["pipe-name-input"].classList.contains("input-error"));
    assert.deepEqual(requests, []);
    assert.equal(modalClosed, 0);
  });

  test("a new pipeline has no input type chosen, and Save asks for one", async () => {
    editor().openAddPipeline();
    assert.equal(elements["pipe-main-type-select"].value, "");
    assert.equal(elements["pipe-backup-type-select"].value, "");
    elements["pipe-name-input"].value = "Stage";

    await editor().submitPipelineForm();

    assert.ok(
      elements["pipe-main-type-select"].classList.contains("select-error"),
    );
    assert.match(toast(), /Choose an input type/);
    assert.deepEqual(requests, []);
    assert.equal(modalClosed, 0);
  });

  test("the server's refusal is shown and the form stays open for another name", async () => {
    editor().openAddPipeline();
    elements["pipe-main-type-select"].value = "srt";
    elements["pipe-name-input"].value = "Stage";
    refused = true;

    await editor().submitPipelineForm();

    assert.equal(toast(), 'A pipeline named "Stage" already exists');
    assert.equal(modalClosed, 0);
    assert.deepEqual(urlParams, []);
  });

  test("Save on an opened pipeline still edits it instead of creating one", async () => {
    const { state } =
      require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
    state.pipelines = [
      {
        id: "7",
        name: "Hall",
        groupId: null,
        recordSplitMinutes: 0,
        ...PLAIN,
        outs: [],
        renditions: [],
      },
    ] as unknown as typeof state.pipelines;
    editor().openEditPipeline("7");
    assert.equal(elements["pipe-modal-title"].textContent, "Edit Pipeline");
    elements["pipe-name-input"].value = "Hall 2";
    elements["pipe-group-select"].value = "";

    void editor().submitPipelineForm();
    await settle();

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/pipelines/7");
    assert.deepEqual(requests[0].body, { name: "Hall 2" }, "only the change");
    assert.equal(modalClosed, 1);
  });

  test("the record button asks before it turns Record on or off", async () => {
    const { state } =
      require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
    const dialog = Object.assign(fakeElement(), {
      open: false,
      returnValue: "",
      answer: "cancel",
      addEventListener(_type: string, done: () => void) {
        queueMicrotask(() => {
          dialog.returnValue = dialog.answer;
          done();
        });
      },
      showModal() {},
    });
    elements["confirm-modal"] = dialog;
    for (const id of ["title", "message", "ok", "cancel"])
      elements[`confirm-modal-${id}`] = Object.assign(fakeElement(), {
        focus() {},
      });
    const btn = {
      dataset: {},
      innerHTML: "",
      disabled: false,
      isConnected: true,
    };
    const click = async (record: boolean, answer: string) => {
      state.pipelines = [
        {
          id: "7",
          name: "Hall",
          groupId: 5,
          record,
          recordSplitMinutes: 0,
          ...PLAIN,
        },
      ] as unknown as typeof state.pipelines;
      dialog.answer = answer;
      void editor().toggleRecord("7", btn as unknown as HTMLButtonElement);
      await settle();
      return elements["confirm-modal-title"].textContent;
    };

    assert.equal(await click(false, "cancel"), "Start recording?");
    assert.equal(await click(true, "cancel"), "Stop recording?");
    assert.equal(requests.length, 0, "cancelled");

    await click(false, "confirm");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/pipelines/7");
    assert.deepEqual(requests[0].body, { record: true });
    assert.equal(modalOpened, 0, "no pipeline dialog");
  });

  test("Recording settings saves the split alone, refuses what is not minutes, and says when it starts a new file", async () => {
    const { state } =
      require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
    const open = (recording: object | null) => {
      state.pipelines = [
        {
          id: "7",
          name: "Hall",
          groupId: 5,
          recordSplitMinutes: 60,
          recording,
          ...PLAIN,
        },
      ] as unknown as typeof state.pipelines;
      editor().openRecordingSettings("7");
    };
    const type = (value: string) => {
      elements["recording-split-input"].value = value;
      (
        elements["recording-modal"] as unknown as { oninput: () => void }
      ).oninput();
      return elements["recording-save-btn"].textContent;
    };

    open(null);
    assert.equal(elements["recording-split-input"].value, "60");
    assert.equal(type("30"), "Save");
    open({ state: "waiting" });
    assert.equal(type("30"), "Save", "no file to end");
    const history = elements["recording-history-btn"].classList;
    assert.ok(history.contains("hidden"), "no History yet");
    open({ state: "recording", hasHistory: true });
    assert.ok(!history.contains("hidden"));
    assert.equal(type("60"), "Save", "unchanged");
    assert.equal(type("30"), "Save & restart");

    assert.equal(type("1.5"), "Save");
    void editor().submitRecordingSettings();
    await settle();
    assert.equal(requests.length, 0);
    assert.match(toast(), /whole minutes/);
    assert.equal(modalClosed, 0);

    type("30");
    void editor().submitRecordingSettings();
    await settle();
    assert.equal(requests[0].url, "/api/pipelines/7");
    assert.deepEqual(requests[0].body, { recordSplitMinutes: 30 });
    assert.equal(modalClosed, 1);
  });

  describe("Input settings", () => {
    const hall = (fields: object, outs: unknown[] = []) => {
      const { state } =
        require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
      state.pipelines = [
        {
          id: "7",
          name: "Hall",
          groupId: null,
          recordSplitMinutes: 0,
          outs,
          renditions: [],
          ...fields,
        },
      ] as unknown as typeof state.pipelines;
    };

    test("a new pipeline starts with backup off and automatic switching unavailable", () => {
      editor().openAddPipeline();
      assert.equal(elements["pipe-backup-input"].checked, false);
      assert.equal(elements["pipe-backup-input"].disabled, false);
      assert.equal(elements["pipe-auto-switch-input"].disabled, true);
    });

    test("a backup ticked before the type is chosen takes it, with no note meanwhile", () => {
      editor().openAddPipeline();
      elements["pipe-backup-input"].checked = true;
      editor().onBackupToggle();
      assert.ok(elements["pipe-input-types-note"].classList.contains("hidden"));

      elements["pipe-main-type-select"].value = "rtmp";
      editor().onInputTypeChange();
      assert.equal(elements["pipe-backup-type-select"].value, "rtmp");
    });

    test("Save creates it with a backup of the main input's type when the box is ticked, and clearing backup clears automatic switching", async () => {
      editor().openAddPipeline();
      elements["pipe-name-input"].value = "Stage";
      elements["pipe-main-type-select"].value = "rtmp";
      editor().onInputTypeChange();
      elements["pipe-backup-input"].checked = true;
      editor().onBackupToggle();
      assert.equal(elements["pipe-auto-switch-input"].disabled, false);
      elements["pipe-auto-switch-input"].checked = true;

      void editor().submitPipelineForm();
      await settle();
      assert.deepEqual(requests[0].body, {
        name: "Stage",
        mainType: "rtmp",
        backup: true,
        backupType: "rtmp",
        autoSwitch: true,
      });

      elements["pipe-backup-input"].checked = false;
      editor().onBackupToggle();
      assert.equal(elements["pipe-auto-switch-input"].checked, false);
      assert.equal(elements["pipe-auto-switch-input"].disabled, true);
    });

    test("the Edit form shows the pipeline's settings, enabled while no output is in use", () => {
      hall({ backup: true, autoSwitch: true });
      editor().openEditPipeline("7");
      assert.equal(elements["pipe-backup-input"].checked, true);
      assert.equal(elements["pipe-auto-switch-input"].checked, true);
      assert.equal(elements["pipe-backup-input"].disabled, false);
      assert.equal(elements["pipe-auto-switch-input"].disabled, false);
    });

    test("inputs of different types are noted: switching restarts the outputs", () => {
      hall({
        mainType: "srt",
        backup: true,
        backupType: "rtmp",
        autoSwitch: false,
      });
      const note = elements["pipe-input-types-note"];
      editor().openEditPipeline("7");
      assert.match(note.textContent, /restarts the outputs/);
      assert.ok(!note.classList.contains("hidden"));

      elements["pipe-backup-type-select"].value = "srt";
      editor().onInputTypeChange();
      assert.ok(note.classList.contains("hidden"));
    });

    test("with the option off in Settings, only a pipeline with backup on shows Backup input", () => {
      const { state } =
        require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
      const before = state.config;
      state.config = { ...before, backupInputOption: false };
      const hidden = () =>
        elements["pipe-backup-box"].classList.contains("hidden");

      editor().openAddPipeline();
      assert.equal(hidden(), true);
      hall({ backup: true, autoSwitch: false });
      editor().openEditPipeline("7");
      assert.equal(hidden(), false);
      hall({ backup: false, autoSwitch: false });
      editor().openEditPipeline("7");
      assert.equal(hidden(), true);

      state.config = { ...before, backupInputOption: true };
      editor().openEditPipeline("7");
      assert.equal(hidden(), false);
      state.config = before;
    });

    test("with the option off in Settings, a URL naming Media opens the Overview", () => {
      const { state } =
        require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
      const { openView } =
        require("../public/ts/features/navigation.ts") as typeof import("../public/ts/features/navigation.ts");
      const before = state.config;
      (globals.window as { location: { search: string } }).location.search =
        "?view=media";

      state.config = { ...before, backupInputOption: false };
      assert.equal(openView(), null);
      state.config = { ...before, backupInputOption: true };
      assert.equal(openView(), "media");
      state.config = before;
    });

    test("every input setting is disabled, with the reason, while an output is in use", () => {
      hall({ backup: true, autoSwitch: false }, [
        { desiredState: "running", status: "running" },
      ]);
      editor().openEditPipeline("7");
      assert.equal(elements["pipe-backup-input"].disabled, true);
      assert.equal(elements["pipe-auto-switch-input"].disabled, true);
      assert.equal(elements["pipe-main-type-select"].disabled, true);
      assert.equal(elements["pipe-backup-type-select"].disabled, true);
      assert.match(elements["pipe-backup-input"].title, /Stop all outputs/);
      assert.match(
        elements["pipe-backup-hint"].textContent,
        /Stop all outputs/,
      );
    });

    test("the video fields show with backup and stay enabled while outputs run", () => {
      hall(
        {
          backup: true,
          autoSwitch: false,
          video: null,
          videoMode: "loop",
          videoStartSec: 0,
        },
        [{ desiredState: "running", status: "running" }],
      );
      editor().openEditPipeline("7");
      assert.ok(!elements["pipe-video-fields"].classList.contains("hidden"));
      assert.equal(elements["pipe-video-file"].disabled, false);

      elements["pipe-backup-input"].checked = false;
      editor().onBackupToggle();
      assert.ok(elements["pipe-video-fields"].classList.contains("hidden"));
    });

    test("Save sends a changed video after the pipeline, and only a change", async () => {
      const video = { video: null, videoMode: "loop", videoStartSec: 0 };
      hall({ ...PLAIN, backup: true, ...video });
      editor().openEditPipeline("7");
      await settle();
      elements["pipe-video-file"].value = "slate.mp4";
      elements["pipe-video-mode"].value = "once";
      elements["pipe-video-start"].value = "1:05";

      void editor().submitPipelineForm();
      await settle();
      await settle();

      assert.equal(requests.length, 2);
      assert.deepEqual(requests[1].body, {
        video: "slate.mp4",
        videoMode: "once",
        videoStartSec: 65,
        confirmRestart: false,
      });
      assert.equal(modalClosed, 1);

      requests = [];
      editor().openEditPipeline("7");
      void editor().submitPipelineForm();
      await settle();
      assert.equal(requests.length, 1);
    });

    test("Save leaves alone what another operator changed while the form was open", async () => {
      const opened = {
        ...PLAIN,
        backup: true,
        video: "slate.mp4",
        videoMode: "loop",
        videoStartSec: 0,
      };
      hall(opened);
      editor().openEditPipeline("7");
      await settle();
      hall({ ...opened, groupId: 5, autoSwitch: true, video: "other.mp4" });
      elements["pipe-name-input"].value = "Hall 2";

      void editor().submitPipelineForm();
      await settle();
      await settle();
      assert.deepEqual(
        requests.map((r) => r.body),
        [{ name: "Hall 2" }],
      );

      hall(opened);
      editor().openEditPipeline("7");
      await settle();
      hall({ ...opened, video: "other.mp4" });
      elements["pipe-video-mode"].value = "once";
      void editor().submitPipelineForm();
      await settle();
      await settle();
      assert.deepEqual(requests.at(-1)?.body, {
        videoMode: "once",
        confirmRestart: false,
      });
    });

    test("after a refused video the form goes on from what was saved", async () => {
      hall({
        ...PLAIN,
        backup: true,
        video: null,
        videoMode: "loop",
        videoStartSec: 0,
      });
      editor().openEditPipeline("7");
      await settle();
      elements["pipe-name-input"].value = "Hall 2";
      elements["pipe-video-file"].value = "slate.mp4";
      refuseVideo = true;
      void editor().submitPipelineForm();
      await settle();
      await settle();
      assert.equal(modalClosed, 0);

      elements["pipe-name-input"].value = "Hall";
      void editor().submitPipelineForm();
      await settle();
      await settle();
      assert.deepEqual(requests[2].body, { name: "Hall" });
    });

    test("a looping video keeps its start time, for its first pass", async () => {
      hall({
        ...PLAIN,
        backup: true,
        video: "slate.mp4",
        videoMode: "loop",
        videoStartSec: 0,
      });
      editor().openEditPipeline("7");
      elements["pipe-video-start"].value = "0:30";

      void editor().submitPipelineForm();
      await settle();
      await settle();

      assert.equal(requests.length, 2);
      assert.deepEqual(requests[1].body, {
        videoStartSec: 30,
        confirmRestart: false,
      });
    });

    test("a start time that is not one is marked and nothing is saved", async () => {
      hall({
        ...PLAIN,
        backup: true,
        video: "slate.mp4",
        videoMode: "once",
        videoStartSec: 0,
      });
      editor().openEditPipeline("7");
      elements["pipe-video-start"].value = "soon";

      void editor().submitPipelineForm();
      await settle();

      assert.equal(requests.length, 0);
      assert.ok(elements["pipe-video-start"].classList.contains("input-error"));
      assert.match(toast(), /start time/);
    });
  });

  describe("pipeline dropdowns follow the sidebar", () => {
    const views = () =>
      [
        { id: "1", name: "Spare", groupId: null },
        { id: "2", name: "Hall", groupId: 6 },
        { id: "3", name: "Stage", groupId: 5 },
        { id: "4", name: "Aisle", groupId: 6 },
      ] as unknown as import("../public/ts/types.ts").PipelineView[];
    const labels = (html: string) =>
      [...html.matchAll(/<optgroup label="([^"]*)"|>([^<]+)<\/option>/g)].map(
        (m) => m[1] ?? m[2],
      );
    const render = () =>
      editor().pipelineOptionsHtml(
        views(),
        (p) => `<option value="${p.id}">${p.name}</option>`,
      );

    test("under a heading per group in group order, pipelines in their order, the ungrouped last", () => {
      const { state } =
        require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
      state.config.groups = [
        { id: 6, name: "Backup", position: 0 },
        { id: 5, name: "Main", position: 1 },
      ];

      assert.deepEqual(labels(render()), [
        "Backup",
        "Hall",
        "Aisle",
        "Main",
        "Stage",
        "No Group",
        "Spare",
      ]);
    });

    test("a group with no pipelines gets no heading", () => {
      const { state } =
        require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
      state.config.groups = [
        { id: 7, name: "Empty", position: 0 },
        { id: 5, name: "Main", position: 1 },
      ];

      assert.ok(!labels(render()).includes("Empty"));
    });

    test("with no groups in use the list stays flat, in the order given", () => {
      const { state } =
        require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
      state.config.groups = [];

      const html = render();
      assert.doesNotMatch(html, /optgroup/);
      assert.deepEqual(labels(html), ["Spare", "Hall", "Stage", "Aisle"]);
    });
  });
});
