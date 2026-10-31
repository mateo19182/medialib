import type { Fetched, FetchedDjSet } from "./types";
import { splitArtists } from "../util";

/**
 * A link alone never tells a DJ set apart from a normal track, so ingestion
 * always saves music as music and only *suggests* the DJ-set kind. These
 * signals are tuned to over-suggest rather than miss: confirming is one tap,
 * and nothing is reclassified without it.
 */

/** Phrases that mean "this is a mix", not "this is a song". */
const SET_PHRASES = [
  /\bdj[\s-]?set\b/i,
  /\blive[\s-]?set\b/i,
  /\b(?:opening|closing|warm[\s-]?up|sunset|rooftop|studio|radio)\s+set\b/i,
  /\bb2b\b/i,
  /\bboiler\s?room\b/i,
  /\bh(?:ö|oe)r\b/i,
  /\bcercle\b/i,
  /\bdekmantel\b/i,
  /\bessential\s+mix\b/i,
  /\bresident\s+advisor\b|\bra\.?\d{3,}\b/i,
  /\bmixmag\b/i,
  /\bmixtape\b/i,
  /\bpodcast\s*#?\d+/i,
  /\bmix\s*(?:#|no\.?|episode|ep\.?|vol\.?)?\s*\d+/i,
  /\b(?:live\s+)?(?:@|at)\s+\S+.*\b(?:festival|club|warehouse|stage|rave)\b/i,
  /\blive\s+from\b/i,
  /\bfull\s+set\b/i,
];

/** Anything at or beyond this length is mix-shaped even without a keyword. */
const LONG_MS = 30 * 60 * 1000;

export interface DjSetSignal {
  title: string;
  artist?: string;
  durationMs?: number;
}

/** True when a saved music item looks like a DJ set rather than a single track. */
export function looksLikeDjSet(input: DjSetSignal): boolean {
  const haystack = `${input.title} ${input.artist ?? ""}`;
  if (SET_PHRASES.some((phrase) => phrase.test(haystack))) return true;
  return (input.durationMs ?? 0) >= LONG_MS;
}

/** True when freshly fetched metadata is music that might be a DJ set. */
export function fetchedLooksLikeDjSet(fetched: Fetched | null): boolean {
  if (fetched?.kind !== "track") return false;
  return looksLikeDjSet({ title: fetched.title, artist: fetched.artist, durationMs: fetched.durationMs });
}

/**
 * Reinterpret track metadata as a DJ set. A mix titled "Artist - Boiler Room
 * Berlin" has already been split into artist + title by the track parsers, so
 * the credit is reused as-is; only the primary name becomes the DJ.
 */
export function trackToDjSet(track: { title: string; artist: string; year?: number; durationMs?: number; coverUrl?: string }): FetchedDjSet {
  return {
    kind: "dj_set",
    title: track.title,
    artist: splitArtists(track.artist)[0]?.name ?? track.artist,
    year: track.year,
    durationMs: track.durationMs,
    coverUrl: track.coverUrl,
  };
}
