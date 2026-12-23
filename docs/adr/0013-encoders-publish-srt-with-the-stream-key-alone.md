# Encoders publish SRT with the stream key alone

Status: accepted, 2026-12-23 ([#13](https://github.com/live-miracles/bunryu/issues/13))

An encoder's SRT stream ID is the pipeline's stream key, or `back_<key>`: the same name it uses as its RTMP key. Some encoders do not accept `#`, `!`, `:` or `,` in that field, which `#!::r=live/<key>,m=publish` needs. `srs.conf` sets `default_mode publish;` in `srt_server` (SRS 7, [ossrs/srs#4598](https://github.com/ossrs/srs/pull/4598)), and SRS puts an ID without an app under `live`.

It is always on and the one documented format: no setting and no opt-in. Goryu's [publish hook](../4-reference/1-api.md) accepts only the plain name and refuses every other form, `#!::...` and `live/<key>` included. SRS itself still accepts `#!::` on its own SRT port, Bunryu's own pulls use it (`m=request`), and a destination may be written with any of these forms, so whatever reads a stream ID (restream loop detection, relay session matching) reads them all.

Considered and rejected: an opt-in setting beside the `#!::` format, which keeps two formats to document, test and support.

Consequences: an encoder set up with `#!::r=live/<key>,m=publish` is refused by the relay until its stream ID is edited, so changing the format again means editing every encoder. Going back to SRS 6, which takes an ID without `m=publish` as a play request, breaks plain IDs.
