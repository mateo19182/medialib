-- An off-account matcher (scripts/youtube-matcher.py) fills video_id on pending items, so the
-- Worker only pays for playlistItems.insert. matched_at marks items it already tried.
ALTER TABLE youtube_migration_items ADD COLUMN match_note TEXT;
ALTER TABLE youtube_migration_items ADD COLUMN matched_at TEXT;

CREATE INDEX IF NOT EXISTS idx_youtube_migration_items_prematched
  ON youtube_migration_items(status, video_id IS NULL, track_id);
