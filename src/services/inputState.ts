import { createPipelineMaps } from "../utils/pipelineMaps.ts";
import { rtmpPullUrl, srtPullUrl } from "../utils/srs.ts";

export type InputProtocol = "srt" | "rtmp";

// 4K UHD is 3840x2160; check against the larger dimension so a portrait/rotated
// 4K source (e.g. 2160x3840) is still caught.
const HIGH_RES_MIN_DIMENSION = 3840;

export interface InputState {
  // Whether the status of the server that carries this protocol's inputs could be read: SRS
  // for RTMP, Goryu for SRT.
  setReadable(protocol: InputProtocol, readable: boolean): void;
  isReadable(protocol: InputProtocol): boolean;
  setPipelineState(
    pipelineId: number,
    live: boolean,
    protocol: InputProtocol | null,
  ): void;
  setInputResolution(
    pipelineId: number,
    width: number | null,
    height: number | null,
  ): void;
  clearPipeline(pipelineId: number): void;
  // Forget every pipeline that is not in the set (the ones that were deleted).
  keepOnly(activePipelineIds: Set<number>): void;
  isLive(pipelineId: number): boolean;
  // Live, and the server that carries it can be read.
  isReady(pipelineId: number): boolean;
  getProtocol(pipelineId: number): InputProtocol | null;
  isHighRes(pipelineId: number): boolean;
}

export function inputPullUrl(
  streamKey: string,
  protocol: InputProtocol | null,
): string {
  return protocol === "srt" ? srtPullUrl(streamKey) : rtmpPullUrl(streamKey);
}

export function createInputState(): InputState {
  const readable: Record<InputProtocol, boolean> = { rtmp: false, srt: false };
  // Every per-pipeline map comes from here, so keepOnly forgets a deleted pipeline in all.
  const pipelineMaps = createPipelineMaps();
  const liveInputs = pipelineMaps.map<boolean>();
  const inputProtocols = pipelineMaps.map<InputProtocol>();
  const inputResolutions = pipelineMaps.map<{
    width: number;
    height: number;
  }>();

  return {
    setReadable(protocol: InputProtocol, value: boolean): void {
      readable[protocol] = value;
    },

    isReadable: (protocol: InputProtocol): boolean => readable[protocol],

    setPipelineState(
      pipelineId: number,
      live: boolean,
      protocol: InputProtocol | null,
    ): void {
      liveInputs.set(pipelineId, live);
      if (protocol) {
        inputProtocols.set(pipelineId, protocol);
      } else {
        inputProtocols.delete(pipelineId);
      }
    },

    setInputResolution(
      pipelineId: number,
      width: number | null,
      height: number | null,
    ): void {
      if (width && height && width > 0 && height > 0) {
        inputResolutions.set(pipelineId, { width, height });
      } else {
        inputResolutions.delete(pipelineId);
      }
    },

    clearPipeline(pipelineId: number): void {
      liveInputs.delete(pipelineId);
      inputProtocols.delete(pipelineId);
      inputResolutions.delete(pipelineId);
    },

    keepOnly: pipelineMaps.keepOnly,

    isLive(pipelineId: number): boolean {
      return liveInputs.get(pipelineId) ?? false;
    },

    isReady(pipelineId: number): boolean {
      const protocol = inputProtocols.get(pipelineId);
      return (
        protocol !== undefined &&
        readable[protocol] &&
        (liveInputs.get(pipelineId) ?? false)
      );
    },

    getProtocol(pipelineId: number): InputProtocol | null {
      return inputProtocols.get(pipelineId) ?? null;
    },

    isHighRes(pipelineId: number): boolean {
      const res = inputResolutions.get(pipelineId);
      return !!res && Math.max(res.width, res.height) >= HIGH_RES_MIN_DIMENSION;
    },
  };
}
