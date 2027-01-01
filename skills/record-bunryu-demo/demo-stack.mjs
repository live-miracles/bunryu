// The test stack side of the README recordings: a local receiver standing in for the platforms,
// the publishers, and the demo's groups, pipelines and outputs. See SKILL.md.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEST_PORT_BASE, PORTS, WORK } from "../../scripts/stack-env.ts";

const REPO = path.resolve(import.meta.dirname, "../..");
export const APP = `http://127.0.0.1:${PORTS.APP_PORT}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const children = new Map();
function run(name, bin, args) {
  const child = spawn(bin, args, { cwd: WORK, stdio: "ignore" });
  children.set(name, child);
  return child;
}
function stop(name) {
  children.get(name)?.kill();
  children.delete(name);
}
export function stopAll() {
  for (const name of [...children.keys()]) stop(name);
  fs.rmSync(path.join(WORK, "receiver.port"), { force: true });
}
process.on("exit", stopAll);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => process.exit(1));

// An SRS that accepts any RTMP publish. While receiver.port exists the stack's FFmpeg shim runs the
// real FFmpeg and sends every RTMP and RTMPS output here, whatever host its URL names.
export function startReceiver() {
  const port = DEST_PORT_BASE + 60;
  const conf = path.join(WORK, "receiver.conf");
  fs.writeFileSync(
    conf,
    `listen ${port};\nmax_connections 1000;\ndaemon off;\nsrs_log_tank console;\npid ./receiver.pid;\nvhost __defaultVhost__ {\n}\n`,
  );
  run("receiver", path.join(REPO, "objs/srs"), ["-c", conf]);
  fs.writeFileSync(path.join(WORK, "receiver.port"), String(port));
}

let cookie = "";
export async function api(method, url, body) {
  const res = await fetch(APP + url, {
    method,
    headers: { "content-type": "application/json", cookie },
    body: body && JSON.stringify(body),
  });
  if (!res.ok)
    throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  return res.json();
}

// Logs in and empties the server: the recordings show only what they add.
export async function resetServer() {
  await api("POST", "/api/auth/login", { password: "admin" });
  const { pipelines } = await api("GET", "/api/config");
  for (const p of pipelines) {
    await api("POST", `/api/pipelines/${p.id}/outputs/stop-all`, {});
    for (let i = 0; ; i++) {
      try {
        await api("DELETE", `/api/pipelines/${p.id}`);
        break;
      } catch (err) {
        if (i === 40) throw err; // its outputs are still stopping
        await sleep(500);
      }
    }
  }
  await api("POST", "/api/settings/pipeline-groups", { groups: [] });
  // Without a public host the dashboard shows a yellow banner
  await api("POST", "/api/settings/general", {
    name: "Bunryu",
    publicHost: "live.example.test",
  });
}

// Publishes `feed` to a pipeline, by name.
export async function publish(pipelineName, feed) {
  const { pipelines } = await api("GET", "/api/config");
  const url = pipelines
    .find((p) => p.name === pipelineName)
    .rtmpPublishUrlLocal.replace("localhost", "127.0.0.1");
  run(`pub ${pipelineName}`, path.join(REPO, "objs/ffmpeg"), [
    ...["-re", "-stream_loop", "-1", "-i", feed],
    ...["-c", "copy", "-f", "flv", url],
  ]);
}
export const unpublish = (pipelineName) => stop(`pub ${pipelineName}`);

const HOSTS = {
  YouTube: "rtmp://a.rtmp.youtube.com/live2",
  Facebook: "rtmps://live-api-s.facebook.com:443/rtmp",
  Twitch: "rtmp://live.twitch.tv/app",
};

// groups: { "Main Event": { "Main Stage": ["YouTube", "Partner CDN"] } }. Every output gets a
// made-up key of its own.
export async function seed(groups) {
  const names = Object.keys(groups);
  await api("POST", "/api/settings/pipeline-groups", {
    groups: names.map((name) => ({ name })),
  });
  const saved = (await api("GET", "/api/config")).groups;
  let n = 0;
  for (const group of names)
    for (const [name, outputs] of Object.entries(groups[group])) {
      await api("POST", "/api/pipelines", {
        name,
        mainType: "rtmp",
        groupId: saved.find((g) => g.name === group).id,
      });
      const { pipelines } = await api("GET", "/api/config");
      await api(
        "POST",
        `/api/pipelines/${pipelines.find((p) => p.name === name).id}/outputs/bulk`,
        {
          outputs: outputs.map((output) => ({
            name: output,
            url: `${
              HOSTS[output.split(" ")[0]] ??
              `rtmp://${output.toLowerCase().replaceAll(" ", "-")}.example.test/live`
            }/demo-${String(++n).padStart(4, "0")}-abcd-5678`,
            videoEncoding: "copy",
            audioEncoding: "copy",
          })),
        },
      );
    }
}

export async function startOutputs() {
  const { pipelines } = await api("GET", "/api/config");
  for (const p of pipelines)
    await api("POST", `/api/pipelines/${p.id}/outputs/start-all`, {});
}

// Polls /api/health until `test(pipelines by name)` holds.
export async function untilHealth(what, test, timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const [{ pipelines }, health] = await Promise.all([
      api("GET", "/api/config"),
      api("GET", "/api/health"),
    ]);
    const byName = Object.fromEntries(
      pipelines.map((p) => [p.name, health.pipelines[p.id]]),
    );
    if (test(byName)) return;
    await sleep(1000);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

// Every warning and error the server reports now, which is what the dashboard colours.
export async function flagged() {
  const [{ pipelines, outputs }, { verdicts }] = await Promise.all([
    api("GET", "/api/config"),
    api("GET", "/api/health"),
  ]);
  const name = new Map(pipelines.map((p) => [p.id, p.name]));
  const found = (verdict, pipelineId, what) =>
    verdict?.status === "warn" || verdict?.status === "error"
      ? [
          {
            pipeline: name.get(pipelineId),
            what,
            message: verdict.issues.map((i) => i.message).join("; "),
          },
        ]
      : [];
  return [
    ...pipelines.flatMap((p) => found(verdicts.inputs[p.id], p.id, "input")),
    ...outputs.flatMap((o) =>
      found(verdicts.outputs[o.id], o.pipelineId, o.name),
    ),
  ];
}

// Running, probed and nothing flagged. With a bitrate too, which a new RTMP input
// gets only after 30 to 35 s.
export const clean = (p) =>
  p?.input.connected &&
  p.input.mediaOk === true &&
  p.input.recvBitrateKbps > 0 &&
  p.alerts.length === 0 &&
  Object.values(p.outputs).every(
    (o) => o.status === "running" && !o.warningReason && o.bitrateKbps,
  );
