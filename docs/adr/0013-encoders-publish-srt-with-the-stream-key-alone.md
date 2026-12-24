# Encoders publish SRT with the stream key alone

Status: accepted, 2026-12-23 ([#13](https://github.com/live-miracles/bunryu/issues/13))

An encoder's SRT stream ID is the pipeline's stream key, or `back_<key>`: the same name it uses as its RTMP key. Some encoders do not accept `#`, `!`, `:` or `,` in that field, which `#!::r=live/<key>,m=publish` needs.

It is always on and the one documented format: no setting and no opt-in. Goryu's [publish hook](../4-reference/1-api.md) accepts only the plain name and refuses every other form, `#!::...` and `live/<key>` included. A destination may be written with those forms for another SRT server; restream loop detection takes the whole ID as the name, since this server accepts no other form. ([ADR 0014](0014-goryu-is-the-only-srt-server.md) removed SRS's SRT server, which took plain IDs through `default_mode publish`.)

Considered and rejected: an opt-in setting beside the `#!::` format, which keeps two formats to document, test and support.

Consequences: an encoder set up with `#!::r=live/<key>,m=publish` is refused by the SRT server until its stream ID is edited, so changing the format again means editing every encoder.
