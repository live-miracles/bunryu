import type { PipelineLogEvent } from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import { type LegLink, numberLegs } from "../utils/legLinks.ts";
import {
  allowLegLogLine,
  createLegLogState,
  describeLegChange,
  type LegHealthLogged,
  type LegLogState,
  legHealthMessage,
  noteLegHealth,
  suppressedLegHealthLinesMessage,
  suppressedLegLinesMessage,
  takeSuppressedLegLines,
} from "../utils/legLog.ts";
import { writePipelineLog } from "../utils/pipelineLog.ts";
import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import {
  type LegHealth,
  type LinkGrowth,
  legQualityHealth,
  linkGrowth,
  type RaisedAlert,
} from "../utils/srtLinkAlerts.ts";
import type { SrtRelayInputStatus, SrtRelayLegState } from "./srtRelay.ts";

// What the health poll keeps about each pipeline's SRT input links between polls:
// the legs a bonded group has had (the relay drops a failed leg instead of reporting
// it broken), which links stopped delivering packets, each link's health, and the
// per-link history behind the SRT details chart. One tracker per input
// (srtLinks.ts), one `observe` per poll per pipeline.

// Only what the charts draw: a day of it is kept for every link.
export interface LegHistorySample {
  ts: number;
  lossTotal: number | null;
  dropTotal: number | null;
}

export interface LegHistorySeries {
  ip: string;
  port: number;
  // Which of the legs from this IP: 1 unless two share it (utils/legLinks.ts).
  link: number;
  samples: LegHistorySample[];
}

export interface LegObservation {
  // Legs the group has had (the group's size for a bonded input, else what the relay lists).
  expectedLegs: number;
  // Health by `ip:port`.
  legHealth: Map<string, LegHealth>;
  // bonded-leg-down, then bonded-leg-no-flow and bonded-leg-quality per leg.
  alerts: RaisedAlert[];
}

interface LegSample extends LegLink {
  state: SrtRelayLegState;
  packets: number | null;
  noFlowSinceMs: number | null;
  recvLossTotal: number | null;
  recvDropTotal: number | null;
  retransTotal: number | null;
  belatedTotal: number | null;
}

export interface LegTrackerOptions {
  // How far back the history behind the charts goes.
  historyMs: number;
  // The window the one-minute quality thresholds look at.
  healthWindowMs: number;
  appendPipelineLog: (
    pipelineId: number,
    event: PipelineLogEvent,
    message: string,
  ) => void;
  diagnostics?: DiagnosticsLogger;
}

// A leg with unchanged packet counts for this long has stopped delivering.
const NO_FLOW_ALERT_MS = 10_000;

// A bigger leg count counts toward the group's size only after it has held this long.
// After an encoder restart the relay lists the old connection's leg beside the new
// ones for about one poll (seen on production: two legs from one encoder address, then
// one gone 5 s later), and counting it left the group "1 of 3 down" for good.
const GROUP_GROWTH_HOLD_MS = 15_000;

export function createLegTracker(options: LegTrackerOptions) {
  const { historyMs, healthWindowMs, diagnostics } = options;
  // Every per-pipeline map comes from here, so keepOnly forgets a deleted pipeline in all.
  const pipelineMaps = createPipelineMaps();
  const samples = pipelineMaps.map<Map<string, LegSample>>();
  const history = pipelineMaps.map<Map<string, LegHistorySeries>>();
  // Each link's packet growth over the health window, keyed like the history: a link that
  // drops out for a few polls is still judged on the packets from before.
  const recentGrowth =
    pipelineMaps.map<Map<string, { ts: number; growth: LinkGrowth }[]>>();
  // The relay drops a failed leg from its legs[] instead of reporting it broken,
  // so a lost leg shows only as a smaller count than the group has had. Keyed by
  // pipeline; reset when the input goes away or the group has no legs left, not while Goryu
  // cannot be read. `count` is the leg count of the last poll and `countSinceMs` when it
  // last changed.
  const groups = pipelineMaps.map<{
    expected: number;
    shortSinceMs: number | null;
    count: number;
    countSinceMs: number;
  }>();
  // Which legs (ip:port) a bonded input had at the last poll, for the pipeline log and
  // the diagnostics. Keyed by pipeline; reset when the input goes away. See utils/legLog.ts.
  const logs = pipelineMaps.map<LegLogState>();
  // The health of each link as last logged (a link turning degraded or failing, and
  // recovering), with its own line budget. Keyed by pipeline, then `ip:port`.
  const healthLogs = pipelineMaps.map<{
    limiter: LegLogState;
    legs: Map<string, LegHealthLogged>;
  }>();

  const appendLine = (
    pipelineId: number,
    event: PipelineLogEvent,
    message: string,
  ): void => {
    writePipelineLog(pipelineId, event, message, () =>
      options.appendPipelineLog(pipelineId, event, message),
    );
  };

  const noteLegChanges = (
    pipelineId: number,
    legs: { ip: string; port: number }[],
    now: number,
  ): void => {
    const keys = legs.map((leg) => `${leg.ip}:${leg.port}`);
    const state = logs.get(pipelineId);
    const change = describeLegChange(state?.keys ?? null, keys);
    const current = state ?? createLegLogState(keys, now);
    current.keys = keys;
    logs.set(pipelineId, current);
    const hidden = takeSuppressedLegLines(current, now);
    if (hidden > 0)
      appendLine(pipelineId, "legs", suppressedLegLinesMessage(hidden));
    if (!change) return;
    diagnostics?.event("bonded-legs-changed", {
      pipelineId,
      from: change.from,
      to: change.to,
      joined: change.joined,
      left: change.left,
      legs: keys,
    });
    if (allowLegLogLine(current, now))
      appendLine(pipelineId, "legs", change.message);
  };

  const noteLegHealthChanges = (
    pipelineId: number,
    bonded: boolean,
    current: Map<
      string,
      { state: SrtRelayLegState; health: LegHealth; prefix: string }
    >,
    now: number,
  ): void => {
    const log = healthLogs.get(pipelineId) ?? {
      limiter: createLegLogState([], now),
      legs: new Map<string, LegHealthLogged>(),
    };
    healthLogs.set(pipelineId, log);
    const hidden = takeSuppressedLegLines(log.limiter, now);
    if (hidden > 0)
      appendLine(
        pipelineId,
        "leg_health",
        suppressedLegHealthLinesMessage(hidden),
      );
    // A link that is gone owes no recovery line: its leaving is logged as such.
    for (const key of log.legs.keys())
      if (!current.has(key)) log.legs.delete(key);
    for (const [key, { state, health, prefix }] of current) {
      // Connecting and standby links are warnings of the connection, not of its quality;
      // the join and leave lines and the leg transitions already say so.
      if (state === "pending" || state === "idle") continue;
      const logged = log.legs.get(key) ?? {
        health: "ok" as const,
        betterSinceMs: null,
      };
      log.legs.set(key, logged);
      const change = noteLegHealth(logged, health.health, now);
      if (!change) continue;
      const message = legHealthMessage(prefix, change, health.reason);
      diagnostics?.event("bonded-leg-health", {
        pipelineId,
        leg: key,
        bonded,
        from: change.from,
        to: change.to,
        reason: health.reason,
      });
      if (allowLegLogLine(log.limiter, now))
        appendLine(pipelineId, change.event, message);
    }
  };

  const forgetGroup = (pipelineId: number): void => {
    groups.delete(pipelineId);
    logs.delete(pipelineId);
  };

  const groupAlerts = (pipelineId: number): RaisedAlert[] => {
    const group = groups.get(pipelineId);
    if (!group || group.shortSinceMs === null) return [];
    const down = group.expected - group.count;
    return [
      {
        severity: "warning",
        code: "bonded-leg-down",
        message: `${down} of ${group.expected} bonded legs ${down === 1 ? "is" : "are"} down.`,
      },
    ];
  };

  return {
    observe(
      pipelineId: number,
      input: SrtRelayInputStatus,
      inputActive: boolean,
      now: number,
    ): LegObservation {
      const alerts: RaisedAlert[] = [];
      let expectedLegs = input.legs.length;
      if (inputActive && input.bonded) {
        // A group with no legs is gone (the encoder restarted), even while the relay
        // still calls its input active: the next group starts from what it has.
        if (input.legs.length === 0) groups.delete(pipelineId);
        const group = groups.get(pipelineId) ?? {
          expected: 0,
          shortSinceMs: null,
          count: 0,
          countSinceMs: now,
        };
        if (input.legs.length !== group.count) {
          group.count = input.legs.length;
          group.countSinceMs = now;
        }
        if (
          input.legs.length > group.expected &&
          now - group.countSinceMs >= GROUP_GROWTH_HOLD_MS
        ) {
          group.expected = input.legs.length;
        }
        if (input.legs.length < group.expected) group.shortSinceMs ??= now;
        else group.shortSinceMs = null;
        groups.set(pipelineId, group);
        noteLegChanges(pipelineId, input.legs, now);
        expectedLegs = Math.max(group.expected, input.legs.length);
        alerts.push(...groupAlerts(pipelineId));
      } else {
        forgetGroup(pipelineId);
      }
      const previousLegs =
        samples.get(pipelineId) ?? new Map<string, LegSample>();
      const currentLegs = new Map<string, LegSample>();
      const legHealth = new Map<string, LegHealth>();
      // A plain input is one link with no redundancy: same health rules,
      // but it is the whole connection rather than one leg of a group.
      const linkNoun = input.bonded ? "Leg" : "Connection";
      const linkAlertPrefix = (transportKey: string): string =>
        input.bonded
          ? `Bonded leg ${transportKey}`
          : `SRT input from ${transportKey}`;
      const runningLegs = input.legs.filter(
        (leg) => leg.state === "running",
      ).length;
      const links = numberLegs(previousLegs.values(), input.legs);
      for (const { leg, link, key } of links) {
        const transportKey = `${leg.ip}:${leg.port}`;
        const otherLegRunning = runningLegs > (leg.state === "running" ? 1 : 0);
        const packets = leg.recvUniquePacketsTotal ?? leg.recvPacketsTotal;
        const previousLeg = previousLegs.get(key);
        const noFlowSinceMs =
          leg.state === "running" &&
          previousLeg &&
          packets !== null &&
          previousLeg.packets === packets
            ? (previousLeg.noFlowSinceMs ?? now)
            : null;
        currentLegs.set(key, {
          ip: leg.ip,
          port: leg.port,
          link,
          state: leg.state,
          packets,
          noFlowSinceMs,
          recvLossTotal: leg.recvLossTotal,
          recvDropTotal: leg.recvDropTotal,
          retransTotal: leg.retransTotal,
          belatedTotal: leg.belatedTotal,
        });
        let health: LegHealth["health"] = "ok";
        let reason: string | null = null;
        if (leg.state === "unknown") {
          health = "error";
          reason = `${linkNoun} state is ${leg.state}.`;
        } else if (leg.state === "idle" && otherLegRunning) {
          // The standby of a main/backup group: idle by design while the main
          // leg carries the stream, and it takes over if that leg fails.
        } else if (leg.state === "pending" || leg.state === "idle") {
          health = "warn";
          reason = `${linkNoun} is ${leg.state}.`;
        }
        if (noFlowSinceMs !== null && now - noFlowSinceMs >= NO_FLOW_ALERT_MS) {
          health = health === "error" ? health : "warn";
          reason = `${linkNoun} is connected but has stopped delivering packets.`;
          alerts.push({
            severity: "warning",
            code: "bonded-leg-no-flow",
            message: `${linkAlertPrefix(transportKey)} is connected but has stopped delivering packets.`,
          });
        }
        legHealth.set(transportKey, { health, reason });
        if (previousLeg && previousLeg.state !== leg.state) {
          diagnostics?.event("bonded-leg-transition", {
            pipelineId,
            leg: transportKey,
            bonded: input.bonded,
            from: previousLeg.state,
            to: leg.state,
            health,
            reason,
          });
        }
      }
      samples.set(pipelineId, currentLegs);
      const finalHealth = new Map<
        string,
        { state: SrtRelayLegState; health: LegHealth; prefix: string }
      >();
      const pipelineLegHistory =
        history.get(pipelineId) ?? new Map<string, LegHistorySeries>();
      const currentGrowth = new Map(
        [...(recentGrowth.get(pipelineId) ?? [])]
          .map(
            ([key, polls]) =>
              [key, polls.filter((p) => p.ts >= now - healthWindowMs)] as const,
          )
          .filter(([, polls]) => polls.length > 0),
      );
      for (const { leg, link, key } of links) {
        const transportKey = `${leg.ip}:${leg.port}`;
        const previousLeg = previousLegs.get(key);
        const packets = leg.recvUniquePacketsTotal ?? leg.recvPacketsTotal;
        const growth = linkGrowth(
          {
            received: packets,
            loss: leg.recvLossTotal,
            drop: leg.recvDropTotal,
            retrans: leg.retransTotal,
            belated: leg.belatedTotal,
          },
          previousLeg && {
            received: previousLeg.packets,
            loss: previousLeg.recvLossTotal,
            drop: previousLeg.recvDropTotal,
            retrans: previousLeg.retransTotal,
            belated: previousLeg.belatedTotal,
          },
        );
        const series = pipelineLegHistory.get(key) ?? {
          ip: leg.ip,
          port: leg.port,
          link,
          samples: [],
        };
        series.port = leg.port;
        series.samples.push({
          ts: now,
          lossTotal: leg.recvLossTotal,
          dropTotal: leg.recvDropTotal,
        });
        pipelineLegHistory.set(key, series);
        const polls = [...(currentGrowth.get(key) ?? []), { ts: now, growth }];
        currentGrowth.set(key, polls);
        const sum = (field: keyof LinkGrowth): number =>
          polls.reduce((total, poll) => total + (poll.growth[field] ?? 0), 0);
        const { health, reason } = legQualityHealth(
          {
            receivedPackets: sum("received"),
            lossPackets: sum("loss"),
            dropPackets: sum("drop"),
            retransmittedPackets: sum("retrans"),
          },
          leg.latencyMs,
          linkNoun,
          legHealth.get(transportKey) ?? { health: "ok", reason: null },
        );
        legHealth.set(transportKey, { health, reason });
        finalHealth.set(transportKey, {
          state: leg.state,
          health: { health, reason },
          prefix: linkAlertPrefix(transportKey),
        });
        if (health !== "ok" && reason) {
          alerts.push({
            severity: health === "error" ? "error" : "warning",
            code: "bonded-leg-quality",
            message: `${linkAlertPrefix(transportKey)}: ${reason}`,
          });
        }
      }
      // Of every leg, connected or not. Cellular legs change IP often; one that has been
      // gone longer than the history covers would otherwise be kept for good.
      for (const [key, { samples: kept }] of pipelineLegHistory) {
        while (kept.length > 0 && kept[0].ts < now - historyMs) kept.shift();
        if (kept.length === 0) pipelineLegHistory.delete(key);
      }
      history.set(pipelineId, pipelineLegHistory);
      recentGrowth.set(pipelineId, currentGrowth);
      noteLegHealthChanges(pipelineId, input.bonded, finalHealth, now);
      return { expectedLegs, legHealth, alerts };
    },

    // Instead of `observe` while Goryu cannot be read: the group as last known, with
    // nothing recorded about its links.
    lastKnown(pipelineId: number): LegObservation {
      return {
        expectedLegs: groups.get(pipelineId)?.expected ?? 0,
        legHealth: new Map(),
        alerts: groupAlerts(pipelineId),
      };
    },

    // The pipeline's next group starts from the legs it has: the encoder connected anew.
    forgetGroup,

    // The per-link history of a pipeline, for the SRT details chart.
    history(pipelineId: number): LegHistorySeries[] {
      return [...(history.get(pipelineId)?.values() ?? [])];
    },

    // Forget the pipelines that no longer exist.
    keepOnly: pipelineMaps.keepOnly,
  };
}

export type LegTracker = ReturnType<typeof createLegTracker>;
