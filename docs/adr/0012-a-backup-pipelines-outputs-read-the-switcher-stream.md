# A backup pipeline's outputs read the Switcher stream; the main input keeps the pipeline's own key

Status: accepted and implemented, 2026-12-23 ([#53](https://github.com/live-miracles/bunryu/issues/53)). Replaces [ADR 0009](0009-switch-inputs-by-republishing-onto-the-pipelines-own-key.md).

Since [ADR 0014](0014-goryu-is-the-only-srt-server.md) an SRT input's Switcher stream is on Goryu, not on SRS; where this record says SRS or a relay for SRT, read Goryu.

Amended 2026-12-29 (accepted and implemented): the Switcher has a third source, the pipeline's **video input**, a video from the server's media folder ([ADR 0016](0016-the-media-folder-is-the-list-of-videos.md)) read with `-re`, looped or played once. Only a pipeline with backup on has a video input, so a pipeline without a Switcher never gets one, and a video is one more input the same republish swaps in. While the video input is on air the automatic switch is paused, and at the end of a video played once the Switcher switches to the main input, or to the backup input when only that one is live. The [design decisions](../4-reference/3-design-decisions.md#a-video-from-the-server-as-the-switchers-third-input) have the trial behind it.

Amended 2026-12-30 (accepted and implemented): a video that crashes resumes where it stopped, and from the third failure in a row (and 6 s) gives way to a live input that can be read, looped or played once and whether or not the automatic switch is on. With none, it is played again from its start time.

With backup on, the main input is published to the pipeline's plain `<key>`, as with backup off, and the backup input to `back_<key>`. The **Switcher** stays one copy-mode FFmpeg Job per pipeline, but publishes the on-air input onto the **Switcher stream**, `swch_<key>` in the same `live` app, instead of onto the plain key. Outputs, shared encodes and the default preview read that stream, whichever input is on air. Input figures, probes, input recovery and the watchdogs follow the on-air input's own stream. With backup off there is no Switcher and everything reads the plain key as before.

The reason is the operator's side. Under 0009 turning backup on moved the main encoder to `main_<key>`, and an encoder left on the plain key was refused: a mistake that shows up just before an event. Now turning backup on only adds an encoder. It is not a reduction in complexity: the blocked plain key and the `main_` name go away, and in exchange the stream an encoder publishes and the stream the outputs read are two things, each watched for itself. 0009 rejected this design because every reader would have to know a second name; one function now answers which stream a pipeline's outputs read and whether it is ready, and no reader looks at the backup setting itself.

The Switcher stream sits in `live` next to the two inputs rather than in the reserved `internal` app. SRT into `live` is the path every encoder already uses, the `internal` app stays RTMP only for shared encodes, and the names a pipeline owns stay one key with a prefix (`back_`, `swch_`). A switch is the same republish onto one name that 0009 measured (60 SRT and 20 RTMP swaps, no reader lost), so no new switch test gates the change.

Considered and rejected: no Switcher, with each shared encode (and one copy encode for the copy outputs) restarted on the other input, which turns one restart per switch into one per encode; outputs reading the main input directly while it is on air, which restarts every output on every switch; and the Switcher stream in the `internal` app (`internal/<key>`, this ADR before the amendment), which would open that app to SRT for this alone.

Consequences:

- SRS's publish hook accepts `swch_<key>` only from loopback and only while the pipeline has backup on. A connection through the Goryu relay reaches SRS from loopback, so Goryu's `publish_hook` asks the app too, with the encoder's own address, and an outside one is refused there. A publisher on this host can still take it while no Switcher publishes it (as can a key holder through a Goryu without `publish_hook` support): the risk 0009 already accepted for the plain key. A key holder can already feed the pipeline.
- Outputs are not refused a Switcher stream. The dashboard's restream loop check knows the `swch_` name, so an output into its own pipeline's Switcher stream is marked as a loop. An output into another pipeline's Switcher stream is allowed as a deliberate setup: it and that Switcher compete for the name, whichever connects first wins and the other retries with its back-off.
- A failing Switcher no longer looks like a disconnected input. The input stays live and the pipeline has an error of its own.
- A switch no longer makes the input lifecycle see a gap, so the 10 s hold of 0009 is not needed.
- Turning backup on or off still needs the outputs stopped, because the stream they read changes. The main encoder stays connected.
