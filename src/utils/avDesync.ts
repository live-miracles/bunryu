// Tells an FFmpeg that is stuck with audio and video out of sync from one that prints the
// same warnings while its output is fine.
//
// FFmpeg corrects a jump of more than 10 s in one stream's timestamps with an offset that
// audio and video share, so it corrects back and forth on every packet and logs a "timestamp
// discontinuity" each time. That happens in two cases:
// - The timestamps jumped but no media is missing: the corrections keep the output in sync.
// - One stream really stopped while the other went on, and came back: the corrections close
//   up the gap, and the two stay apart by its length until FFmpeg is restarted.
// Only the second leaves a trace in the `-progress` reports: for as long as the gap, the
// output's position (that of the stream furthest behind) stands still while its size grows.
// When the whole input stops, the size stands still as well.
//
// The evidence is in docs/4-reference/3-design-decisions.md. Anything unclear is not a
// desync: a needless restart interrupts a healthy output.

// The warnings come tens of times a second; after this long without one it is a new flood.
const FLOOD_QUIET_MS = 5_000;
// The flood must last, so a fault that passes by itself is left alone.
const FLOOD_MIN_MS = 15_000;
const FLOOD_MIN_COUNT = 100;
// The gap must end where the flood starts: one report (3 s) and some delay.
const GAP_TO_FLOOD_MS = 5_000;
// Reports come every 3 s and only whole intervals inside a gap count, so a gap measures up
// to two intervals short. It cannot measure much longer than it was.
const GAP_SHORT_BY_MS = 6_500;
// One interval alone can be media still in the muxer when the whole input stopped.
const GAP_MIN_MS = 5_000;
const GAP_LONG_BY_MS = 2_000;

export interface AvDesyncTracker {
  // The latest -progress report.
  report: { atMs: number; outTimeUs: number; totalSize: number } | null;
  // The latest time one stream stood still while data was still written.
  gap: { ms: number; lastAtMs: number; open: boolean } | null;
  flood: {
    startedAtMs: number;
    lastAtMs: number;
    count: number;
    // How far the timestamps jumped, and the gap (if any) just before.
    jumpMs: number;
    gapMs: number;
  } | null;
}

export function createAvDesyncTracker(): AvDesyncTracker {
  return { report: null, gap: null, flood: null };
}

export function noteOutputReport(
  t: AvDesyncTracker,
  atMs: number,
  outTimeUs: number,
  totalSize: number,
): void {
  const last = t.report;
  t.report = { atMs, outTimeUs, totalSize };
  if (!last) return;
  if (outTimeUs !== last.outTimeUs) {
    if (t.gap) t.gap.open = false;
    return;
  }
  if (totalSize <= last.totalSize) return;
  if (!t.gap?.open) t.gap = { ms: 0, lastAtMs: atMs, open: true };
  t.gap.ms += atMs - last.atMs;
  t.gap.lastAtMs = atMs;
}

// `line`: one FFmpeg warning; anything but a timestamp discontinuity is ignored.
export function noteDiscontinuity(
  t: AvDesyncTracker,
  atMs: number,
  line: string,
): void {
  const jumpUs = line.match(/timestamp discontinuity .*?\): (-?\d+)/i)?.[1];
  if (jumpUs === undefined) return;
  if (t.flood && atMs - t.flood.lastAtMs <= FLOOD_QUIET_MS) {
    t.flood.count++;
    t.flood.lastAtMs = atMs;
    return;
  }
  const gap = t.gap && atMs - t.gap.lastAtMs <= GAP_TO_FLOOD_MS ? t.gap : null;
  t.flood = {
    startedAtMs: atMs,
    lastAtMs: atMs,
    count: 1,
    jumpMs: Math.abs(Number(jumpUs)) / 1000,
    gapMs: gap?.ms ?? 0,
  };
}

// True once FFmpeg corrects timestamps on nearly every packet, harmless or not.
export function isTimestampFlood(t: AvDesyncTracker): boolean {
  return t.flood !== null && t.flood.count >= FLOOD_MIN_COUNT;
}

// How far apart audio and video are (ms) in an output that is certainly stuck out of sync,
// else null.
export function stuckDesyncMs(
  t: AvDesyncTracker,
  nowMs: number,
): number | null {
  const f = t.flood;
  if (!f || nowMs - f.lastAtMs > FLOOD_QUIET_MS) return null;
  if (nowMs - f.startedAtMs < FLOOD_MIN_MS || f.count < FLOOD_MIN_COUNT)
    return null;
  const matches =
    f.gapMs >= GAP_MIN_MS &&
    f.gapMs >= f.jumpMs - GAP_SHORT_BY_MS &&
    f.gapMs <= f.jumpMs + GAP_LONG_BY_MS;
  return matches ? f.jumpMs : null;
}
