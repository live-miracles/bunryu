// The test stack's `shot` and `eval` (see skills/run-bunryu/SKILL.md for the options).
// node scripts/test-stack-cdp.ts <out.png | -> [js-to-eval] [waitMs]
import { connectPage, login, type Rect, screenshot, sleep } from "./cdp.ts";
import { PORTS } from "./stack-env.ts";

const [out, pre = "", waitMs = "3000"] = process.argv.slice(2);
const APP = `http://127.0.0.1:${PORTS.APP_PORT}`;
const page = await connectPage();
// VIEWPORT=WxH (e.g. 390x844) emulates a phone-sized screen.
const [vw, vh] = (process.env.VIEWPORT ?? "1500x1000").split("x").map(Number);
await page.send("Emulation.setDeviceMetricsOverride", {
  width: vw,
  height: vh,
  deviceScaleFactor: Number(process.env.SCALE ?? 1),
  mobile: vw < 1024,
});
const href = await page.evalJs("location.href");
if (typeof href !== "string" || !href.startsWith(APP) || href.includes("login"))
  await login(page, APP);
// Load the dashboard afresh on every call: Chrome outlives a rebuild and a stack restart,
// and a kept page would still run the old public/js and output.css.
await page.send("Page.navigate", { url: `${APP}/` });
await sleep(Number(waitMs));
if (pre) {
  const v = await page.evalJs(pre);
  if (v !== undefined)
    console.log(typeof v === "string" ? v : JSON.stringify(v));
  await sleep(800);
}
if (process.env.MOVE) {
  const [x, y] = process.env.MOVE.split(",").map(Number);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await sleep(800);
}
if (out !== "-") {
  // CLIP=<css selector> shoots only that element (with an 8 px margin): a smaller image.
  let clip: Rect | undefined;
  if (process.env.CLIP) {
    const r = (await page.evalJs(
      `(()=>{const e=document.querySelector(${JSON.stringify(process.env.CLIP)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:Math.max(0,r.left+scrollX-8),y:Math.max(0,r.top+scrollY-8),width:r.width+16,height:r.height+16}})()`,
    )) as Rect | null;
    if (!r) throw new Error(`CLIP: no element matches ${process.env.CLIP}`);
    clip = r;
  }
  await screenshot(page, out, clip);
  console.log("saved", out, "url", await page.evalJs("location.href"));
}
page.close();
