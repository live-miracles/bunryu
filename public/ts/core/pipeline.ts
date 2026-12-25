import type {
  ConfigData,
  HealthData,
  InputHealth,
  InputTab,
  OutputView,
  PipelineHealth,
  PipelineInput,
  PipelineView,
  SrtBondingStatus,
  StatusVerdict,
} from "../types.ts";
import {
  renditionKey,
  sharedEncodeLabel,
  sharedRecipeKey,
} from "./renditions.ts";
import { toOutputStatusVerdict, toStatusVerdict } from "./status.ts";

const EMPTY_INPUT: InputHealth = {
  connected: false,
  isSrt: false,
  mediaOk: null,
  mediaProbeStartedAt: null,
  mediaCheckedAt: null,
  mediaFailingSince: null,
  mediaError: null,
  keyframes: null,
  recvBitrateKbps: null,
  sendBitrateKbps: null,
  readers: 0,
  uptimeMs: null,
  publisherIp: null,
  publisherType: null,
  video: null,
  audio: null,
  audioTracks: [],
  ignoredPublisher: null,
};

const EMPTY_BONDING: SrtBondingStatus = {
  inputActive: false,
  lastInputPacketAt: null,
  input: {
    bonded: true,
    peer: null,
    recvPacketsTotal: null,
    recvUniquePacketsTotal: 0,
    recvLossTotal: null,
    recvDropTotal: null,
    retransTotal: null,
    rttMs: null,
    latencyMs: null,
    bandwidthMbps: null,
    recvRateMbps: null,
    belatedTotal: null,
    belatedAvgMs: null,
    undecryptTotal: null,
    reorderDistance: null,
    rcvBufMs: null,
    legs: [],
    recent: null,
    expectedLegs: 0,
  },
  lastErrorAt: null,
  lastError: null,
};

// Each input of a pipeline with backup on as its tab shows it, with the server's verdict on
// it. The server's `inputs` block is missing before the first poll that sees the pipeline:
// the input is then off, and its verdict unknown.
function parseInputTabs(
  pipelineId: string,
  inputs: PipelineHealth["inputs"] | undefined,
  verdicts: HealthData["verdicts"] | undefined,
): Record<PipelineInput, InputTab> {
  const tab = (which: PipelineInput): InputTab => ({
    input: {
      ...(inputs?.[which].input ?? EMPTY_INPUT),
      alerts: [],
      verdict: toStatusVerdict(verdicts?.backupInputs?.[pipelineId]?.[which]),
    },
    srtBonding: inputs?.[which].srtBonding ?? EMPTY_BONDING,
  });
  return { main: tab("main"), backup: tab("backup") };
}

// last_error is stored as "<ts_ms>\n<message>". Parse both parts.
function parseLastError(
  raw: string | null,
): { message: string; ts: number } | null {
  if (!raw) return null;
  const nl = raw.indexOf("\n");
  if (nl === -1) return { message: raw, ts: 0 };
  const ts = parseInt(raw.slice(0, nl), 10);
  return { message: raw.slice(nl + 1), ts: Number.isNaN(ts) ? 0 : ts };
}

// Reorders `items` to match `orderIds` (drag-and-drop order, saved server-side
// as an opaque blob — the server never applies it itself). Ids in `orderIds`
// that no longer correspond to an item are ignored; items missing from
// `orderIds` (never dragged, or created after the order was last saved) keep
// their original relative order, appended after the explicitly ordered ones.
function reconcileOrder<T>(
  items: T[],
  orderIds: string[] | undefined,
  keyOf: (item: T) => string,
): T[] {
  if (!orderIds || orderIds.length === 0) return items;
  const byKey = new Map(items.map((item) => [keyOf(item), item]));
  const remaining = new Set(byKey.keys());
  const ordered: T[] = [];
  for (const id of orderIds) {
    if (!remaining.has(id)) continue;
    ordered.push(byKey.get(id)!);
    remaining.delete(id);
  }
  for (const item of items) {
    if (remaining.has(keyOf(item))) ordered.push(item);
  }
  return ordered;
}

// Alerts about the input itself. They belong to the input's own status and Issues
// (so a plain RTMP input shows them too); every other pipeline alert is about the
// SRT relay link and is shown by the relay views.
export const INPUT_ALERT_CODES = new Set([
  "input-flapping",
  "input-low-framerate",
  "input-high-framerate",
  "input-interlaced",
  "input-keyframe-interval",
  "input-auto-switched",
  "switcher-failing",
]);

// The shared encodes the saved outputs call for (two or more with one recipe, see
// sharedRecipe in src/utils/renditions.ts) that the server does not list, because none of
// those outputs is started: shown grey, so it is visible beforehand which outputs will
// share. The server's list holds only encodes that exist, and it blocks changes by them,
// so these are made here and are never "in use".
function idleSharedEncodes(
  pipelineId: string,
  outs: readonly OutputView[],
  encodings: readonly string[],
  listed: readonly OutputView[],
): OutputView[] {
  const byKey = new Map<string, OutputView[]>();
  for (const o of outs) {
    const key = sharedRecipeKey(o, encodings);
    if (!key) continue;
    byKey.set(key, [...(byKey.get(key) ?? []), o]);
  }
  const existing = new Set(listed.map(renditionKey));
  return [...byKey]
    .filter(([key, users]) => users.length >= 2 && !existing.has(key))
    .map(([key, [first]]) => {
      const { videoEncoding, audioEncoding } = first!;
      return {
        id: `${pipelineId}:${key}`,
        pipelineId,
        name: `Shared encode ${sharedEncodeLabel({ videoEncoding, audioEncoding })}`,
        desiredState: "stopped",
        videoEncoding,
        audioEncoding,
        url: "",
        watchUrl: "",
        status: "stopped",
        pid: null,
        bitrateKbps: null,
        startedAtMs: null,
        failures: 0,
        nextRetryAtMs: null,
        warningReason: null,
        warningSinceMs: null,
        lastError: null,
        hasErrorHistory: false,
        lastErrorAt: null,
        memoryUsageBytes: null,
        memoryLimitBytes: null,
        cpuPercent: null,
        speed: null,
        renditionId: null,
        ready: false,
        readers: 0,
        isSharedEncode: true,
        dependents: [],
        sharedEncode: null,
        verdict: { status: "off", issues: [] },
      };
    });
}

export function parsePipelines(
  config: Partial<ConfigData>,
  health: Partial<HealthData>,
): PipelineView[] {
  const layoutOrder = config.layoutOrder ?? [];
  const outsOrderByPipeline = new Map(
    layoutOrder.map((e) => [String(e.id), e.outs.map(String)]),
  );
  const pipelines = reconcileOrder(
    config.pipelines ?? [],
    layoutOrder.map((e) => String(e.id)),
    (p) => String(p.id),
  );
  const outputs = config.outputs ?? [];
  const pipelinesHealth = health.pipelines ?? {};

  return pipelines.map((p) => {
    const ph = pipelinesHealth[String(p.id)];
    const input: InputHealth & { verdict: StatusVerdict } = {
      ...(ph?.input ?? EMPTY_INPUT),
      alerts: (ph?.alerts ?? []).filter((a) => INPUT_ALERT_CODES.has(a.code)),
      verdict: toStatusVerdict(health.verdicts?.inputs[String(p.id)]),
    };

    const pipelineOutputs = reconcileOrder(
      outputs
        .filter((o) => String(o.pipelineId) === String(p.id))
        .map((o) => ({ ...o, id: String(o.id) })),
      outsOrderByPipeline.get(String(p.id)),
      (o) => o.id,
    );
    const views: OutputView[] = pipelineOutputs.map((o) => {
      const oh = ph?.outputs?.[o.id];
      // Health carries the live lastError (polled every 5s); fall back to
      // config's value only on initial load before the first health response.
      const rawError = oh !== undefined ? oh.lastError : (o.lastError ?? null);
      const err = parseLastError(rawError);
      const hasErrorHistory =
        oh?.hasErrorHistory ?? o.hasErrorHistory ?? rawError !== null;
      return {
        ...o,
        status: oh?.status ?? "stopped",
        pid: oh?.pid ?? null,
        bitrateKbps: oh?.bitrateKbps ?? null,
        startedAtMs: oh?.startedAtMs ?? null,
        failures: oh?.failures ?? 0,
        nextRetryAtMs: oh?.nextRetryAtMs ?? null,
        warningReason: oh?.warningReason ?? null,
        warningSinceMs: oh?.warningSinceMs ?? null,
        lastError: err?.message ?? null,
        hasErrorHistory,
        lastErrorAt: err?.ts ?? null,
        memoryUsageBytes: oh?.memoryUsageBytes ?? null,
        memoryLimitBytes: oh?.memoryLimitBytes ?? null,
        cpuPercent: oh?.cpuPercent ?? null,
        speed: oh?.speed ?? null,
        renditionId: oh?.renditionId ?? null,
        ready: null,
        readers: null,
        isSharedEncode: false,
        dependents: [],
        sharedEncode: null,
        verdict: toOutputStatusVerdict(health.verdicts?.outputs[o.id]),
      };
    });

    // Shared encodes are the server's own processes, one per recipe shared by the
    // pipeline's outputs (health.sharedEncodes, keyed "<pipeline>:<recipe key>"). They
    // are kept out of `outs` so nothing counted or listed per output (status dots,
    // start/stop-all, copy/paste, layout order) sees them.
    const outs = views;
    const listed: OutputView[] = Object.entries(ph?.sharedEncodes ?? {}).map(
      ([id, e]) => {
        const err = parseLastError(e.lastError);
        return {
          id,
          pipelineId: String(p.id),
          name: e.name,
          desiredState: e.wanted ? "running" : "stopped",
          videoEncoding: e.videoEncoding,
          audioEncoding: e.audioEncoding,
          url: "",
          watchUrl: "",
          status: e.status,
          pid: e.pid,
          bitrateKbps: e.bitrateKbps,
          startedAtMs: e.startedAtMs,
          failures: e.failures,
          nextRetryAtMs: e.nextRetryAtMs,
          warningReason: e.warningReason,
          warningSinceMs: e.warningSinceMs,
          lastError: err?.message ?? null,
          hasErrorHistory: e.hasErrorHistory,
          lastErrorAt: err?.ts ?? null,
          memoryUsageBytes: e.memoryUsageBytes,
          memoryLimitBytes: e.memoryLimitBytes,
          cpuPercent: e.cpuPercent,
          speed: e.speed,
          renditionId: null,
          ready: e.ready,
          readers: e.readers,
          isSharedEncode: true,
          dependents: [],
          sharedEncode: null,
          verdict: toOutputStatusVerdict(health.verdicts?.outputs[id]),
        };
      },
    );
    const encodings = config.encodings ?? [];
    // Not before the first health report: an encode could be running unknown to us.
    const idle = ph
      ? idleSharedEncodes(String(p.id), outs, encodings, listed)
      : [];
    const renditions = [...listed, ...idle].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    const renditionByKey = new Map(renditions.map((r) => [renditionKey(r), r]));
    for (const o of outs) {
      const key = sharedRecipeKey(o, encodings);
      const rendition = key ? renditionByKey.get(key) : undefined;
      if (!rendition) continue;
      // An output that started while it was alone with its recipe runs direct
      // until it next starts; it only reads the encode once health says so.
      if (o.status === "running" && o.renditionId !== rendition.id) continue;
      o.sharedEncode = rendition;
      rendition.dependents.push({ id: o.id, name: o.name });
    }

    // With backup on the relay (when an input arrives through it) sits behind the on-air
    // encoder's own stream, so that is the relay the views show.
    const inputTabs = p.backup
      ? parseInputTabs(String(p.id), ph?.inputs, health.verdicts)
      : null;
    return {
      ...p,
      id: String(p.id),
      input,
      alerts: ph?.alerts ?? [],
      inputTabs,
      switcher: ph?.switcher
        ? { ...ph.switcher, verdict: toStatusVerdict(ph.switcher.verdict) }
        : null,
      inputMismatch: ph?.inputMismatch ?? null,
      switchHint: ph?.switchHint ?? null,
      outs,
      renditions,
      srtBonding: inputTabs
        ? inputTabs[p.onAir].srtBonding
        : (ph?.srtBonding ?? EMPTY_BONDING),
    };
  });
}

// The server's "in use" rule (`isOutputInUse`): wanted running, or its process not finished
// (still exiting after a stop, or waiting to retry). Every button the server would refuse for
// a busy output reads this, from the last poll; the server's check stays the one that counts.
export function outputInUse(
  output: Pick<OutputView, "desiredState" | "status">,
): boolean {
  return output.desiredState !== "stopped" || output.status !== "stopped";
}

// Why the pipeline cannot be deleted or change its key right now, or null when it can: the
// server's rule (`pipelineBusyReason`). A shared encode stops 15 s after its last output, so
// it keeps the button disabled for that long after Stop all.
export function pipelineBusyHint(
  pipeline: PipelineView,
  stopFirst: string,
): string | null {
  if (pipeline.outs.some(outputInUse)) return stopFirst;
  if (pipeline.renditions.some(outputInUse)) {
    return "A shared encode is still stopping (it stops 15 s after its last output)";
  }
  return null;
}

// Why the SRT passphrase cannot be reset right now, or null when it can: the server's
// refusal (an input live, an output in use, shared encodes included).
export function srtPassphraseResetBlock(
  pipelines: readonly PipelineView[],
): string | null {
  const live = pipelines.filter((p) => p.input.connected).length;
  const active = pipelines.reduce(
    (n, p) => n + [...p.outs, ...p.renditions].filter(outputInUse).length,
    0,
  );
  if (live === 0 && active === 0) return null;
  const parts: string[] = [];
  if (live > 0) parts.push(`${live} input${live === 1 ? "" : "s"} live`);
  if (active > 0)
    parts.push(`${active} output${active === 1 ? "" : "s"} not stopped`);
  return `${parts.join(", ")}. Stop them before resetting.`;
}
