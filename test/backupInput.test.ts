import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  backupFormState,
  inputLines,
  inputTabModels,
  inputTabView,
  onAirBadge,
  pipelineNotices,
  restartConfirmation,
  shownInput,
  switchConfirmation,
  switchControl,
  switcherRow,
  videoChangeConfirmation,
} from "../public/ts/core/backup-input.ts";
import { parsePipelines } from "../public/ts/core/pipeline.ts";
import type {
  InputTab,
  OnAirInput,
  PipelineInputHealth,
  PipelineView,
  SrtBondingStatus,
  StatusVerdict,
  SwitcherView,
} from "../public/ts/types.ts";

// The rules read only a few fields of a pipeline; a fixture sets those and meets the real
// view type at this one cast.
const asPipeline = (fields: object) => fields as unknown as PipelineView;
const verdict = (status: StatusVerdict["status"]): StatusVerdict => ({
  status,
  issues: [],
});
const tab = (
  connected: boolean,
  status: StatusVerdict["status"],
): InputTab => ({
  input: {
    connected,
    verdict: verdict(status),
  } as unknown as InputTab["input"],
  srtBonding: {
    inputActive: connected,
    input: { bonded: false },
  } as unknown as SrtBondingStatus,
});
const backupPipeline = (
  onAir: OnAirInput,
  main = tab(true, "good"),
  backup = tab(true, "good"),
) =>
  asPipeline({
    backup: true,
    mainType: "srt",
    backupType: "rtmp",
    onAir,
    streamKey: "key01_abc",
    inputs: {
      main: {
        rtmpPublishUrl: "rtmp://h/live/key01_abc",
        srtPublishUrl: "srt://h/key01_abc",
      },
      backup: {
        rtmpPublishUrl: "rtmp://h/live/back_key01_abc",
        srtPublishUrl: "srt://h/back_key01_abc",
      },
    },
    input: { connected: true, verdict: verdict("good") },
    srtBonding: { inputActive: false },
    alerts: [{ code: "srt-packet-loss" }],
    inputTabs: { main, backup },
    video: null,
    videoMode: "loop",
    videoStartSec: 0,
    videoMissing: false,
    videoMismatch: null,
  });
const plainPipeline = () =>
  asPipeline({
    backup: false,
    mainType: "srt",
    backupType: "srt",
    onAir: "main",
    input: { connected: true, verdict: verdict("good") },
    srtBonding: { input: { bonded: false } },
    inputTabs: null,
  });

describe("the Main and Backup tabs", () => {
  test("a pipeline without backup has no tabs, and always shows its own input", () => {
    assert.deepEqual(inputTabModels(plainPipeline()), []);
    assert.equal(shownInput(plainPipeline(), "backup"), "main");
  });

  test("there are three tabs in order, the on-air one marked, each with its input's own status", () => {
    const tabs = inputTabModels(
      backupPipeline("backup", tab(false, "off"), tab(true, "warn")),
    );
    assert.deepEqual(tabs, [
      {
        input: "main",
        label: "Main",
        onAir: false,
        live: false,
        status: "off",
      },
      {
        input: "backup",
        label: "Backup",
        onAir: true,
        live: true,
        status: "warn",
      },
      {
        input: "video",
        label: "Video",
        onAir: false,
        live: false,
        status: "off",
      },
    ]);
  });

  test("the tab shown is the one chosen, else the on-air one", () => {
    const p = backupPipeline("backup");
    assert.equal(shownInput(p, undefined), "backup");
    assert.equal(shownInput(p, "main"), "main");
  });

  test("the pipeline as a tab shows it has that input's own blocks and none of the pipeline's relay alerts", () => {
    const p = backupPipeline("main", tab(true, "good"), tab(false, "off"));
    const view = inputTabView(p, "backup");
    assert.equal(view.input.connected, false);
    assert.equal(view.input.verdict.status, "off");
    assert.equal(view.srtBonding.inputActive, false);
    assert.deepEqual(view.alerts, []);
    assert.equal(view.backup, true);
    // Encoders publish to that input's own name and URLs.
    assert.equal(view.streamKey, "back_key01_abc");
    assert.equal(view.rtmpPublishUrl, "rtmp://h/live/back_key01_abc");
    assert.equal(view.srtPublishUrl, "srt://h/back_key01_abc");
    // The pipeline itself is untouched.
    assert.equal(p.input.connected, true);
  });

  test("the on-air tab keeps what the pipeline's alerts say about the input and the relay", () => {
    const p = backupPipeline("main", tab(true, "good"), tab(true, "good"));
    p.input = {
      connected: true,
      alerts: [{ code: "input-auto-switched" }],
      verdict: {
        status: "warn",
        issues: [{ severity: "warning", message: "Switched automatically" }],
      },
    } as unknown as PipelineView["input"];
    const view = inputTabView(p, "main");
    assert.equal(view.input.verdict.status, "warn");
    assert.deepEqual(view.input.alerts, [{ code: "input-auto-switched" }]);
    assert.deepEqual(view.alerts, [{ code: "srt-packet-loss" }]);
    // The standby tab has neither.
    const standby = inputTabView(p, "backup");
    assert.equal(standby.input.verdict.status, "good");
    assert.deepEqual(standby.alerts, []);
  });

  test("Main is published with the pipeline's plain key and URLs", () => {
    const view = inputTabView(backupPipeline("backup"), "main");
    assert.equal(view.streamKey, "key01_abc");
    assert.equal(view.rtmpPublishUrl, "rtmp://h/live/key01_abc");
  });

  test("a pipeline without backup is its own view", () => {
    const p = plainPipeline();
    assert.equal(inputTabView(p, "main"), p);
  });
});

describe("what the views say about backup", () => {
  test("the badge says the pipeline is on backup or on video, and nothing while Main feeds it", () => {
    assert.equal(onAirBadge(backupPipeline("backup"))?.text, "On backup");
    assert.equal(onAirBadge(backupPipeline("video"))?.text, "On video");
    assert.equal(onAirBadge(backupPipeline("main")), null);
    assert.equal(onAirBadge(plainPipeline()), null);
  });

  test("the inputs table has a line for Main and Backup with backup on, the on-air one carrying the advice, and one line without", () => {
    const p = backupPipeline("backup", tab(true, "good"), tab(false, "off"));
    // The on-air row has the pipeline's verdict, so its badge agrees with its issue lines.
    p.input.verdict = verdict("warn");
    p.switchHint = "Main is live";
    p.inputMismatch = null;
    const lines = inputLines(p);
    assert.deepEqual(
      lines.map((l) => [
        l.label,
        l.onAir,
        l.view.input.verdict.status,
        l.notices,
      ]),
      [
        ["Main", false, "good", []],
        ["Backup", true, "warn", ["Main is live"]],
      ],
    );
    assert.equal(lines[0].view.input, p.inputTabs?.main.input);
    const [plain] = inputLines(plainPipeline());
    assert.equal(plainPipeline().backup, false);
    assert.deepEqual(
      [plain.label, plain.onAir, plain.notices],
      [null, true, []],
    );
  });
});

describe("the Overview's Type", () => {
  const bonded = {
    input: { bonded: true },
  } as unknown as SrtBondingStatus;

  test("is each input's configured type, whether or not an encoder is connected", () => {
    const p = backupPipeline("main", tab(false, "off"), tab(false, "off"));
    assert.deepEqual(
      inputLines(p).map((line) => line.type),
      ["SRT", "RTMP"],
    );
  });

  test("reads Bonded while a bonded group feeds an SRT input", () => {
    const p = plainPipeline();
    p.srtBonding = bonded;
    assert.equal(inputLines(p)[0].type, "Bonded");
    p.input = { ...p.input, connected: false };
    assert.equal(inputLines(p)[0].type, "SRT");
  });
});

describe("the advice that the two inputs differ", () => {
  test("with automatic switching on it adds that an automatic switch restarts the outputs", () => {
    const p = backupPipeline("main");
    p.inputMismatch = "Main and Backup differ";
    p.autoSwitch = false;
    assert.deepEqual(pipelineNotices(p), ["Main and Backup differ"]);
    p.autoSwitch = true;
    assert.deepEqual(pipelineNotices(p), [
      "Main and Backup differ. An automatic switch will restart the outputs",
    ]);
  });
});

describe("the Switch button", () => {
  test("the tab that is on air has none, and neither does a pipeline without backup", () => {
    assert.equal(switchControl(backupPipeline("main"), "main", false), null);
    assert.equal(switchControl(plainPipeline(), "backup", false), null);
  });

  test("the other tab offers the switch while its input publishes", () => {
    assert.deepEqual(switchControl(backupPipeline("main"), "backup", false), {
      label: "Switch to Backup",
      disabledReason: null,
    });
    assert.equal(
      switchControl(backupPipeline("backup"), "main", false)?.label,
      "Switch to Main",
    );
  });

  test("it is disabled, with the reason, while that input is not publishing", () => {
    const p = backupPipeline("main", tab(true, "good"), tab(false, "off"));
    assert.deepEqual(switchControl(p, "backup", false), {
      label: "Switch to Backup",
      disabledReason: "Backup is not publishing",
    });
  });

  test("it says Switching… and is disabled while a switch runs, here or as the server reports it", () => {
    const p = backupPipeline("main");
    assert.deepEqual(switchControl(p, "backup", true), {
      label: "Switching…",
      disabledReason: "A switch is under way",
    });
    p.switcher = { state: "switching" } as PipelineView["switcher"];
    assert.equal(switchControl(p, "backup", false)?.label, "Switching…");
  });
});

describe("what the switch asks before it goes ahead", () => {
  const withOutputs = (mismatch: string | null, desired: string[]) => {
    const p = backupPipeline("main");
    p.inputMismatch = mismatch;
    p.outs = desired.map((desiredState) => ({
      desiredState,
    })) as PipelineView["outs"];
    return p;
  };

  test("matching inputs: the outputs stay connected, viewers see a short freeze", () => {
    const c = switchConfirmation(withOutputs(null, ["running"]), "backup");
    assert.equal(c.title, "Switch to Backup?");
    assert.equal(
      c.message,
      "Outputs stay connected; viewers see a short freeze.",
    );
    assert.equal(c.confirmLabel, "Switch");
  });

  test("differing inputs: it says how many running outputs restart", () => {
    const one = switchConfirmation(
      withOutputs("Main and Backup differ in protocol", ["running", "stopped"]),
      "backup",
    );
    assert.equal(one.message, "Switching restarts 1 output.");
    const two = switchConfirmation(
      withOutputs("Main and Backup differ in protocol", ["running", "running"]),
      "backup",
    );
    assert.equal(two.message, "Switching restarts 2 outputs.");
  });

  test("differing inputs but nothing running: nothing restarts", () => {
    const c = switchConfirmation(withOutputs("differ", ["stopped"]), "backup");
    assert.equal(
      c.message,
      "Outputs stay connected; viewers see a short freeze.",
    );
  });

  test("the server's needs-confirmation answer is asked again with the count", () => {
    const p = withOutputs(null, ["running", "running", "running"]);
    const c = restartConfirmation(p, "main");
    assert.equal(c.title, "Switch to Main?");
    assert.equal(
      c.message,
      "The formats differ or are not known yet: switching may restart 3 outputs.",
    );
    assert.equal(c.danger, true);
  });
});

describe("the pipeline view of a backup pipeline", () => {
  const config = {
    pipelines: [
      { id: "1", name: "A", streamKey: "key01_x", backup: true, onAir: "main" },
      {
        id: "2",
        name: "B",
        streamKey: "key02_x",
        backup: false,
        onAir: "main",
      },
    ],
    outputs: [],
  } as unknown as Parameters<typeof parsePipelines>[0];
  const block = (connected: boolean) =>
    ({
      input: { connected },
      srtBonding: { inputActive: connected },
    }) as unknown as PipelineInputHealth;
  const health = {
    pipelines: {
      "1": {
        input: { connected: true },
        outputs: {},
        alerts: [],
        switcher: { state: "running" },
        inputMismatch: "differ",
        switchHint: null,
        inputs: { main: block(true), backup: block(false) },
      },
    },
    verdicts: {
      inputs: {},
      outputs: {},
      backupInputs: {
        "1": {
          main: { status: "good", issues: [] },
          backup: { status: "off", issues: [] },
        },
      },
    },
  } as unknown as Parameters<typeof parsePipelines>[1];

  test("each input has its health and the server's verdict on it", () => {
    const [a, b] = parsePipelines(config, health);
    assert.equal(a.inputTabs?.main.input.connected, true);
    assert.equal(a.inputTabs?.main.input.verdict.status, "good");
    assert.equal(a.inputTabs?.backup.input.connected, false);
    assert.equal(a.inputTabs?.backup.input.verdict.status, "off");
    assert.equal(a.switcher?.state, "running");
    assert.equal(a.inputMismatch, "differ");
    assert.equal(b.inputTabs, null);
    assert.equal(b.switcher, null);
  });

  test("the SRT link shown for the pipeline is the server's own block for it", () => {
    const link = { inputActive: true } as unknown as SrtBondingStatus;
    const [a] = parsePipelines(config, {
      ...health,
      pipelines: {
        "1": { ...health.pipelines!["1"], srtBonding: link },
      },
    });
    assert.equal(a.srtBonding, link);
  });

  test("before the first poll that sees it, both inputs are off and the verdict is unknown", () => {
    const [a] = parsePipelines(config, {});
    assert.equal(a.inputTabs?.main.input.connected, false);
    assert.equal(a.inputTabs?.backup.input.verdict.status, "warn");
    assert.equal(a.switchHint, null);
  });
});

describe("the Switcher card's row", () => {
  const switcher = (over: Partial<SwitcherView>): SwitcherView => ({
    state: "running",
    onAir: "main",
    input: "main",
    pid: 7,
    startedAtMs: 1000,
    starts: 1,
    failures: 0,
    nextRetryAtMs: null,
    lastError: null,
    bitrateKbps: null,
    cpuPercent: null,
    memoryUsageBytes: null,
    memoryLimitBytes: null,
    warningReason: null,
    warningSinceMs: null,
    hasHistory: false,
    verdict: verdict("good"),
    ...over,
  });
  const withSwitcher = (s: SwitcherView | null, onAir: OnAirInput = "main") => {
    const p = backupPipeline(onAir);
    p.switcher = s;
    return p;
  };

  test("there is none without backup", () => {
    assert.equal(switcherRow(plainPipeline()), null);
    assert.equal(switcherRow(withSwitcher(null)), null);
  });

  test("a running Switcher is green on the left and takes the on-air input's status on the right", () => {
    const row = switcherRow(withSwitcher(switcher({})));
    assert.equal(row?.switcher.status, "good");
    assert.equal(row?.input.status, "good");
    assert.equal(row?.from, "Main");
    assert.equal(row?.canRestart, true);
  });

  test("while switching it cannot be restarted and reads no input", () => {
    const row = switcherRow(
      withSwitcher(switcher({ state: "switching", input: null })),
    );
    assert.equal(row?.canRestart, false);
    assert.equal(row?.from, null);
  });

  test("the left half is the server's verdict on the process, as sent", () => {
    const failed: StatusVerdict = {
      status: "error",
      issues: [{ severity: "error", message: "Failed: exit 1" }],
    };
    const row = switcherRow(
      withSwitcher(
        switcher({
          state: "retrying",
          input: null,
          pid: null,
          failures: 2,
          verdict: failed,
        }),
      ),
    );
    assert.deepEqual(row?.switcher, failed);
    assert.equal(row?.failures, 2);
    assert.equal(row?.canRestart, true);
  });

  test("idle, because the on-air input is not publishing, greys both halves", () => {
    const p = withSwitcher(
      switcher({
        state: "idle",
        input: null,
        pid: null,
        verdict: verdict("off"),
      }),
    );
    const row = switcherRow(p);
    assert.equal(row?.switcher.status, "off");
    assert.equal(row?.input.status, "off");
    assert.equal(row?.canRestart, false);
  });
});

describe("the backup checkboxes in the pipeline settings", () => {
  test("while an output is in use both are disabled, with the reason", () => {
    const state = backupFormState(
      true,
      "Stop all outputs before changing the backup input",
    );
    assert.equal(state.backupDisabled, true);
    assert.equal(state.autoSwitchDisabled, true);
    assert.equal(
      state.reason,
      "Stop all outputs before changing the backup input",
    );
  });

  test("with backup off, automatic switching has nothing to switch between", () => {
    const state = backupFormState(false, null);
    assert.equal(state.backupDisabled, false);
    assert.equal(state.autoSwitchDisabled, true);
    assert.equal(state.reason, null);
  });

  test("with backup on and nothing running, both can be changed", () => {
    const state = backupFormState(true, null);
    assert.equal(state.backupDisabled, false);
    assert.equal(state.autoSwitchDisabled, false);
  });
});

describe("the Video tab", () => {
  const withVideo = (
    onAir: OnAirInput,
    over: Partial<PipelineView> = {},
  ): PipelineView =>
    Object.assign(backupPipeline(onAir), { video: "slate.mp4" }, over);

  test("is live once its file is in the media folder, and takes the pipeline's verdict on air", () => {
    const video = (p: PipelineView) =>
      inputTabModels(p).find((t) => t.input === "video");
    assert.deepEqual(video(withVideo("main")), {
      input: "video",
      label: "Video",
      onAir: false,
      live: true,
      status: "off",
    });
    assert.equal(video(withVideo("main", { videoMissing: true }))?.live, false);
    const onAir = withVideo("video");
    onAir.input = { ...onAir.input, verdict: verdict("warn") };
    assert.deepEqual(
      [video(onAir)?.onAir, video(onAir)?.status],
      [true, "warn"],
    );
  });

  test("is the pipeline itself while the video is on air, and nothing live when it is not", () => {
    const onAir = withVideo("video");
    assert.equal(inputTabView(onAir, "video"), onAir);
    const off = inputTabView(withVideo("main"), "video");
    assert.equal(off.input.connected, false);
    assert.equal(off.input.verdict.status, "off");
    assert.deepEqual(off.alerts, []);
  });

  test("its Switch button needs a chosen video that is in the media folder", () => {
    assert.equal(
      switchControl(backupPipeline("main"), "video", false)?.disabledReason,
      "Choose a video first",
    );
    assert.equal(
      switchControl(withVideo("main", { videoMissing: true }), "video", false)
        ?.disabledReason,
      "slate.mp4 is not in the media folder",
    );
    assert.deepEqual(switchControl(withVideo("main"), "video", false), {
      label: "Switch to Video",
      disabledReason: null,
    });
    assert.equal(switchControl(withVideo("video"), "video", false), null);
  });

  test("a switch to or from the video asks about a restart when the video differs", () => {
    const outs = [{ desiredState: "running" }, { desiredState: "running" }];
    const differs = (onAir: OnAirInput) =>
      withVideo(onAir, {
        videoMismatch: "The video differs from Main in resolution",
        inputMismatch: null,
        outs: outs as PipelineView["outs"],
      });
    assert.equal(switchConfirmation(differs("main"), "video").danger, true);
    assert.equal(
      switchConfirmation(differs("video"), "main").message,
      "Switching restarts 2 outputs.",
    );
    // Main against Backup is the other mismatch.
    assert.equal(switchConfirmation(differs("main"), "backup").danger, false);
    assert.equal(
      videoChangeConfirmation(differs("video")).message,
      "The formats differ or are not known: changing the video may restart 2 outputs.",
    );
  });

  test("a missing video is a notice, and the inputs table has a Video line only once one is chosen", () => {
    assert.deepEqual(
      pipelineNotices(withVideo("main", { videoMissing: true })),
      ["Video missing: slate.mp4 is not in the media folder"],
    );
    assert.deepEqual(
      inputLines(backupPipeline("main")).map((l) => l.label),
      ["Main", "Backup"],
    );
    const lines = inputLines(withVideo("video"));
    assert.deepEqual(
      lines.map((l) => [l.label, l.onAir, l.type]),
      [
        ["Main", false, "SRT"],
        ["Backup", false, "RTMP"],
        ["Video", true, "File"],
      ],
    );
  });
});
