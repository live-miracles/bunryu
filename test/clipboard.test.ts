import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { copyText, readClipboard } from "../public/ts/core/utils.ts";

// The globals the dashboard code reads, set through an untyped view of globalThis. Node has a
// navigator without a clipboard, which is what a page served over plain HTTP sees.
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = { clearTimeout: () => {}, setTimeout: () => 0 };

const element = () => ({
  value: "",
  textContent: "",
  style: {},
  classList: { add: () => {}, remove: () => {}, toggle: () => {} },
});

describe("Copy over plain HTTP", () => {
  // Where the text box was put, and what the operator was told.
  async function copy(dialogOpen: boolean, copies: boolean) {
    const put: string[] = [];
    const host = (name: string) => ({ appendChild: () => put.push(name) });
    const notice = element();
    globals.document = {
      activeElement: null,
      body: host("body"),
      querySelector: () => (dialogOpen ? host("dialog") : null),
      createElement: () => ({
        ...element(),
        focus: () => {},
        select: () => {},
        remove: () => {},
      }),
      execCommand: () => copies,
      getElementById: (id: string) =>
        id === "copied-notification-text" ? notice : element(),
    };
    await copyText("rtmp://h/a");
    return { put, notice: notice.textContent };
  }

  test("selects the text inside the open dialog, as the page behind it is inert", async () => {
    assert.deepEqual(await copy(true, true), {
      put: ["dialog"],
      notice: "Copied",
    });
    assert.deepEqual((await copy(false, true)).put, ["body"]);
  });

  test("says so when the browser did not copy", async () => {
    assert.match((await copy(false, false)).notice, /Could not copy/);
  });
});

describe("Paste over plain HTTP", () => {
  // The dialog and its box, with the listeners readClipboard adds.
  function fakeDialog() {
    const on: Record<string, (event: unknown) => void> = {};
    const listen = (type: string, listener: (event: unknown) => void) => {
      on[type] = listener;
    };
    const box = {
      ...element(),
      focus: () => {},
      addEventListener: listen,
      removeEventListener: () => {},
    };
    const dialog = {
      open: false,
      returnValue: "",
      addEventListener: listen,
      showModal: () => {},
      close: (value: string) => {
        dialog.returnValue = value;
        on.close({});
      },
    };
    globals.document = {
      getElementById: (id: string) => (id === "paste-modal" ? dialog : box),
    };
    return { on, box, dialog };
  }

  test("takes what is pasted into the dialog and empties the box", async () => {
    const { on, box } = fakeDialog();
    const read = readClipboard();
    await new Promise((resolve) => setImmediate(resolve));
    on.paste({
      clipboardData: { getData: () => "[1]" },
      preventDefault: () => {},
    });
    assert.equal(await read, "[1]");
    assert.equal(box.value, "");
  });

  test("is null when the dialog is cancelled", async () => {
    const { dialog } = fakeDialog();
    const read = readClipboard();
    await new Promise((resolve) => setImmediate(resolve));
    dialog.close("cancel");
    assert.equal(await read, null);
  });
});
