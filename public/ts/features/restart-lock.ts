// A Restart button stays disabled for this long after a restart from this page: the same 5 s
// the server refuses a second shared encode restart.
export const RESTART_LOCKOUT_MS = 5000;
const restartedAt = new Map<string, number>();

// The key of a pipeline's Switcher; a shared encode's key is its own id.
export const switcherRestartKey = (pipelineId: string): string =>
  `switcher:${pipelineId}`;

export function noteRestart(key: string): void {
  restartedAt.set(key, Date.now());
}

export function restartLocked(key: string): boolean {
  return Date.now() - (restartedAt.get(key) ?? -Infinity) < RESTART_LOCKOUT_MS;
}
