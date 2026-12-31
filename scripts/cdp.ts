// Minimal Chrome DevTools Protocol client for the headless Chrome that `test-stack.sh shot`
// starts. Shared by scripts/test-stack-cdp.ts and skills/review-dashboard-messages/capture.mts.
// No playwright needed: Node's global WebSocket.
import fs from "node:fs";
import { PORTS } from "./stack-env.ts";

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

export async function connectPage(): Promise<Page> {
  const targets = (await (
    await fetch(`http://127.0.0.1:${PORTS.CDP_PORT}/json`)
  ).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const target = targets.find((t) => t.type === "page");
  if (!target) throw new Error("no page target on the DevTools port");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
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
