// What SRS 7 makes of each SRT stream id, for the server's parser (src/utils/srtStreamId.ts)
// and the dashboard's copy (public/ts/core/srt.ts): both are run over this table.
export const SRT_STREAM_IDS: {
  id: string;
  resource: string | null;
  publish: boolean;
}[] = (
  [
    // A plain id publishes (srs.conf `default_mode publish`), under `live` unless it names an app.
    ["key01", "live/key01", true],
    ["live/key01", "live/key01", true],
    ["key01?token=x", "live/key01", true],
    ["internal/x", "internal/x", true],
    // A slash anywhere ends the app, so what is before it is not `live`.
    ["key01?x=a/b", "key01?x=a/b", true],
    ["live%2Fkey01", "live/key01", true],
    // "#!::": only m=publish publishes; parameters in any order.
    ["#!::r=live/key01,m=publish", "live/key01", true],
    ["#!::m=PUBLISH,r=live/key01", "live/key01", true],
    ["#!::r=live/key01", "live/key01", false],
    ["#!::r=live/key01,m=request", "live/key01", false],
    ["#!::r=live/key01,m=publish,m=request", "live/key01", false],
    ["#!::r=live/key01,m=push", null, false],
    ["#!::r=key01,m=publish", "live/key01", true],
    ["#!::r=live/key01?token=x,m=publish", "live/key01", true],
    ["#!::h=live/key01,m=publish", "live/key01", true],
    ["#!::h=vhost.example/live/key01,m=publish", "live/key01", true],
    ["#!::h=encoder.example,r=live/key01,m=publish", "live/key01", true],
    ["#!::u=bridge;r=live/key01&m=publish", "live/key01", true],
    ["#!::r=live/key01&&m=publish", "live/key01", true],
    ["#!::r=live/key01?m=publish", "live/key01", true],
    ["#!::r=key01,m=publish,u=a/b", "key01?u=a/b", true],
    ["#!::r=/live/key01,m=publish", "/live/key01", true],
    ["%23%21%3A%3Ar%3Dlive%2Fkey01%2Cm%3Dpublish", "live/key01", true],
    // Names nothing.
    ["", null, false],
    ["#!::m=publish", null, false],
    ["#!::h=encoder.example,m=publish", null, false],
  ] as const
).map(([id, resource, publish]) => ({ id, resource, publish }));
