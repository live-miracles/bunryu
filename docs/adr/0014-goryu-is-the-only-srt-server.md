# Goryu is the only SRT server

Status: accepted and implemented, 2026-12-24 ([#62](https://github.com/live-miracles/bunryu/issues/62))

Goryu accepts every SRT encoder, bonded or plain, on `10081` and serves the streams to this host's readers on a loopback port (`10008`). SRS handles RTMP only: it has no SRT server, and port `10080` is gone. Before, Goryu published each stream on into SRS and the readers pulled it from there.

The second SRT server cost about 200 ms and CPU on every SRT input and had failures of its own (SRS refusing a stream Goryu held, Goryu retrying SRS, SRS accepting an SRT stream and serving it to nobody), and it left the operator two public SRT ports of which only one gave link statistics. The price is that Goryu is now a media server: it fans out to many readers and has to keep a slow one from hurting the others.

Three rules follow from having one server per protocol:

- **Each protocol's own server decides** whether an input is live, who publishes it and who reads it: SRS for RTMP, Goryu for SRT. A shared encode of an SRT input needs both, because it publishes its result to SRS over RTMP.
- **A server that cannot be read changes nothing.** The last known state stands and nothing is restarted, so a monitoring failure is not an outage, and one server being down leaves the other's inputs alone.
- **After 10 s unreadable, a server no longer holds its keys.** (To be replaced by the input type, [ADR 0015](0015-the-input-type-decides-which-stream-is-read.md).) An encoder can then move to the other protocol with the same key. Shorter than that, one failed status read would let a stray second encoder take the air. With nothing live on the other server, the last known state stands however long it lasts.

Considered and rejected: keeping SRS's SRT port as a fallback for when Goryu is down (a second path to keep working and to document, without statistics; RTMP is the fallback), a setting to choose the old path (two paths to test), serving readers on `10080` (a saved output still pointing there would attach as a reader and look connected), and Goryu taking over RTMP too (see [the design decision](../4-reference/3-design-decisions.md#dont-build-our-own-media-server)).

Consequences: the [limits an operator sees](../3-operations/5-known-issues.md), and one upgrade step, moving encoders and SRT destinations to `10081` ([Native install](../1-getting-started/3-install.md#upgrade-from-the-srs-srt-port-10080)).
