import type { InputPublishUrls, PipelineInput } from "../../public/ts/types.ts";

// The publish URLs of a pipeline's inputs, for a fixture whose test does not read them.
const blank: InputPublishUrls = {
  rtmpPublishUrl: "",
  srtPublishUrl: "",
  rtmpPublishUrlLocal: "",
  srtPublishUrlLocal: "",
};
export const noInputUrls: Record<PipelineInput, InputPublishUrls> = {
  main: blank,
  backup: blank,
};
