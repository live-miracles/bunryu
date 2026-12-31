import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as api from "../public/ts/core/api.ts";
import { dialogCloser, withBusy } from "../public/ts/core/utils.ts";

// The page is a fake: elements by id that remember their classes and text.
const globals = globalThis as unknown as Record<string, unknown>;

function fakeElement() {
  const classes = new Set(["hidden"]);
  return {
    textContent: "",
    classes,
    classList: {
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
      toggle: (name: string, on: boolean) =>
        on ? classes.add(name) : classes.delete(name),
    },
  };
}

const real = { document: globals.document, window: globals.window };
let elements: Map<string, ReturnType<typeof fakeElement>>;
const shown = (id: string) => elements.get(id)?.classes.has("hidden") === false;

beforeEach(() => {
  elements = new Map();
  globals.document = {
    getElementById: (id: string) => {
      const element = elements.get(id) ?? fakeElement();
      elements.set(id, element);
      return element;
    },
  };
  globals.window = { setTimeout: () => 0, clearTimeout: () => {} };
});

afterEach(() => {
  Object.assign(globals, real);
});

describe("a request the server did not answer itself", () => {
  const answer = (status: number, body: string) =>
    new Response(body, { status });

  test("a proxy's error page counts as a server that cannot be reached; a change says so too", async (t) => {
    let response = answer(502, "<html>Bad gateway</html>");
    t.mock.method(globalThis, "fetch", async () => response);
    assert.equal(await api.getHealth(), null);
    assert.ok(shown("connection-banner"));
    assert.ok(!shown("error-alert"));

    response = answer(502, "<html>Bad gateway</html>");
    await api.stopAllOutputs("1");
    assert.ok(shown("error-alert"));

    response = answer(200, "{}");
    await api.getHealth();
    assert.ok(!shown("connection-banner"));

    // The server's own failure is JSON: it is up.
    response = answer(500, '{"error":"Internal error"}');
    await api.getHealth();
    assert.ok(!shown("connection-banner"));
  });
});

describe("a login in front of the server that ended", () => {
  test("its redirect says to reload the page, not that the server is down", async (t) => {
    let response = { type: "opaqueredirect", status: 0 } as unknown as Response;
    const fetchMock = t.mock.method(
      globalThis,
      "fetch",
      async (_url: unknown, _init?: RequestInit) => response,
    );
    await api.getHealth();
    assert.equal(fetchMock.mock.calls[0].arguments[1]?.redirect, "manual");
    const text = () => elements.get("connection-banner-text")?.textContent;
    assert.ok(shown("connection-banner"));
    assert.match(text() ?? "", /Signed out/);

    response = new Response("<html></html>", { status: 502 });
    await api.getHealth();
    assert.match(text() ?? "", /Cannot reach server/);
    response = new Response("{}");
    await api.getHealth();
    assert.ok(!shown("connection-banner"));
  });
});

describe("a slow save", () => {
  test("a second change on its button is refused with a notice, not dropped in silence", async () => {
    const button = {
      dataset: {},
      disabled: false,
      innerHTML: "Save",
      isConnected: true,
    } as unknown as HTMLButtonElement;
    let finish = () => {};
    const first = withBusy(
      button,
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    let ran = false;
    await withBusy(button, async () => {
      ran = true;
    });
    assert.equal(ran, false);
    assert.ok(shown("copied-notification"));
    finish();
    await first;
    await withBusy(button, async () => {
      ran = true;
    });
    assert.equal(ran, true);
  });

  test("closes its dialog, but not when it was closed meanwhile and shows another form", () => {
    const events = new EventTarget();
    const dialog = Object.assign(events, {
      open: true,
      close: () => {
        dialog.open = false;
        events.dispatchEvent(new Event("close"));
      },
    });
    const closer = () => dialogCloser(dialog as unknown as HTMLDialogElement);
    const late = closer();
    dialog.close();
    dialog.open = true;
    late();
    assert.equal(dialog.open, true);
    closer()();
    assert.equal(dialog.open, false);
  });
});
