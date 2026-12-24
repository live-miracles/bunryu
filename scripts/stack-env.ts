// The isolated test stack's ports and work directory, in one place. scripts/test-stack.sh, the
// scenario scripts (test-faults.mjs, test-switch.mjs), the CDP client and the
// review-dashboard-messages tools all read them here.
//
// PORT_OFFSET (default 0) moves every port and names another default WORK, so two stacks run side
// by side. Only a multiple of 1000 up to 12000: no two stacks share a port then.
// `node scripts/stack-env.ts` prints them as shell assignments, for test-stack.sh.
import fs from "node:fs";
import path from "node:path";

const offset = Number(process.env.PORT_OFFSET || 0);
if (!Number.isInteger(offset / 1000) || offset < 0 || offset > 12_000)
  throw new Error(
    `PORT_OFFSET must be a multiple of 1000 from 0 to 12000, got "${process.env.PORT_OFFSET}"`,
  );

export const PORTS = {
  APP_PORT: 18080 + offset,
  HOOK_PORT: 18082 + offset,
  RTMP_PORT: 31935 + offset,
  API_PORT: 31985 + offset,
  SRT_PORT: 31080 + offset,
  SRT_READER_PORT: 31008 + offset,
  GORYU_STATUS_PORT: 31088 + offset,
  CDP_PORT: 9333 + offset,
};

// What only some scripts open: the destinations of test-faults.mjs (destination N is on
// DEST_PORT_BASE + N, and an SRT one's unused RTMP listener 100 higher) and the proxy of
// skills/review-dashboard-messages.
export const DEST_PORT_BASE = 31950 + offset;
export const REVIEW_PROXY_PORT = 18090 + offset;

export const WORK =
  process.env.WORK ||
  path.join(
    process.env.TMPDIR || "/tmp",
    offset === 0 ? "bunryu-ui" : `bunryu-ui-${offset}`,
  );

// The passphrase of the stack's Goryu, which a reset in the Settings changes.
export function srtPassphrase(): string {
  const config = JSON.parse(
    fs.readFileSync(path.join(WORK, "goryu.json"), "utf8"),
  ) as { passphrase: string };
  return config.passphrase;
}

if (import.meta.main) {
  for (const [name, port] of Object.entries(PORTS))
    console.log(`${name}=${port}`);
  console.log(`WORK='${WORK.replaceAll("'", `'\\''`)}'`);
}
