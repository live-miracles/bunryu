// What SRS makes of an SRT stream id, for the hook that answers for it before SRS sees the
// stream (the Goryu publish hook). Mirrors srs_srt_streamid_info of the pinned SRS 7.0:
// `#!::` and then k=v pairs split on `,` `&` `;` `=` `?`, in any order, the last one winning.
// `r` is app/stream and `h` is its older spelling.

// SRS's srt_server default_app, which srs.conf leaves unset: the app of an id that names none.
const DEFAULT_APP = "live";

export interface SrtResource {
  app: string;
  stream: string;
  // Only m=publish publishes; SRS takes anything else as a play request.
  publish: boolean;
}

// The app and stream an SRT stream id names, or null when it names none this way (a plain
// id, which is a play request to SRS too while srt_server default_mode is unset).
export function parseSrtStreamId(streamId: string): SrtResource | null {
  if (!streamId.startsWith("#!::")) return null;
  const tokens = streamId.slice(4).split(/&&|[,&;=?]/);
  const query = new Map<string, string>();
  for (let i = 0; i < tokens.length; i += 2) {
    query.set(tokens[i], tokens[i + 1] ?? "");
  }

  let resource = query.get("r");
  if (resource === undefined) {
    // `h` with a slash is `app/stream` or `vhost/app/stream`; without one it is only a host.
    const host = query.get("h") ?? "";
    const first = host.indexOf("/");
    if (first === -1) return null;
    resource = first === host.lastIndexOf("/") ? host : host.slice(first + 1);
  }
  if (!resource) return null;
  const publish = query.get("m")?.toLowerCase() === "publish";
  const slash = resource.indexOf("/");
  if (slash !== -1) {
    return {
      app: resource.slice(0, slash),
      stream: resource.slice(slash + 1),
      publish,
    };
  }
  // SRS appends the other parameters to the resource (after a "?") before it looks for that
  // slash, so one in any of them makes everything before it the app, which is never `live`.
  const slashInParameters = [...query].some(
    ([key, value]) =>
      !["r", "h", "m"].includes(key) && `${key}${value}`.includes("/"),
  );
  return {
    app: slashInParameters ? `${resource}?` : DEFAULT_APP,
    stream: resource,
    publish,
  };
}
