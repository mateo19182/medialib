-- DJ sets are catalog items of their own: a long mix credited to a DJ, saved
-- from YouTube, SoundCloud, or Bandcamp. They live in media_items alongside the
-- visual kinds (they share tags, notes, rating, and list metadata) but add the
-- two columns that a mix needs and a visual item does not.

ALTER TABLE media_items ADD COLUMN artist_id INTEGER REFERENCES artists(id);
ALTER TABLE media_items ADD COLUMN duration_ms INTEGER;

CREATE INDEX IF NOT EXISTS idx_media_items_artist ON media_items(artist_id);
