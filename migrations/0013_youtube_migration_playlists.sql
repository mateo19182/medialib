-- YouTube playlists cap at 5,000 items, so the migration fills numbered parts.
CREATE TABLE IF NOT EXISTS youtube_migration_playlists (
  part INTEGER PRIMARY KEY,
  playlist_id TEXT NOT NULL UNIQUE,
  playlist_url TEXT NOT NULL,
  item_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE youtube_migration_items ADD COLUMN playlist_id TEXT;

UPDATE youtube_migration_items
SET playlist_id = (SELECT playlist_id FROM youtube_migration WHERE id = 1)
WHERE status = 'added';

INSERT OR IGNORE INTO youtube_migration_playlists (part, playlist_id, playlist_url, item_count)
SELECT 1,
       playlist_id,
       COALESCE(playlist_url, 'https://music.youtube.com/playlist?list=' || playlist_id),
       (SELECT COUNT(*) FROM youtube_migration_items WHERE status = 'added')
FROM youtube_migration
WHERE id = 1 AND playlist_id IS NOT NULL;
