import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, test } from "node:test";
import { parsePipelines } from "../public/ts/core/pipeline.ts";
import { state } from "../public/ts/core/state.ts";
import type { ConfigData } from "../public/ts/types.ts";

const require = createRequire(import.meta.url);

// The page is a fake: the sidebar's list, whose rows are read back from the HTML drawn into it,
// and the requests a drop sends.
const globals = globalThis as unknown as Record<string, unknown>;
const settle = () => new Promise((resolve) => setImmediate(resolve));

type DragHandler = (e: object) => void;
const noClasses = {
  add() {},
  remove() {},
  toggle() {},
  contains: () => false,
};

describe("dragging a pipeline in the sidebar", () => {
  const real = { ...globals };
  let list: Record<string, unknown> & {
    innerHTML: string;
    rows: string[];
    ondragstart?: DragHandler;
    ondragend?: DragHandler;
  };
  let requests: { url: string; body: unknown }[];

  const drawn = () =>
    [...list.innerHTML.matchAll(/data-pipeline-id="(\d+)"/g)].map((m) => m[1]);
  const row = (id: string) => ({
    dataset: { pipelineId: id, groupKey: "ungrouped" },
    classList: noClasses,
  });

  beforeEach(() => {
    list = {
      innerHTML: "",
      rows: [],
      classList: noClasses,
      querySelectorAll: () => list.rows.map(row),
      querySelector: () => null,
    };
    globals.document = {
      getElementById: (id: string) => (id === "pipelines" ? list : null),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {},
    };
    // The Settings view, so that only the sidebar is drawn.
    globals.window = {
      location: {
        search: "?view=settings",
        href: "http://localhost/?view=settings",
      },
      addEventListener() {},
    };
    requests = [];
    globals.fetch = (url: unknown, opts?: { body?: string }) => {
      if (!opts?.body) return new Promise(() => {});
      requests.push({ url: String(url), body: JSON.parse(opts.body) });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    };
    const pipeline = (id: number, groupId: number | null) => ({
      id,
      name: `P${id}`,
      groupId,
    });
    state.config.groups = [{ id: 1, name: "Hall", position: 0 }];
    state.pipelines = parsePipelines(
      {
        pipelines: [
          pipeline(1, 1),
          pipeline(2, 1),
          pipeline(3, null),
          pipeline(4, null),
        ],
        outputs: [11, 12, 13].map((id) => ({
          id,
          pipelineId: 1,
          name: `Out ${id}`,
          desiredState: "stopped",
          videoEncoding: "copy",
          audioEncoding: "copy",
          url: `rtmp://example.com/${id}`,
        })),
        layoutOrder: [
          { id: 2, outs: [] },
          { id: 1, outs: [13, 11, 12] },
          { id: 3, outs: [] },
          { id: 4, outs: [] },
        ],
      } as unknown as Partial<ConfigData>,
      {},
    );
    state.collapsedGroupIds = new Set([1]);
  });
  afterEach(() => {
    globals.document = real.document;
    globals.window = real.window;
    globals.fetch = real.fetch;
    state.pipelines = [];
    state.config.groups = [];
    state.collapsedGroupIds = new Set();
  });

  // Drags pipeline 4 above 3; `dropEffect` is "none" for Esc or a release off the list.
  async function drag(dropEffect: "move" | "none") {
    // Loaded here: the module wants a document.
    const { renderPipelines } =
      require("../public/ts/features/render.ts") as typeof import("../public/ts/features/render.ts");
    renderPipelines();
    assert.deepEqual(drawn(), ["3", "4"], "the group is collapsed");
    const dataTransfer = { dropEffect, setData() {}, setDragImage() {} };
    list.ondragstart?.({
      target: {
        closest: (sel: string) =>
          sel === "li[data-pipeline-id]" ? row("4") : null,
      },
      dataTransfer,
      preventDefault() {},
    });
    list.rows = ["4", "3"];
    list.innerHTML = "moved";
    list.ondragend?.({ dataTransfer });
    await settle();
  }

  test("the pipelines of a collapsed group keep their place in it and their outputs' order", async () => {
    await drag("move");
    assert.deepEqual(requests, [
      {
        url: "/api/settings/layout-order",
        body: {
          order: [
            { id: 4, outs: [] },
            { id: 3, outs: [] },
            { id: 2, outs: [] },
            { id: 1, outs: [13, 11, 12] },
          ],
        },
      },
    ]);
  });

  test("a cancelled drag saves nothing and draws the list as it was", async () => {
    await drag("none");
    assert.deepEqual(requests, []);
    assert.deepEqual(drawn(), ["3", "4"]);
  });
});
