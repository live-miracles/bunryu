import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";

const require = createRequire(import.meta.url);

// The dashboard modules read these browser globals; the fakes below stand in for them.
const browser = globalThis as unknown as {
  document: unknown;
  window: unknown;
  fetch: unknown;
};

// Writing textContent or innerHTML replaces the child nodes, as in a browser.
function fakeElement() {
  const classes = new Set<string>();
  let written = "";
  let child: object | null = null;
  const write = (value: string) => {
    written = value;
    child = {};
  };
  return {
    get textContent() {
      return written;
    },
    set textContent(value: string) {
      write(value);
    },
    get innerHTML() {
      return written;
    },
    set innerHTML(value: string) {
      write(value);
    },
    get firstChild() {
      return child;
    },
    dataset: {} as Record<string, string>,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    querySelector: () => null,
    showModal() {},
    scrollTop: 0,
    scrollHeight: 0,
  };
}

describe("the shared Log and History window", () => {
  let elements: Record<string, ReturnType<typeof fakeElement>>;
  let pending: { url: string; answer: (body: unknown) => void }[];
  let editor: typeof import("../public/ts/features/editor.ts");
  let srt: typeof import("../public/ts/features/srt-bonding-details.ts");
  const real = {
    document: browser.document,
    window: browser.window,
    fetch: browser.fetch,
  };

  const shown = () => elements["logs-modal-content"].innerHTML;

  // Answers the oldest unanswered request for `path`; null is a failed request.
  async function answer(path: string, body: unknown): Promise<void> {
    const index = pending.findIndex((request) => request.url.endsWith(path));
    assert.notEqual(index, -1, `no request for ${path}`);
    pending.splice(index, 1)[0].answer(body);
    await settle();
  }

  const record = (message: string) => [{ kind: "crash", ts: 1, message }];

  before(() => {
    browser.document = {
      getElementById: (id: string) => elements?.[id] ?? null,
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {},
      title: "",
    };
    browser.window = {
      location: { search: "", href: "" },
      addEventListener() {},
    };
    // Requests stay open until a test answers them.
    pending = [];
    browser.fetch = (url: unknown) =>
      new Promise((resolve) => {
        pending.push({
          url: String(url),
          answer: (body) =>
            resolve({
              ok: body !== null,
              status: body === null ? 500 : 200,
              json: async () => body ?? {},
            }),
        });
      });
    editor = require("../public/ts/features/editor.ts");
    srt = require("../public/ts/features/srt-bonding-details.ts");
  });

  after(() => {
    Object.assign(browser, real);
  });

  beforeEach(() => {
    pending = [];
    elements = {
      "logs-modal": fakeElement(),
      "logs-modal-title": fakeElement(),
      "logs-modal-content": fakeElement(),
    };
  });

  const views = [
    {
      name: "an output's History",
      open: () => editor.showOutputError("p1", "o1"),
      path: "/o1/errors",
      body: record("late records"),
    },
    {
      name: "the Switcher's History",
      open: () => editor.showSwitcherHistory("p1"),
      path: "/switcher/history",
      body: { history: record("late records") },
    },
    {
      name: "a pipeline's Log",
      open: () => editor.showPipelineLogs("p1"),
      path: "/p1/logs",
      body: [{ severity: "info", event: "e", ts: 1, message: "late records" }],
    },
  ];
  const takeovers = [
    {
      name: "another History",
      open: () => void editor.showOutputError("p1", "o2"),
    },
    { name: "the SRT details", open: () => srt.showSrtBondingDetails("p2") },
    { name: "the SRT input error", open: () => editor.showRelayError("p2") },
  ];

  for (const view of views) {
    for (const takeover of takeovers) {
      test(`${view.name} answered late leaves ${takeover.name} alone`, async () => {
        for (const body of [view.body, null]) {
          const late = view.open();
          takeover.open();
          const before = shown();
          await answer(view.path, body);
          await late;
          assert.equal(shown(), before);
        }
      });
    }

    test(`${view.name} reopened shows the newer answer, not the older one`, async () => {
      const older = view.open();
      const newer = view.open();
      const index = pending.findIndex((r) => r.url.endsWith(view.path));
      const [first] = pending.splice(index, 1);
      await answer(view.path, view.body);
      await newer;
      const drawn = shown();
      assert.match(drawn, /late records/);
      first.answer(null);
      await older;
      assert.equal(shown(), drawn);
    });
  }
});
