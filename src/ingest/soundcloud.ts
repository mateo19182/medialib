import type { Classified, Fetched, FetchedTrack } from "./types";
import { fetchText, metaTags } from "./extract";
import { extractYear, htmlDecode } from "../util";

/**
 * SoundCloud renders its pages client-side but still ships og: tags and an
 * inlined hydration payload for crawlers. The og: tags give title and artwork;
 * the hydration JSON is the only source for duration, which the DJ-set
 * heuristic leans on heavily.
 */
function hydrationNumber(html: string, key: string): number | undefined {
  const match = html.match(new RegExp(`"${key}"\\s*:\\s*(\\d+)`));
  const value = match ? Number(match[1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function hydrationString(html: string, key: string): string | undefined {
  const match = html.match(new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`));
  const value = match ? htmlDecode(match[1]) : "";
  return value.trim() || undefined;
}

/** Pure: build a track from a SoundCloud page's og tags + hydration payload. */
export function parseSoundCloud(og: Record<string, string>, html: string, fallbackArtist = "Unknown"): FetchedTrack | null {
  const title = htmlDecode(og["og:title"] ?? "").trim();
  if (!title) return null;
  return {
    kind: "track",
    title,
    artist: hydrationString(html, "username") ?? fallbackArtist,
    year: extractYear(hydrationString(html, "display_date") ?? hydrationString(html, "created_at")),
    durationMs: hydrationNumber(html, "full_duration") ?? hydrationNumber(html, "duration"),
    coverUrl: og["og:image"] || undefined,
  };
}

interface ScOembed {
  title?: string;
  author_name?: string;
  thumbnail_url?: string;
}

/** Pure: build a track from SoundCloud's oEmbed payload ("Title by Author"). */
export function parseSoundCloudOembed(payload: ScOembed): FetchedTrack | null {
  const author = htmlDecode(payload.author_name ?? "").trim();
  const raw = htmlDecode(payload.title ?? "").trim();
  const title = author && raw.toLowerCase().endsWith(` by ${author.toLowerCase()}`)
    ? raw.slice(0, raw.length - author.length - 4).trim()
    : raw;
  if (!title) return null;
  return { kind: "track", title, artist: author || "Unknown", coverUrl: payload.thumbnail_url };
}

async function fetchViaOembed(url: string): Promise<Fetched | null> {
  const r = await fetch(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(url)}`);
  if (!r.ok) throw new Error(`soundcloud oembed -> ${r.status}`);
  return parseSoundCloudOembed((await r.json()) as ScOembed);
}

/** The user segment of `/{user}/{slug}`, as a last-resort artist label. */
function userFromProviderId(providerId: string): string {
  return providerId.split("/")[0]?.replace(/[-_]+/g, " ").trim() || "Unknown";
}

export async function fetchSoundCloud(c: Classified): Promise<Fetched | null> {
  if (c.itemKind !== "track") return null; // playlists and short links stay unbound
  try {
    const html = await fetchText(c.url);
    const parsed = parseSoundCloud(metaTags(html), html, userFromProviderId(c.providerId));
    if (parsed) return parsed;
  } catch (error) {
    console.error("soundcloud page fetch failed", c.url, error);
  }
  return fetchViaOembed(c.url);
}
