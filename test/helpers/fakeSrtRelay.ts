import type {
  SrtReader,
  SrtRelayInputStatus,
  SrtRelayService,
  SrtRelayStreamStatus,
} from "../../src/services/srtRelay.ts";

// Goryu's status as the Job runner reads it: one bonded encoder on every stream, or an error.
export function fakeSrtRelay({
  error = null,
  readers = [],
}: {
  error?: string | null;
  readers?: SrtReader[];
} = {}): Pick<
  SrtRelayService,
  "refresh" | "getStats" | "getStreamStatus" | "getPublisher" | "getReaders"
> {
  return {
    refresh: async () => {},
    getStats: () => ({
      status: error === null ? "running" : "failed",
      pid: null,
      startedAtMs: null,
      lastError: error,
      port: 10081,
    }),
    getStreamStatus: () =>
      ({
        inputActive: error === null,
        lastInputPacketAt: Date.now(),
        input: { bonded: true, legs: [{}, {}] } as SrtRelayInputStatus,
      }) as SrtRelayStreamStatus,
    getPublisher: () =>
      error === null ? { id: "srt-1", sinceMs: 0, recvKbps: 6012.4 } : null,
    getReaders: () => (error === null ? readers : []),
  };
}
