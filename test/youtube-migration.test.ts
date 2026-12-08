import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { getLibrary } from "../src/types";
import { handleGoogleOAuthCallback, PLAYLIST_ITEM_LIMIT, runYouTubeMigrationBatch } from "../src/migrate/youtube";

afterEach(() => vi.restoreAllMocks());

it("records expired Google authorization without consuming pending tracks", async () => {
  const lib = getLibrary(env);
  await lib.importChunk({ artists: [{ id: 9701, name: "Test artist", normalized_name: "test artist" }], tracks: [{ id: 9702, title: "Test track", normalized_title: "test track", artist_id: 9701 }] });
  await lib.startYoutubeMigration(true);
  await lib.saveOAuthToken("google", { accessToken: "expired", refreshToken: "revoked", expiresAt: 0 });
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({error: "invalid_grant", error_description: "Token has been expired or revoked."}), {status: 400}));
  const configured = { ...env, GOOGLE_OAUTH_CLIENT_ID: "test", GOOGLE_OAUTH_CLIENT_SECRET: "test", YOUTUBE_API_KEY: "test" };
  await expect(runYouTubeMigrationBatch(configured)).resolves.toMatchObject({ processed: 0, message: expect.stringContaining("Reconnect Google") });
  const status = await lib.youtubeMigrationStatus();
  expect(status.message).toContain("Reconnect Google");
  expect(status.failed).toBe(0);
  expect(status.pending).toBeGreaterThan(0);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("resumes the existing playlist after Google reconnects and resets yesterday's quota", async () => {
  const lib = getLibrary(env);
  await lib.importChunk({ artists: [{ id: 9801, name: "Resume artist", normalized_name: "resume artist" }], tracks: [{ id: 9802, title: "Resume track", normalized_title: "resume track", artist_id: 9801 }] });
  await lib.startYoutubeMigration(true);
  await lib.addYoutubeMigrationPlaylist(1, "existing-playlist");
  await lib.saveOAuthToken("google", { accessToken: "valid", refreshToken: "valid", expiresAt: Date.now() + 3600000 });
  await env.DB.prepare("UPDATE youtube_migration SET quota_day = '2026-07-19', quota_used = 9500, message = 'Reconnect Google' WHERE id = 1").run();
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).includes("/search?")) return new Response(JSON.stringify({ items: [{ id: {videoId: "matched"}, snippet: {title: new URL(String(input)).searchParams.get("q"), channelTitle: "Resume artist"} }] }));
    expect(String(input)).toContain("/playlistItems?");
    expect(JSON.parse(String(init?.body)).snippet.playlistId).toBe("existing-playlist");
    return new Response(JSON.stringify({id: "added-item"}));
  });
  const configured = { ...env, GOOGLE_OAUTH_CLIENT_ID: "test", GOOGLE_OAUTH_CLIENT_SECRET: "test", YOUTUBE_API_KEY: "test" };
  await expect(runYouTubeMigrationBatch(configured, 1)).resolves.toMatchObject({ processed: 1, added: 1 });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect((await lib.youtubeMigrationStatus()).message).not.toContain("Reconnect Google");
  expect(await lib.youtubeMigrationStatus()).toMatchObject({ added: 1, quota_used: 150, playlist_id: "existing-playlist" });
});

const configured = { ...env, GOOGLE_OAUTH_CLIENT_ID: "test", GOOGLE_OAUTH_CLIENT_SECRET: "test", YOUTUBE_API_KEY: "test" };

async function startWithOneTrack(id: number) {
  const lib = getLibrary(env);
  await lib.importChunk({ artists: [{ id, name: `Split artist ${id}`, normalized_name: `split artist ${id}` }], tracks: [{ id: id + 1, title: `Split track ${id}`, normalized_title: `split track ${id}`, artist_id: id }] });
  await lib.startYoutubeMigration(true);
  await env.DB.prepare("UPDATE youtube_migration_items SET status = 'skipped' WHERE track_id <> ?").bind(id + 1).run();
  await lib.saveOAuthToken("google", { accessToken: "valid", refreshToken: "valid", expiresAt: Date.now() + 3600000 });
  return lib;
}

function mockYouTube(onInsert: (playlistId: string) => Response) {
  const inserts: string[] = [];
  const created: string[] = [];
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/search?")) {
      const query = new URL(url).searchParams.get("q") ?? "";
      return new Response(JSON.stringify({ items: [{ id: { videoId: "vid" }, snippet: { title: query, channelTitle: "Topic" } }] }));
    }
    const body = JSON.parse(String(init?.body));
    if (url.includes("/playlists?")) {
      created.push(body.snippet.title);
      return new Response(JSON.stringify({ id: `new-${created.length}` }));
    }
    inserts.push(body.snippet.playlistId);
    return onInsert(body.snippet.playlistId);
  });
  return { fetchMock, inserts, created };
}

it("opens the next playlist part when the current one reaches the YouTube item limit", async () => {
  const lib = await startWithOneTrack(9901);
  await lib.addYoutubeMigrationPlaylist(1, "part-one");
  await env.DB.prepare("UPDATE youtube_migration_playlists SET item_count = ? WHERE part = 1").bind(PLAYLIST_ITEM_LIMIT).run();
  const yt = mockYouTube(() => new Response(JSON.stringify({ id: "item" })));

  await expect(runYouTubeMigrationBatch(configured, 1)).resolves.toMatchObject({ added: 1 });

  expect(yt.created).toEqual([expect.stringMatching(/\(part 2\)$/)]);
  expect(yt.inserts).toEqual(["new-1"]);
  expect(await lib.youtubeMigrationPlaylists()).toMatchObject([
    { part: 1, playlist_id: "part-one", item_count: PLAYLIST_ITEM_LIMIT },
    { part: 2, playlist_id: "new-1", item_count: 1 },
  ]);
  expect(await lib.youtubeMigrationStatus()).toMatchObject({ playlist_id: "new-1", quota_used: 200 });
  const item = await env.DB.prepare("SELECT status, playlist_id FROM youtube_migration_items WHERE track_id = 9902").first();
  expect(item).toEqual({ status: "added", playlist_id: "new-1" });
});

it("rolls over and retries the insert when YouTube reports the playlist is full early", async () => {
  const lib = await startWithOneTrack(9911);
  await lib.addYoutubeMigrationPlaylist(1, "part-one");
  const full = JSON.stringify({ error: { code: 403, message: "The playlist contains the maximum number of items allowed.", errors: [{ reason: "playlistContainsMaximumNumberOfVideos" }] } });
  const yt = mockYouTube((playlistId) => (playlistId === "part-one" ? new Response(full, { status: 403 }) : new Response(JSON.stringify({ id: "item" }))));

  await expect(runYouTubeMigrationBatch(configured, 1)).resolves.toMatchObject({ added: 1, failed: 0 });

  expect(yt.inserts).toEqual(["part-one", "new-1"]);
  expect(await lib.youtubeMigrationPlaylists()).toMatchObject([
    { part: 1, item_count: PLAYLIST_ITEM_LIMIT },
    { part: 2, playlist_id: "new-1", item_count: 1 },
  ]);
  expect(yt.fetchMock).toHaveBeenCalledTimes(4);
});

it("creates part 1 for a fresh migration and keeps its original title", async () => {
  const lib = await startWithOneTrack(9921);
  const yt = mockYouTube(() => new Response(JSON.stringify({ id: "item" })));

  await expect(runYouTubeMigrationBatch(configured, 1)).resolves.toMatchObject({ added: 1 });

  expect(yt.created).toEqual([expect.stringMatching(/^Spotify likes migration \d{4}-\d{2}-\d{2}$/)]);
  expect(await lib.youtubeMigrationPlaylists()).toMatchObject([{ part: 1, playlist_id: "new-1", item_count: 1 }]);
});

it("clears the reconnect message once Google authorizes again", async () => {
  const lib = getLibrary(env);
  await lib.startYoutubeMigration(true);
  await lib.noteYoutubeMigration("Reconnect Google on /migrate to resume: authorization has expired or been revoked.");
  await lib.createOAuthState("google", "state-1", "/migrate");
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 3600 })));

  await handleGoogleOAuthCallback(configured, "https://medialib.test", "code", "state-1");

  expect((await lib.youtubeMigrationStatus()).message).not.toMatch(/^Reconnect Google/);
});

it("inserts pre-matched items first without calling search.list", async () => {
  const lib = await startWithOneTrack(9931);
  await lib.importChunk({ artists: [{ id: 9933, name: "Unmatched artist", normalized_name: "unmatched artist" }], tracks: [{ id: 9934, title: "Unmatched track", normalized_title: "unmatched track", artist_id: 9933 }] });
  await lib.startYoutubeMigration();
  await lib.addYoutubeMigrationPlaylist(1, "part-one");
  await env.DB.prepare("UPDATE youtube_migration_items SET video_id = 'pre', video_title = 'Pre title', matched_at = datetime('now') WHERE track_id = 9934").run();
  const yt = mockYouTube(() => new Response(JSON.stringify({ id: "item" })));

  await expect(runYouTubeMigrationBatch(configured, 1)).resolves.toMatchObject({ processed: 1, added: 1 });

  expect(yt.fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(yt.fetchMock.mock.calls[0][1]?.body)).snippet.resourceId.videoId).toBe("pre");
  expect(await lib.youtubeMigrationStatus()).toMatchObject({ quota_used: 50 });
  expect(await env.DB.prepare("SELECT status, video_id, video_title FROM youtube_migration_items WHERE track_id = 9934").first())
    .toEqual({ status: "added", video_id: "pre", video_title: "Pre title" });

  // The unmatched item still takes the search path once no pre-matched items remain.
  await expect(runYouTubeMigrationBatch(configured, 1)).resolves.toMatchObject({ added: 1 });
  expect(yt.fetchMock).toHaveBeenCalledTimes(3);
  expect(await lib.youtubeMigrationStatus()).toMatchObject({ quota_used: 200 });
});

it("sends a pre-matched item back to the search path when YouTube rejects its video", async () => {
  const lib = await startWithOneTrack(9941);
  await lib.addYoutubeMigrationPlaylist(1, "part-one");
  await env.DB.prepare("UPDATE youtube_migration_items SET video_id = 'gone' WHERE track_id = 9942").run();
  const notFound = JSON.stringify({ error: { code: 404, errors: [{ reason: "videoNotFound" }] } });
  mockYouTube(() => new Response(notFound, { status: 404 }));

  await expect(runYouTubeMigrationBatch(configured, 1)).resolves.toMatchObject({ processed: 1, added: 0, failed: 0 });

  const item = await env.DB.prepare("SELECT status, video_id, matched_at IS NOT NULL AS tried, match_note FROM youtube_migration_items WHERE track_id = 9942").first();
  expect(item).toMatchObject({ status: "pending", video_id: null, tried: 1, match_note: expect.stringContaining("videoNotFound") });
});

it("keeps the found video when the insert hits a transient error", async () => {
  const lib = await startWithOneTrack(9951);
  await lib.addYoutubeMigrationPlaylist(1, "part-one");
  mockYouTube(() => new Response("backend error", { status: 503 }));

  await expect(runYouTubeMigrationBatch(configured, 1)).resolves.toMatchObject({ added: 0, failed: 0 });

  expect(await env.DB.prepare("SELECT status, video_id FROM youtube_migration_items WHERE track_id = 9952").first())
    .toEqual({ status: "pending", video_id: "vid" });
});

it("keeps pre-matched videos when the insert fails for a non-video reason", async () => {
  const lib = await startWithOneTrack(9961);
  await lib.addYoutubeMigrationPlaylist(1, "part-one");
  await env.DB.prepare("UPDATE youtube_migration_items SET video_id = 'kept' WHERE track_id = 9962").run();
  const missing = JSON.stringify({ error: { code: 404, errors: [{ reason: "playlistNotFound" }] } });
  mockYouTube(() => new Response(missing, { status: 404 }));

  await runYouTubeMigrationBatch(configured, 1);

  // Same outcome as the search path (marked error), but the match is neither rejected nor lost.
  expect(await env.DB.prepare("SELECT status, video_id, matched_at FROM youtube_migration_items WHERE track_id = 9962").first())
    .toEqual({ status: "error", video_id: "kept", matched_at: null });
});
