import assert from "node:assert/strict";
import { describe, test } from "node:test";

const settle = () => new Promise((resolve) => setImmediate(resolve));

// The page is replaced by fakes with no elements: only the requests are watched. The logs
// view draws nothing from the snapshot.
const requests: string[] = [];
let answer = (_url: string): Promise<unknown> => Promise.reject(new Error("-"));
Object.assign(globalThis, {
  document: {
    getElementById: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  },
  window: {
    location: { search: "?view=logs", href: "" },
    addEventListener() {},
  },
  fetch: (url: string) => {
    requests.push(url);
    return answer(url);
  },
});
const asked = (url: string) => requests.filter((r) => r === url).length;

describe("the dashboard refresh", () => {
  test("a config fetch that failed is asked for again by the next refresh", async () => {
    const { refreshDashboard } = await import(
      "../public/ts/features/dashboard.ts"
    );

    await refreshDashboard();
    await refreshDashboard();

    assert.equal(asked("/api/config"), 2);
  });

  test("a call during a refresh resolves only after one more pass", async () => {
    const { refreshDashboard } = await import(
      "../public/ts/features/dashboard.ts"
    );
    const held: (() => void)[] = [];
    answer = (url) =>
      url === "/api/health"
        ? new Promise((_resolve, reject) =>
            held.push(() => reject(new Error("-"))),
          )
        : Promise.reject(new Error("-"));
    requests.length = 0;
    let done = false;

    void refreshDashboard();
    const afterChange = refreshDashboard().then(() => {
      done = true;
    });
    held[0]();
    await settle();

    assert.equal(asked("/api/health"), 2);
    assert.equal(done, false);
    held[1]();
    await afterChange;
  });
});
