# Media

The **Media** button in the top bar opens the videos stored on the server. They are the files in
one folder, `media/` beside the database: `/var/lib/bunryu/media` on a native install,
`/data/media` in Docker. That folder is the whole list, so a file you put there or remove by
other means shows the next time the page is read
([why](../adr/0016-the-media-folder-is-the-list-of-videos.md)).

Videos are `.ts`, `.mp4`, `.mov` and `.mkv` files. Any other file is listed as **not a video**,
and a video that cannot be read as one as **unreadable** (hover for the reason). Files whose
name starts with a dot are not listed, and neither are symlinks and folders: a symlink could
point anywhere on the server, so copy the file itself into the folder.

The table shows each file's size, length, video and audio format, date and the pipelines that use it. A file
being recorded has a **Recording** badge.

## Video input

A pipeline with backup on can put one of these videos on air in place of its live input, looped
or played once: choose it in the pipeline's **Edit** dialog, see
[Video input](1-publishing.md#video-input). A pipeline that has chosen a video is listed in its
row. For the outputs to keep running through the switch, export the video in the format of the
pipeline's encoder (codec, profile, level, resolution, frame rate, audio profile, sample rate and channels); the
Video tab says when it differs. A video on air that leaves the folder by other means (over SSH)
is taken off air within about 10 s and a live input goes back on air
([details](1-publishing.md#video-input)).

## Actions

- **Upload** one video. The browser sends it in 32 MB pieces, so it passes through a
  [Cloudflare Tunnel](../3-operations/2-remote-access.md), and retries a piece that fails. Keep
  the page open until it ends: an upload cannot be continued after the page is closed or the
  server restarts, and what the server has of it is removed about an hour later. A name already on the server is refused, so delete or rename that file first.
  Uploads are also refused while the disk is 95% full or more.
- **Download**, except while the file is being recorded.
- **Rename**. A video keeps a video extension, and pipelines that use it follow the new name.
- **Delete**. A file that is on air or being recorded can be neither renamed nor deleted: the
  refusal names the pipeline it is on air in, or says that it is being recorded. Deleting a video that a
  pipeline has chosen but not on air leaves that pipeline with "Video missing".
- **Preview** plays the video in real time from the start, or from the time in **Start at**
  (`hh:mm:ss`). It is the [pipeline preview](../4-reference/3-design-decisions.md#preview-copies-the-video-only-audio-is-encoded):
  there is no seek bar, and a video codec the browser cannot decode (such as HEVC in some
  browsers) shows a message.

## Copy files over SSH

For a large file, or a slow browser connection, copy it to the server yourself. Write it under a
name that starts with a dot and rename it when the copy is complete, so a half-copied file is
never offered. Do not end that name in `.part`: the server takes such a file for an
abandoned upload and removes it.

```bash
scp show.mp4 you@server:/tmp/show.mp4
ssh you@server
sudo install -o bunryu -g bunryu -m 640 /tmp/show.mp4 /var/lib/bunryu/media/.show.mp4.tmp
sudo mv /var/lib/bunryu/media/.show.mp4.tmp /var/lib/bunryu/media/show.mp4
```

In Docker, copy into the volume the same way:

```bash
docker cp show.mp4 bunryu:/data/media/.show.mp4.tmp
docker exec bunryu mv /data/media/.show.mp4.tmp /data/media/show.mp4
```

A file renamed or deleted this way is not followed: a pipeline that used it no longer finds it.
The media folder fills the same disk as the database, so watch the
[disk alert](../3-operations/4-reliability.md#host-resource-alerts).
