import type { InputProtocol } from "../services/inputState.ts";
import type { ProbeResult } from "../services/mediaProbe.ts";

// The part of a probe that running outputs depend on, as one comparable string: what a
// copy output writes into its codec headers once, at start (video codec, profile, level
// and size; each audio track's codec, profile, sample rate and channels). A change in any
// of it leaves a running output with a stale header, which a receiver that trusts the
// header can fail on (an encoder switching Main to High, or to a higher level). Frame rate
// and bitrate are no part of a header (see the frame-rate alert); track tags and PIDs
// neither. Identical tracks are shown once, so ten like tracks stay one short phrase.
export function inputFormatOf(result: ProbeResult): string {
  const v = result.video;
  const video = v
    ? [v.codec, v.profile, v.level, `${v.width}x${v.height}`]
        .filter(Boolean)
        .join(" ")
    : "no video";
  const tracks = result.audioTracks.map((a) =>
    [
      a.codec,
      a.profile,
      a.sampleRate ? `${a.sampleRate} Hz` : "",
      a.channels ? `${a.channels}ch` : "",
    ]
      .filter(Boolean)
      .join(" "),
  );
  const n = tracks.length;
  const distinct = [...new Set(tracks)];
  const detail =
    n === 0
      ? ""
      : ` (${distinct.length === 1 ? distinct[0] : tracks.join("; ")})`;
  return `${video}, ${n} audio track${n === 1 ? "" : "s"}${detail}`;
}

// What of an input decides whether outputs that run on it can follow a swap to another one: how
// it publishes and the format its outputs' headers depend on. A field is null while it is not
// known (nothing probed yet), and what is not known does not differ.
export interface InputShape {
  protocol: InputProtocol | null;
  format: string | null;
}

// How two inputs differ in a way that restarts the outputs, one phrase for each difference
// ("protocol (rtmp vs srt)"); empty when nothing known differs. The one comparison behind the
// confirmation of a switch, the automatic switch's refusal and the advice in the health snapshot.
export function inputDifferences(a: InputShape, b: InputShape): string[] {
  const differences: string[] = [];
  if (a.protocol && b.protocol && a.protocol !== b.protocol) {
    differences.push(`protocol (${a.protocol} vs ${b.protocol})`);
  }
  if (a.format && b.format && a.format !== b.format) {
    differences.push(`format (${a.format} vs ${b.format})`);
  }
  return differences;
}
