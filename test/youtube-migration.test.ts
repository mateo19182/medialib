import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { getLibrary } from "../src/types";
import { runYouTubeMigrationBatch } from "../src/migrate/youtube";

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
  await lib.setYoutubeMigrationPlaylist("existing-playlist");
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
