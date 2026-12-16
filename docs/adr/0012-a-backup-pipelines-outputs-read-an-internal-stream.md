# A backup pipeline's outputs read an internal stream; the main input keeps the pipeline's own key

Status: accepted, 2026-12-16, not implemented yet. Replaces [ADR 0009](0009-switch-inputs-by-republishing-onto-the-pipelines-own-key.md), which describes the code until then. It depends on its first step, a switch test: if readers are lost more often than with 0009 (60 SRT and 20 RTMP swaps lost none), 0009 stays.

With backup on, the main input is published to the pipeline's plain `<key>`, as with backup off, and the backup input to `back_<key>`. The **Switcher** stays one copy-mode FFmpeg Job per pipeline, but publishes the on-air input onto a stream in SRS's reserved `internal` app instead of onto the plain key. Outputs and shared encodes read that stream, whichever input is on air. Input recovery and the watchdogs follow the on-air input's own stream. With backup off there is no Switcher and everything reads the plain key as before.

The reason is the operator's side. Under 0009 turning backup on moved the main encoder to `main_<key>`, and an encoder left on the plain key was refused: a mistake that shows up just before an event. Now turning backup on only adds an encoder. It is not a reduction in complexity: the blocked plain key and the `main_` name go away, and in exchange the stream an encoder publishes and the stream the outputs read are two things, each watched for itself. 0009 rejected this design because every reader would have to know a second name; one function now answers which stream a pipeline's outputs read and whether it is ready, and no reader looks at the backup setting itself.

Considered and rejected: no Switcher, with each shared encode (and one copy encode for the copy outputs) restarted on the other input, which turns one restart per switch into one per encode; and outputs reading the main input directly while it is on air, which restarts every output on every switch.

Consequences:

- A connection through the Goryu relay reaches SRS from loopback, so loopback does not prove a publisher is ours. The internal app now takes SRT, so the Switcher's stream is named by the pipeline's key (`internal/<key>`), not by its id like a shared encode's (RTMP only, which the relay cannot reach): an id can be guessed by anyone with the SRT passphrase, while a key holder can already feed the pipeline. Through the relay a key holder could still take the stream while no Switcher publishes it, the risk 0009 already accepted for the plain key. Outputs must be refused the internal app over SRT as they are over RTMP.
- A failing Switcher no longer looks like a disconnected input. The input stays live and the pipeline has an error of its own.
- Turning backup on or off still needs the outputs stopped, because the stream they read changes. The main encoder stays connected.
