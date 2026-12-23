import type { RejectedPublish } from "../types.ts";

const LOOPBACK_IP = /^(127\.|::1$|::ffff:127\.)/;

// Plain text (callers escape it): where the refused attempt came from. Direct SRT
// from loopback is Goryu forwarding its remote encoders.
export function rejectedVia(r: RejectedPublish): string {
  if (r.protocol === "srt") {
    return r.ip && !LOOPBACK_IP.test(r.ip)
      ? `SRT from ${r.ip}`
      : "SRT (via relay)";
  }
  return `RTMP${r.ip ? ` from ${r.ip}` : ""}`;
}

const KEY_WHY: Record<RejectedPublish["reason"], string> = {
  assigned: "The key is assigned to a pipeline",
  unknown:
    "Key not recognized (wrong secret, or the key was regenerated or its pipeline deleted)",
  unrecognized: "Stream name is not a stream key (a typo, or a key cut short)",
  "backup-off":
    "Backup is off for this pipeline: publish to its normal key, not to back_…",
  switcher:
    "swch_… is reserved for this server’s Switcher: publish to the pipeline’s normal key, or back_… for its backup input",
};

const SRT_ID_HINT =
  "An encoder's SRT stream ID is the stream key alone, not #!::r=live/<key>,m=publish.";

// Plain text (callers escape it): why the attempt was refused, by SRS or at the relay.
export function rejectedWhy(r: RejectedPublish): string {
  const keyWhy = KEY_WHY[r.reason];
  if (r.kind === "play")
    return `This was taken as a play request, not a publish, and plays from outside are refused. ${SRT_ID_HINT} ${keyWhy}`;
  return r.protocol === "srt" && r.reason === "unrecognized"
    ? `${keyWhy}. ${SRT_ID_HINT}`
    : keyWhy;
}
