# The media folder is the list of videos

Status: accepted, 2026-12-29. The folder and the media page are implemented; recording and the video input are not yet.

Videos are files in one fixed folder, `media/` next to the database (the volume in Docker), and the folder alone is the list. There is no database table of videos: the media page lists the folder when it is asked, a video's format comes from an ffprobe cached in memory under its name, size and modification time, and a pipeline's video input refers to its video by file name. Recordings are written into the same folder, so a recording can be played as a video input like an upload.

The reason is that the dashboard is not the only way in. An operator can copy, rename, overwrite or delete files over SSH, and a table would drift from the disk and need a reconcile that decides which side is right. With the folder as the list, the next listing is correct by construction: a new file appears, a deleted one is gone, and a changed size or modification time means a fresh probe. Nothing on the server watches for SSH, and there is no SSH-specific code. The [design decisions](../4-reference/3-design-decisions.md#videos-recordings-and-the-media-page) have the details and the trial of the video input.

The rules that follow from it:

- The types are `.ts`, `.mp4`, `.mov` and `.mkv`; any other file is listed as "not a video". Files whose name starts with a dot are hidden: the dashboard uploads into a `.part` file and renames it when it is complete, and the docs advise the same over SSH (copy to a dotfile, then `mv`), so a half-copied file is never offered.
- A rename through the dashboard updates the pipelines that use the video. A rename or delete is refused while the video is on air or being recorded. A video renamed or deleted outside the dashboard leaves its pipeline showing "video missing", and a switch to it is refused.
- Probes are taken on demand (a listing, a choice, a switch), never on a timer, as for live inputs. Before a switch the file is checked again, so a file overwritten under the same name is compared by its new format.

Considered and rejected:

- **A table of videos with ids.** It keeps references stable across a rename, but drifts from the disk as soon as someone uses SSH, and then needs a reconcile pass and rules for every disagreement.
- **A configurable folder.** A setting no one needs yet; a bind mount or a symlink moves it to another disk.
- **Watching the folder (inotify).** Another long-running part to keep alive for a page that lists on request; at tens of files a listing is cheap.
- **Probes stored in the database.** The cache key already tells a stale probe from a fresh one, and a restart costs one ffprobe per file at the next listing.

Consequences:

- The file name is the video's identity. A copied configuration carries the name, not the file, so the other server shows "video missing" until the file is copied too.
- After a restart the first listing probes every video again.
- Recording stops, and uploads are refused, at 95% disk use, so a full media folder never stops the database or the outputs.
