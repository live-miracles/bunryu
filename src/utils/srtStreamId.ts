// What SRS 7 makes of an SRT stream id: a pure copy of its srs_srt_streamid_info and
// srs_srt_streamid_to_request (trunk/src/protocol/srs_protocol_utility.cpp). The dashboard
// cannot import from src, so public/ts/core/srt.ts holds the same function: the two must
// agree, and test/streamResource.test.ts runs one table over both.

// The `app/stream` a stream id (or an SRT URL's `streamid=`, percent-encoded or not) names
// and whether it asks to publish; null when it names none.
export function readSrtStreamId(
  value: string,
): { resource: string; publish: boolean } | null {
  let id = /^srt:/i.test(value)
    ? (/[?&]streamid=([^&]*)/.exec(value)?.[1] ?? "")
    : value;
  try {
    id = decodeURIComponent(id);
  } catch {
    /* not percent-encoded: read it as written */
  }
  if (!id) return null;

  let path = id;
  // srs.conf's `default_mode publish`: a plain id publishes.
  let publish = true;
  if (id.startsWith("#!::")) {
    // k=v pairs, the last of a repeated key winning. SRS drops an empty last piece.
    const tokens = id.slice(4).split(/&&|[,&;=?]/);
    if (tokens.at(-1) === "") tokens.pop();
    const query = new Map<string, string>();
    for (let i = 0; i < tokens.length; i += 2) {
      query.set(tokens[i], tokens[i + 1] ?? "");
    }
    const mode = query.get("m")?.toLowerCase();
    if (mode !== undefined && mode !== "publish" && mode !== "request")
      return null;
    publish = mode === "publish";

    let resource = "";
    const params: string[] = [];
    for (const key of [...query.keys()].sort()) {
      const item = query.get(key) ?? "";
      if (key === "h") {
        // With a slash, `h` is the resource (`app/stream`, or `vhost/app/stream`);
        // without one it is only the vhost.
        const slashes = item.split("/").length - 1;
        if (slashes > 0)
          resource = slashes > 1 ? item.slice(item.indexOf("/") + 1) : item;
        if (slashes !== 1)
          params.push(`vhost=${slashes ? item.split("/")[0] : item}`);
      } else if (key === "r") {
        resource = item;
      } else if (key !== "m") {
        params.push(`${key}=${item}`);
      }
    }
    if (!resource) return null;
    path = params.length ? `${resource}?${params.join("&")}` : resource;
  }

  // Without a slash the app is `live`; the first slash ends the app, and a "?" the stream.
  if (!path.includes("/")) path = `live/${path}`;
  const slash = path.indexOf("/") + 1;
  return {
    resource: path.slice(0, slash) + path.slice(slash).split("?")[0],
    publish,
  };
}
