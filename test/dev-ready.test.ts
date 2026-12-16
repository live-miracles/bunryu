import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("development media gate waits for the configured control plane to become ready", async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(ready ? 200 : 503).end();
  });
  let ready = false;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-dev-ready-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, "bunryu.json");
  fs.writeFileSync(config, JSON.stringify({ port: address.port }));
  const env: NodeJS.ProcessEnv = { ...process.env, BUNRYU_CONFIG: config };
  delete env.PORT;
  const child = spawn(process.execPath, ["scripts/dev-ready.ts"], {
    env,
    stdio: "pipe",
  });
  t.after(() => child.kill());
  const exited = once(child, "exit");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(child.exitCode, null);
  ready = true;
  const [code] = await exited;
  assert.equal(code, 0);
});
