import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import type { Recipe } from "../src/utils/renditions.ts";

const require = createRequire(import.meta.url);

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-renditions-"));
const originalCwd = process.cwd();
process.chdir(tempDir);
fs.writeFileSync(
  path.join(tempDir, "bunryu.json"),
  JSON.stringify({
    port: 8080,
    database_path: "./db.sqlite",
    srs_config_path: "./srs.conf",
    ffmpeg_path: "ffmpeg",
    ffprobe_path: "ffprobe",
  }),
  "utf8",
);
fs.writeFileSync(
  path.join(tempDir, "srs.conf"),
  "listen 21935;\nhttp_api {\n    enabled on;\n    listen 1985;\n}\n",
  "utf8",
);

const {
  RENDITION_APP,
  encodeRecipe,
  sharedEncodeIds,
  sharedRecipe,
  renditionStreamName,
  renditionUrl,
  sharedEncodeId,
  parseSharedEncodeId,
  renditionName,
} =
  require("../src/utils/renditions.ts") as typeof import("../src/utils/renditions.ts");

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const out = (
  videoEncoding: string,
  audioEncoding: string,
  url = "rtmp://example.com/live/x",
) => ({
  pipelineId: 12,
  videoEncoding,
  audioEncoding,
  url,
});

// The recipe of an output that has one; the test fails here if it has none.
function recipeOf(videoEncoding: string, audioEncoding: string): Recipe {
  const recipe = encodeRecipe(out(videoEncoding, audioEncoding));
  assert.ok(recipe);
  return recipe;
}

describe("encodeRecipe", () => {
  test("plain copy needs no encode", () => {
    assert.equal(encodeRecipe(out("copy", "copy")), null);
  });

  test("a video preset with source audio needs an encode", () => {
    assert.deepEqual(encodeRecipe(out("720p", "copy")), {
      videoEncoding: "720p",
      audioEncoding: "copy",
      key: "720p_acopy",
    });
  });

  test("a single audio track with copied video needs an encode", () => {
    assert.deepEqual(encodeRecipe(out("copy", "1")), {
      videoEncoding: "copy",
      audioEncoding: "1",
      key: "copy_a1",
    });
  });

  test("track 0 is a real track selection, not the source audio", () => {
    assert.equal(encodeRecipe(out("copy", "0"))?.key, "copy_a0");
  });

  test("every preset needs an encode", () => {
    for (const v of ["720p", "1080p", "vertical_rotate"]) {
      assert.equal(encodeRecipe(out(v, "2"))?.key, `${v}_a2`);
    }
  });

  test("multi-track selections never go through an encode", () => {
    assert.equal(
      encodeRecipe(out("copy", "0,1", "srt://h:1?mode=caller")),
      null,
    );
    assert.equal(
      encodeRecipe(out("720p", "0,1", "srt://h:1?mode=caller")),
      null,
    );
  });

  test("copied audio to SRT keeps every track, so it never goes through an encode", () => {
    const srt = "srt://h:1?mode=caller";
    assert.equal(encodeRecipe(out("720p", "copy", srt)), null);
    assert.equal(encodeRecipe(out("720p", "1", srt))?.key, "720p_a1");
    const pair = [out("720p", "copy", srt), out("720p", "copy", srt)];
    assert.equal(sharedRecipe(pair[0], pair), null);
  });

  test("an unknown video preset behaves as copy and is not shared", () => {
    assert.equal(encodeRecipe(out("bogus", "copy")), null);
  });
});

describe("sharedRecipe (needs two configured outputs with the recipe)", () => {
  const u = (video: string, audio: string, n: number) => ({
    ...out(video, audio, `rtmp://example.com/live/${n}`),
    id: `12-${n}`,
  });

  test("a single output with a recipe stays direct", () => {
    const a = u("720p", "1", 1);
    assert.equal(sharedRecipe(a, [a]), null);
    assert.equal(
      sharedRecipe(a, [a, u("copy", "copy", 2), u("1080p", "1", 3)]),
      null,
    );
  });

  test("two configured outputs with the same recipe share, whatever their desired state", () => {
    const a = { ...u("720p", "1", 1), desiredState: "running" };
    const b = { ...u("720p", "1", 2), desiredState: "stopped" };
    assert.equal(sharedRecipe(a, [a, b])?.key, "720p_a1");
    assert.equal(sharedRecipe(b, [a, b])?.key, "720p_a1");
  });

  test("the recipe must be identical: video and audio both", () => {
    const a = u("720p", "1", 1);
    assert.equal(sharedRecipe(a, [a, u("720p", "0", 2)]), null);
    assert.equal(sharedRecipe(a, [a, u("1080p", "1", 2)]), null);
    assert.equal(sharedRecipe(a, [a, u("720p", "copy", 2)]), null);
  });

  test("outputs that never share are not counted: plain copy, multi-track", () => {
    const a = u("copy", "1", 1);
    const others = [u("copy", "copy", 2), u("copy", "0,1", 3)];
    assert.equal(sharedRecipe(a, [a, ...others]), null);
    assert.equal(sharedRecipe(others[0], [a, ...others]), null);
  });

  test("adding or removing the second output flips the answer for the first", () => {
    const a = u("720p", "1", 1);
    const b = u("720p", "1", 2);
    assert.equal(sharedRecipe(a, [a]), null);
    assert.equal(sharedRecipe(a, [a, b])?.key, "720p_a1");
    assert.equal(sharedRecipe(a, [a]), null);
  });
});

describe("sharedEncodeIds", () => {
  test("names the encode of each output that shares one, as sharedRecipe decides it, per pipeline", () => {
    const row = (
      id: number,
      pipelineId: number,
      video: string,
      audio: string,
      url = "rtmp://example.com/live/x",
    ) => ({ ...out(video, audio, url), id, pipelineId });
    const srt = "srt://h:1?mode=caller";
    const rows = [
      row(1, 1, "720p", "1"),
      row(2, 1, "720p", "1"),
      row(3, 1, "720p", "1", srt),
      row(4, 1, "720p", "0"),
      row(5, 1, "copy", "copy"),
      row(6, 1, "720p", "copy", srt),
      row(7, 1, "720p", "copy", srt),
      row(8, 2, "720p", "1"),
      row(9, 2, "copy", "0c1"),
      row(10, 2, "copy", "0c1"),
    ];
    const ids = sharedEncodeIds(rows);
    assert.deepEqual(Object.fromEntries(ids), {
      1: "1:720p_a1",
      2: "1:720p_a1",
      3: "1:720p_a1",
      9: "2:copy_a0c1",
      10: "2:copy_a0c1",
    });
    // The rule the outputs are started by gives the same answer for each.
    for (const o of rows) {
      const recipe = sharedRecipe(
        o,
        rows.filter((other) => other.pipelineId === o.pipelineId),
      );
      assert.equal(
        ids.get(o.id) ?? null,
        recipe && sharedEncodeId(o.pipelineId, recipe),
      );
    }
  });
});

describe("rendition naming", () => {
  test("stream name and url use the pipeline id and the recipe key", () => {
    const recipe = recipeOf("720p", "1");
    assert.equal(RENDITION_APP, "internal");
    assert.equal(renditionStreamName(12, recipe), "r12_720p_a1");
    assert.equal(
      renditionUrl(12, recipe),
      "rtmp://127.0.0.1:21935/internal/r12_720p_a1",
    );
  });

  test("stream names for the documented examples", () => {
    assert.equal(renditionStreamName(3, recipeOf("copy", "0")), "r3_copy_a0");
    assert.equal(
      renditionStreamName(7, recipeOf("1080p", "copy")),
      "r7_1080p_acopy",
    );
  });

  test("renditionStreamName throws for a recipe that would not match the pattern", () => {
    assert.throws(() =>
      renditionStreamName(1, {
        videoEncoding: "a/b",
        audioEncoding: "1",
        key: "a/b_a1",
      }),
    );
    assert.throws(() =>
      renditionStreamName(1, {
        videoEncoding: "copy",
        audioEncoding: "X",
        key: "copy_aX",
      }),
    );
  });

  test("display names list only what is encoded, with tracks numbered like the dashboard (T1 = track 0)", () => {
    const name = (v: string, a: string) => renditionName(recipeOf(v, a));
    assert.equal(name("720p", "1"), "Shared encode 720p · T2 160k");
    assert.equal(name("copy", "0"), "Shared encode T1 160k");
    assert.equal(name("1080p", "copy"), "Shared encode 1080p");
    assert.equal(
      name("vertical_rotate", "2"),
      "Shared encode vertical_rotate · T3 160k",
    );
    assert.equal(name("copy", "11"), "Shared encode T12 160k");
    assert.equal(name("720p", "0c1"), "Shared encode 720p · T1 Ch2 160k");
  });
});

describe("shared encode id", () => {
  test("is the pipeline id and the recipe key, and parses back", () => {
    const recipe = recipeOf("720p", "1");
    const id = sharedEncodeId(12, recipe);
    assert.equal(id, "12:720p_a1");
    assert.deepEqual(parseSharedEncodeId(id), { pipelineId: 12, recipe });
    assert.equal(
      renditionUrl(12, recipe),
      "rtmp://127.0.0.1:21935/internal/r12_720p_a1",
    );
  });

  test("one channel of a track is its own encode, with an id that parses back", () => {
    const recipe = recipeOf("copy", "0c1");
    const o = out("copy", "0c1");
    assert.equal(sharedRecipe(o, [o, out("copy", "0")]), null);
    assert.equal(sharedRecipe(o, [o, o])?.key, "copy_a0c1");
    assert.equal(renditionStreamName(3, recipe), "r3_copy_a0c1");
    assert.deepEqual(parseSharedEncodeId("3:copy_a0c1"), {
      pipelineId: 3,
      recipe,
    });
  });

  test("an id that names no encode parses to null", () => {
    for (const id of [
      "",
      "12",
      "12-3",
      "12:copy_acopy",
      "x:720p_a1",
      "12:720p",
    ])
      assert.equal(parseSharedEncodeId(id), null, id);
  });
});
