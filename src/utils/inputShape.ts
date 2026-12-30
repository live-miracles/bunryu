import { interlacedScan, type ProbeResult } from "../services/mediaProbe.ts";
import type { InputProtocol } from "../types.ts";
import type { AudioTrackInfo, SrsStreamVideo } from "./srs.ts";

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
// it is read and the format its outputs' headers depend on. The format is null while it is not
// known (nothing probed yet), and what is not known does not differ.
export interface InputShape {
  protocol: InputProtocol;
  format: string | null;
}

// How two inputs differ in a way that restarts the outputs, one phrase for each difference
// ("protocol (rtmp vs srt)"); empty when nothing known differs. The one comparison behind the
// confirmation of a switch, the automatic switch's notice of a restart and the advice in the health snapshot.
export function inputDifferences(a: InputShape, b: InputShape): string[] {
  const differences: string[] = [];
  if (a.protocol !== b.protocol) {
    differences.push(`protocol (${a.protocol} vs ${b.protocol})`);
  }
  if (a.format && b.format && a.format !== b.format) {
    differences.push(`format (${a.format} vs ${b.format})`);
  }
  return differences;
}

// How a video from the media folder differs from a live input in what copy readers depend on,
// one phrase for each difference named ("frame rate (50 vs 25 fps)"); empty when nothing
// known differs. The video input is not converted (ADR 0012), so the operator uploads it in
// the input's exact format and this says what is off. Whatever makes inputFormatOf differ is
// always named, since that restarts the outputs (InputLifecycle.noteProbe). Wider on purpose:
// frame rate and interlacing do not break a header, but a player shows a video at another rate
// or scan as a jump. Protocol is no part of it: a file has none. `a` is the input played now.
export function formatDifferences(a: ProbeResult, b: ProbeResult): string[] {
  const differences: string[] = [];
  const differ = (name: string, x: string, y: string) => {
    if (x && y && x !== y) differences.push(`${name} (${x} vs ${y})`);
  };
  const va = a.video;
  const vb = b.video;
  if (va && vb) {
    differ("video codec", va.codec, vb.codec);
    differ("profile", va.profile, vb.profile);
    differ("level", va.level, vb.level);
    differ(
      "resolution",
      `${va.width}x${va.height}`,
      `${vb.width}x${vb.height}`,
    );
    if (va.fps && vb.fps && Math.abs(va.fps - vb.fps) >= 0.01)
      differences.push(
        `frame rate (${fpsText(va.fps)} vs ${fpsText(vb.fps)} fps)`,
      );
    differ("interlacing", scanOf(va), scanOf(vb));
  } else if (!va !== !vb) {
    differ("video", va ? "yes" : "none", vb ? "yes" : "none");
  }
  // Track by track: the first track that differs names each property.
  const count = Math.min(a.audioTracks.length, b.audioTracks.length);
  for (const [name, of] of [
    ["audio codec", (t: AudioTrackInfo) => t.codec],
    ["audio profile", (t: AudioTrackInfo) => t.profile],
    [
      "sample rate",
      (t: AudioTrackInfo) => (t.sampleRate ? `${t.sampleRate} Hz` : ""),
    ],
    ["channels", (t: AudioTrackInfo) => (t.channels ? String(t.channels) : "")],
  ] as const) {
    for (let i = 0; i < count; i++) {
      const x = of(a.audioTracks[i]);
      const y = of(b.audioTracks[i]);
      if (x && y && x !== y) {
        differ(name, x, y);
        break;
      }
    }
  }
  differ(
    "audio tracks",
    String(a.audioTracks.length),
    String(b.audioTracks.length),
  );
  // A property only one of the two probes has is no difference above, but restarts all the same.
  if (differences.length === 0)
    differ("format", inputFormatOf(a), inputFormatOf(b));
  return differences;
}

const fpsText = (fps: number): string =>
  Number.isInteger(fps) ? String(fps) : fps.toFixed(2);

const scanOf = (video: SrsStreamVideo): string =>
  interlacedScan(video) ? "interlaced" : "progressive";
