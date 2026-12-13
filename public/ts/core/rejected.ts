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
  unrecognized:
    "Stream name is empty or not a stream key (e.g. a typo or a missing keyNN_ prefix)",
  "backup-off":
    "Backup is off for this pipeline: publish to its plain key, not to _main or _backup",
  "backup-on":
    "Backup is on for this pipeline: publish to its _main or _backup key, not to the plain key",
};

// Plain text (callers escape it): why SRS refused the attempt.
export function rejectedWhy(r: RejectedPublish): string {
  const keyWhy = KEY_WHY[r.reason];
  return r.kind === "play"
    ? `SRS treated this as a play request, and plays from outside are refused. If this is an encoder, its SRT stream id is probably missing m=publish (e.g. #!::r=live/keyNN_...,m=publish). ${keyWhy}`
    : keyWhy;
}
