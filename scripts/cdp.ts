// Minimal Chrome DevTools Protocol client for the test stack's headless Chrome. Shared by
// scripts/test-stack-cdp.ts and the skills that drive the dashboard.
// No playwright needed: Node's global WebSocket.
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PORTS, WORK } from "./stack-env.ts";

type CdpReply = {
  id: number;
  result?: { result?: { value?: unknown }; data?: string };
};

export type Rect = { x: number; y: number; width: number; height: number };

export type Page = {
  send: (method: string, params?: object) => Promise<CdpReply>;
  // Evaluates `expression` in the page, awaiting a promise, and returns its value.
  evalJs: (expression: string) => Promise<unknown>;
  onEvent: (method: string, listener: (params: never) => void) => void;
  close: () => void;
};

export const sleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

// The page's DevTools URL, or null while no Chrome answers on the port.
async function pageUrl(): Promise<string | null> {
  try {
    const targets = (await (
      await fetch(`http://127.0.0.1:${PORTS.CDP_PORT}/json`)
    ).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
    return targets.find((t) => t.type === "page")?.webSocketDebuggerUrl ?? null;
  } catch {
    return null; // refused: not started, or not listening yet
  }
}

// Starts the stack's headless Chrome. It outlives this script, so the next one reuses it, and
// runs in $WORK, by which `test-stack.sh stop` knows it as the stack's own.
export function startChrome(
  profile = "chrome-profile",
  args: string[] = [],
): ChildProcess {
  const log = fs.openSync(path.join(WORK, "chrome.log"), "a");
  const chrome = spawn(
    "google-chrome",
    [
      ...["--headless=new", "--no-sandbox", "--disable-gpu"],
      `--remote-debugging-port=${PORTS.CDP_PORT}`,
      `--user-data-dir=${path.join(WORK, profile)}`,
      "--window-size=1500,1000",
      ...args,
      "about:blank",
    ],
    { cwd: WORK, detached: true, stdio: ["ignore", log, log] },
  );
  fs.closeSync(log);
  chrome.on("error", (err) => {
    throw new Error("could not start google-chrome", { cause: err });
  });
  chrome.unref();
  return chrome;
}

// The first page of the Chrome on this stack's DevTools port, which is started if there is none.
export async function connectPage(): Promise<Page> {
  let url = await pageUrl();
  if (!url) {
    startChrome();
    for (let i = 0; !url && i < 75; i++) {
      await sleep(200);
      url = await pageUrl();
    }
  }
  if (!url)
    throw new Error(
      `no Chrome page on port ${PORTS.CDP_PORT} after 15 s: see ${WORK}/chrome.log`,
    );
  const ws = new WebSocket(url);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map<number, (reply: CdpReply) => void>();
  const listeners = new Map<string, (params: never) => void>();
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data)) as CdpReply & {
      method?: string;
      params?: never;
    };
    if (d.method) listeners.get(d.method)?.(d.params as never);
    pending.get(d.id)?.(d);
    pending.delete(d.id);
  };
  const send = (method: string, params: object = {}) =>
    new Promise<CdpReply>((res, rej) => {
      const i = ++id;
      const t = setTimeout(
        () => rej(new Error(`CDP timeout: ${method}`)),
        20000,
      );
      pending.set(i, (d) => {
        clearTimeout(t);
        res(d);
      });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  const evalJs = async (expression: string) =>
    (
      await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
    ).result?.result?.value;
  await send("Page.enable");
  return {
    send,
    evalJs,
    onEvent: (method, listener) => listeners.set(method, listener),
    close: () => ws.close(),
  };
}

// Logs in with the password `test-stack.sh` seeds the fresh DB with (BUNRYU_DASHBOARD_PASSWORD).
export async function login(page: Page, app: string): Promise<void> {
  await page.send("Page.navigate", { url: `${app}/login.html` });
  await sleep(1500);
  await page.evalJs(
    `fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'admin'})}).then(r=>r.status)`,
  );
}

// Writes a PNG of the viewport, or of `clip` (page coordinates) when given.
export async function screenshot(
  page: Page,
  file: string,
  clip?: Rect,
): Promise<void> {
  const shot = await page.send("Page.captureScreenshot", {
    format: "png",
    ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
  });
  fs.writeFileSync(file, Buffer.from(shot.result?.data ?? "", "base64"));
}
