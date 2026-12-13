import { kickSrsClientsByStreams } from "./srs.ts";

// Disconnects SRS clients on "app/stream" names, bounded so that nothing a caller or a
// network client does can pile up work against SRS's client list.
//
// A rejected publisher that keeps retrying (misconfigured or stale encoder) can hit
// on_publish far faster than any real publish/kick cycle needs — seen in production hitting
// 10-40ms retry intervals indefinitely. Without a bound, every rejection fires its own sweep
// against SRS's client-list API, and those sweeps pile up faster than they resolve. So a kick
// is made once per app/stream pair per window, and the whole map is cleared each window so
// it can't grow unbounded under a flood of distinct (attacker-controlled) stream names.
export const KICK_COOLDOWN_MS = 5000;
// Anyone can send such a flood over public RTMP, and every sweep lists all of SRS's
// clients, so only one sweep runs at a time: the names asked for meanwhile wait and share
// the next one. A name beyond this many waiting is not kicked; a publisher on it is refused
// anyway and kicked on a later attempt.
export const MAX_WAITING_KICKS = 1000;

// Asks for one stream's clients to be disconnected. Returns at once; the sweep runs after.
export type KickStream = (app: string, stream: string) => void;

export function createBoundedKicker(
  // Disconnects SRS clients on the given "app/stream" names; tests pass a fake.
  kick: (
    streams: ReadonlySet<string>,
  ) => Promise<void> = kickSrsClientsByStreams,
): KickStream {
  let recentlyKicked = new Set<string>();
  let waitingKicks = new Set<string>();
  let sweeping = false;
  setInterval(() => {
    recentlyKicked = new Set();
  }, KICK_COOLDOWN_MS).unref();

  // One sweep at a time (MAX_WAITING_KICKS), so a failure is logged once per sweep.
  const sweepKicks = async (): Promise<void> => {
    sweeping = true;
    while (waitingKicks.size > 0) {
      const batch = waitingKicks;
      waitingKicks = new Set();
      await kick(batch).catch((err: unknown) => {
        console.warn(
          `[srs] kicking ${[...batch].slice(0, 3).join(", ")}${batch.size > 3 ? ` and ${batch.size - 3} more` : ""} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    sweeping = false;
  };

  return (hookApp, stream) => {
    const kickKey = `${hookApp}/${stream}`;
    if (recentlyKicked.has(kickKey)) return;
    recentlyKicked.add(kickKey);
    if (waitingKicks.size < MAX_WAITING_KICKS) waitingKicks.add(kickKey);
    if (!sweeping) void sweepKicks();
  };
}
