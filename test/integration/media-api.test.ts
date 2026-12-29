import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import express from "express";
import { jsonErrorHandler } from "../../src/api/errors.ts";
import { registerMediaApi } from "../../src/api/media.ts";
import {
  createMediaService,
  NO_MEDIA_USAGE,
} from "../../src/services/media.ts";
import {
  type FilePreviewRequest,
  filePreviewKey,
  type PreviewService,
} from "../../src/services/preview.ts";

describe("media API", () => {
  let server: Server;
  let base: string;
  let root: string;
  let dir: string;
  const previews: FilePreviewRequest[] = [];
  const stopped: (number | string)[] = [];

  before(async () => {
    // Under a dot directory, which a download must not treat as hidden.
    root = fs.mkdtempSync(path.join(os.tmpdir(), ".bunryu-media-api-"));
    dir = path.join(root, "media");
    const media = createMediaService({
      dir,
      diagnostics: { event: () => {} },
      usage: {
        ...NO_MEDIA_USAGE,
        inUse: (name) => (name === "busy.ts" ? "being recorded" : null),
        recordingFiles: () => new Set(["busy.ts"]),
      },
      runProbe: async (file) =>
        file.endsWith("broken.mp4")
          ? null
          : {
              result: {
                video: {
                  codec: "h264",
                  profile: "High",
                  level: "4",
                  width: 1920,
                  height: 1080,
                },
                audio: null,
                audioTracks: [],
              },
              durationSec: 60,
            },
      diskUsedPercent: () => 50,
    });
    const app = express();
    app.use(express.json());
    registerMediaApi(app, media, {
      startFile: async (request: FilePreviewRequest) => {
        previews.push(request);
        return { hlsUrl: "/hls/file-x/index.m3u8" };
      },
      keepalive: () => true,
      stop: (key: number | string) => stopped.push(key),
    } as unknown as PreviewService);
    app.use(jsonErrorHandler);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const put = (
    name: string,
    query: string,
    body: string | Uint8Array<ArrayBuffer>,
  ) =>
    fetch(`${base}/api/media/uploads/${name}?${query}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body,
    });

  const post = (url: string, body: unknown = {}) =>
    fetch(`${base}/api/media/files/${url}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const file = (name: string, method = "GET") =>
    fetch(`${base}/api/media/files/${name}`, { method });

  test("uploads in chunks, then lists, downloads, renames and deletes", async () => {
    const first = await put("my%20show.mp4", "offset=0&size=6", "abc");
    assert.deepEqual(await first.json(), { offset: 3 });

    const wrong = await put("my%20show.mp4", "offset=1&size=6", "x");
    assert.equal(wrong.status, 409);
    assert.equal((await wrong.json()).offset, 3);

    const last = await put("my%20show.mp4", "offset=3&size=6", "def");
    assert.equal((await last.json()).file.name, "my show.mp4");

    const list = await (await fetch(`${base}/api/media`)).json();
    assert.equal(list.diskUsedPercent, 50);
    assert.equal(list.uploadsRefused, false);
    assert.equal(list.files[0].durationSec, 60);

    const download = await file("my%20show.mp4");
    assert.match(
      download.headers.get("content-disposition") ?? "",
      /^attachment; filename="my show.mp4"/,
    );
    assert.equal(await download.text(), "abcdef");

    const renamed = await post("my%20show.mp4/rename", { name: "show.mp4" });
    assert.equal(renamed.status, 200);
    assert.equal(stopped.at(-1), filePreviewKey("my show.mp4"));
    assert.equal((await file("show.mp4", "DELETE")).status, 200);
    assert.equal((await file("show.mp4")).status, 404);
  });

  test("refuses bad names, bad bodies and too large a chunk", async () => {
    const outside = await put("..%2Fout.mp4", "offset=0&size=1", "a");
    assert.equal(outside.status, 400);
    assert.ok(!fs.existsSync(path.join(root, "out.mp4")));
    assert.equal((await file("..%2Fmedia-api")).status, 400);
    assert.equal((await put("a.mp4", "offset=x&size=1", "a")).status, 400);
    const json = await fetch(
      `${base}/api/media/uploads/a.mp4?offset=0&size=1`,
      {
        method: "PUT",
        headers: { "content-type": "text/plain" },
        body: "a",
      },
    );
    assert.equal(json.status, 400);
    const big = new Uint8Array(32 * 1024 * 1024 + 1);
    const large = await put("a.mp4", `offset=0&size=${big.length}`, big);
    assert.equal(large.status, 413);
  });

  test("cancels an upload", async () => {
    await put("c.mp4", "offset=0&size=9", "abc");
    const res = await fetch(`${base}/api/media/uploads/c.mp4`, {
      method: "DELETE",
    });
    assert.equal(res.status, 200);
    assert.ok(!fs.existsSync(path.join(dir, ".c.mp4.part")));
  });

  test("a file in use or being recorded is a 409 with the reason", async () => {
    fs.writeFileSync(path.join(dir, "busy.ts"), "x");
    const deleted = await file("busy.ts", "DELETE");
    assert.equal(deleted.status, 409);
    assert.match((await deleted.json()).error, /being recorded/);
    assert.equal((await post("busy.ts/rename", { name: "d.ts" })).status, 409);
    assert.equal((await file("busy.ts")).status, 409);
  });

  test("previews a video from a start time inside it", async () => {
    fs.writeFileSync(path.join(dir, "p.mkv"), "x");
    fs.writeFileSync(path.join(dir, "broken.mp4"), "x");
    const ok = await post("p.mkv/preview/start", { start: 30 });
    assert.equal(ok.status, 200);
    assert.deepEqual(previews.at(-1), {
      name: "p.mkv",
      path: path.join(dir, "p.mkv"),
      startSec: 30,
      audioTrackCount: 1,
    });
    for (const [url, body, status] of [
      ["p.mkv/preview/start", { start: 60 }, 400],
      ["p.mkv/preview/start", { start: "1" }, 400],
      ["broken.mp4/preview/start", {}, 409],
      ["none.mp4/preview/start", {}, 404],
    ] as const) {
      assert.equal((await post(url, body)).status, status, url);
    }
    assert.equal(previews.length, 1);
    assert.equal((await post("p.mkv/preview/keepalive")).status, 200);
    assert.equal((await post("p.mkv/preview/stop")).status, 200);
    assert.equal(stopped.at(-1), filePreviewKey("p.mkv"));
  });
});
