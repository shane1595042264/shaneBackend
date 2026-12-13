import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const entries = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  del: vi.fn(),
}));
const pl = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  del: vi.fn(),
}));

vi.mock("@/modules/humor/repo", () => ({
  listHumorEntries: entries.list,
  getHumorEntry: entries.get,
  createHumorEntry: entries.create,
  updateHumorEntry: entries.update,
  deleteHumorEntry: entries.del,
}));
vi.mock("@/modules/humor/playlists-repo", () => ({
  listHumorPlaylists: pl.list,
  createHumorPlaylist: pl.create,
  updateHumorPlaylist: pl.update,
  deleteHumorPlaylist: pl.del,
}));
// Fake only the token resolution; keep the real requireScope and the real
// per-PAT rate limiter. X-Test-Scopes marks the caller as a PAT, X-Test-Token
// gives it a token id for the rate-limit bucket.
vi.mock("@/modules/auth/middleware", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/middleware")>();
  return {
    ...actual,
    requireAuth: async (c: any, next: any) => {
      const u = c.req.header("X-Test-User");
      if (!u) return c.json({ error: "auth" }, 401);
      const scopes = c.req.header("X-Test-Scopes");
      c.set("userId", u);
      c.set("tokenScopes", scopes === undefined ? null : scopes.split(",").filter(Boolean));
      c.set("tokenId", c.req.header("X-Test-Token") ?? null);
      await next();
    },
  };
});

import { humorRoutes } from "@/modules/humor/routes";
import { __resetRateLimitBuckets } from "@/modules/shared/rate-limit";

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimitBuckets();
});
const app = new Hono().route("/api/humor", humorRoutes);

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const CREATED = new Date("2026-12-01T10:00:00.000Z");
const UPDATED = new Date("2026-12-02T11:30:00.000Z");
const SYNCED = new Date("2026-12-13T08:00:00.000Z");

const ROW = {
  id: ID,
  userId: "u1",
  url: "https://instagram.com/someuser/saved/funny-ah-video/18012345678901234",
  platform: "instagram",
  title: "Funny ah video",
  note: null,
  lastSyncedAt: null,
  lastSyncStatus: null,
  lastSyncError: null,
  itemCount: null,
  createdAt: CREATED,
  updatedAt: UPDATED,
};
const ENTRY_ROW = {
  id: ID,
  userId: "u1",
  url: "https://youtube.com/watch?v=abc",
  platform: "youtube",
  source: "bank",
  title: null,
  note: null,
  status: "pending",
  summary: null,
  tags: [],
  analysis: null,
  trendMonth: null,
  watchedAt: null,
  createdAt: CREATED,
  updatedAt: UPDATED,
};

const JWT = { "X-Test-User": "u1" };
const HUMOR_PAT = { "X-Test-User": "u1", "X-Test-Scopes": "humor:write" };
const ENTRIES_PAT = { "X-Test-User": "u1", "X-Test-Scopes": "entries:write,knowledge:write" };

function send(method: string, path: string, body?: unknown, headers: Record<string, string> = JWT) {
  return app.request(`/api/humor${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const post = (body: unknown, headers?: Record<string, string>) => send("POST", "/playlists", body, headers);
const patch = (body: unknown, headers?: Record<string, string>, id = ID) =>
  send("PATCH", `/playlists/${id}`, body, headers);

function expectNoEntryRepoCalls() {
  for (const fn of Object.values(entries)) expect(fn).not.toHaveBeenCalled();
}

describe("GET /api/humor/playlists", () => {
  it("401 without auth", async () => {
    const res = await app.request("/api/humor/playlists");
    expect(res.status).toBe(401);
  });

  it("200 { playlists } in the repo's newest-first order, capped at 200, timestamps as ISO", async () => {
    const synced = {
      ...ROW,
      id: OTHER_ID,
      url: "https://youtube.com/playlist?list=PLabc123",
      platform: "youtube",
      title: null,
      lastSyncedAt: SYNCED,
      lastSyncStatus: "ok",
      itemCount: 37,
    };
    pl.list.mockResolvedValue([ROW, synced]);
    const res = await send("GET", "/playlists");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["playlists"]);
    expect(body.playlists).toEqual([
      {
        id: ID,
        url: ROW.url,
        platform: "instagram",
        title: "Funny ah video",
        note: null,
        lastSyncedAt: null,
        lastSyncStatus: null,
        lastSyncError: null,
        itemCount: null,
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-02T11:30:00.000Z",
      },
      expect.objectContaining({
        id: OTHER_ID,
        lastSyncedAt: "2026-12-13T08:00:00.000Z",
        lastSyncStatus: "ok",
        itemCount: 37,
      }),
    ]);
    expect(body.playlists[0]).not.toHaveProperty("userId");
    expect(pl.list).toHaveBeenCalledWith("u1", 200);
  });

  it("an empty list is { playlists: [] }", async () => {
    pl.list.mockResolvedValue([]);
    const res = await send("GET", "/playlists");
    expect(await res.json()).toEqual({ playlists: [] });
  });

  it("is owner-scoped: the repo is asked for the caller's playlists", async () => {
    pl.list.mockResolvedValue([]);
    await send("GET", "/playlists", undefined, { "X-Test-User": "u2" });
    expect(pl.list).toHaveBeenCalledWith("u2", 200);
  });
});

describe("route order: /playlists is never captured by /:id", () => {
  it("GET /playlists is the playlist list, not GET /:id (whose uuid check would 400)", async () => {
    pl.list.mockResolvedValue([ROW]);
    const res = await send("GET", "/playlists");
    expect(res.status).toBe(200);
    expect(pl.list).toHaveBeenCalledTimes(1);
    expectNoEntryRepoCalls();
  });

  it("GET /playlists with a query string still lists playlists", async () => {
    pl.list.mockResolvedValue([]);
    const res = await send("GET", "/playlists?limit=5");
    expect(res.status).toBe(200);
    expect(pl.list).toHaveBeenCalledWith("u1", 200);
    expectNoEntryRepoCalls();
  });

  it("PATCH and DELETE /playlists/:id reach the playlist repo, not the entry repo", async () => {
    pl.update.mockResolvedValue(ROW);
    pl.del.mockResolvedValue(true);
    expect((await patch({ title: "x" })).status).toBe(200);
    expect((await send("DELETE", `/playlists/${ID}`)).status).toBe(204);
    expect(pl.update).toHaveBeenCalledTimes(1);
    expect(pl.del).toHaveBeenCalledTimes(1);
    expectNoEntryRepoCalls();
  });

  it("POST /playlists creates a playlist, never an entry", async () => {
    pl.create.mockResolvedValue({ playlist: ROW });
    expect((await post({ url: "https://youtube.com/playlist?list=PLabc123" })).status).toBe(201);
    expectNoEntryRepoCalls();
  });

  it("the entry routes still work beside them", async () => {
    entries.get.mockResolvedValue(ENTRY_ROW);
    entries.update.mockResolvedValue(ENTRY_ROW);
    entries.del.mockResolvedValue(true);
    entries.list.mockResolvedValue([]);
    expect((await send("GET", `/${ID}`)).status).toBe(200);
    expect((await send("PATCH", `/${ID}`, { note: "x" })).status).toBe(200);
    expect((await send("DELETE", `/${ID}`)).status).toBe(204);
    expect((await send("GET", "")).status).toBe(200);
    expect(entries.get).toHaveBeenCalledWith(ID, "u1");
    for (const fn of Object.values(pl)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("POST /api/humor/playlists", () => {
  it("201 with the playlist; stores the normalized url (no trailing slash) and the derived platform", async () => {
    pl.create.mockResolvedValue({ playlist: ROW });
    const res = await post({
      url: "  https://www.instagram.com/someuser/saved/funny-ah-video/18012345678901234/?igsh=abc#top ",
      title: "  Funny ah video  ",
      note: "   ",
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: ID, url: ROW.url, platform: "instagram", title: "Funny ah video" });
    expect(pl.create).toHaveBeenCalledWith({
      userId: "u1",
      url: "https://instagram.com/someuser/saved/funny-ah-video/18012345678901234",
      platform: "instagram",
      title: "Funny ah video",
      note: null,
    });
  });

  it.each([
    ["YouTube playlist", "https://www.youtube.com/playlist?list=PLabc123&si=xyz", "https://youtube.com/playlist?list=PLabc123", "youtube"],
    [
      "TikTok collection",
      "https://www.tiktok.com/@someuser/collection/funny-7300000000000000000?is_from_webapp=1",
      "https://tiktok.com/@someuser/collection/funny-7300000000000000000",
      "tiktok",
    ],
    [
      "Bilibili favlist (space.bilibili.com is not a platform host)",
      "https://space.bilibili.com/12345/favlist?fid=678&ftype=create&spm_id_from=333.1007",
      "https://space.bilibili.com/12345/favlist?fid=678&ftype=create",
      "other",
    ],
    [
      "Bilibili favlist with a trailing slash (the query is kept as is)",
      "https://space.bilibili.com/12345/favlist/?fid=678&spm_id_from=333.1007",
      "https://space.bilibili.com/12345/favlist?fid=678",
      "other",
    ],
    ["bare Instagram host", "https://www.instagram.com/", "https://instagram.com", "instagram"],
  ])("normalizes a %s", async (_label, raw, stored, platform) => {
    pl.create.mockResolvedValue({ playlist: ROW });
    expect((await post({ url: raw })).status).toBe(201);
    expect(pl.create).toHaveBeenCalledWith({ userId: "u1", url: stored, platform, title: null, note: null });
  });

  it.each([
    ["missing url", {}],
    ["not a url", { url: "not a url" }],
    ["javascript: url", { url: "javascript:alert(1)" }],
    ["file: url", { url: "file:///etc/passwd" }],
    ["url over 2048", { url: `https://example.com/${"a".repeat(2048)}` }],
    ["title over 300", { url: "https://youtube.com/playlist?list=PL1", title: "x".repeat(301) }],
    ["note over 2000", { url: "https://youtube.com/playlist?list=PL1", note: "x".repeat(2001) }],
  ])("400 on %s without touching the repo", async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^Validation failed/);
    expect(pl.create).not.toHaveBeenCalled();
  });

  it("201 then 409: a saved collection pasted with and without its trailing slash is one playlist", async () => {
    // A stand-in for the (user_id, url) unique key: the second create of a url
    // already stored answers { duplicateId }, as playlists-repo does.
    const stored = new Map<string, string>();
    pl.create.mockImplementation(async (input: { url: string }) => {
      const existing = stored.get(input.url);
      if (existing !== undefined) return { duplicateId: existing };
      stored.set(input.url, ID);
      return { playlist: { ...ROW, url: input.url } };
    });
    const first = await post({
      url: "https://www.instagram.com/douvleplus/saved/funny-ah-video/17906349777035052/?igsh=abc",
    });
    expect(first.status).toBe(201);
    expect((await first.json()).url).toBe("https://instagram.com/douvleplus/saved/funny-ah-video/17906349777035052");
    const second = await post({ url: "https://instagram.com/douvleplus/saved/funny-ah-video/17906349777035052" });
    expect(second.status).toBe(409);
    expect((await second.json()).id).toBe(ID);
    expect([...stored.keys()]).toEqual(["https://instagram.com/douvleplus/saved/funny-ah-video/17906349777035052"]);
  });

  it("entries keep the clip contract: the same link posted as a clip keeps its trailing slash", async () => {
    entries.create.mockResolvedValue({ entry: ENTRY_ROW });
    const res = await send("POST", "", {
      url: "https://www.instagram.com/douvleplus/saved/funny-ah-video/17906349777035052/?igsh=abc",
    });
    expect(res.status).toBe(201);
    expect(entries.create).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://instagram.com/douvleplus/saved/funny-ah-video/17906349777035052/",
        platform: "instagram",
      }),
    );
  });

  it("409 with the existing playlist's id on a repeat of the same normalized url", async () => {
    pl.create.mockResolvedValue({ duplicateId: OTHER_ID });
    const res = await post({ url: "https://m.youtube.com/playlist?list=PLabc123&feature=share" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.id).toBe(OTHER_ID);
    expect(typeof body.error).toBe("string");
    expect(pl.create).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://youtube.com/playlist?list=PLabc123" }),
    );
  });
});

describe("PATCH /api/humor/playlists/:id", () => {
  it("200 with the agent's sync report; lastSyncedAt becomes a Date, the error is trimmed", async () => {
    pl.update.mockResolvedValue({
      ...ROW,
      lastSyncedAt: SYNCED,
      lastSyncStatus: "failed",
      lastSyncError: "login wall",
      itemCount: 12,
    });
    const res = await patch(
      {
        lastSyncedAt: "2026-12-13T16:00:00+08:00",
        lastSyncStatus: "failed",
        lastSyncError: "  login wall  ",
        itemCount: 12,
      },
      HUMOR_PAT,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      lastSyncedAt: "2026-12-13T08:00:00.000Z",
      lastSyncStatus: "failed",
      lastSyncError: "login wall",
      itemCount: 12,
    });
    const sent = pl.update.mock.calls[0][2];
    expect(pl.update).toHaveBeenCalledWith(ID, "u1", expect.any(Object));
    expect(sent.lastSyncedAt).toBeInstanceOf(Date);
    expect(sent.lastSyncedAt.toISOString()).toBe("2026-12-13T08:00:00.000Z");
    expect(sent).toEqual({
      lastSyncedAt: sent.lastSyncedAt,
      lastSyncStatus: "failed",
      lastSyncError: "login wall",
      itemCount: 12,
    });
    expect(sent).not.toHaveProperty("url");
  });

  it("Shane's edit: title and note, trimmed, blank to null", async () => {
    pl.update.mockResolvedValue(ROW);
    const res = await patch({ title: "  Saved reels  ", note: "   " });
    expect(res.status).toBe(200);
    expect(pl.update).toHaveBeenCalledWith(ID, "u1", { title: "Saved reels", note: null });
  });

  it("null clears every nullable field; itemCount 0 is allowed", async () => {
    pl.update.mockResolvedValue(ROW);
    const res = await patch({
      title: null,
      note: null,
      lastSyncedAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    expect(res.status).toBe(200);
    expect(pl.update).toHaveBeenCalledWith(ID, "u1", {
      title: null,
      note: null,
      lastSyncedAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    pl.update.mockClear();
    expect((await patch({ itemCount: 0 })).status).toBe(200);
    expect(pl.update).toHaveBeenCalledWith(ID, "u1", { itemCount: 0 });
    pl.update.mockClear();
    expect((await patch({ itemCount: null })).status).toBe(200);
    expect(pl.update).toHaveBeenCalledWith(ID, "u1", { itemCount: null });
  });

  it("accepts a 1000-char error and an itemCount at the integer max", async () => {
    pl.update.mockResolvedValue(ROW);
    expect((await patch({ lastSyncError: "e".repeat(1000) })).status).toBe(200);
    expect((await patch({ itemCount: 2_147_483_647 })).status).toBe(200);
  });

  it.each([
    ["an empty body", {}],
    ["url (not editable)", { url: "https://youtube.com/playlist?list=PLnew" }],
    ["url alongside a real field", { url: "https://youtube.com/playlist?list=PLnew", title: "x" }],
    ["url as null", { url: null }],
    ["an unknown key", { name: "x" }],
    ["an unknown key alongside a real field", { title: "x", newClips: 3 }],
    ["platform (derived, not editable)", { platform: "youtube" }],
    ["an unknown lastSyncStatus", { lastSyncStatus: "partial" }],
    ["a non-ISO lastSyncedAt", { lastSyncedAt: "yesterday" }],
    ["lastSyncedAt as a number", { lastSyncedAt: 1797152541761 }],
    ["lastSyncError over 1000", { lastSyncError: "e".repeat(1001) }],
    ["lastSyncError as an object", { lastSyncError: { message: "x" } }],
    ["a negative itemCount", { itemCount: -1 }],
    ["a fractional itemCount", { itemCount: 1.5 }],
    ["itemCount as a string", { itemCount: "12" }],
    ["itemCount past the integer max", { itemCount: 2_147_483_648 }],
    ["title over 300", { title: "x".repeat(301) }],
    ["note over 2000", { note: "x".repeat(2001) }],
  ])("400 on %s without touching the repo", async (_label, body) => {
    const res = await patch(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^Validation failed/);
    expect(pl.update).not.toHaveBeenCalled();
  });

  it("names url in the error when a patch tries to change it", async () => {
    const res = await patch({ url: "https://youtube.com/playlist?list=PLnew", title: "x" });
    const body = await res.json();
    expect(body.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "url", message: expect.stringMatching(/not editable/) })]),
    );
  });

  it("400 for a non-uuid id", async () => {
    const res = await patch({ title: "x" }, JWT, "not-an-id");
    expect(res.status).toBe(400);
    expect(pl.update).not.toHaveBeenCalled();
  });

  it("404 for a missing playlist or another user's (the repo is owner-scoped)", async () => {
    pl.update.mockResolvedValue(null);
    const res = await patch({ title: "mine now" }, { "X-Test-User": "u2" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
    expect(pl.update).toHaveBeenCalledWith(ID, "u2", { title: "mine now" });
  });

  it("lowercases an uppercase id", async () => {
    pl.update.mockResolvedValue(ROW);
    await patch({ title: "x" }, JWT, ID.toUpperCase());
    expect(pl.update).toHaveBeenCalledWith(ID, "u1", { title: "x" });
  });
});

describe("DELETE /api/humor/playlists/:id", () => {
  it("204 when deleted; only the playlist repo is called (entries stay)", async () => {
    pl.del.mockResolvedValue(true);
    const res = await send("DELETE", `/playlists/${ID}`);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(pl.del).toHaveBeenCalledWith(ID, "u1");
    expectNoEntryRepoCalls();
  });

  it("404 when missing or another user's", async () => {
    pl.del.mockResolvedValue(false);
    const res = await send("DELETE", `/playlists/${ID}`, undefined, { "X-Test-User": "u2" });
    expect(res.status).toBe(404);
    expect(pl.del).toHaveBeenCalledWith(ID, "u2");
  });

  it("400 for a non-uuid id", async () => {
    const res = await send("DELETE", "/playlists/nope");
    expect(res.status).toBe(400);
    expect(pl.del).not.toHaveBeenCalled();
  });
});

describe("every playlist route needs humor:write on a PAT", () => {
  const calls: [string, string, unknown?][] = [
    ["GET", "/playlists"],
    ["POST", "/playlists", { url: "https://youtube.com/playlist?list=PL1" }],
    ["PATCH", `/playlists/${ID}`, { title: "x" }],
    ["DELETE", `/playlists/${ID}`],
  ];

  function serveAll() {
    pl.list.mockResolvedValue([]);
    pl.create.mockResolvedValue({ playlist: ROW });
    pl.update.mockResolvedValue(ROW);
    pl.del.mockResolvedValue(true);
  }

  it.each(calls)("401s %s %s without auth", async (method, path, body) => {
    const res = await send(method, path, body, {});
    expect(res.status).toBe(401);
  });

  it.each(calls)("403s %s %s for a PAT without the scope, before the repo", async (method, path, body) => {
    const res = await send(method, path, body, ENTRIES_PAT);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Token missing required scope: humor:write");
    for (const fn of Object.values(pl)) expect(fn).not.toHaveBeenCalled();
  });

  it.each(calls)("403s %s %s for a scopeless PAT", async (method, path, body) => {
    const res = await send(method, path, body, { "X-Test-User": "u1", "X-Test-Scopes": "" });
    expect(res.status).toBe(403);
  });

  it.each(calls)("serves %s %s to a humor:write PAT", async (method, path, body) => {
    serveAll();
    const res = await send(method, path, body, HUMOR_PAT);
    expect(res.status).toBeLessThan(300);
  });

  it.each(calls)("serves %s %s to a browser session (JWT bypasses scopes)", async (method, path, body) => {
    serveAll();
    const res = await send(method, path, body, JWT);
    expect(res.status).toBeLessThan(300);
  });
});

describe("playlist writes share the per-PAT humor-write bucket (60/min) with entry writes", () => {
  const PAT = { ...HUMOR_PAT, "X-Test-Token": "tok-1" };

  it("60 entry writes use up the bucket, so the next playlist write is a 429", async () => {
    entries.create.mockResolvedValue({ entry: ENTRY_ROW });
    for (let i = 0; i < 60; i++) {
      const res = await send("POST", "", { url: `https://youtu.be/clip${i}` }, PAT);
      expect(res.status).toBe(201);
    }
    pl.create.mockResolvedValue({ playlist: ROW });
    pl.update.mockResolvedValue(ROW);
    pl.del.mockResolvedValue(true);
    expect((await post({ url: "https://youtube.com/playlist?list=PL1" }, PAT)).status).toBe(429);
    expect((await patch({ title: "x" }, PAT)).status).toBe(429);
    expect((await send("DELETE", `/playlists/${ID}`, undefined, PAT)).status).toBe(429);
    expect(pl.create).not.toHaveBeenCalled();
    expect(pl.update).not.toHaveBeenCalled();
    expect(pl.del).not.toHaveBeenCalled();
  });

  it("playlist writes count against entry writes too; reads are not limited", async () => {
    pl.update.mockResolvedValue(ROW);
    for (let i = 0; i < 60; i++) {
      expect((await patch({ itemCount: i }, PAT)).status).toBe(200);
    }
    expect((await send("POST", "", { url: "https://youtu.be/one-more" }, PAT)).status).toBe(429);
    pl.list.mockResolvedValue([]);
    expect((await send("GET", "/playlists", undefined, PAT)).status).toBe(200);
  });

  it("another token has its own bucket, and browser sessions are never limited", async () => {
    pl.update.mockResolvedValue(ROW);
    for (let i = 0; i < 60; i++) await patch({ itemCount: i }, PAT);
    expect((await patch({ itemCount: 1 }, { ...HUMOR_PAT, "X-Test-Token": "tok-2" })).status).toBe(200);
    expect((await patch({ itemCount: 1 }, JWT)).status).toBe(200);
  });
});
