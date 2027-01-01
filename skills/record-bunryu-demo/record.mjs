// Records the README's GIFs and stills from the running test stack (SKILL.md):
//   PORT_OFFSET=3000 node skills/record-bunryu-demo/record.mjs <walkthrough|outage|ceiling|stills> <out dir>
// Headless Chrome's screencast gives a PNG per change with its time; ffmpeg makes the GIF.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { connectPage, login, startChrome } from "../../scripts/cdp.ts";
import { WORK } from "../../scripts/stack-env.ts";
import { APP, flagged, sleep, stopAll } from "./demo-stack.mjs";
import { ceiling, outage, stills, walkthrough } from "./scenarios.mjs";

const [name, out] = process.argv.slice(2);
const scenario = { walkthrough, outage, ceiling, stills }[name];
if (!scenario || !out) {
  console.error("record.mjs <walkthrough|outage|ceiling|stills> <out dir>");
  process.exit(2);
}
const frames = path.join(out, "frames");
fs.rmSync(frames, { recursive: true, force: true });
fs.mkdirSync(frames, { recursive: true });

const { width, height, gifWidth, speed = 1 } = scenario.video;
// A new profile each time: the dashboard remembers folded groups in the browser
fs.rmSync(path.join(WORK, "chrome-demo"), { recursive: true, force: true });
const chrome = startChrome("chrome-demo", [
  "--mute-audio",
  `--window-size=${width},${height}`,
]);
process.on("exit", () => chrome.kill());
await sleep(3000);
const page = await connectPage();
const setScale = (deviceScaleFactor) =>
  page.send("Emulation.setDeviceMetricsOverride", {
    ...{ width, height, deviceScaleFactor, mobile: false },
  });
await setScale(1);

// ---- frames: [file, second of the film]. Time the recorder is paused does not count. ----
const timeline = [];
let film = 0; // seconds recorded before the current stretch
let since = null; // performance.now() when it began
const filmNow = () =>
  film + (since === null ? 0 : (performance.now() - since) / 1000);
let last = null;
function addFrame(data) {
  last = data;
  if (since === null) return;
  const file = `${String(timeline.length).padStart(5, "0")}.png`;
  fs.writeFileSync(path.join(frames, file), Buffer.from(data, "base64"));
  timeline.push([file, filmNow()]);
}
page.onEvent("Page.screencastFrame", ({ data, sessionId }) => {
  page.send("Page.screencastFrameAck", { sessionId });
  addFrame(data);
});

const js = async (expression) => {
  const reply = await page.send("Runtime.evaluate", {
    ...{ expression, awaitPromise: true, returnByValue: true },
  });
  if (reply.result?.exceptionDetails)
    throw new Error(
      `${expression.slice(0, 120)}: ${reply.result.exceptionDetails.exception?.description}`,
    );
  return reply.result?.result?.value;
};
const q = JSON.stringify;

// ---- nothing may be flagged on camera but what the scenario expects: { pipeline: /message/ } ----
const expected = scenario.flagged ?? {};
async function unexpectedFlags() {
  return (await flagged()).filter(
    (f) => !expected[f.pipeline]?.test(f.message),
  );
}
const complain = (flags) =>
  new Error(
    `flagged on camera, and not in ${name}.flagged:\n${flags.map((f) => `  ${f.pipeline}: ${f.what}: ${f.message}`).join("\n")}`,
  );
let filming = true;
// Rejects at the first one, so a spoiled take ends there
async function watchFilm() {
  while (filming) {
    const stretch = since;
    if (stretch !== null) {
      const flags = await unexpectedFlags();
      // Read wholly within one stretch: what shows off camera does not count
      if (flags.length > 0 && since === stretch) throw complain(flags);
    }
    await sleep(1000);
  }
}

// ---- what a scenario drives ----
let mouse = [width / 2, height / 2];
const d = {
  js,
  sleep,
  async until(expr, timeout = 15_000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await js(`!!(${expr})`)) return;
      await sleep(150);
    }
    throw new Error(`timed out: ${expr}`);
  },
  // Loads the dashboard, with a cursor and a caption that also show above an open <dialog>
  async open() {
    await login(page, APP);
    await page.send("Page.navigate", { url: `${APP}/` });
    await sleep(3500);
    await js(`(() => {
      const el = (id, style, html = '') => {
        const e = document.createElement('div');
        e.id = id; e.innerHTML = html;
        Object.assign(e.style, { position: 'fixed', zIndex: 2147483647, pointerEvents: 'none', ...style });
        return e;
      };
      const cursor = el('__cursor', { left: 0, top: 0, transform: 'translate(${mouse[0]}px,${mouse[1]}px)' },
        '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2l15 12-7 1-4 7z" fill="#fff" stroke="#000" stroke-width="1.5"/></svg>');
      const caption = el('__caption', { left: '50%', bottom: '20px', transform: 'translateX(-50%)', padding: '9px 20px', borderRadius: '999px', background: 'rgba(24,24,32,.95)', border: '1px solid rgba(255,255,255,.2)', color: '#fff', font: '600 17px system-ui, sans-serif', whiteSpace: 'nowrap', display: 'none' });
      setInterval(() => {
        const host = document.querySelector('dialog[open]') ?? document.body;
        for (const e of [cursor, caption]) if (e.parentElement !== host) host.appendChild(e);
      }, 40);
    })()`);
    await sleep(300);
  },
  say: (text) =>
    js(
      `(() => { const c = document.getElementById('__caption'); c.textContent = ${q(text)}; c.style.display = ${q(text ? "" : "none")}; })()`,
    ),
  async moveTo(sel, { x = 0.5, y = 0.5 } = {}) {
    await d.until(`document.querySelector(${q(sel)})?.getClientRects().length`);
    const to = await js(
      `(() => { const e = document.querySelector(${q(sel)}); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.left + r.width * ${x}, r.top + r.height * ${y}]; })()`,
    );
    const from = mouse;
    const steps = 14;
    for (let i = 1; i <= steps; i++) {
      const k = i / steps;
      const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      mouse = [
        from[0] + (to[0] - from[0]) * e,
        from[1] + (to[1] - from[1]) * e,
      ];
      await js(
        `document.getElementById('__cursor').style.transform = 'translate(${mouse[0]}px,${mouse[1]}px)'`,
      );
      await page.send("Input.dispatchMouseEvent", {
        ...{ type: "mouseMoved", x: mouse[0], y: mouse[1] },
      });
      await sleep(25);
    }
  },
  async click(sel, wait = 600) {
    await d.moveTo(sel);
    await sleep(150);
    for (const type of ["mousePressed", "mouseReleased"])
      await page.send("Input.dispatchMouseEvent", {
        ...{ type, x: mouse[0], y: mouse[1], button: "left", clickCount: 1 },
      });
    await sleep(wait);
  },
  // Replaces the field's text (the output form is prefilled from the last output)
  async fill(sel, text) {
    await d.click(sel, 100);
    await js(`document.querySelector(${q(sel)}).select()`);
    for (const ch of text) {
      await page.send("Input.insertText", { text: ch });
      await sleep(28);
    }
    await sleep(300);
  },
  // A native <select> list is not drawn in headless Chrome, so only the choice shows
  async pick(sel, label) {
    await d.moveTo(sel);
    await js(`(() => {
      const s = document.querySelector(${q(sel)});
      const o = [...s.options].find((o) => o.text.trim() === ${q(label)});
      if (!o) throw new Error('no option ' + ${q(label)} + ' in ' + [...s.options].map((o) => o.text));
      s.value = o.value;
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(600);
  },
  scroll: (sel, top, ms) =>
    js(`new Promise((done) => {
      const el = document.querySelector(${q(sel)});
      const from = el.scrollTop, by = Math.min(${top}, el.scrollHeight - el.clientHeight) - from, t0 = performance.now();
      const step = (t) => {
        const k = Math.max(0, Math.min(1, (t - t0) / ${ms}));
        el.scrollTop = from + by * (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2);
        if (k < 1) requestAnimationFrame(step); else done();
      };
      requestAnimationFrame(step);
    })`),
  record() {
    since = performance.now();
    if (last) addFrame(last);
  },
  pause() {
    film = filmNow() + 0.2; // a short hold before the jump cut
    since = null;
  },
  // Runs `fn` off camera: a wait becomes a jump cut
  async skip(fn) {
    d.pause();
    await fn();
    await sleep(300);
    d.record();
  },
  // A still for the README at twice the size, without the cursor and the caption
  async still(file) {
    const flags = await unexpectedFlags();
    if (flags.length > 0) throw complain(flags);
    const show = (v) =>
      js(
        `for (const id of ['__cursor', '__caption']) document.getElementById(id).style.visibility = ${q(v)}`,
      );
    await show("hidden");
    await setScale(2);
    await sleep(700);
    const shot = await page.send("Page.captureScreenshot", {
      ...{ format: "jpeg", quality: 82 },
    });
    fs.writeFileSync(
      path.join(out, file),
      Buffer.from(shot.result.data, "base64"),
    );
    await setScale(1);
    await show("");
    await sleep(500);
  },
};

try {
  const play = scenario({
    ...d,
    async startFilm() {
      await page.send("Page.startScreencast", { format: "png" });
      await sleep(500);
      d.record();
    },
  });
  await Promise.race([play, watchFilm()]);
  d.pause();
} catch (err) {
  const shot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(
    path.join(out, "error.png"),
    Buffer.from(shot.result.data, "base64"),
  );
  throw err;
} finally {
  filming = false;
  stopAll();
}

if (timeline.length === 0) process.exit(0); // stills only

// ---- GIF, and a contact sheet to review it ----
const hold = 2.5;
const lines = timeline.map(([file, t], i) => {
  const next = timeline[i + 1]?.[1] ?? Math.max(film, t) + hold;
  return `file 'frames/${file}'\nduration ${((next - t) / speed).toFixed(3)}`;
});
lines.push(`file 'frames/${timeline.at(-1)[0]}'`); // concat ignores the last duration otherwise
fs.writeFileSync(path.join(out, "frames.txt"), lines.join("\n"));
const ffmpeg = (...args) => {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { cwd: out });
  if (r.status !== 0) throw new Error(String(r.stderr));
};
const gif = `${name}.gif`;
ffmpeg(
  ...["-f", "concat", "-safe", "0", "-i", "frames.txt", "-filter_complex"],
  `fps=10,scale=${gifWidth}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`,
  gif,
);
const seconds = (film + hold) / speed;
ffmpeg(
  ...["-i", gif, "-vf"],
  `fps=${(12 / seconds).toFixed(4)},scale=500:-1,tile=3x4`,
  ...["-frames:v", "1", `${name}-sheet.png`],
);
const mb = fs.statSync(path.join(out, gif)).size / 1e6;
console.log(
  `${gif}: ${timeline.length} frames, ${seconds.toFixed(0)} s, ${mb.toFixed(1)} MB`,
);
process.exit(0);
