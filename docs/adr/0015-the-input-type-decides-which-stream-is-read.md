# The input type decides which stream is read

Status: accepted, not implemented yet, 2026-12-24 ([#68](https://github.com/live-miracles/bunryu/issues/68)). Replaces the 10 s key hold of [ADR 0014](0014-goryu-is-the-only-srt-server.md).

Each input, main and backup, has an **input type**, SRT or RTMP, that the operator sets. It alone decides which server the app asks about the input and which stream its readers pull. An encoder with a valid key is accepted over either protocol; one on the other protocol is an ignored publisher, which the dashboard shows and nothing reads.

Before, the protocol was worked out from whichever encoder was live. With one server per protocol (ADR 0014) that took rules that depend on timing: the protocol seen first stays, a server that cannot be read holds its keys for 10 s, RTMP wins a tie, and a publish is refused for what is live on the other server. A setting replaces them all, in the code that decides whether outputs run. It fits how the server is used: the protocol is chosen before an event and not changed during one.

Considered and rejected:

- **An "auto" type beside the two.** It keeps every rule above and adds the setting.
- **Refusing an encoder on the other protocol.** It needs a check in both publish hooks, and the encoder's operator sees only a failed connection. Accepted and ignored, it cannot disturb the stream on air, and the dashboard can say what is wrong.
- **Falling back to the other type when the selected one is down.** The timing rules again. A backup input is the way to survive losing a protocol.
- **One type per pipeline.** It would remove one restart path (a switch between types), but also the only setup that survives losing one of the two servers: SRT on one input and RTMP on the other.

Consequences:

- An encoder on the wrong protocol looks connected on its own side while nothing is on air. The dashboard must show it as an error.
- Moving a pipeline to the other protocol means stopping its outputs and changing the type, not only the encoder.
- A switch between inputs of different types restarts the running outputs, as before.
