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
    {
      name: "the SRT details",
      open: () => srt.showSrtBondingDetails("p2", "main"),
    },
    {
      name: "the SRT input error",
      open: () => editor.showRelayError("p2", "main"),
    },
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

  test("the Logs page says so when its request fails", async () => {
    elements["srs-logs-content"] = fakeElement();
    const content = elements["srs-logs-content"];
    const loaded = editor.showSrsLogs();
    assert.match(content.textContent, /Loading/);
    await answer("/api/events", []);
    await answer("/api/srs-logs", null);
    await loaded;
    assert.match(content.innerHTML, /Could not load the logs/);
  });

  test("the SRT windows show the input whose tab they were opened from, and name it", () => {
    const { state } =
      require("../public/ts/core/state.ts") as typeof import("../public/ts/core/state.ts");
    const relay = (lastError: string, ip: string) => ({
      lastError,
      lastErrorAt: null,
      input: {
        bonded: false,
        legs: [{ ip, health: "ok", state: "connected" }],
      },
    });
    const main = relay("main error", "192.0.2.1");
    const backup = relay("backup error", "192.0.2.2");
    state.pipelines = [
      {
        id: "p1",
        name: "Hall",
        backup: true,
        onAir: "main",
        streamKey: "key",
        inputs: { main: {}, backup: {} },
        input: {},
        srtBonding: main,
        inputTabs: {
          main: { input: {}, srtBonding: main },
          backup: { input: {}, srtBonding: backup },
        },
      },
    ] as unknown as typeof state.pipelines;
    const title = () => elements["logs-modal-title"].textContent;

    editor.showRelayError("p1", "backup");
    assert.match(shown(), /backup error/);
    assert.match(title(), /Hall \(Backup\)/);
    editor.showRelayError("p1", "main");
    assert.match(shown(), /main error/);

    srt.showSrtBondingDetails("p1", "backup");
    assert.match(shown(), /192\.0\.2\.2/);
    assert.doesNotMatch(shown(), /192\.0\.2\.1/);
    assert.match(title(), /Hall \(Backup\)/);
    state.pipelines = [];
  });
});
