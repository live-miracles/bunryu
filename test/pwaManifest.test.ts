import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

const publicDir = path.join(import.meta.dirname, "..", "public");
const manifest = JSON.parse(
  fs.readFileSync(path.join(publicDir, "manifest.webmanifest"), "utf8"),
);

interface ManifestIcon {
  src: string;
  sizes: string;
  purpose?: string;
}

function pngSize(file: string) {
  const buf = fs.readFileSync(file);
  assert.equal(
    buf.subarray(1, 4).toString("ascii"),
    "PNG",
    `${file} is not a PNG`,
  );
  return `${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`;
}

describe("installable app manifest", () => {
  test("has what Chrome needs to offer install", () => {
    assert.ok(manifest.name);
    assert.equal(manifest.start_url, "/");
    assert.equal(manifest.display, "standalone");
    const sizes = (manifest.icons as ManifestIcon[]).map((i) => i.sizes);
    assert.ok(sizes.includes("192x192") && sizes.includes("512x512"));
    assert.ok(
      (manifest.icons as ManifestIcon[]).some((i) => i.purpose === "maskable"),
    );
  });

  test("every icon exists, is a PNG and has its declared size", () => {
    for (const icon of manifest.icons) {
      assert.equal(
        pngSize(path.join(publicDir, icon.src)),
        icon.sizes,
        icon.src,
      );
    }
  });

  for (const page of ["index.html", "login.html"]) {
    test(`${page} links the manifest with credentials`, () => {
      const html = fs.readFileSync(path.join(publicDir, page), "utf8");
      const link = html
        .match(/<link\s[^>]*>/g)
        ?.find((tag) => /\brel="manifest"/.test(tag));
      assert.ok(link, "no manifest link");
      assert.match(link, /\shref="manifest\.webmanifest"/);
      assert.match(link, /\scrossorigin="use-credentials"/);
      assert.ok(html.includes(`content="${manifest.theme_color}"`));
    });
  }
});
