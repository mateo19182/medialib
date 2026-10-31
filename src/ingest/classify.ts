import type { Classified } from "./types";

/**
 * Recognize a supported media URL and extract its source + canonical id.
 * Returns null for anything we don't handle.
 */
export function classify(rawUrl: string): Classified | null {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  const path = url.pathname;

  // --- Spotify ---
  if (host === "open.spotify.com") {
    const m = path.match(/\/(track|album|artist|playlist)\/([A-Za-z0-9]+)/);
    if (m) return { provider: "spotify", itemKind: m[1] === "playlist" ? null : m[1] as NonNullable<Classified["itemKind"]>, providerId: m[2], url: canonical(url) };
    return null;
  }

  // --- YouTube (incl. YouTube Music) ---
  if (host === "youtu.be") {
    const id = path.slice(1);
    if (id) return { provider: "youtube", itemKind: "track", providerId: id, url: `https://www.youtube.com/watch?v=${id}` };
    return null;
  }
  if (host === "youtube.com" || host === "music.youtube.com" || host === "m.youtube.com") {
    const list = url.searchParams.get("list");
    const v = url.searchParams.get("v");
    if (path.startsWith("/playlist") && list) {
      return { provider: "youtube", itemKind: null, providerId: list, url: `https://www.youtube.com/playlist?list=${list}` };
    }
    if (v) return { provider: "youtube", itemKind: "track", providerId: v, url: `https://www.youtube.com/watch?v=${v}` };
    return null;
  }

  // --- SoundCloud ---
  if (host === "soundcloud.com" || host === "m.soundcloud.com" || host === "on.soundcloud.com") {
    return classifySoundCloud(host, path);
  }

  // --- Bandcamp (fetcher lands in M3) ---
  if (host.endsWith(".bandcamp.com")) {
    const m = path.match(/\/(track|album)\/([\w-]+)/);
    if (m) {
      const sourceId = `${host}${path}`;
      return { provider: "bandcamp", itemKind: m[1] as "track" | "album", providerId: sourceId, url: `https://${host}${path}` };
    }
    return null;
  }

  // --- Goodreads (fetcher lands in M3) ---
  if (host === "goodreads.com") {
    const m = path.match(/\/book\/show\/(\d+)/);
    if (m) return { provider: "goodreads", itemKind: "book", providerId: m[1], url: `https://www.goodreads.com/book/show/${m[1]}` };
    return null;
  }

  // --- MyAnimeList ---
  if (host === "myanimelist.net") {
    const m = path.match(/^\/(anime|manga)\/(\d+)(?:\/|$)/);
    if (m) return { provider: "myanimelist", itemKind: m[1] as "anime" | "manga", providerId: m[2], url: `https://myanimelist.net/${m[1]}/${m[2]}` };
    const legacy = path.match(/^\/(anime|manga)\.php$/);
    const id = url.searchParams.get("id");
    if (legacy && id && /^\d+$/.test(id)) {
      return { provider: "myanimelist", itemKind: legacy[1] as "anime" | "manga", providerId: id, url: `https://myanimelist.net/${legacy[1]}/${id}` };
    }
    return null;
  }

  // --- WEBTOON ---
  if (host === "webtoons.com") {
    const id = url.searchParams.get("title_no");
    if (id && /^\d+$/.test(id) && path.includes("/list")) {
      return { provider: "webtoon", itemKind: "webtoon", providerId: id, url: `${url.origin}${path}?title_no=${id}` };
    }
    return null;
  }

  return null;
}

/**
 * SoundCloud paths are `/{user}/{slug}` for a sound and `/{user}/sets/{slug}`
 * for a playlist; the site's own pages live under a fixed set of first
 * segments, so anything starting with one of those is not a user profile.
 */
const SOUNDCLOUD_RESERVED = new Set([
  "discover", "search", "stream", "upload", "you", "pages", "tags", "people",
  "charts", "feed", "settings", "notifications", "messages", "popular", "jobs",
  "imprint", "mobile", "pro", "terms-of-use", "legal", "premium",
]);

function classifySoundCloud(host: string, path: string): Classified | null {
  const segments = path.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));
  // on.soundcloud.com/xxxx short links can't be resolved without following the
  // redirect, which the fetcher does; keep them as an opaque unbound source.
  if (host === "on.soundcloud.com") {
    return segments.length === 1
      ? { provider: "soundcloud", itemKind: null, providerId: segments[0], url: `https://on.soundcloud.com/${segments[0]}` }
      : null;
  }
  const [user, second, third] = segments;
  if (!user || SOUNDCLOUD_RESERVED.has(user.toLowerCase())) return null;
  // A playlist ("set", in SoundCloud's vocabulary) is not a catalog entity.
  if (second === "sets") {
    return third ? { provider: "soundcloud", itemKind: null, providerId: `${user}/sets/${third}`, url: `https://soundcloud.com/${user}/sets/${third}` } : null;
  }
  if (!second || segments.length > 2) return null;
  return { provider: "soundcloud", itemKind: "track", providerId: `${user}/${second}`, url: `https://soundcloud.com/${user}/${second}` };
}

/** Strip query/fragment, keep the clean entity URL. */
function canonical(url: URL): string {
  return `${url.origin}${url.pathname}`;
}
