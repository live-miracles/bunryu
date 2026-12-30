/* oxlint-disable typescript/no-explicit-any -- the payloads edited here are the dashboard's untyped JSON */
// The catalogue: one entry per message the dashboard can show, the data that provokes it, and
// which screenshots to take. `apply` edits the real health/config payloads in the proxy.
export interface Ctx {
  health: any;
  config: any;
  metrics: any;
  events: any;
  rejected: { rejected: any[]; omitted: number };
}

export type Shot =
  | { kind: "banner" }
  | { kind: "ov-inputs" | "ov-outputs" | "ov-relay" | "ov-shared" }
  | { kind: "status-dot"; dot: "input" | number }
  | { kind: "status-card" }
  | { kind: "status-top" }
  | { kind: "sidebar-dot" }
  | { kind: "pipeline-input" }
  | { kind: "backup-panel"; tab?: "main" | "backup" }
  | { kind: "card-hint" }
  | { kind: "out-card"; out?: number }
  | { kind: "out-hint"; out: number }
  | { kind: "status-problems" }
  | { kind: "topbar" }
  | { kind: "sidebar-rejected" };

export interface Entry {
  id: string;
  section: string;
  title: string;
  // The text the user sees, as the dashboard draws it (filled in from the capture when possible).
  when: string; // when it shows
  clears?: string; // when it goes away
  shots: Shot[];
  // Load the page under the baseline, then switch to this scenario (needed for a failing server).
  post?: boolean;
  down?: boolean;
  pipelineView?: boolean; // shots are taken on the pipeline page (/?p=1)
  apply?: (c: Ctx) => void;
}

const now = () => Date.now();
const P = (c: Ctx) => c.health.pipelines["1"];
const inp = (c: Ctx, patch: Record<string, unknown>) =>
  Object.assign(P(c).input, patch);
const out = (c: Ctx, id: number, patch: Record<string, unknown>) =>
  Object.assign(P(c).outputs[id], patch);
const cfgOut = (c: Ctx, id: number, patch: Record<string, unknown>) =>
  Object.assign(
    c.config.outputs.find((o: any) => o.id === id),
    patch,
  );
const pipe = (c: Ctx) =>
  c.config.pipelines.find((p: any) => String(p.id) === "1");
const stored = (msg: string, agoMs = 4000) => `${now() - agoMs}\n${msg}`;
const alert = (
  c: Ctx,
  code: string,
  message: string,
  sinceAgoMs = 30_000,
  severity: "warning" | "error" = "warning",
) => P(c).alerts.push({ severity, code, message, sinceMs: now() - sinceAgoMs });
// A host alert as /api/health now carries it (the server's rule: warning from 70 %, error from 90 %).
const hostAlert = (
  c: Ctx,
  kind: "cpu" | "memory" | "disk",
  severity: "warning" | "error",
  message: string,
  sinceAgoMs = 120_000,
) =>
  c.health.hostAlerts.push({
    kind,
    severity,
    message,
    sinceMs: now() - sinceAgoMs,
  });

// A pipeline with backup on (the baseline's pipeline 1): both inputs as the server reports them
// in `inputs`, the pipeline's `input` being the on-air one, and the Switcher running on it.
const INPUT_OFF = {
  connected: false,
  mediaOk: null,
  mediaError: null,
  recvBitrateKbps: null,
  uptimeMs: null,
  readers: 0,
  publisherIp: null,
  publisherType: null,
  video: null,
  audio: null,
  audioTracks: [],
  keyframes: null,
  ignoredPublisher: null,
};
interface BackupFixture {
  onAir?: "main" | "backup";
  // Patches to one input's own health (INPUT_OFF for one that is not publishing).
  main?: Record<string, unknown>;
  backup?: Record<string, unknown>;
  switcher?: Record<string, unknown>;
  switchHint?: string;
  inputMismatch?: string;
}
function backupOn(c: Ctx, f: BackupFixture = {}): void {
  const onAir = f.onAir ?? "main";
  const live = JSON.parse(JSON.stringify(P(c).input));
  const inputs = {
    main: { input: { ...live, ...f.main }, srtBonding: P(c).srtBonding },
    backup: { input: { ...live, ...f.backup }, srtBonding: P(c).srtBonding },
  };
  Object.assign(pipe(c), { backup: true, onAir, autoSwitch: false });
  Object.assign(P(c), {
    input: { ...inputs[onAir].input },
    inputs,
    switchHint: f.switchHint ?? null,
    inputMismatch: f.inputMismatch ?? null,
    switcher: {
      state: inputs[onAir].input.connected ? "running" : "idle",
      onAir,
      input: inputs[onAir].input.connected ? onAir : null,
      pid: 4343,
      startedAtMs: now() - 95_000,
      starts: 1,
      failures: 0,
      nextRetryAtMs: null,
      lastError: null,
      ...f.switcher,
    },
  });
}

function srtInput(c: Ctx): void {
  Object.assign(pipe(c), { mainType: "srt", backupType: "srt" });
  inp(c, {
    isSrt: true,
    publisherType: "srt-publish",
    publisherIp: "203.0.113.7",
  });
}
const leg = (ip: string, over: Record<string, unknown> = {}) => ({
  ip,
  port: 20000 + Number(ip.split(".")[3]),
  state: "running",
  rttMs: 41,
  latencyMs: 120,
  recvPacketsTotal: 90000,
  recvUniquePacketsTotal: 90000,
  recvLossTotal: 12,
  recvDropTotal: 0,
  retransTotal: 30,
  bandwidthMbps: 20,
  recvRateMbps: 4.1,
  belatedTotal: 0,
  belatedAvgMs: 0,
  undecryptTotal: 0,
  reorderDistance: 0,
  rcvBufMs: 118,
  health: "ok",
  healthReason: null,
  recent: { spanMs: 600000, packets: 90000, loss: 12, retrans: 30, drop: 0 },
  ...over,
});
// A healthy bonded SRT input through the relay; the scenario then breaks one thing.
function relay(
  c: Ctx,
  over: Record<string, any> = {},
  legs: any[] | null = null,
  expected = 2,
): void {
  srtInput(c);
  // The stack's outputs are RTMP with copy audio, which the dashboard advises against on an
  // SRT input ("should not use copy audio": a yellow outline round the dot). Give them a track,
  // as a real SRT pipeline's would, so a relay shot shows only what its scenario provokes.
  for (const o of c.config.outputs)
    if (o.audioEncoding === "copy") o.audioEncoding = "0";
  const l = legs ?? [leg("198.51.100.11"), leg("198.51.100.12")];
  Object.assign(P(c).srtBonding, {
    inputActive: true,
    lastInputPacketAt: now() - 400,
    lastError: null,
    ...over,
  });
  Object.assign(P(c).srtBonding.input, {
    bonded: true,
    legs: l,
    expectedLegs: expected,
    recvUniquePacketsTotal: 180000,
    recent: { spanMs: 600000, packets: 180000, loss: 24, retrans: 60, drop: 0 },
  });
}

const cloneOutputs = (c: Ctx, n: number): void => {
  const base = c.config.outputs[0];
  const hb = P(c).outputs[1];
  for (let i = 5; i < 5 + n; i++) {
    c.config.outputs.push({
      ...base,
      id: i,
      name: `Extra_${i - 4}`,
      url: `rtmp://192.0.2.${10 + i}/live/test`,
    });
    P(c).outputs[i] = { ...hb, pid: hb.pid + i };
  }
};

export const catalog: Entry[] = [
  // ───────────────────────── Banners and top bar ─────────────────────────
  {
    id: "banner-server",
    section: "Banners and top bar",
    title: "Cannot reach server — retrying…",
    when: "The dashboard’s own poll of the control plane fails (network error, server restarting or down). It replaces the SRS banner, so only one is shown.",
    clears: "The next poll that succeeds.",
    shots: [{ kind: "banner" }],
    down: true,
    post: true,
  },
  {
    id: "banner-srs",
    section: "Banners and top bar",
    title:
      "SRS media server is unreachable — RTMP inputs, their outputs and shared encodes are down",
    when: "/api/health says srsReachable is false (the control plane cannot talk to SRS’s HTTP API) while the server itself is reachable.",
    clears: "The next health poll where SRS answers.",
    shots: [{ kind: "banner" }],
    apply: (c) => {
      c.health.srsReachable = false;
    },
  },
  {
    id: "banner-relay-stopped",
    section: "Banners and top bar",
    title:
      "SRT server is not running — SRT inputs and their outputs are down; RTMP keeps running",
    when: "The SRT server’s (Goryu) status is anything but “running” and it has no last error (stopped, stopping).",
    clears: "Goryu reports running again.",
    shots: [{ kind: "banner" }],
    apply: (c) => {
      c.health.srtRelay = {
        status: "stopped",
        pid: null,
        startedAtMs: null,
        lastError: null,
        port: 10081,
      };
    },
  },
  {
    id: "banner-relay-failed",
    section: "Banners and top bar",
    title:
      "SRT server is not responding (<last error>) — SRT inputs and their outputs may be down; RTMP keeps running",
    when: "Goryu is not “running” and has a last error (it was reached once, then failed). The error text is included.",
    clears: "Goryu reports running again.",
    shots: [{ kind: "banner" }],
    apply: (c) => {
      c.health.srtRelay = {
        status: "failed",
        pid: null,
        startedAtMs: now() - 600000,
        lastError: "connect ECONNREFUSED 127.0.0.1:10081",
        port: 10081,
      };
    },
  },
  {
    id: "banner-passphrase",
    section: "Banners and top bar",
    title: "SRT passphrase was reset — reboot the server to apply it",
    when: "Settings → Reset SRT passphrase was used and the new passphrase is written but not yet loaded (srtPassphrasePending).",
    clears: "After the server (or container) restarts.",
    shots: [{ kind: "banner" }],
    apply: (c) => {
      c.config.srtPassphrasePending = true;
    },
  },
  {
    id: "banner-publichost",
    section: "Banners and top bar",
    title: "Public Host is not set — publish URLs show localhost",
    when: "The Public Host setting is empty. The banner links to Settings.",
    clears: "Once a Public Host is saved.",
    shots: [{ kind: "banner" }],
    apply: (c) => {
      c.config.publicHost = "";
    },
  },
  {
    id: "topbar-warn",
    section: "Banners and top bar",
    title: "Host alert: CPU / RAM / Disk at 70 % or more (warning)",
    when: "The server raises a host alert when the host’s CPU is 70 % busy for 30 s, memory is 70 % used, or the fullest watched disk is 70 % full. The dashboard shows one yellow banner per alert, and the number in the top bar turns yellow and bold. The colour comes from the same alert, so the bar, the banner and the Server events always agree. Not a Problem and it does not beep.",
    clears: "CPU: under 65 % for 60 s. Memory and disk: under 65 %.",
    shots: [{ kind: "banner" }, { kind: "topbar" }],
    apply: (c) => {
      c.metrics.cpu.percent = 74;
      c.metrics.ram.usedBytes = Math.round(c.metrics.ram.totalBytes * 0.78);
      c.metrics.disk.usedBytes = Math.round(c.metrics.disk.totalBytes * 0.72);
      hostAlert(c, "cpu", "warning", "CPU is at 74% (warning from 70%).");
      hostAlert(c, "memory", "warning", "Memory is at 78% (warning from 70%).");
      hostAlert(
        c,
        "disk",
        "warning",
        "Disk /var/lib/bunryu is 72% full (warning from 70%).",
      );
    },
  },
  {
    id: "topbar-error",
    section: "Banners and top bar",
    title: "Host alert: CPU / RAM / Disk at 90 % or more (error)",
    when: "The same alerts at 90 %: a red banner and a red, bold number in the top bar. A memory or disk error also beeps once when it opens (a warning and CPU do not). CPU also has a second error: CPU pressure of 50 % or more for 30 s means work is already being starved, even if the busy figure is lower (“CPU is saturated: tasks waited N% of the last 10 s for a CPU.”).",
    clears:
      "An error ends under 85 %; a warning then stays until under 65 %. CPU pressure ends under 30 % for 60 s.",
    shots: [{ kind: "banner" }, { kind: "topbar" }],
    apply: (c) => {
      c.metrics.cpu.percent = 93;
      c.metrics.ram.usedBytes = Math.round(c.metrics.ram.totalBytes * 0.94);
      c.metrics.disk.usedBytes = Math.round(c.metrics.disk.totalBytes * 0.95);
      hostAlert(c, "cpu", "error", "CPU is at 93% (critical from 90%).");
      hostAlert(c, "memory", "error", "Memory is at 94% (critical from 90%).");
      hostAlert(
        c,
        "disk",
        "error",
        "Disk /var/lib/bunryu is 95% full (critical from 90%).",
      );
    },
  },
  {
    id: "topbar-pressure",
    section: "Banners and top bar",
    title: "Host alert: CPU saturated (pressure)",
    when: "CPU pressure (the share of the last 10 s in which a runnable task waited for a CPU) is 50 % or more for 30 s. An error banner even when the busy figure is below 90 %, because it means encodes and SRS are already competing for CPU. The top bar’s CPU number turns red.",
    clears: "Pressure under 30 % for 60 s.",
    shots: [{ kind: "banner" }, { kind: "topbar" }],
    apply: (c) => {
      c.metrics.cpu.percent = 82;
      hostAlert(
        c,
        "cpu",
        "error",
        "CPU is saturated: tasks waited 58% of the last 10 s for a CPU.",
      );
    },
  },

  // ───────────────────────── Backup input ─────────────────────────
  {
    id: "bk-ok",
    section: "Backup input",
    title: "Backup on, Main on air (reference)",
    when: "A pipeline with backup on, both inputs publishing, Main on air. The Main and Backup tabs show a dot each (green live, yellow warning, red error, grey not publishing) and an “On air” mark; the Switcher card shows its dot, the input it reads, its uptime and its readers.",
    shots: [{ kind: "backup-panel" }, { kind: "ov-inputs" }],
    apply: (c) => backupOn(c),
  },
  {
    id: "bk-on-backup",
    section: "Backup input",
    title: "On backup",
    when: "The on-air input is Backup. A yellow “On backup” badge shows in the sidebar, the Status card and beside the name in the Overview’s Inputs table, whose From column names Backup. It is a badge, not a problem: it changes no status or count.",
    clears: "When Main is switched back on air.",
    shots: [
      { kind: "backup-panel" },
      { kind: "ov-inputs" },
      { kind: "status-card" },
    ],
    apply: (c) => backupOn(c, { onAir: "backup" }),
  },
  {
    id: "bk-hint",
    section: "Backup input",
    title: "On-air input is down and the other is live",
    when: "The on-air input is not publishing and the other input is: the server’s `switchHint`, “Backup is live: switch in the Backup tab” (or Main). It is advice: shown as a yellow line under the tabs, in the sidebar and Status hover text and the Overview’s Issues column, and it changes no status or count. The offline input itself is the pipeline’s usual “not connected” state.",
    clears: "When the on-air input publishes again, or the switch is made.",
    shots: [{ kind: "backup-panel", tab: "backup" }, { kind: "ov-inputs" }],
    apply: (c) =>
      backupOn(c, {
        onAir: "main",
        main: INPUT_OFF,
        switchHint: "Backup is live: switch in the Backup tab",
      }),
  },
  {
    id: "bk-mismatch",
    section: "Backup input",
    title: "Main and Backup differ in format",
    when: "The server’s `inputMismatch`: the two inputs differ in protocol or in probed stream format, so a switch restarts the outputs. A yellow line under the tabs states the difference, and the Switch button’s confirmation says “Switching restarts N outputs.” (N = outputs wanted running). With automatic switching on, the line adds “An automatic switch will restart the outputs”. Advice only.",
    clears: "When both encoders send the same format.",
    shots: [{ kind: "backup-panel", tab: "backup" }, { kind: "ov-inputs" }],
    apply: (c) =>
      backupOn(c, {
        inputMismatch:
          "Main and Backup differ in format (h264 1920x1080 vs h264 1280x720): switching between them restarts the outputs",
      }),
  },
  {
    id: "bk-standby-down",
    section: "Backup input",
    title: "Standby input is not publishing",
    when: "The input that is not on air has no publisher. Its tab dot is grey and its panel says “Backup is not publishing. Encoders publish to the URLs below.”; the Switch button is disabled. One that never published changes nothing in the pipeline’s status: a setup often starts with one encoder.",
    clears: "When an encoder publishes to it.",
    shots: [{ kind: "backup-panel", tab: "backup" }, { kind: "ov-inputs" }],
    apply: (c) => backupOn(c, { backup: INPUT_OFF }),
  },
  {
    id: "bk-standby-weak",
    section: "Backup input",
    title: "Standby input has a warning",
    when: "The standby input is publishing but fails an input check (here a bitrate under 200 kb/s). Its own tab has a yellow dot, and the pipeline has the `standby-input-failing` warning, which turns its status yellow everywhere.",
    clears:
      "When the input passes its checks, or on-air it would become the pipeline’s own warning.",
    shots: [{ kind: "backup-panel", tab: "backup" }, { kind: "ov-inputs" }],
    apply: (c) => {
      backupOn(c, { backup: { recvBitrateKbps: 96 } });
      alert(
        c,
        "standby-input-failing",
        "Backup input: Input bitrate is 96 kb/s, below 200 kb/s.",
        60_000,
      );
    },
  },
  {
    id: "bk-standby-ignored",
    section: "Backup input",
    title: "Standby input receives the wrong protocol",
    when: "The standby input has no publisher on its type and an encoder publishes to it over the other protocol. The error shows on its own tab, with a red dot, and on its own row of the Overview’s Inputs table; the pipeline has the `standby-input-failing` warning.",
    clears: "When the encoder or the input type is changed.",
    shots: [{ kind: "backup-panel", tab: "backup" }, { kind: "ov-inputs" }],
    apply: (c) => {
      backupOn(c, {
        backup: {
          ...INPUT_OFF,
          ignoredPublisher: {
            protocol: "srt",
            ip: "203.0.113.7",
            inputLive: false,
          },
        },
      });
      alert(
        c,
        "standby-input-failing",
        "Backup input: Receiving SRT from 203.0.113.7, but this input is set to RTMP: change the encoder or the input type.",
        60_000,
      );
    },
  },
  {
    id: "bk-standby-dropped",
    section: "Backup input",
    title: "Standby input stopped publishing",
    when: "The standby input was publishing and stopped while the on-air one is live (the `standby-input-dropped` alert). The pipeline is red for 1 minute, with the alert sound, then yellow until 15 minutes.",
    clears: "When the input is back, or 15 minutes after it stopped.",
    shots: [
      { kind: "sidebar-dot" },
      { kind: "backup-panel" },
      { kind: "ov-inputs" },
    ],
    apply: (c) => {
      backupOn(c, { backup: INPUT_OFF });
      alert(
        c,
        "standby-input-dropped",
        "Backup input stopped publishing: there is nothing to switch to.",
        30_000,
        "error",
      );
    },
  },
  {
    id: "bk-auto-switched",
    section: "Backup input",
    title: "Switched to Backup automatically",
    when: "Automatic switching moved the pipeline to the other input (the `input-auto-switched` alert, kept for 5 minutes): a yellow warning on the input, “Switched to Backup automatically: Main stopped publishing”, with a hint. The Switcher’s History says “automatically”, and also that the outputs restarted and why when the inputs differ.",
    clears: "5 minutes after the switch.",
    shots: [{ kind: "backup-panel" }, { kind: "ov-inputs" }],
    apply: (c) => {
      backupOn(c, { onAir: "backup", main: INPUT_OFF });
      alert(
        c,
        "input-auto-switched",
        "Switched to Backup automatically: Main stopped publishing",
      );
    },
  },
  {
    id: "bk-video-failed",
    section: "Backup input",
    title: "The video kept failing and gave way to a live input",
    when: "The video on air failed three times in a row, usually at a damaged place in the file, and a live input took over (the `video-failed` alert, kept for 5 minutes): a yellow warning on the input with a hint.",
    clears: "5 minutes after the switch, or at the next switch.",
    shots: [{ kind: "backup-panel" }, { kind: "ov-inputs" }],
    apply: (c) => {
      backupOn(c, {});
      alert(
        c,
        "video-failed",
        "Video slate.mp4 kept failing at 00:09:43; switched to main",
      );
    },
  },
  {
    id: "bk-switcher-failed",
    section: "Backup input",
    title: "The Switcher is failing and being restarted",
    when: "The Switcher is retrying after its FFmpeg exited (back-off 1 to 16 s) while the on-air input is connected: the input stays live, and the pipeline has an error of its own (the `switcher-failing` alert), “The Switcher is failing and is being restarted, so the outputs get no data: <last error>”, with a hint. The Switcher’s dot is red, the card shows “Failed: <last error>” and the number of consecutive failures; Restart is available.",
    clears: "When the Switcher’s FFmpeg runs again.",
    shots: [{ kind: "backup-panel" }, { kind: "ov-inputs" }],
    apply: (c) => {
      backupOn(c, {
        switcher: {
          state: "retrying",
          failures: 3,
          lastError: "ffmpeg exited with code 1",
          nextRetryAtMs: now() + 8000,
        },
      });
      alert(
        c,
        "switcher-failing",
        "The Switcher is failing and is being restarted, so the outputs get no data: ffmpeg exited with code 1",
        30_000,
        "error",
      );
    },
  },

  // ───────────────────────── Input ─────────────────────────
  {
    id: "in-ok",
    section: "Input status",
    title: "Healthy input (reference)",
    when: "Publisher connected, ffprobe validated it, bitrate at least 200 kb/s, an audio track present and no input alerts. Status OK, Issues empty.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
  },
  {
    id: "in-off",
    section: "Input status",
    title: "No publisher is connected; N outputs affected",
    when: "Nobody is publishing to the pipeline’s key. On its own an offline input is just “offline” (grey, no issue). It becomes a Problem in the Issues view only when outputs that should be running are in trouble, because this row is their cause. The sentence shows only on the Overview Inputs table; the Status card’s dot says “Input: offline”.",
    clears: "When a publisher connects (or the affected outputs are stopped).",
    shots: [
      { kind: "ov-inputs" },
      { kind: "status-dot", dot: "input" },
      { kind: "status-dot", dot: 0 },
    ],
    apply: (c) => {
      Object.assign(P(c).input, {
        connected: false,
        mediaOk: null,
        mediaError: null,
        recvBitrateKbps: null,
        uptimeMs: null,
        readers: 0,
        publisherIp: null,
        publisherType: null,
        video: null,
        audio: null,
        audioTracks: [],
        keyframes: null,
      });
      for (const id of Object.keys(P(c).outputs)) {
        out(c, id, {
          status: "stopped",
          pid: null,
          bitrateKbps: null,
          startedAtMs: null,
          failures: 0,
          nextRetryAtMs: now() + 8000,
        });
      }
    },
  },
  {
    id: "in-off-idle",
    section: "Input status",
    title: "Offline input, nothing should run (not a problem)",
    when: "No publisher and every output is stopped by the operator. Grey status, no Issues text, not counted in the Issues view.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-card" }],
    apply: (c) => {
      Object.assign(P(c).input, {
        connected: false,
        mediaOk: null,
        recvBitrateKbps: null,
        uptimeMs: null,
        publisherIp: null,
        video: null,
        audio: null,
        audioTracks: [],
        keyframes: null,
      });
      for (const o of c.config.outputs) o.desiredState = "stopped";
      for (const id of Object.keys(P(c).outputs)) {
        out(c, id, {
          status: "stopped",
          pid: null,
          bitrateKbps: null,
          startedAtMs: null,
          failures: 0,
          nextRetryAtMs: null,
        });
      }
    },
  },
  {
    id: "in-probe-pending",
    section: "Input status",
    title: "Waiting for ffprobe to finish and return the input encoding.",
    when: "The publisher is connected but ffprobe has not returned yet (first seconds of a new publisher, or a probe retry). Warning, not an error. “since …” is when the current probe started; the status dots, the Overview and the pipeline page all show it, in the viewer’s own time.",
    clears: "When ffprobe returns usable media (or fails: next entry).",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      inp(c, {
        mediaOk: null,
        mediaError: null,
        mediaProbeStartedAt: now() - 40_000,
        video: null,
        audio: null,
        audioTracks: [],
      });
    },
  },
  {
    id: "in-probe-error",
    section: "Input status",
    title: "ffprobe did not detect a video stream (probe error)",
    when: "ffprobe finished but found no usable video (no stream, no codec, or no dimensions). Error status. The text is ffprobe’s result; how long it has been failing is shown after it (“since 5 min ago”) in the viewer’s own time, like the other relative times, on the status dots, the Overview and the pipeline page alike. A failed probe wins over the “waiting” state.",
    clears: "When a later probe succeeds.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      inp(c, {
        mediaOk: false,
        mediaError: "ffprobe did not detect a video stream",
        mediaFailingSince: now() - 5 * 60_000,
        video: null,
      });
    },
  },
  {
    id: "in-low-bitrate",
    section: "Input status",
    title: "Input bitrate is 90 kb/s, below 200 kb/s.",
    when: "The publisher has been live for 30 s or more (SRS reports 0 until its statistics warm up) and SRS’s receive bitrate is under 200 kb/s. The warning says the measured bitrate (90 kb/s in this fixture) and the limit.",
    clears: "When the bitrate is 200 kb/s or more.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      inp(c, { recvBitrateKbps: 90, uptimeMs: 120_000 });
    },
  },
  {
    id: "in-no-audio",
    section: "Input status",
    title: "No audio track detected in input.",
    when: "ffprobe found no audio track at all (neither a track list nor a single audio stream). It is a warning with a hint (alert code input-no-audio): platforms usually reject or mute a stream without audio, so check that the encoder's audio is on and its source connected.",
    clears: "When the encoder sends audio.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      inp(c, { audio: null, audioTracks: [] });
    },
  },
  {
    id: "in-ignored-beside",
    section: "Input status",
    title:
      "An encoder is also connected over SRT from <IP> and is ignored: this input is set to RTMP.",
    when: "The input is live on its own type and an encoder also publishes its key over the other protocol. Nothing reads that one, and it restarts no output. The IP is shown when it is known (not for a bonded SRT group). Warning.",
    clears:
      "At the first 5 s poll that no longer sees the ignored encoder, or cannot read its server.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) =>
      inp(c, {
        ignoredPublisher: {
          protocol: "srt",
          ip: "203.0.113.7",
          inputLive: true,
        },
      }),
  },
  {
    id: "in-ignored-alone",
    section: "Input status",
    title:
      "Receiving SRT from <IP>, but this input is set to RTMP: change the encoder or the input type.",
    when: "The input has no publisher on its own type while an encoder publishes its key over the other protocol: the encoder looks connected on its side and nothing is received. Error, and a Problem in the Issues view, also when no output should run.",
    clears:
      "When an encoder publishes on the input’s type (then it is the warning above), the ignored one leaves, or the type is changed.",
    shots: [
      { kind: "ov-inputs" },
      { kind: "status-dot", dot: "input" },
      { kind: "status-card" },
    ],
    apply: (c) =>
      inp(c, {
        ...INPUT_OFF,
        ignoredPublisher: {
          protocol: "srt",
          ip: "203.0.113.7",
          inputLive: false,
        },
      }),
  },
  {
    id: "in-low-fps",
    section: "Input alerts",
    title: "Input is delivering X fps; ffprobe reports Y fps. (low)",
    when: "The frame rate measured from SRS’s frame counter is more than 10 % below the nominal rate ffprobe read, i.e. the encoder drops frames. Alert code input-low-framerate, with a hint.",
    clears: "When the measured rate is back within 10 % of the nominal rate.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) =>
      alert(
        c,
        "input-low-framerate",
        "Input is delivering 21.3 fps; ffprobe reports 25 fps.",
      ),
  },
  {
    id: "in-high-fps",
    section: "Input alerts",
    title: "Input is delivering X fps; ffprobe reports Y fps. (high)",
    when: "The measured rate is more than 10 % above the nominal rate (encoder clock or frame-rate setting wrong). Alert code input-high-framerate.",
    clears: "When the measured rate is back within 10 % of the nominal rate.",
    shots: [{ kind: "ov-inputs" }],
    apply: (c) =>
      alert(
        c,
        "input-high-framerate",
        "Input is delivering 31.4 fps; ffprobe reports 25 fps.",
      ),
  },
  {
    id: "in-keyframe",
    section: "Input alerts",
    title: "Input keyframes are too far apart",
    when: "Once per publisher, ffprobe reads 12 s of video packets (it needs at least 10 s of span to judge); the alert shows when the longest gap between keyframes is above 4.25 s (or there is no/one keyframe). The warning states only the measurement; the hint under it says what to do (2 s, never more than 4 s) and why, so the two do not repeat. Alert code input-keyframe-interval; also written to the pipeline log.",
    clears:
      "When a new publisher with a good keyframe interval connects (the check runs once per publisher).",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) =>
      alert(
        c,
        "input-keyframe-interval",
        "Input keyframes are too far apart: the longest gap in 12 s of video is 9.8 s.",
      ),
  },
  {
    id: "in-reconnected",
    section: "Input alerts",
    title: "Publisher reconnected; input timing may be recovering.",
    when: "A new publisher took over the key within the last 30 s, over SRT or RTMP. Warning; it clears itself after 30 s.",
    shots: [{ kind: "ov-inputs" }],
    apply: (c) =>
      alert(
        c,
        "publisher-reconnected",
        "Publisher reconnected; input timing may be recovering.",
        60_000,
      ),
  },
  {
    id: "in-interlaced",
    section: "Input alerts",
    title: "Input is interlaced (1080i50tff)",
    when: "ffprobe reports a field order other than progressive. The warning only names the scan; the hint under it says to send progressive video, and that some platforms (YouTube among them) do not support interlaced video. Alert code input-interlaced.",
    clears: "When the publisher sends progressive video.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) =>
      alert(c, "input-interlaced", "Input is interlaced (1080i50tff)."),
  },
  {
    id: "in-flapping",
    section: "Input alerts",
    title: "Input disconnected N times in the last 5 minutes.",
    when: "The publisher disconnected 3 or more times within 5 minutes. Alert code input-flapping.",
    clears: "When the disconnects age out of the 5-minute window.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) =>
      alert(
        c,
        "input-flapping",
        "Input disconnected 4 times in the last 5 minutes.",
        200_000,
      ),
  },
  {
    id: "in-multiple",
    section: "Input alerts",
    title: "Several input issues at once",
    when: "Issues stack: each of the above that applies is listed (here low bitrate, no audio and interlaced). The status is the worst of them; all are warnings.",
    shots: [{ kind: "ov-inputs" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      inp(c, {
        recvBitrateKbps: 90,
        uptimeMs: 120_000,
        audio: null,
        audioTracks: [],
      });
      alert(
        c,
        "input-interlaced",
        "Input is interlaced (1080i50tff). YouTube does not support interlaced video and warns of artifacts.",
      );
    },
  },

  // ───────────────────────── SRT input ─────────────────────────
  {
    id: "relay-ok",
    section: "SRT input",
    title: "Healthy bonded input (reference)",
    when: "Relay running, the group has all expected legs (two or more), packets flow. OK, no issues.",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => relay(c),
  },
  {
    id: "relay-leg-down",
    section: "SRT input",
    title: "N of M bonded legs down",
    when: "The group once had M legs and now reports fewer (a failed leg drops out of Goryu’s list). Listed once: the alert “N of M bonded legs is down.”, with how long it has lasted (the same fact is no longer repeated as the half’s own reason). Status = warning.",
    clears:
      "When the missing leg returns. (The expected size grows when a bigger group is stable for a while.)",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      relay(c, {}, [leg("198.51.100.11")], 2);
      alert(c, "bonded-leg-down", "1 of 2 bonded legs is down.", 60_000);
    },
  },
  {
    id: "relay-one-leg",
    section: "SRT input",
    title: "Only 1 leg connected — no redundancy",
    when: "A bonded group with a single leg and no leg missing (the group was only ever one leg). Status = warning, because a bonded group is meant to have two or more.",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => relay(c, {}, [leg("198.51.100.11")], 1),
  },
  {
    id: "relay-no-legs",
    section: "SRT input",
    title: "No bonded legs reporting",
    when: "A bonded group that had legs now has none. Total input failure: Status = error (worse than reduced redundancy). It is the only reason listed: “No input packets received recently” is left out, because with no legs there is nothing to receive from.",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      relay(c, { lastInputPacketAt: now() - 60_000 }, [], 2);
    },
  },
  {
    id: "relay-leg-noflow",
    section: "SRT input",
    title: "Leg … is connected but has stopped delivering packets.",
    when: "A leg whose state is running delivered no new packets for 10 s. Leg health = warn; the SRT links table shows the leg’s reason with its IP (the bonded-leg-no-flow alert itself is hidden to avoid a duplicate).",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      relay(c, {}, [
        leg("198.51.100.11"),
        leg("198.51.100.12", {
          health: "warn",
          healthReason: "Leg is connected but has stopped delivering packets.",
        }),
      ]);
      alert(
        c,
        "bonded-leg-no-flow",
        "Bonded leg 198.51.100.12:20012 is connected but has stopped delivering packets.",
        40_000,
      );
    },
  },
  {
    id: "relay-leg-pending",
    section: "SRT input",
    title: "Leg is pending / idle / state is unknown",
    when: "A leg is pending or idle (no standby leg exists to explain idle) → warn: “Leg is pending.”; a leg whose state is unknown → error. The idle standby of a main/backup group is normal and not flagged.",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      relay(c, {}, [
        leg("198.51.100.11"),
        leg("198.51.100.12", {
          state: "pending",
          health: "warn",
          healthReason: "Leg is pending.",
        }),
      ]);
    },
  },
  {
    id: "relay-leg-quality-warn",
    section: "SRT input",
    title:
      "Leg packet quality is degraded / retransmissions / latency is N ms (warning)",
    when: "Over the last minute with at least 100 packets: loss or drop of 1 % or more (or 100+ packets), or retransmissions of 5 % or more → warn. Latency at or above 5000 ms → warn (“Leg latency is 5700 ms, above 5000 ms.”). For a plain (non-bonded) SRT input the word is “Connection” instead of “Leg”.",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      relay(c, {}, [
        leg("198.51.100.11"),
        leg("198.51.100.12", {
          health: "warn",
          healthReason:
            "Leg packet quality is degraded over the last minute (2.3% loss, 1.1% drop).",
          recent: {
            spanMs: 600000,
            packets: 90000,
            loss: 2070,
            retrans: 5100,
            drop: 990,
          },
        }),
      ]);
    },
  },
  {
    id: "relay-leg-quality-error",
    section: "SRT input",
    title: "Leg packet drops are N% over the last minute",
    when: "Over the last minute with at least 100 packets: drops of 5 % or more, or 1000+ dropped packets → error (it is never downgraded by a later rule).",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      relay(c, {}, [
        leg("198.51.100.11"),
        leg("198.51.100.12", {
          health: "error",
          healthReason:
            "Leg packet drops are 7.4% over the last minute (4512 packets).",
          recent: {
            spanMs: 600000,
            packets: 90000,
            loss: 6000,
            retrans: 9000,
            drop: 6660,
          },
        }),
      ]);
    },
  },
  {
    id: "relay-no-input-packets",
    section: "SRT input",
    title: "No input packets received recently",
    when: "Goryu has received no packet from the encoder for more than 15 s while the input is still active. Status = warning.",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => relay(c, { lastInputPacketAt: now() - 45_000 }),
  },
  {
    id: "relay-alert-dropped",
    section: "SRT input alerts",
    title:
      "SRT input packet drops are N% (N packets) in the last health interval.",
    when: "Any packets were dropped on the SRT input between two 5 s health polls (packets that arrived too late, or never, even after retransmission). Takes precedence over the loss alert. Warning; an error from 5 % of the interval’s packets or 1000 packets. It raises the SRT link’s status to the same severity, so it counts in Issues and colours the dots.",
    clears:
      "It stays for 30 s after the last interval that raised it, so the status does not blink.",
    shots: [{ kind: "ov-relay" }, { kind: "status-dot", dot: "input" }],
    apply: (c) => {
      relay(c);
      alert(
        c,
        "srt-packets-dropped",
        "SRT input packet drops are 0.4% (37 packets) in the last health interval.",
        5000,
      );
    },
  },
  {
    id: "relay-alert-dropped-error",
    section: "SRT input alerts",
    title: "SRT input packet drops are N% (error: 5 % or 1000 packets)",
    when: "The same alert when the drops are heavy: 5 % of the interval’s packets or 1000 packets or more. Error: the SRT link’s status is red, the pipeline dot is red and the Issues view counts it.",
    clears: "30 s after the last interval that raised it.",
    shots: [
      { kind: "ov-relay" },
      { kind: "status-dot", dot: "input" },
      { kind: "status-card" },
    ],
    apply: (c) => {
      relay(c);
      alert(
        c,
        "srt-packets-dropped",
        "SRT input packet drops are 12.1% (1450 packets) in the last health interval.",
        5000,
        "error",
      );
    },
  },
  {
    id: "relay-alert-loss-error",
    section: "SRT input alerts",
    title: "SRT input packet loss is N% (error: 10 % or more)",
    when: "Loss of 10 % or more of the interval’s packets. Error.",
    clears: "30 s after the last interval that raised it.",
    shots: [{ kind: "ov-relay" }],
    apply: (c) => {
      relay(c);
      alert(
        c,
        "srt-packet-loss",
        "SRT input packet loss is 14.2% in the last health interval.",
        5000,
        "error",
      );
    },
  },
  {
    id: "relay-alert-bitrate-error",
    section: "SRT input alerts",
    title: "Input bitrate dropped (error: to 20 % or less)",
    when: "The input bitrate fell to a fifth of its previous value or less. Error.",
    clears: "30 s after the last interval that raised it.",
    shots: [{ kind: "ov-relay" }],
    apply: (c) => {
      relay(c);
      alert(
        c,
        "input-bitrate-collapse",
        "Input bitrate dropped from 8.2 Mb/s to 0.4 Mb/s.",
        5000,
        "error",
      );
    },
  },
  {
    id: "relay-alert-loss",
    section: "SRT input alerts",
    title: "SRT input packet loss is N% in the last health interval.",
    when: "Loss of 1 % or more of received packets in the interval (and no drops). Warning; an error from 10 %. Raises the SRT link’s status.",
    clears: "30 s after the last interval that raised it.",
    shots: [{ kind: "ov-relay" }],
    apply: (c) => {
      relay(c);
      alert(
        c,
        "srt-packet-loss",
        "SRT input packet loss is 2.4% in the last health interval.",
        5000,
      );
    },
  },
  {
    id: "relay-alert-retrans",
    section: "SRT input alerts",
    title: "SRT retransmissions reached N% in the last health interval.",
    when: "Retransmitted packets are 5 % or more of those received in the interval. Warning. Raises the SRT link’s status.",
    clears: "30 s after the last interval that raised it.",
    shots: [{ kind: "ov-relay" }],
    apply: (c) => {
      relay(c);
      alert(
        c,
        "srt-retransmissions",
        "SRT retransmissions reached 8.1% in the last health interval.",
        5000,
      );
    },
  },
  {
    id: "relay-alert-belated",
    section: "SRT input alerts",
    title:
      "SRT belated packets are N% (N packets) in the last health interval.",
    when: "Packets that arrived after their latency window were 3 % or more of those received in the interval (and at least 10). A share, not a count, because a fixed number means 3 % at 5 Mb/s and 20 % at 1 Mb/s. Warning. Raises the SRT link’s status.",
    clears: "30 s after the last interval that raised it.",
    shots: [{ kind: "ov-relay" }],
    apply: (c) => {
      relay(c);
      alert(
        c,
        "srt-belated-packets",
        "SRT belated packets are 3.6% (240 packets) in the last health interval.",
        5000,
      );
    },
  },
  {
    id: "relay-alert-latency",
    section: "SRT input alerts",
    title: "SRT latency is N ms, above 5000 ms.",
    when: "The negotiated latency (the encoder’s setting, fixed for the connection; not a measured delay) is 5000 ms or more. A long or lossy link needs about four times its round-trip time, so 2 s or more is normal there and does not warn; there is no rule on a change from the previous poll. Warning, with a hint to lower it unless the link needs it. Raises the SRT link’s status.",
    clears: "30 s after the last interval that raised it.",
    shots: [{ kind: "ov-relay" }],
    apply: (c) => {
      relay(c);
      alert(
        c,
        "srt-high-latency",
        "SRT latency is 6000 ms, above 5000 ms.",
        5000,
      );
    },
  },
  {
    id: "relay-alert-bitrate",
    section: "SRT input alerts",
    title: "Input bitrate dropped from X to Y.",
    when: "Between two polls the input bitrate fell to 60 % or less of the previous value, and the previous value was at least 500 kb/s. Warning; an error when it fell to 20 % or less. Raises the SRT link’s status.",
    clears: "30 s after the last interval that raised it.",
    shots: [{ kind: "ov-relay" }],
    apply: (c) => {
      relay(c);
      alert(
        c,
        "input-bitrate-collapse",
        "Input bitrate dropped from 8.2 Mb/s to 2.1 Mb/s.",
        5000,
      );
    },
  },
  // ───────────────────────── Outputs ─────────────────────────
  {
    id: "out-ok",
    section: "Output status",
    title: "Healthy output (reference) and a stopped output",
    when: "Running, bitrate at least 200 kb/s, no warning, input live → green. A stopped output (desired state “stopped”) is grey with no issue.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-card" }],
    apply: (c) => {
      cfgOut(c, 4, { desiredState: "stopped" });
      out(c, 4, {
        status: "stopped",
        pid: null,
        bitrateKbps: null,
        startedAtMs: null,
      });
    },
  },
  {
    id: "out-failed",
    section: "Output status",
    title: "Error: the output’s last error (N errors since last start.)",
    when: "FFmpeg exited and the output is marked failed, or it is waiting for its retry with a current error. Red. The text is the last line of FFmpeg’s error, prefixed with how many errors there have been since the last start; known errors get a “Hint:” line.",
    clears: "When a retry connects and runs.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-dot", dot: 0 }],
    apply: (c) => {
      out(c, 1, {
        status: "stopped",
        pid: null,
        bitrateKbps: null,
        failures: 3,
        nextRetryAtMs: now() + 8000,
        startedAtMs: now() - 60_000,
        lastError: stored(
          "Connection to tcp://192.0.2.10:1935 failed: Connection refused",
        ),
      });
    },
  },
  {
    id: "out-waiting",
    section: "Output status",
    title: "Output is waiting to start or retry.",
    when: "The output should be running but its process is not (between retries, or waiting for the input) and it has no current error.",
    clears: "When the process starts.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-dot", dot: 0 }],
    apply: (c) => {
      out(c, 1, {
        status: "stopped",
        pid: null,
        bitrateKbps: null,
        failures: 0,
        nextRetryAtMs: null,
        startedAtMs: null,
      });
    },
  },
  {
    id: "out-input-not-live",
    section: "Output status",
    title: "Output is running but input is not live.",
    when: "The output process runs while the pipeline’s input is not live (the input just dropped; the output has not been stopped yet). Warning.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-dot", dot: 0 }],
    apply: (c) => inp(c, { connected: false }),
  },
  {
    id: "out-no-bitrate",
    section: "Output status",
    title: "Output is running but no bitrate is reported yet.",
    when: "Process running, but FFmpeg has not yet reported a bitrate (first seconds after start). Warning.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-dot", dot: 0 }],
    apply: (c) => out(c, 1, { bitrateKbps: null }),
  },
  {
    id: "out-low-bitrate",
    section: "Output status",
    title: "Output bitrate is 58 kb/s, below 200 kb/s.",
    when: "Running with a reported bitrate under 200 kb/s; the warning says the measured bitrate (58 kb/s in this fixture) and the limit, like the input’s. Hint: if the input’s bitrate is fine, FFmpeg may be dropping video: look at the input’s Issues and the output’s History.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-dot", dot: 0 }],
    apply: (c) => out(c, 1, { bitrateKbps: 58 }),
  },
  {
    id: "out-no-bitrate-error",
    section: "Output status",
    title: "Running with no bitrate after an error",
    when: "Process running, no bitrate, and the most recent error is newer than the start (a crash that was just retried and has not recovered). Red, with the error text.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-dot", dot: 0 }],
    apply: (c) =>
      out(c, 1, {
        bitrateKbps: null,
        failures: 1,
        lastError: stored("rtmp://192.0.2.10/live/test: Input/output error"),
      }),
  },
  {
    id: "out-warn-timestamps",
    section: "Output warnings",
    title:
      "FFmpeg reported: … Timestamp discontinuity / non-monotonous DTS / invalid DTS",
    when: "FFmpeg printed a timing warning for this output within the last 30 s. Warning text is “FFmpeg reported: ” plus the line; from 100 discontinuities on, it starts with “Audio and video may be out of sync. Check, and restart … only if they are.” (it names the output). A shared encode’s warning also shows on the outputs reading it, after “From <encode name>: ”. Repeats are counted, not repeated; it clears 30 s after the last warning. If it hits several outputs it is a symptom of the input’s timestamps.",
    clears: "30 s after the last such line.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-dot", dot: 0 }],
    apply: (c) =>
      out(c, 1, {
        warningReason:
          "FFmpeg reported: [flv @ 0x5598a1c0] Timestamp discontinuity detected on stream 0, ts 5321 -> 128 (corrected)",
        warningSinceMs: now() - 25_000,
      }),
  },
  {
    id: "out-warn-decode",
    section: "Output warnings",
    title:
      "FFmpeg reported: … non-existing PPS / decode_slice_header error / corrupt input",
    when: "Decode errors that persist for more than 10 s (shorter bursts are normal while an output joins mid-GOP and are never shown).",
    shots: [{ kind: "ov-outputs" }],
    apply: (c) =>
      out(c, 1, {
        warningReason:
          "FFmpeg reported: [h264 @ 0x55d1] non-existing PPS 0 referenced",
        warningSinceMs: now() - 40_000,
      }),
  },
  {
    id: "out-warn-clock",
    section: "Output warnings",
    title: "FFmpeg media clock is running fast (N.NNx realtime).",
    when: "For copy outputs, FFmpeg’s media position advanced faster than 1.1× wall clock for 10 s or more.",
    shots: [{ kind: "ov-outputs" }],
    apply: (c) =>
      out(c, 1, {
        warningReason: "FFmpeg media clock is running fast (1.38x realtime).",
        warningSinceMs: now() - 20_000,
      }),
  },
  {
    id: "out-warn-stalled",
    section: "Output warnings",
    title: "FFmpeg media progress has stalled for Ns.",
    when: "FFmpeg’s output position has not moved for 15 s or more. The stall watchdog restarts the output later if it persists.",
    shots: [{ kind: "ov-outputs" }],
    apply: (c) =>
      out(c, 1, {
        warningReason: "FFmpeg media progress has stalled for 21s.",
        warningSinceMs: now() - 21_000,
      }),
  },
  {
    id: "out-warn-behind",
    section: "Output warnings",
    title: "Running at N.NNx realtime and falling behind live",
    when: "FFmpeg’s speed is under 0.9× realtime in two consecutive 30 s windows (slow encode or destination, or the input is slow). Hint: check the destination, the network and CPU headroom.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-dot", dot: 0 }],
    apply: (c) =>
      out(c, 1, {
        warningReason:
          "Running at 0.82x realtime and falling behind live (slow encode or destination, or the input is delivering slowly).",
        warningSinceMs: now() - 50_000,
      }),
  },
  {
    id: "out-warn-memory",
    section: "Output warnings",
    title: "High memory usage: X / Y",
    when: "The output’s FFmpeg uses 70 % or more of its memory limit; at 100 % the watchdog restarts it. An early warning of a leak.",
    shots: [{ kind: "ov-outputs" }],
    apply: (c) =>
      out(c, 1, {
        memoryUsageBytes: 160 * 1048576,
        warningReason: "High memory usage: 160 MB / 200 MB (80% of limit)",
        warningSinceMs: now() - 120_000,
      }),
  },
  {
    id: "out-warn-socket",
    section: "Output warnings",
    title: "Destination socket unhealthy: RTMP socket … / missing",
    when: "The socket watchdog (RTMP/RTMPS only) finds the output’s TCP connection to the destination in a bad state (CLOSE_WAIT, FIN_WAIT …) or missing after data was written. If the state persists past the grace period the output is restarted. Added after YouTube half-dead connections.",
    shots: [{ kind: "ov-outputs" }, { kind: "status-dot", dot: 0 }],
    apply: (c) =>
      out(c, 1, {
        warningReason:
          "Destination socket unhealthy: RTMP socket CLOSE_WAIT on destination port 1935",
        warningSinceMs: now() - 30_000,
      }),
  },
  {
    id: "out-warn-noinput",
    section: "Output warnings",
    title:
      "No input data: ffmpeg has written nothing and never connected to the destination",
    when: "A new output that has written nothing and has no connection to the destination yet: it is still waiting for input data (FFmpeg opens the destination only after reading enough input), so it is not blamed on the destination.",
    shots: [{ kind: "ov-outputs" }],
    apply: (c) =>
      out(c, 1, {
        warningReason:
          "No input data: ffmpeg has written nothing and never connected to the destination (RTMP socket missing, port 1935)",
        warningSinceMs: now() - 20_000,
      }),
  },
  {
    id: "out-many",
    section: "Status page",
    title: "Pipelines with many outputs: summary badges",
    when: "A card with more than 6 outputs wraps the dots under the name and shows “N outputs” plus “N failed” and “N warn” badges.",
    shots: [{ kind: "status-card" }],
    apply: (c) => {
      cloneOutputs(c, 6);
      out(c, 2, {
        status: "stopped",
        pid: null,
        bitrateKbps: null,
        failures: 2,
        startedAtMs: now() - 60_000,
        lastError: stored("Connection refused"),
      });
      out(c, 6, {
        warningReason: "FFmpeg media progress has stalled for 21s.",
        warningSinceMs: now() - 21_000,
      });
      out(c, 7, { bitrateKbps: 58 });
      cfgOut(c, 8, { desiredState: "stopped" });
      out(c, 8, {
        status: "stopped",
        pid: null,
        bitrateKbps: null,
        startedAtMs: null,
      });
    },
  },
  {
    id: "status-rejected",
    section: "Status page",
    title: "Rejected publishers (red card)",
    when: "SRS refused a publish or play in the last 5 minutes (a key that is no pipeline’s, for instance after its pipeline was deleted, a play request, an unrecognised stream name). One red card with the count; click opens the Overview list. On the Overview page the same list is in the sidebar under the pipelines.",
    clears: "5 minutes after the last refused attempt.",
    shots: [{ kind: "status-top" }, { kind: "sidebar-rejected" }],
    apply: (c) => {
      c.rejected = {
        omitted: 0,
        rejected: [
          {
            label: "a1b2…",
            kind: "publish",
            reason: "unknown",
            protocol: "rtmp",
            ip: "203.0.113.20",
            attempts: 14,
            lastAttemptAgoMs: 8000,
          },
          {
            label: "swch_3f9a…",
            kind: "publish",
            reason: "switcher",
            protocol: "srt",
            ip: "203.0.113.31",
            attempts: 3,
            lastAttemptAgoMs: 95_000,
          },
          {
            label: "unrecognized",
            kind: "publish",
            reason: "unrecognized",
            protocol: "rtmp",
            ip: "198.51.100.9",
            attempts: 6,
            lastAttemptAgoMs: 20_000,
          },
          {
            label: "c07e…",
            kind: "play",
            reason: "assigned",
            protocol: "srt",
            ip: "203.0.113.44",
            attempts: 2,
            lastAttemptAgoMs: 40_000,
          },
        ],
      };
    },
  },
  {
    id: "status-problems",
    section: "Status page",
    title: "Recent problems list",
    when: "The Status page lists the last 30 warnings and errors from the Events feed (oldest first): pipeline-log events (offline, probe failed, keyframe interval, leg degraded/failed, SRT input error), output History (crash, warning, stop after repeated failures) and Server events (SRS, Goryu, Host memory/CPU/disk). Refreshed every 15 s.",
    shots: [{ kind: "status-problems" }],
    apply: (c) => {
      const t = now();
      const ev = (
        ago: number,
        source: string,
        severity: string,
        label: string,
        message: string,
        extra: any = {},
      ) => ({
        ts: t - ago,
        source,
        severity,
        pipelineId: null,
        pipelineName: null,
        outputName: null,
        label,
        message,
        ...extra,
      });
      c.events = [
        ev(
          40_000,
          "output",
          "warning",
          "warning",
          "FFmpeg reported: Timestamp discontinuity detected (12 more in the last 30 s)",
          { pipelineId: 1, pipelineName: "Test_Live", outputName: "A_YT" },
        ),
        ev(
          120_000,
          "output",
          "error",
          "crash",
          "Connection to tcp://192.0.2.10:1935 failed: Connection refused (3 times)",
          { pipelineId: 1, pipelineName: "Test_Live", outputName: "B_FB" },
        ),
        ev(
          300_000,
          "input",
          "warning",
          "keyframe_interval",
          "Input keyframes are too far apart: the longest gap in 12 s of video is 9.8 s",
          { pipelineId: 1, pipelineName: "Test_Live" },
        ),
        ev(
          420_000,
          "input",
          "warning",
          "offline",
          "Input went offline after 1h 12m",
          {
            pipelineId: 1,
            pipelineName: "Test_Live",
          },
        ),
        ev(
          900_000,
          "server",
          "error",
          "Host",
          "CPU high: 76% busy for 30s; top: ffmpeg=310% srs=45%",
        ),
        ev(
          1_800_000,
          "server",
          "error",
          "Host",
          "Memory high: 74% used (3.9 GB of 15.0 GB available); top: node(2301)=410 MB ffmpeg(4412)=380 MB",
        ),
        ev(
          2_400_000,
          "server",
          "error",
          "Goryu",
          "Relay process exited (code 1); restarting",
        ),
        ev(3_000_000, "server", "error", "SRS", "SRS API unreachable"),
      ].sort((a, b) => b.ts - a.ts);
    },
  },

  {
    id: "side-mixed",
    section: "Pipeline list (sidebar)",
    title: "Sidebar dot: input and outputs together",
    when: "The pipeline list’s two-half dot (left = input incl. the SRT link, right = outputs) lists every issue of both halves on hover, without hints (the hints are behind the ⓘ on the pipeline page). The Status page’s dots list every issue too, the same way.",
    shots: [{ kind: "sidebar-dot" }, { kind: "status-card" }],
    apply: (c) => {
      inp(c, {
        recvBitrateKbps: 90,
        uptimeMs: 120_000,
        audio: null,
        audioTracks: [],
      });
      alert(
        c,
        "input-keyframe-interval",
        "Input keyframes are too far apart: the longest gap in 12 s of video is 9.8 s.",
      );
      out(c, 1, {
        status: "stopped",
        pid: null,
        bitrateKbps: null,
        failures: 3,
        nextRetryAtMs: now() + 8000,
        startedAtMs: now() - 60_000,
        lastError: stored(
          "Connection to tcp://192.0.2.10:1935 failed: Connection refused",
        ),
      });
      out(c, 2, {
        warningReason: "FFmpeg media progress has stalled for 21s.",
        warningSinceMs: now() - 21_000,
      });
    },
  },

  // ───────────────────────── Tips / advice on output cards ─────────────────────────
  {
    id: "adv-dup",
    section: "Output advice",
    title: "Same destination as <pipeline → output>",
    when: "Another output (any pipeline) pushes to exactly the same URL. A yellow line on the output card, and a yellow outline round the output’s dot on the Status page and its status on the Overview, with the line in the dot’s hover text and the Overview’s Issues column. It changes no colour and no count, because it can be deliberate (a backup pipeline with the same destination).",
    shots: [
      { kind: "out-card", out: 0 },
      { kind: "status-dot", dot: 0 },
      { kind: "ov-outputs" },
    ],
    pipelineView: true,
    apply: (c) =>
      cfgOut(c, 2, {
        url: c.config.outputs.find((o: any) => o.id === 1).url,
      }),
  },
  {
    id: "adv-loop",
    section: "Output advice",
    title: "Loops back into this pipeline’s own input, so it cannot work",
    when: 'The output’s destination is this server’s own ingest and the stream key belongs to the same pipeline (directly, or through other pipelines’ outputs: “… through "Name", so it cannot work”). The server does not refuse it; the card says it cannot work.',
    shots: [
      { kind: "out-card", out: 0 },
      { kind: "status-dot", dot: 0 },
      { kind: "ov-outputs" },
    ],
    pipelineView: true,
    apply: (c) => cfgOut(c, 1, { url: c.config.pipelines[0].rtmpPublishUrl }),
  },
  {
    id: "adv-rtmp-track",
    section: "Output advice",
    title: "RTMP input only has one audio track — use copy or Track 1",
    when: "An input’s type (Main or Backup) is RTMP and the output’s audio is set to a track selection other than copy or Track 1, whether or not an encoder is connected. When the two types differ, the line names the RTMP input.",
    shots: [
      { kind: "out-card", out: 0 },
      { kind: "status-dot", dot: 0 },
      { kind: "ov-outputs" },
    ],
    pipelineView: true,
    apply: (c) => cfgOut(c, 1, { audioEncoding: "1" }),
  },
  {
    id: "adv-rtmp-track1",
    section: "Output advice",
    title: "Track 1 re-encodes the audio, which costs extra CPU — use copy",
    when: "Every input’s type is RTMP, RTMP output, audio set to Track 1 (“0”) instead of copy, whether or not an encoder is connected.",
    shots: [
      { kind: "out-card", out: 0 },
      { kind: "status-dot", dot: 0 },
      { kind: "ov-outputs" },
    ],
    pipelineView: true,
    apply: (c) => cfgOut(c, 1, { audioEncoding: "0" }),
  },
  {
    id: "adv-srt-copy",
    section: "Output advice",
    title: "SRT-to-RTMP output should not use copy audio",
    when: "An input’s type (Main or Backup) is SRT and the output is RTMP with audio copy, whether or not an encoder is connected: copying the SRT audio can cause jitter in RTMP; select a track instead. When the two types differ, the line names the SRT input.",
    shots: [
      { kind: "out-card", out: 0 },
      { kind: "status-dot", dot: 0 },
      { kind: "ov-outputs" },
    ],
    pipelineView: true,
    apply: (c) => {
      srtInput(c);
      inp(c, {
        audioTracks: [
          {
            index: 0,
            codec: "aac",
            sampleRate: 48000,
            channels: 2,
            profile: "LC",
            language: null,
            title: null,
            pid: 256,
          },
        ],
      });
    },
  },
  {
    id: "adv-track-range",
    section: "Output advice",
    title: "Output selects track N, but the input only has M audio tracks",
    when: "The input is SRT with known audio tracks and the output selects a track number beyond them.",
    shots: [
      { kind: "out-card", out: 0 },
      { kind: "status-dot", dot: 0 },
      { kind: "ov-outputs" },
    ],
    pipelineView: true,
    apply: (c) => {
      srtInput(c);
      inp(c, {
        audioTracks: [
          {
            index: 0,
            codec: "aac",
            sampleRate: 48000,
            channels: 2,
            profile: "LC",
            language: null,
            title: null,
            pid: 256,
          },
        ],
      });
      cfgOut(c, 1, { audioEncoding: "2" });
    },
  },
  {
    id: "adv-restream-protocol",
    section: "Output advice",
    title:
      'Publishes over RTMP, but the input of "<pipeline>" is set to SRT, so it is ignored there…',
    when: "The output’s destination is another pipeline of this server, over the protocol that is not the type of that input. Advice only: it is not refused and changes no status.",
    clears: "When the destination or the input’s type is changed.",
    shots: [
      { kind: "out-card", out: 0 },
      { kind: "status-dot", dot: 0 },
      { kind: "ov-outputs" },
    ],
    pipelineView: true,
    apply: (c) => {
      const url = "rtmp://localhost:1935/live/other";
      c.config.pipelines.push({
        ...JSON.parse(JSON.stringify(pipe(c))),
        id: 2,
        name: "Overflow",
        streamKey: "other",
        mainType: "srt",
        backupType: "srt",
        rtmpPublishUrl: url,
        rtmpPublishUrlLocal: url,
      });
      cfgOut(c, 1, { url });
    },
  },
  {
    id: "adv-address",
    section: "Output advice",
    title: "Points to this server itself, but not to its RTMP input port…",
    when: "The output’s address, as typed, is this server on a port other than its own RTMP/SRT inputs. A link-local address (169.254.…) and this server’s internal app, which the shared encodes use, get a line of their own. Advice only: it is not refused and changes no status.",
    clears: "When the destination is changed.",
    shots: [
      { kind: "out-card", out: 0 },
      { kind: "status-dot", dot: 0 },
      { kind: "ov-outputs" },
    ],
    pipelineView: true,
    apply: (c) => cfgOut(c, 1, { url: "rtmp://localhost:1985/live/test" }),
  },
  {
    id: "adv-stopped",
    section: "Output advice",
    title: "Stopped after N attempts: check the link and stream key…",
    when: "The server stopped the output after repeated failed attempts. The card keeps the last error (yellow, not red) plus this advice. It is deliberately not a Problem: a few outputs are always broken, and that must not turn a pipeline red. The Status page shows the output as a grey dot with a yellow outline, and the Overview as a grey dot with a yellow outline in the Status column, with the advice in its Issues column.",
    shots: [
      { kind: "out-card", out: 0 },
      { kind: "status-dot", dot: 0 },
      { kind: "ov-outputs" },
    ],
    pipelineView: true,
    apply: (c) => {
      const msg = stored(
        "Stopped after 5 failed attempts. Last error: Connection to tcp://192.0.2.10:1935 failed: Connection refused",
        60_000,
      );
      cfgOut(c, 1, {
        desiredState: "stopped",
        lastError: msg,
        hasErrorHistory: true,
      });
      out(c, 1, {
        status: "stopped",
        pid: null,
        bitrateKbps: null,
        startedAtMs: null,
        failures: 0,
        lastError: msg,
        hasErrorHistory: true,
      });
    },
  },

  {
    id: "card-hints",
    section: "Output advice",
    title: "Error and warning “Hint:” lines on the output card",
    when: "Known FFmpeg errors and warnings get a one-line “Hint:” on the output card (connection refused, timed out, DNS, login rejected, SRT passphrase, closed while sending, codec not supported in RTMP, low output bitrate, falling behind, destination stopped accepting data). The input’s and the SRT input card’s problem lines on the pipeline page get the same ⓘ. The Overview and Status pages show the same error text without the hint.",
    shots: [
      { kind: "out-hint", out: 0 },
      { kind: "out-hint", out: 1 },
    ],
    pipelineView: true,
    apply: (c) => {
      out(c, 1, {
        status: "stopped",
        pid: null,
        bitrateKbps: null,
        failures: 3,
        nextRetryAtMs: now() + 8000,
        startedAtMs: now() - 60_000,
        lastError: stored(
          "Connection to tcp://192.0.2.10:1935 failed: Connection refused",
        ),
      });
      out(c, 2, { bitrateKbps: 58 });
    },
  },

  // Real stack (APP_PORT=18080), no proxy involved.
  {
    id: "real-flood",
    section: "Real",
    title: "real timestamp flood",
    when: "",
    shots: [
      { kind: "ov-outputs" },
      { kind: "status-dot", dot: 0 },
      { kind: "out-card", out: 0 },
    ],
  },
  {
    id: "real-shared",
    section: "Real",
    title: "real shared encode",
    when: "",
    shots: [
      { kind: "ov-shared" },
      { kind: "ov-outputs" },
      { kind: "status-card" },
    ],
  },
  {
    id: "real-shared-failed",
    section: "Real",
    title: "real shared encode failure",
    when: "",
    shots: [
      { kind: "ov-shared" },
      { kind: "ov-outputs" },
      { kind: "status-dot", dot: 4 },
      { kind: "status-dot", dot: 5 },
    ],
  },
];

// Every input, relay and output entry also shows the pipeline list (the sidebar's dot and its
// hover text) and the pipeline page: the input's stats for an input or relay message, the first
// output's card for an output message. An entry that lists its own shot of one keeps it.
const SIDEBAR_SECTIONS = new Set([
  "Input status",
  "Input alerts",
  "SRT input",
  "SRT input alerts",
  "Output status",
  "Output warnings",
  "Output advice",
]);
const INPUT_SECTIONS = new Set([
  "Input status",
  "Input alerts",
  "SRT input",
  "SRT input alerts",
]);
const OUTPUT_SECTIONS = new Set(["Output status", "Output warnings"]);
for (const e of catalog) {
  if (e.id === "card-hints" || !SIDEBAR_SECTIONS.has(e.section)) continue;
  const has = (kind: Shot["kind"]) => e.shots.some((s) => s.kind === kind);
  if (!has("sidebar-dot")) e.shots.push({ kind: "sidebar-dot" });
  // The hint shot is skipped by capture.mts when the line has no hint icon.
  if (INPUT_SECTIONS.has(e.section) && !has("pipeline-input"))
    e.shots.push({ kind: "pipeline-input" }, { kind: "card-hint" });
  if (OUTPUT_SECTIONS.has(e.section) && !has("out-card"))
    e.shots.push({ kind: "out-card", out: 0 });
}

export const scenarios: Record<
  string,
  { down?: boolean; apply?: (c: Ctx) => void }
> = {
  baseline: {},
};
for (const e of catalog) scenarios[e.id] = { down: e.down, apply: e.apply };
