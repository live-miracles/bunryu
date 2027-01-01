// The README's recordings, one function each, driven by record.mjs. Everything on screen is
// published: made-up names, keys and `.test` hosts only.
import {
  api,
  clean,
  publish,
  resetServer,
  seed,
  startOutputs,
  startReceiver,
  unpublish,
  untilHealth,
} from "./demo-stack.mjs";

const FEED = process.env.DEMO_FEED; // 720p
const SMALL_FEED = process.env.DEMO_SMALL_FEED; // the same clip in 360p
if (!FEED || !SMALL_FEED)
  throw new Error(
    "Set DEMO_FEED and DEMO_SMALL_FEED (SKILL.md has the recipe)",
  );

const allClean = (names) => (p) => names.every((n) => clean(p[n]));

// A group of live translations is there already; the walkthrough adds a second group.
export async function walkthrough(d) {
  startReceiver();
  await resetServer();
  await seed({
    Translations: {
      Hindi: ["YouTube Hindi", "Website"],
      Tamil: ["YouTube Tamil", "Website"],
    },
  });
  for (const name of ["Hindi", "Tamil"]) await publish(name, SMALL_FEED);
  await startOutputs();
  await untilHealth("the translations", allClean(["Hindi", "Tamil"]));
  await d.open();
  await d.startFilm();
  await d.sleep(1200);

  await d.say("1   Add a group: it keeps related pipelines together");
  await d.click('[data-click="add-pipeline-group"]', 500);
  await d.fill("#pipe-group-name-input", "Main Event");
  await d.click("#pipe-group-save-btn", 1200);

  await d.say("2   Create a pipeline in it: one input with its own stream key");
  await d.click('[data-click="add-pipeline"]', 500);
  await d.fill("#pipe-name-input", "Main Stage");
  await d.pick("#pipe-main-type-select", "RTMP");
  await d.pick("#pipe-group-select", "Main Event");
  await d.click("#pipe-save-btn", 1800);

  await d.say("3   Publish to its URL from any encoder (RTMP, SRT)");
  await d.sleep(1800);
  await publish("Main Stage", FEED);
  // Until the first bitrate reading, after 30 to 35 s
  await d.skip(() =>
    d.until(
      `/1280x720/.test(document.body.innerText) && /127.0.0.1 · 2\\.\\d Mbps/.test(document.body.innerText)`,
      90_000,
    ),
  );
  await d.sleep(1200);

  await d.say("4   The input is live: preview it and see its media details");
  await d.click("#preview-stop-btn", 300);
  await d.skip(() =>
    d.until(`(document.querySelector('video')?.currentTime ?? 0) > 1`, 30_000),
  );
  await d.sleep(2600);

  await d.say("5   Add destinations: YouTube, a CDN, an archive");
  const addOutput = async (name, server, key) => {
    await d.click('[data-click="add-output"]', 500);
    await d.fill("#out-name-input", name);
    await d.pick("#out-server-input", server);
    await d.fill("#out-sink-key-input", key);
    await d.click("#out-save-btn", 900);
  };
  await addOutput("YouTube", "YT RTMP", "demo-1234-abcd-5678");
  await addOutput(
    "Partner CDN",
    "Custom RTMP",
    "rtmp://cdn.example.test/live/partner",
  );
  await addOutput(
    "Archive",
    "Custom RTMP",
    "rtmp://archive.example.test/live/main-stage",
  );

  await d.say("6   Start them: one input, three destinations");
  await d.click("#outputs-start-all-btn", 700);
  await d.click("#confirm-modal-ok", 1500);
  await d.skip(async () => {
    await untilHealth("the outputs", allClean(["Main Stage"]));
    await d.sleep(6000); // the dashboard's next poll
  });
  await d.sleep(2500);

  await d.say("7   Fold a group: its health stays visible");
  await d.click(".js-toggle-group", 2600);

  await d.say("8   Overview: the host, and every input and output");
  await d.click("#overview-nav-btn", 2600);
  await d.scroll("#overview-col", 1e6, 2600);
  await d.say(""); // it would cover the last rows
  await d.sleep(1500);
}
// What may be flagged on camera, by pipeline: anything else ends the recording
walkthrough.flagged = {
  "Main Stage": /^Output is waiting to start or retry\.$/,
};
walkthrough.video = { width: 1280, height: 800, gifWidth: 960, speed: 1.25 };

const EVENT = {
  "Main Event": {
    "Main Stage": [
      ...["YouTube", "Facebook", "Twitch"],
      ...["Partner CDN", "Website", "Archive"],
    ],
    "Workshop Hall": ["YouTube Workshops", "Workshop Site"],
  },
  Translations: {
    Hindi: ["YouTube Hindi", "Website Hindi"],
    Tamil: ["YouTube Tamil", "Website Tamil"],
    Spanish: ["YouTube Spanish", "Website Spanish"],
  },
  Remote: { "Field Camera": ["Studio Return"], "Spare Encoder": ["Spare CDN"] },
};
const LIVE = Object.values(EVENT)
  .flatMap((g) => Object.keys(g))
  .filter((name) => name !== "Spare Encoder");

// Starts the whole event and opens the dashboard; returns Main Stage's id.
async function startEvent(d) {
  startReceiver();
  await resetServer();
  await seed(EVENT);
  for (const name of LIVE)
    await publish(name, name === "Main Stage" ? FEED : SMALL_FEED);
  const { pipelines } = await api("GET", "/api/config");
  for (const p of pipelines)
    if (LIVE.includes(p.name))
      await api("POST", `/api/pipelines/${p.id}/outputs/start-all`, {});
  await untilHealth("every pipeline", allClean(LIVE));
  await d.open();
  return pipelines.find((p) => p.name === "Main Stage").id;
}

// The two README stills. No GIF.
export async function stills(d) {
  const id = await startEvent(d);
  // Minutes on the Overview first, so its charts have some history
  await d.sleep(Number(process.env.DEMO_CHART_MINUTES ?? 6) * 60_000);
  await d.still("overview.jpg");
  await d.js(`window.selectPipeline('${id}')`);
  await d.sleep(1500);
  await d.click("#preview-stop-btn"); // a real click: Chrome does not play after a scripted one
  await d.until(
    `(document.querySelector('video')?.currentTime ?? 0) > 2`,
    30_000,
  );
  await d.sleep(6000);
  await d.still("pipeline-view.jpg");
}
stills.video = { width: 1280, height: 960 };

// Main Stage's encoder drops and returns.
export async function outage(d) {
  const id = await startEvent(d);
  await d.js(`window.selectPipeline('${id}')`);
  await d.sleep(8000);
  await d.startFilm();
  await d.say("Main Stage is live and forwarding to 6 outputs");
  await d.sleep(3000);
  await d.say("Its encoder disconnects");
  unpublish("Main Stage");
  await d.until(
    `/not live/i.test(document.getElementById('outputs-list').innerText)`,
    30_000,
  );
  await d.say(
    "The affected outputs are flagged; the other pipelines keep running",
  );
  await d.sleep(6000);
  await d.say("The encoder is back");
  await publish("Main Stage", FEED);
  await d.sleep(4000);
  // They restart within seconds, but stay red for the minute a restart needs to count as recovered
  await d.skip(() =>
    d.until(
      `!document.querySelector('#outputs-list .btn-error') && document.getElementById('out-oks').textContent.trim() === '15'`,
      150_000,
    ),
  );
  await d.say("A minute later: the outputs restarted by themselves");
  await d.sleep(3000);
}
outage.flagged = { "Main Stage": /./ };
outage.video = { width: 1280, height: 720, gifWidth: 1100 };

// 50 inputs and 500 outputs. The outputs are the stack's stand-in for FFmpeg: no receiver.
export async function ceiling(d) {
  await resetServer();
  const outputs = [
    ...["YouTube", "Facebook", "Twitch", "CDN A", "CDN B"],
    ...["Partner 1", "Partner 2", "Website", "Archive", "Regional"],
  ];
  const groups = {};
  const counts = { Stages: "Stage", Halls: "Hall", Studios: "Studio" };
  Object.assign(counts, { Translations: "Language", Remote: "Venue" });
  for (const [group, prefix] of Object.entries(counts)) {
    groups[group] = {};
    for (let i = 1; i <= 10; i++)
      groups[group][`${prefix} ${String(i).padStart(2, "0")}`] = outputs;
  }
  await seed(groups);
  const names = Object.values(groups).flatMap((g) => Object.keys(g));
  for (const name of names) await publish(name, SMALL_FEED);
  await untilHealth(
    "50 inputs",
    (p) => names.every((n) => p[n]?.input.mediaOk === true),
    180_000,
  );
  await startOutputs();
  await untilHealth("500 outputs", allClean(names), 240_000);
  await d.open();
  await d.sleep(20_000);
  await d.startFilm();
  await d.say("50 inputs and 500 outputs, in groups");
  await d.sleep(2000);
  await d.scroll("#overview-col", 700, 1500);
  await d.sleep(1200);
  await d.say("Two inputs drop");
  unpublish("Stage 03");
  unpublish("Hall 02");
  await d.until(
    `/20/.test(document.getElementById('out-warns').textContent)`,
    40_000,
  );
  await d.say("Their pipelines and 20 outputs are flagged");
  await d.sleep(3500);
  await d.say("Issues shows only what is affected, and why");
  await d.click("#ov-filter-issues", 2500);
  await d.scroll("#overview-col", 1e6, 3500);
  await d.sleep(1500);
}
ceiling.flagged = { "Stage 03": /./, "Hall 02": /./ };
ceiling.video = { width: 1280, height: 800, gifWidth: 960 };
