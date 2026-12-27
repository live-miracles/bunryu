import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

// scripts/rtmp-port.sh gives the installer and the Docker entrypoint the RTMP port, so an
// update does not move a server to another port (see "RTMP port" in
// docs/1-getting-started/3-install.md).
const ROOT = path.join(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "scripts", "rtmp-port.sh");

function run(conf: string, chosen = "") {
  const result = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    input: conf,
    env: { ...process.env, BUNRYU_RTMP_PORT: chosen },
  });
  return {
    status: result.status,
    port: result.stdout.trim(),
    error: result.stderr,
  };
}

const repoConf = fs.readFileSync(path.join(ROOT, "srs.conf"), "utf8");
const confOn = (listen: string) =>
  repoConf.replace(/^listen .*$/m, `listen ${listen};`);

describe("rtmp-port.sh", () => {
  test("a first install takes the repository's default", () => {
    assert.equal(run(repoConf).port, "1935");
  });

  test("an update keeps the port the server has", () => {
    assert.equal(run(confOn("21935")).port, "21935");
    assert.equal(run(confOn("0.0.0.0:21935")).port, "21935");
  });

  test("BUNRYU_RTMP_PORT wins over the file", () => {
    assert.equal(run(confOn("21935"), "24000").port, "24000");
  });

  test("a port SRS could not reliably listen on is refused", () => {
    for (const port of [
      "80",
      "1023",
      "32768",
      "70000",
      "01935",
      "1935;",
      "x",
      "1985",
      "8082",
    ]) {
      const result = run(repoConf, port);
      assert.equal(result.status, 1, port);
      assert.equal(result.port, "", port);
      assert.match(result.error, /ERROR: RTMP port/, port);
    }
  });

  test("a config without a readable port fails instead of falling back to the default", () => {
    const result = run("http_api {\n    listen 1985;\n}\n");
    assert.equal(result.status, 1);
    assert.match(result.error, /listen line of srs\.conf/);
  });
});
