// What the scenario scripts (test-faults.mjs, test-switch.mjs) share: checks, waiting, the app
// API of the test stack and its diagnostics events.

import fs from "node:fs";
import path from "node:path";
import { PORTS, WORK } from "./stack-env.ts";

export const APP = `http://127.0.0.1:${PORTS.APP_PORT}`;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const results = [];

export function check(name, ok, detail = "") {
  results.push(ok);
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`,
  );
}

export async function waitFor(fn, timeoutMs, everyMs = 500) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) return null;
    await sleep(everyMs);
  }
}

let cookie = "";

export const loggedIn = () => cookie !== "";

export async function api(method, route, body, okStatuses = []) {
  const res = await fetch(`${APP}${route}`, {
    method,
    headers: { "content-type": "application/json", cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok && !okStatuses.includes(res.status))
    throw new Error(
      `${method} ${route} -> ${res.status} ${text.slice(0, 200)}`,
    );
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

export async function login() {
  const res = await fetch(`${APP}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "admin" }),
  });
  if (!res.ok)
    throw new Error(`login failed (${res.status}); is the stack running?`);
  cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

export function diagnosticsEvents(event, sinceMs = 0) {
  const dir = path.join(WORK, "diagnostics");
  if (!fs.existsSync(dir)) return [];
  const events = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) {
    for (const line of fs
      .readFileSync(path.join(dir, file), "utf8")
      .split("\n")) {
      if (!line.includes(event)) continue;
      try {
        const e = JSON.parse(line);
        if (e.event === event && Date.parse(e.ts) >= sinceMs) events.push(e);
      } catch {
        /* a partial last line */
      }
    }
  }
  return events;
}
