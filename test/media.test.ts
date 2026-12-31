import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  createMediaService,
  MediaError,
  type MediaServiceOptions,
  type MediaUsage,
  NO_MEDIA_USAGE,
} from "../src/services/media.ts";
import type { FileProbe } from "../src/services/mediaProbe.ts";
import type { MediaErrorCode } from "../src/types.ts";
import { waitFor } from "./helpers/waitFor.ts";

const probeOf = (width: number): FileProbe => ({
  result: {
    video: { codec: "h264", profile: "High", level: "4", width, height: 1080 },
    audio: null,
    audioTracks: [],
  },
  durationSec: 12.5,
});

let root: string;
let dir: string;
const events: string[] = [];
const probed: string[] = [];

function media(options: Partial<MediaServiceOptions> = {}) {
  return createMediaService({
    dir,
    diagnostics: { event: (name) => events.push(name) },
    runProbe: async (file) => {
      probed.push(path.basename(file));
      return probeOf(1920);
    },
    diskUsedPercent: () => 10,
    ...options,
  });
}

const write = (name: string, content = "x") =>
  fs.writeFileSync(path.join(dir, name), content);

const refused = (code: MediaErrorCode) => (err: unknown) =>
  err instanceof MediaError && err.code === code;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-media-"));
  dir = path.join(root, "media");
  events.length = 0;
  probed.length = 0;
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("listing", () => {
  test("creates the folder and removes only leftover upload parts", () => {
    media();
    assert.ok(fs.statSync(dir).isDirectory());
    write(".a.mp4.part");
    write(".copying.tmp");
    media();
    assert.deepEqual(fs.readdirSync(dir), [".copying.tmp"]);
  });

  test("asks which files are being recorded once per listing", async () => {
    let asked = 0;
    const service = media({
      usage: {
        ...NO_MEDIA_USAGE,
        recordingFiles: () => {
          asked++;
          return new Set(["b.ts"]);
        },
      },
    });
    write("a.ts");
    write("b.ts");
    write("c.ts");
    const { files } = await service.list();
    assert.deepEqual(
      files.map((f) => [f.name, f.recording]),
      [
        ["a.ts", false],
        ["b.ts", true],
        ["c.ts", false],
      ],
    );
    assert.equal(asked, 1);
  });

  test("lists regular files that are not hidden, probing videos only", async () => {
    const service = media();
    write("show.MP4", "abc");
    write("notes.txt");
    write(".hidden.mp4");
    fs.mkdirSync(path.join(dir, "folder.mp4"));
    fs.symlinkSync("/etc/hostname", path.join(dir, "link.mp4"));
    const { files, uploadsRefused } = await service.list();
    assert.deepEqual(
      files.map((f) => [f.name, f.video, f.probe?.video?.width ?? null]),
      [
        ["notes.txt", false, null],
        ["show.MP4", true, 1920],
      ],
    );
    assert.equal(files[1].size, 3);
    assert.equal(files[1].durationSec, 12.5);
    assert.equal(uploadsRefused, false);
    assert.deepEqual(probed, ["show.MP4"]);
  });

  test("probes again only when the size or modification time changed, failures included", async () => {
    let calls = 0;
    const service = media({
      runProbe: async () => {
        calls++;
        return null;
      },
    });
    write("a.ts", "one");
    const [first] = (await service.list()).files;
    assert.equal(first.probe, null);
    assert.match(first.probeError ?? "", /readable/);
    await service.list();
    assert.equal(calls, 1);

    write("a.ts", "longer");
    await service.probe("a.ts");
    assert.equal(calls, 2);
    fs.utimesSync(path.join(dir, "a.ts"), 1000, 1000);
    await service.list();
    assert.equal(calls, 3);
    assert.equal(await service.probe("missing.ts"), null);
  });

  test("runs at most two probes at once", async () => {
    let running = 0;
    let most = 0;
    const release: (() => void)[] = [];
    const service = media({
      runProbe: async () => {
        most = Math.max(most, ++running);
        await new Promise<void>((resolve) => release.push(resolve));
        running--;
        return probeOf(1280);
      },
    });
    for (let i = 0; i < 5; i++) write(`${i}.mkv`);
    let done = false;
    const listing = service.list().then(() => {
      done = true;
    });
    await waitFor(() => {
      for (const resolve of release.splice(0)) resolve();
      return done;
    });
    await listing;
    assert.equal(most, 2);
  });
});

describe("peek", () => {
  test("says whether the video is there with a stat only, and gives a probe already taken", async () => {
    const service = media();
    assert.deepEqual(service.peek("a.mp4"), { exists: false, probe: null });
    write("a.mp4");
    assert.deepEqual(service.peek("a.mp4"), { exists: true, probe: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(probed, [], "a peek never starts a probe");
    await service.probe("a.mp4");
    assert.equal(service.peek("a.mp4").probe?.probe?.video?.width, 1920);
    write("a.mp4", "changed");
    assert.deepEqual(
      service.peek("a.mp4"),
      { exists: true, probe: null },
      "the probe of the file before it changed is not given",
    );
    assert.deepEqual(probed, ["a.mp4"]);
  });

  test("a name that is not a video's, or leaves the folder, is not there", () => {
    const service = media();
    write("notes.txt");
    for (const name of ["notes.txt", "../a.mp4", ""]) {
      assert.deepEqual(service.peek(name), { exists: false, probe: null });
    }
  });

  test("a stat that fails for another reason than a missing file leaves the video there, and says so once", {
    skip: process.getuid?.() === 0 && "root reads any folder",
  }, async () => {
    const service = media();
    write("a.mp4");
    await service.probe("a.mp4");
    fs.chmodSync(dir, 0o600);
    try {
      for (let poll = 0; poll < 3; poll++) {
        const seen = service.peek("a.mp4");
        assert.equal(seen.exists, true);
        assert.equal(seen.probe?.probe?.video?.width, 1920);
      }
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    assert.deepEqual(
      events.filter((name) => name === "media-stat-failed"),
      ["media-stat-failed"],
    );
    assert.equal(service.peek("a.mp4").exists, true);
  });
});

describe("rename, delete and download", () => {
  test("renames and tells the usage, and never replaces a file", () => {
    const renamed: string[][] = [];
    const usage: MediaUsage = {
      ...NO_MEDIA_USAGE,
      renamed: (from, to) => renamed.push([from, to]),
    };
    const service = media({ usage });
    write("a.mp4", "a");
    write("b.mp4", "b");
    assert.throws(() => service.rename("a.mp4", "b.mp4"), refused("exists"));
    service.rename("a.mp4", "c.mov");
    assert.deepEqual(renamed, [["a.mp4", "c.mov"]]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["b.mp4", "c.mov"]);
    assert.throws(() => service.rename("a.mp4", "d.mp4"), refused("not-found"));
  });

  test("refuses bad names, so nothing leaves the folder", () => {
    const service = media();
    write("a.mp4");
    fs.writeFileSync(path.join(root, "db.sqlite"), "secret");
    for (const name of ["../db.sqlite", ".", "..", "", "x/y.mp4", "a\0.mp4"]) {
      assert.throws(() => service.pathOf(name), refused("invalid"), name);
      assert.throws(() => service.remove(name), refused("invalid"), name);
      assert.throws(() => service.rename("a.mp4", name), refused("invalid"));
    }
    for (const name of [
      ".b.mp4",
      "b.txt",
      "b\n.mp4",
      `${"n".repeat(240)}.ts`,
    ]) {
      assert.throws(() => service.rename("a.mp4", name), refused("invalid"));
    }
    assert.ok(fs.existsSync(path.join(root, "db.sqlite")));
  });

  test("a file in use is neither renamed nor deleted, one being recorded not downloaded", () => {
    const usage: MediaUsage = {
      ...NO_MEDIA_USAGE,
      inUse: (name) => (name === "a.ts" ? "on air in pipeline Main" : null),
      recordingFiles: () => new Set(["a.ts"]),
    };
    const service = media({ usage });
    write("a.ts");
    write("b.ts");
    assert.throws(() => service.remove("a.ts"), /on air in pipeline Main/);
    assert.throws(() => service.rename("a.ts", "c.ts"), refused("in-use"));
    assert.throws(() => service.downloadPath("a.ts"), refused("in-use"));
    assert.equal(service.downloadPath("b.ts"), path.join(dir, "b.ts"));
    service.remove("b.ts");
    assert.deepEqual(fs.readdirSync(dir), ["a.ts"]);
  });
});

describe("upload", () => {
  const chunk = (text: string) => Buffer.from(text);

  test("appends chunks in order to a hidden part, renamed when complete", async () => {
    const service = media();
    assert.equal(await service.upload("a.mp4", 0, 6, chunk("abc")), null);
    assert.deepEqual(fs.readdirSync(dir), [".a.mp4.part"]);
    await assert.rejects(
      service.upload("a.mp4", 2, 6, chunk("x")),
      (err: unknown) => err instanceof MediaError && err.offset === 3,
    );
    // Another upload of the same name, of another size, does not append to this one.
    await assert.rejects(
      service.upload("a.mp4", 3, 9, chunk("zzz")),
      refused("offset"),
    );
    const done = await service.upload("a.mp4", 3, 6, chunk("def"));
    assert.equal(done?.name, "a.mp4");
    assert.equal(done?.size, 6);
    assert.deepEqual(fs.readdirSync(dir), ["a.mp4"]);
    assert.equal(fs.readFileSync(path.join(dir, "a.mp4"), "utf8"), "abcdef");
    assert.ok(events.includes("media-uploaded"));
  });

  test("an upload without a chunk for an hour is removed", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const service = media();
    await service.upload("a.mp4", 0, 6, chunk("abc"));
    await service.upload("b.mp4", 0, 6, chunk("abc"));
    const at = new Date(Date.now() - 61 * 60_000);
    fs.utimesSync(path.join(dir, ".a.mp4.part"), at, at);
    t.mock.timers.tick(10 * 60_000);
    assert.deepEqual(fs.readdirSync(dir), [".b.mp4.part"]);
    // Its page is still open after all: told to start again.
    await assert.rejects(
      service.upload("a.mp4", 3, 6, chunk("def")),
      (err: unknown) => err instanceof MediaError && err.offset === 0,
    );
  });

  test("offset 0 starts again, and cancel removes the part", async () => {
    const service = media();
    await service.upload("a.mp4", 0, 6, chunk("abc"));
    await service.upload("a.mp4", 0, 6, chunk("xy"));
    assert.equal(fs.readFileSync(path.join(dir, ".a.mp4.part"), "utf8"), "xy");
    await service.cancelUpload("a.mp4");
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test("refuses an existing name, a bad name, another type, too many bytes and a full disk", async () => {
    let used = 10;
    const service = media({ diskUsedPercent: () => used });
    write("a.mp4");
    await assert.rejects(
      service.upload("a.mp4", 0, 1, chunk("a")),
      refused("exists"),
    );
    for (const name of ["../x.mp4", ".x.mp4", "x.exe"]) {
      await assert.rejects(
        service.upload(name, 0, 1, chunk("a")),
        refused("invalid"),
        name,
      );
    }
    await assert.rejects(
      service.upload("b.mp4", 0, 1, chunk("ab")),
      refused("invalid"),
    );
    await assert.rejects(
      service.upload("b.mp4", 0, 1, chunk("")),
      refused("invalid"),
    );
    used = 95;
    await assert.rejects(
      service.upload("b.mp4", 0, 1, chunk("a")),
      refused("disk-full"),
    );
    assert.equal((await service.list()).uploadsRefused, true);
  });
});
