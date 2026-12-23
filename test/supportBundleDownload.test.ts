import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createSupportBundleDownload } from "../public/ts/core/support-bundle.ts";

const NAME = "bunryu-support-test-2030-01-02-03_04_05-CONTAINS-SECRETS.tar.gz";

function bundle(body: ConstructorParameters<typeof Response>[0]): Response {
  return new Response(body, {
    headers: { "Content-Disposition": `attachment; filename="${NAME}"` },
  });
}

function setup(fetch: (url: string, init: RequestInit) => Promise<Response>) {
  const seen = {
    saved: [] as { name: string; text: Promise<string> }[],
    busy: [] as boolean[],
    errors: [] as string[],
    logins: 0,
  };
  const download = createSupportBundleDownload({
    fetch,
    save: (file, name) => seen.saved.push({ name, text: file.text() }),
    setBusy: (busy) => seen.busy.push(busy),
    showError: (message) => seen.errors.push(message),
    toLogin: () => seen.logins++,
  });
  return { download, seen };
}

describe("downloading a support bundle", () => {
  test("saves the answer under the server's filename, busy until then", async () => {
    let asked = "";
    const { download, seen } = setup(async (url) => {
      asked = url;
      return bundle("archive bytes");
    });
    const done = download.start();
    assert.deepEqual(seen.busy, [true]);
    await done;
    assert.equal(asked, "/api/support-bundle");
    assert.deepEqual(seen.busy, [true, false]);
    assert.equal(seen.saved.length, 1);
    assert.equal(seen.saved[0].name, NAME);
    assert.equal(await seen.saved[0].text, "archive bytes");
    assert.deepEqual(seen.errors, []);
  });

  test("a refusal shows the server's message and saves nothing", async () => {
    const { download, seen } = setup(async () =>
      Response.json({ error: "Already being prepared." }, { status: 409 }),
    );
    await download.start();
    assert.deepEqual(seen.errors, ["Already being prepared."]);
    assert.deepEqual(seen.saved, []);
    assert.deepEqual(seen.busy, [true, false]);
  });

  test("a failure without a JSON message shows the status", async () => {
    const { download, seen } = setup(
      async () => new Response("<html>bad gateway</html>", { status: 502 }),
    );
    await download.start();
    assert.equal(seen.errors.length, 1);
    assert.match(seen.errors[0], /HTTP 502/);
    assert.deepEqual(seen.saved, []);
  });

  test("a download that breaks off saves nothing and shows an error", async () => {
    let sent = false;
    const { download, seen } = setup(async () =>
      bundle(
        new ReadableStream({
          pull(controller) {
            if (sent) return controller.error(new TypeError("network error"));
            sent = true;
            controller.enqueue(new TextEncoder().encode("half an arch"));
          },
        }),
      ),
    );
    await download.start();
    assert.deepEqual(seen.saved, []);
    assert.equal(seen.errors.length, 1);
    assert.match(seen.errors[0], /broke off.*nothing was saved/);
    assert.deepEqual(seen.busy, [true, false]);
  });

  test("no answer at all shows an error", async () => {
    const { download, seen } = setup(async () => {
      throw new TypeError("Failed to fetch");
    });
    await download.start();
    assert.equal(seen.errors.length, 1);
    assert.deepEqual(seen.busy, [true, false]);
  });

  test("an answer that is not a bundle, such as a proxy's page, is not saved", async () => {
    const { download, seen } = setup(async () => new Response("<html></html>"));
    await download.start();
    assert.deepEqual(seen.saved, []);
    assert.equal(seen.errors.length, 1);
  });

  test("an expired login goes to the login page, like other requests", async () => {
    const { download, seen } = setup(async () =>
      Response.json({ error: "Unauthorized" }, { status: 401 }),
    );
    await download.start();
    assert.equal(seen.logins, 1);
    assert.deepEqual(seen.errors, []);
    assert.deepEqual(seen.saved, []);
  });

  test("a second click while one is under way asks nothing", async () => {
    let requests = 0;
    const { download } = setup(async () => {
      requests++;
      return bundle("x");
    });
    await Promise.all([download.start(), download.start()]);
    assert.equal(requests, 1);
    await download.start();
    assert.equal(requests, 2);
  });

  test("cancelling aborts the request quietly, and the next one works", async () => {
    let signal: AbortSignal | undefined;
    const { download, seen } = setup((_url, init) => {
      signal = init.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal?.reason));
      });
    });
    const done = download.start();
    download.cancel();
    await done;
    assert.equal(signal?.aborted, true);
    assert.deepEqual(seen.errors, []);
    assert.deepEqual(seen.saved, []);
    assert.deepEqual(seen.busy, [true, false]);
  });
});
