import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

const require = createRequire(import.meta.url);

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-srtpassphrase-"));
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

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const {
  generateSrtPassphrase,
  replaceRelayPassphrase,
  writeSrtPassphrase,
  srtPassphrasePending,
} =
  require("../src/utils/srtPassphrase.ts") as typeof import("../src/utils/srtPassphrase.ts");

const RELAY_JSON = JSON.stringify(
  { input_port: 10081, passphrase: "old-passphrase-value" },
  null,
  4,
);

const relayPath = path.join(tempDir, "goryu.json");

describe("generateSrtPassphrase", () => {
  test("is 32 alphanumeric characters and differs per call", () => {
    const a = generateSrtPassphrase();
    const b = generateSrtPassphrase();
    assert.match(a, /^[A-Za-z0-9]{32}$/);
    assert.notEqual(a, b);
  });
});

describe("replaceRelayPassphrase", () => {
  test("sets the passphrase and keeps the other keys", () => {
    const out = JSON.parse(
      replaceRelayPassphrase(RELAY_JSON, "NewPassphrase1234"),
    );
    assert.deepEqual(out, {
      input_port: 10081,
      passphrase: "NewPassphrase1234",
      publish_hook: "http://127.0.0.1:8082/api/goryu/on_publish",
    });
  });

  test("keeps a custom publish_hook, and fills an empty one", () => {
    const custom = "http://127.0.0.1:9000/hook";
    const written = (hook: string) =>
      JSON.parse(
        replaceRelayPassphrase(JSON.stringify({ publish_hook: hook }), "p"),
      ).publish_hook;
    assert.equal(written(custom), custom);
    assert.equal(written(""), "http://127.0.0.1:8082/api/goryu/on_publish");
  });

  test("throws for invalid JSON or a non-object", () => {
    assert.throws(() => replaceRelayPassphrase("{nope", "x"), SyntaxError);
    assert.throws(() => replaceRelayPassphrase("[]", "x"), /not a JSON object/);
  });
});

describe("writeSrtPassphrase", () => {
  // The service runs with UMask=0077, which must not strip the group read that Goryu
  // (another user, same group) needs to read its file at the next start.
  test("writes the file, keeps its mode under the service umask and leaves no temp file", () => {
    fs.writeFileSync(relayPath, RELAY_JSON);
    fs.chmodSync(relayPath, 0o640);
    const umask = process.umask(0o077);
    try {
      writeSrtPassphrase("NewPassphrase1234");
    } finally {
      process.umask(umask);
    }

    assert.equal(
      JSON.parse(fs.readFileSync(relayPath, "utf8")).passphrase,
      "NewPassphrase1234",
    );
    assert.equal(fs.statSync(relayPath).mode & 0o777, 0o640);
    assert.deepEqual(
      fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp")),
      [],
    );
  });

  test("changes nothing when goryu.json cannot be parsed or written", (t) => {
    fs.writeFileSync(relayPath, "{broken");
    assert.throws(() => writeSrtPassphrase("NewPassphrase1234"));
    assert.equal(fs.readFileSync(relayPath, "utf8"), "{broken");

    fs.writeFileSync(relayPath, RELAY_JSON);
    t.mock.method(fs, "renameSync", () => {
      throw new Error("disk full");
    });
    assert.throws(() => writeSrtPassphrase("NewPassphrase1234"), /disk full/);
    assert.equal(fs.readFileSync(relayPath, "utf8"), RELAY_JSON);
    assert.deepEqual(
      fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp")),
      [],
    );
  });
});

describe("srtPassphrasePending", () => {
  // The first call caches the passphrase on disk, like the app does at startup.
  test("is true while the file differs from what the app read at startup", () => {
    fs.writeFileSync(relayPath, RELAY_JSON);
    assert.equal(srtPassphrasePending(), false);

    writeSrtPassphrase("NewPassphrase1234");
    assert.equal(srtPassphrasePending(), true);

    fs.writeFileSync(relayPath, RELAY_JSON);
    assert.equal(srtPassphrasePending(), false);
  });

  test("reports false, with a warning, when the file cannot be read", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    fs.rmSync(relayPath);
    assert.equal(srtPassphrasePending(), false);
    assert.equal(warn.mock.callCount(), 1);
  });
});
