// Remembers recent publish attempts that a publish hook (SRS's on_publish, or Goryu's for
// SRT through the relay) rejected because the stream name is not a pipeline's key, and play
// attempts rejected from outside (a "#!::" SRT stream id without "m=publish" is a play
// request to SRS, so an encoder sending one lands there), so the dashboard can show
// them. An encoder on a key that is no longer a pipeline's (regenerated or deleted) is
// otherwise only a journal line.
//
// Names shaped like a stream key (32 hex, optionally with "back_" or "swch_" in front) are
// tracked one entry per label: the optional prefix and the key's first 4 hex characters
// ("back_3f9a…"). Every other name (empty, a typo, a key cut short, a scan) is folded
// into one aggregate entry per protocol, so the map is bounded no matter what a public
// RTMP port is sent. The aggregate also counts distinct names (by a short in-memory
// hash, never the name) so the dashboard can say how many different streams it stands
// for. The rest of a key, and any other name, is never stored, returned or logged — only
// the label.

import { createHash } from "node:crypto";
import { createLogThrottle } from "../utils/logThrottle.ts";

export type RejectedPublishReason =
  | "assigned"
  | "unknown"
  | "unrecognized"
  | "backup-off"
  | "switcher";
// What the stream name matched: a key some pipeline uses (and for a refused publish, what
// was wrong with using it), or no key at all (only meaningful for
// key-shaped names).
export type KeyState = "assigned" | "unknown" | "backup-off" | "switcher";
export type RejectedKind = "publish" | "play";
// Which endpoint refused, as the prefix of its log lines.
export type RejectingHook = "srs-hook" | "goryu-hook";

export interface RejectedPublish {
  // "3f9a…" or "back_3f9a…": the first 4 hex characters of the stream key, with its
  // name's prefix. Empty for the 'unrecognized' aggregate, which stands for every non-key
  // name.
  label: string;
  // 'publish': a publish hook refused it. 'play': a non-loopback play request was
  // refused (a viewer, or an encoder whose "#!::" SRT stream id lacks m=publish).
  kind: RejectedKind;
  // 'assigned': the key belongs to a pipeline (a play, or a publish to an app other than
  // live). 'unknown': a key-shaped name that matches no key (a stale key
  // after a regenerate or a delete, or a typo). 'unrecognized': not shaped like a key.
  // 'backup-off': the pipeline's back_ input, which has backup off.
  // 'switcher': the pipeline's swch_ stream, which only its Switcher publishes.
  reason: RejectedPublishReason;
  protocol: "rtmp" | "srt";
  ip: string | null;
  attempts: number;
  lastAttemptAgoMs: number;
  // Distinct stream names seen recently. Always 1 for a key label; for the
  // 'unrecognized' aggregate, how many different names it combines.
  streams: number;
  // True when the distinct-name set is full, so `streams` is a lower bound.
  streamsCapped: boolean;
}

export interface RecordResult {
  // False while a repeat of an already-logged rejection is being throttled.
  shouldLog: boolean;
  // Rejections not logged since the last logged one for this label and kind.
  suppressed: number;
}

// A whole stream key, optionally with a name prefix. Capture 1: the prefix and the key's
// first 4 hex characters, which is all that is kept of it.
const KEY_NAME_RE = /^((?:(?:back|swch)_)?[0-9a-f]{4})[0-9a-f]{28}$/;
const OTHER_BUCKET = "";
const OTHER_LABEL = "";
// A stuck encoder (or the relay retrying a refused SRT publish every second)
// would otherwise write one identical line per attempt.
const LOG_INTERVAL_MS = 60_000;
const RETENTION_MS = 5 * 60_000;
// A refused publisher can retry every 10-40ms; walking every entry on each call
// would be wasted work, and retention is minutes, so prune at most once a second.
const PRUNE_INTERVAL_MS = 1000;
// One label per pipeline plus the stale ones; this only guards against malformed labels.
const MAX_ENTRIES = 200;
// Distinct names tracked per aggregate entry; beyond this the count is "N+".
const MAX_DISTINCT_NAMES = 100;

interface Entry {
  label: string;
  kind: RejectedKind;
  reason: RejectedPublishReason;
  protocol: "rtmp" | "srt";
  ip: string | null;
  attempts: number;
  lastAttemptAt: number;
  // Aggregate entries only: short hash of each distinct name -> last seen.
  names: Map<string, number> | null;
  namesCapped: boolean;
}

export interface RejectedPublishes {
  record(
    stream: string,
    keyState: KeyState,
    protocol: "rtmp" | "srt",
    ip: string | null,
    kind?: RejectedKind,
    hook?: RejectingHook,
  ): RecordResult;
  list(): RejectedPublish[];
}

export function isKeyShaped(stream: string): boolean {
  return KEY_NAME_RE.test(stream);
}

export function createRejectedPublishes(
  now: () => number = Date.now,
  log: (line: string) => void = console.log,
): RejectedPublishes {
  const entries = new Map<string, Entry>();
  // Throttle state is separate from entries: all non-key names share one log
  // bucket, so a stream of distinct junk names can't bypass the throttle.
  const logThrottle = createLogThrottle({
    intervalMs: LOG_INTERVAL_MS,
    retentionMs: RETENTION_MS,
  });
  let lastPruneAt = 0;

  function prune(at: number): void {
    for (const [entryKey, entry] of entries) {
      if (at - entry.lastAttemptAt > RETENTION_MS) {
        entries.delete(entryKey);
        continue;
      }
      if (!entry.names) continue;
      for (const [hash, seenAt] of entry.names) {
        if (at - seenAt > RETENTION_MS) entry.names.delete(hash);
      }
      if (entry.names.size < MAX_DISTINCT_NAMES) entry.namesCapped = false;
    }
    // Attempts that stopped inside a throttle window would otherwise never have
    // their count logged.
    for (const { key, suppressed } of logThrottle.flush(at)) {
      const [hook, kind, label] = key.split(":");
      log(
        `[${hook}] ${suppressed} more rejected ${kind} attempts for ${label || "non-key stream names"} were not logged`,
      );
    }
  }

  function record(
    stream: string,
    keyState: KeyState,
    protocol: "rtmp" | "srt",
    ip: string | null,
    kind: RejectedKind = "publish",
    hook: RejectingHook = "srs-hook",
  ): RecordResult {
    const at = now();
    const head = KEY_NAME_RE.exec(stream)?.[1];
    const label = head ? `${head}…` : OTHER_BUCKET;

    // Key-shaped names get their own entry; everything else shares one per
    // protocol, which (unlike key labels) needs no size guard.
    const entryKey =
      label === OTHER_BUCKET ? `other:${kind}:${protocol}` : `${kind}:${label}`;
    if (
      label === OTHER_BUCKET ||
      entries.size < MAX_ENTRIES ||
      entries.has(entryKey)
    ) {
      const prev = entries.get(entryKey);
      const names = label === OTHER_BUCKET ? (prev?.names ?? new Map()) : null;
      let namesCapped = prev?.namesCapped ?? false;
      if (names) {
        const hash = createHash("sha256")
          .update(stream)
          .digest("hex")
          .slice(0, 16);
        if (names.has(hash) || names.size < MAX_DISTINCT_NAMES)
          names.set(hash, at);
        else namesCapped = true;
      }
      entries.set(entryKey, {
        label: label === OTHER_BUCKET ? OTHER_LABEL : label,
        kind,
        reason: label === OTHER_BUCKET ? "unrecognized" : keyState,
        protocol,
        ip,
        attempts: (prev?.attempts ?? 0) + 1,
        lastAttemptAt: at,
        names,
        namesCapped,
      });
    }

    // Publish and play rejections of the same key are different incidents, and so are the
    // two hooks' refusals: each line names its hook.
    const result = logThrottle.note(`${hook}:${kind}:${label}`, at);
    // After the throttle decision, so this attempt's own bucket reports its
    // suppressed count on the line it logs rather than in a flush.
    if (at - lastPruneAt >= PRUNE_INTERVAL_MS) {
      prune(at);
      lastPruneAt = at;
    }
    return result;
  }

  function list(): RejectedPublish[] {
    const at = now();
    prune(at);
    return [...entries.values()]
      .sort((a, b) => b.lastAttemptAt - a.lastAttemptAt)
      .map((e) => ({
        label: e.label,
        kind: e.kind,
        reason: e.reason,
        protocol: e.protocol,
        ip: e.ip,
        attempts: e.attempts,
        lastAttemptAgoMs: at - e.lastAttemptAt,
        streams: e.names ? e.names.size : 1,
        streamsCapped: e.namesCapped,
      }));
  }

  return { record, list };
}
