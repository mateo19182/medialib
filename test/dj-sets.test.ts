import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getLibrary } from "../src/types";
import { classify } from "../src/ingest/classify";
import { looksLikeDjSet, trackToDjSet } from "../src/ingest/djset";
import { parseSoundCloud, parseSoundCloudOembed } from "../src/ingest/soundcloud";
import { parseDjSetEntry } from "../src/bot/telegram";
import { djSetsPage, mediaItemPage } from "../src/web/pages";

describe("SoundCloud links", () => {
  it("recognizes sounds and leaves playlists unbound", () => {
    expect(classify("https://soundcloud.com/hoer_berlin/nina-kraviz-hor-may?in=someone/sets/x&utm=1")).toMatchObject({
      provider: "soundcloud",
      itemKind: "track",
      providerId: "hoer_berlin/nina-kraviz-hor-may",
      url: "https://soundcloud.com/hoer_berlin/nina-kraviz-hor-may",
    });
    expect(classify("https://m.soundcloud.com/forss/flickermood")?.providerId).toBe("forss/flickermood");
    expect(classify("https://soundcloud.com/hoer_berlin/sets/best-of")).toMatchObject({ itemKind: null, providerId: "hoer_berlin/sets/best-of" });
    expect(classify("https://on.soundcloud.com/aBcDe")).toMatchObject({ provider: "soundcloud", itemKind: null });
  });

  it("ignores SoundCloud's own pages and profile roots", () => {
    expect(classify("https://soundcloud.com/discover/sets/charts-top")).toBeNull();
    expect(classify("https://soundcloud.com/search?q=techno")).toBeNull();
    expect(classify("https://soundcloud.com/forss")).toBeNull();
  });

  it("reads title, DJ, artwork, and duration from a sound page", () => {
    const html = `{"user":{"username":"Hör Berlin"},"duration":213886,"full_duration":7200000,"display_date":"2024-05-11T10:00:00Z"}`;
    const og = { "og:title": "Nina Kraviz | HÖR – May 11 2024", "og:image": "https://i1.sndcdn.com/art-t500x500.jpg" };

    expect(parseSoundCloud(og, html, "hoer berlin")).toEqual({
      kind: "track",
      title: "Nina Kraviz | HÖR – May 11 2024",
      artist: "Hör Berlin",
      year: 2024,
      durationMs: 7200000,
      coverUrl: "https://i1.sndcdn.com/art-t500x500.jpg",
    });
  });

  it("falls back to the URL's user when the page has no hydrated username", () => {
    expect(parseSoundCloud({ "og:title": "Some Mix" }, "{}", "hoer berlin")?.artist).toBe("hoer berlin");
    expect(parseSoundCloud({}, "{}", "hoer berlin")).toBeNull();
  });

  it("splits oEmbed's \"Title by Author\" label", () => {
    expect(parseSoundCloudOembed({ title: "Flickermood by Forss", author_name: "Forss", thumbnail_url: "https://i1.sndcdn.com/a.jpg" })).toEqual({
      kind: "track",
      title: "Flickermood",
      artist: "Forss",
      coverUrl: "https://i1.sndcdn.com/a.jpg",
    });
    // A title that merely ends in the author's name is left intact.
    expect(parseSoundCloudOembed({ title: "Forss", author_name: "Forss" })?.title).toBe("Forss");
  });
});

describe("DJ-set detection", () => {
  it("flags mix-shaped titles regardless of length", () => {
    for (const title of [
      "Nina Kraviz | Boiler Room Berlin",
      "Anfisa Letyago HÖR - Jan 3 / 2024",
      "Peggy Gou b2b Honey Dijon",
      "Sonic Cathedral DJ Set",
      "Cercle: Ben Böhmer live above Cappadocia",
      "Essential Mix 2023",
      "Dekmantel Podcast 412",
    ]) {
      expect(looksLikeDjSet({ title }), title).toBe(true);
    }
  });

  it("flags anything long enough to be a mix", () => {
    expect(looksLikeDjSet({ title: "Untitled", durationMs: 45 * 60 * 1000 })).toBe(true);
    expect(looksLikeDjSet({ title: "Untitled", durationMs: 29 * 60 * 1000 })).toBe(false);
  });

  it("leaves ordinary songs alone", () => {
    expect(looksLikeDjSet({ title: "Blue Monday", artist: "New Order", durationMs: 4 * 60 * 1000 })).toBe(false);
    expect(looksLikeDjSet({ title: "Mixed Emotions", artist: "The Rolling Stones", durationMs: 300000 })).toBe(false);
  });

  it("credits the primary artist when reinterpreting a track", () => {
    expect(trackToDjSet({ title: "Boiler Room", artist: "Peggy Gou feat. Someone", durationMs: 100 })).toEqual({
      kind: "dj_set",
      title: "Boiler Room",
      artist: "Peggy Gou",
      year: undefined,
      durationMs: 100,
      coverUrl: undefined,
    });
  });

  it("parses the bot's \"DJ | Title\" entry form", () => {
    expect(parseDjSetEntry("Nina Kraviz | Boiler Room Berlin")).toEqual({ creator: "Nina Kraviz", title: "Boiler Room Berlin" });
    expect(parseDjSetEntry("Just A Title")).toEqual({ creator: "", title: "Just A Title" });
  });
});

describe("DJ sets in the catalog", () => {
  it("saves a manual DJ set credited to its DJ", async () => {
    const lib = getLibrary(env);
    const saved = await lib.saveText("dj_set", "Warehouse Closing Set", "web", "Testa DJ");
    expect(saved).toMatchObject({ ok: true, itemKind: "dj_set", title: "Warehouse Closing Set" });

    const listed = await lib.listMedia("dj_set", 100, 0);
    const row = listed.items.find((item) => item.title === "Warehouse Closing Set");
    expect(row?.artist).toBe("Testa DJ");
    expect((await lib.stats()).djSets).toBeGreaterThan(0);

    // The DJ gets an artist page listing their sets, but stays out of the
    // music artist list until they have tracks or albums.
    const detail = await lib.artistDetail(row!.artist_id!);
    expect(detail?.djSets.map((set) => set.title)).toContain("Warehouse Closing Set");
    expect((await lib.listArtists(1000, 0)).items.some((artist) => artist.name === "Testa DJ")).toBe(false);
  });

  it("moves a track into the DJ sets, taking its sources with it", async () => {
    const lib = getLibrary(env);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO artists (id, name, normalized_name) VALUES (1401, 'Convert DJ', 'convert dj')"),
      env.DB.prepare("INSERT INTO tracks (id, title, normalized_title, artist_id, duration_ms) VALUES (3401, 'Convert Mix', 'convert mix', 1401, 5400000)"),
      env.DB.prepare("INSERT INTO track_artists (track_id, artist_id, position, role) VALUES (3401, 1401, 0, 'main')"),
      env.DB.prepare("INSERT INTO item_sources (item_kind, item_id, provider, provider_id, url, saved_at) VALUES ('track', 3401, 'soundcloud', 'convert/mix', 'https://soundcloud.com/convert/mix', datetime('now'))"),
    ]);

    const converted = await lib.convertTrackToDjSet(3401);
    expect(converted).toMatchObject({ title: "Convert Mix" });

    const detail = await lib.mediaDetail(converted!.id);
    expect(detail).toMatchObject({ kind: "dj_set", title: "Convert Mix", artist: "Convert DJ", duration_ms: 5400000 });
    expect(detail?.provider_url).toBe("https://soundcloud.com/convert/mix");
    expect(await env.DB.prepare("SELECT id FROM tracks WHERE id = 3401").first()).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM item_sources WHERE item_kind = 'track' AND item_id = 3401").first()).toBeNull();
    expect(await lib.convertTrackToDjSet(3401)).toBeNull();
  });

  it("filters the DJ set list by whole tags", async () => {
    const lib = getLibrary(env);
    const techno = await lib.saveText("dj_set", "Tagged Techno Set", "web", "Tag DJ");
    const ambient = await lib.saveText("dj_set", "Tagged Ambient Set", "web", "Tag DJ");
    await lib.updateDjSet(techno.itemId!, { title: "Tagged Techno Set", artist: "Tag DJ", tags: "techno, peak time" });
    await lib.updateDjSet(ambient.itemId!, { title: "Tagged Ambient Set", artist: "Tag DJ", tags: "ambient" });

    const filtered = await lib.listMedia("dj_set", 100, 0, { tag: "techno" });
    expect(filtered.items.map((item) => item.title)).toEqual(["Tagged Techno Set"]);
    expect(filtered.total).toBe(1);
    // "peak time" must not be matched by a prefix of another tag.
    expect((await lib.listMedia("dj_set", 100, 0, { tag: "peak" })).total).toBe(0);
    expect(await lib.mediaTags("dj_set")).toEqual(expect.arrayContaining(["ambient", "peak time", "techno"]));
  });

  it("renders DJ sets with their DJ, length, and tag links", async () => {
    const lib = getLibrary(env);
    const saved = await lib.saveText("dj_set", "Rendered Set", "web", "Render DJ");
    await lib.updateDjSet(saved.itemId!, { title: "Rendered Set", artist: "Render DJ", durationMs: 3_600_000, tags: "house", notes: "01 Intro" });

    const list = String(await djSetsPage(await lib.listMedia("dj_set", 100, 0), {}, ["house"]));
    expect(list).toContain("Rendered Set");
    expect(list).toContain("60:00");
    expect(list).toContain("/dj-sets?tag=house");

    const page = String(await mediaItemPage((await lib.mediaDetail(saved.itemId!))!));
    expect(page).toContain("← DJ sets");
    expect(page).toContain("Render DJ");
    expect(page).toContain("01 Intro");
    expect(page).toContain(`/edit/dj-set/${saved.itemId}`);
  });
});
