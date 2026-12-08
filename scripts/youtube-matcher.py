#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["ytmusicapi==1.12.4"]
# ///
"""Pre-match pending Spotify→YouTube migration items with anonymous YouTube Music search.

Writes video_id/video_title/match_note/matched_at into D1 so the Worker only pays the
50-unit playlistItems.insert. Search never touches the owner's Google account: no auth,
cookies or headers file. A 429 or bot check pauses matching; the Worker keeps working.

Usage: youtube-matcher.py [--limit 30] [--delay 6] [--dry-run]
"""

from __future__ import annotations

import argparse
import difflib
import json
import os
import random
import re
import subprocess
import sys
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

from ytmusicapi import YTMusic
from ytmusicapi.auth.types import AuthType

DB = "medialib-db"
STATE = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "medialib-youtube-matcher"
PAUSE_FILE = STATE / "paused-until"
PAUSE_HOURS = 6
# Seconds; video uploads must match more tightly since they are often other cuts or recordings.
DURATION_TOLERANCE_S = {"song": 15, "video": 5}
VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
VARIANT_WORDS = ("remix", "live", "cover", "instrumental", "karaoke", "acoustic", "edit", "rework", "dub", "vip", "sped up", "slowed", "extended", "bootleg", "flip", "session", "sessions")
BLOCK_HINTS = ("429", "too many requests", "unusual traffic", "sign in to confirm", "captcha", "403")


class Blocked(Exception):
    pass


LOCAL_PROJECT: str | None = None  # --local: a wrangler project whose local D1 replaces production


def d1(sql: str) -> list[dict]:
    # Same Wrangler login the migration alert uses; run outside any project so no config is picked up.
    out = subprocess.run(
        ["npx", "-y", "wrangler", "d1", "execute", DB, "--local" if LOCAL_PROJECT else "--remote", "--json", "--command", sql],
        cwd=LOCAL_PROJECT or "/tmp", capture_output=True, text=True, timeout=180,
    )
    if out.returncode != 0:
        raise RuntimeError(f"wrangler d1 execute failed ({out.returncode}): {out.stderr.strip()[-500:]}")
    return json.loads(out.stdout)[0].get("results", [])


def sql_str(value: str | None) -> str:
    return "NULL" if value is None else "'" + value.replace("'", "''") + "'"


def clean_title(title: str) -> str:
    """Drops credit and remaster tags that only confuse search and comparison."""
    title = re.sub(r"\s*[\(\[](feat|ft|with|prod)\b[^\)\]]*[\)\]]", "", title, flags=re.I)
    title = re.sub(r"\s*[\(\[]((\d{4} )?(digital(ly)? )?remaster(ed)?( \d{4})?( version)?)[\)\]]", "", title, flags=re.I)
    return re.sub(r"\s+-\s+(original mix|(\d{4} )?remaster(ed)?( \d{4})?( version)?)$", "", title, flags=re.I).strip() or title


def norm(text: str) -> str:
    text = unicodedata.normalize("NFKD", clean_title(text)).encode("ascii", "ignore").decode().lower()
    text = re.sub(r"\b(feat|ft)\b.*$", "", text)
    text = re.sub(r"&", " and ", text)
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


def variants(title: str) -> set[str]:
    t = norm(title)
    return {w for w in VARIANT_WORDS if re.search(rf"\b{w}\b", t)}


def score(item: dict, candidate: dict) -> tuple[float, str] | None:
    """Returns (score, note) for an acceptable candidate, None otherwise."""
    if not VIDEO_ID.match(candidate.get("videoId") or ""):
        return None
    want_title, got_title = norm(item["title"]), norm(candidate.get("title") or "")
    if not want_title or not got_title:
        return None
    sim = difflib.SequenceMatcher(None, want_title, got_title).ratio()
    if want_title in got_title or got_title in want_title:
        sim = max(sim, 0.9)
    if sim < 0.8:
        return None
    if variants(candidate["title"]) != variants(item["title"]):
        return None
    want_artists = {norm(a) for a in item["artists"].split(",") if norm(a)}
    got_artists = " | ".join(norm(a.get("name") or "") for a in candidate.get("artists") or [])
    if candidate.get("resultType") == "video":
        got_artists += " | " + norm(candidate.get("title") or "")  # uploads often name the artist only in the title
    hits = sum(1 for a in want_artists if a in got_artists)
    if not hits:
        return None
    kind = candidate.get("resultType") or "?"
    delta = None
    if item.get("duration_ms") and candidate.get("duration_seconds"):
        delta = abs(item["duration_ms"] / 1000 - candidate["duration_seconds"])
        if delta > DURATION_TOLERANCE_S.get(kind, 5):
            return None
    elif kind != "song":
        return None
    s = sim * 100 + 10 * hits / len(want_artists) + (10 if kind == "song" else 0) - (delta or 0) / 3
    note = f"ytmusic {kind}: title {sim:.2f}, artists {hits}/{len(want_artists)}, " + ("duration n/a" if delta is None else f"Δ{delta:.0f}s")
    return s, note


def search(yt: YTMusic, query: str, kind: str) -> list[dict]:
    try:
        return yt.search(query, filter=kind, limit=5)
    except Exception as error:  # ytmusicapi raises plain exceptions with the HTTP status in the text
        text = str(error).lower()
        if any(h in text for h in BLOCK_HINTS):
            raise Blocked(str(error)[:200]) from error
        raise


def best_match(yt: YTMusic, item: dict, delay: float) -> tuple[dict | None, str]:
    query = f"{item['artists'].split(',')[0].strip()} {clean_title(item['title'])}"
    best: tuple[float, str, dict] | None = None
    for kind in ("songs", "videos"):
        for candidate in search(yt, query, kind):
            scored = score(item, candidate)
            if scored and (best is None or scored[0] > best[0]):
                best = (scored[0], scored[1], candidate)
        if best:
            break
        time.sleep(delay + random.uniform(0, delay / 2))
    if not best:
        return None, "no ytmusic match"
    return best[2], best[1]


def display_title(candidate: dict) -> str:
    artists = ", ".join(a.get("name") or "" for a in candidate.get("artists") or [])
    return f"{artists} - {candidate['title']}" if artists else candidate["title"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--limit", type=int, default=30, help="items to search this run")
    parser.add_argument("--delay", type=float, default=6.0, help="base seconds between searches")
    parser.add_argument("--max-backlog", type=int, default=600, help="skip the run while this many matched items wait")
    parser.add_argument("--after", type=int, default=0, help="start after this track id (sampling)")
    parser.add_argument("--dry-run", action="store_true", help="search and print; write nothing to D1")
    parser.add_argument("--local", metavar="DIR", help="use the local D1 of this wrangler project (testing)")
    args = parser.parse_args()
    global LOCAL_PROJECT
    LOCAL_PROJECT = args.local

    STATE.mkdir(parents=True, exist_ok=True)
    now = datetime.now(timezone.utc)
    if PAUSE_FILE.exists() and not args.dry_run:
        until = datetime.fromisoformat(PAUSE_FILE.read_text().strip())
        if now < until:
            print(f"paused until {until.isoformat()} after a block")
            return 0
        PAUSE_FILE.unlink()

    migrated = d1("SELECT COUNT(*) AS n FROM pragma_table_info('youtube_migration_items') WHERE name = 'matched_at'")[0]["n"]
    if not migrated and not args.dry_run:
        raise SystemExit("D1 migration 0014_youtube_migration_prematch is not applied")
    backlog = d1("SELECT COUNT(*) AS n FROM youtube_migration_items WHERE status = 'pending' AND video_id IS NOT NULL")[0]["n"]
    if backlog >= args.max_backlog and not args.dry_run:
        print(f"{backlog} matched items already wait for the Worker; nothing to do")
        return 0
    items = d1(
        f"""SELECT i.track_id, i.title, i.artists, t.duration_ms
            FROM youtube_migration_items i JOIN tracks t ON t.id = i.track_id
            WHERE i.status = 'pending' AND i.video_id IS NULL {"AND i.matched_at IS NULL" if migrated else ""}
              AND i.track_id > {int(args.after)}
              AND EXISTS (SELECT 1 FROM youtube_migration WHERE id = 1 AND status = 'running')
            ORDER BY i.track_id LIMIT {max(1, min(200, args.limit))}"""
    )
    if not items:
        print("no unmatched pending items")
        return 0

    yt = YTMusic()
    if yt.auth_type != AuthType.UNAUTHORIZED:
        raise SystemExit("refusing to search with an authenticated YTMusic session")

    updates: list[str] = []
    matched = 0

    def flush() -> None:
        if updates and not args.dry_run:
            d1(";\n".join(updates))
        updates.clear()

    try:
        for n, item in enumerate(items):
            if n:
                time.sleep(args.delay + random.uniform(0, args.delay / 2))
            candidate, note = best_match(yt, item, args.delay)
            guard = f"WHERE track_id = {int(item['track_id'])} AND status = 'pending' AND video_id IS NULL"
            if candidate:
                matched += 1
                title = display_title(candidate)
                print(f"MATCH {item['track_id']}: {item['artists']} - {item['title']} -> {candidate['videoId']} {title} [{note}]")
                updates.append(
                    f"UPDATE youtube_migration_items SET video_id = {sql_str(candidate['videoId'])}, video_title = {sql_str(title[:300])}, "
                    f"match_note = {sql_str(note)}, matched_at = datetime('now'), updated_at = datetime('now') {guard}"
                )
            else:
                print(f"MISS  {item['track_id']}: {item['artists']} - {item['title']} [{note}]")
                # matched_at marks it tried; the Worker's search.list path still handles it.
                updates.append(f"UPDATE youtube_migration_items SET match_note = {sql_str(note)}, matched_at = datetime('now') {guard}")
            if len(updates) >= 10:
                flush()
    except Blocked as error:
        until = now + timedelta(hours=PAUSE_HOURS)
        if not args.dry_run:
            PAUSE_FILE.write_text(until.isoformat())
        print(f"blocked by YouTube ({error}); pausing matching until {until.isoformat()}", file=sys.stderr)
    finally:
        flush()
    print(f"{matched}/{len(items)} matched{' (dry run, nothing written)' if args.dry_run else ''}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
