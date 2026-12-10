import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const m = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  del: vi.fn(),
}));

vi.mock("@/modules/humor/repo", () => ({
  listHumorEntries: m.list,
  getHumorEntry: m.get,
  createHumorEntry: m.create,
  updateHumorEntry: m.update,
  deleteHumorEntry: m.del,
}));
vi.mock("@/modules/shared/rate-limit", () => ({
  createPATRateLimit: () => async (_c: any, next: any) => {
    await next();
  },
}));
// Fake only the token resolution; keep the real requireScope so the PAT gate
// is exercised as shipped. X-Test-Scopes marks the caller as a PAT.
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
      await next();
    },
  };
});

import { humorRoutes } from "@/modules/humor/routes";

beforeEach(() => vi.clearAllMocks());
const app = new Hono().route("/api/humor", humorRoutes);

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const CREATED = new Date("2026-12-01T10:00:00.000Z");
const UPDATED = new Date("2026-12-02T11:30:00.000Z");

const ROW = {
  id: ID,
  userId: "u1",
  url: "https://instagram.com/reel/C1x2y3/",
  platform: "instagram",
  source: "bank",
  title: null,
  note: "the cat at 0:12",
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
const post = (body: unknown, headers?: Record<string, string>) => send("POST", "", body, headers);
const patch = (body: unknown, headers?: Record<string, string>, id = ID) =>
  send("PATCH", `/${id}`, body, headers);

describe("POST /api/humor", () => {
  it("401 without auth", async () => {
    const res = await app.request("/api/humor", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://youtu.be/abc" }),
    });
    expect(res.status).toBe(401);
  });

  it("201 with the entry; stores the normalized url and the derived platform", async () => {
    m.create.mockResolvedValue({ entry: ROW });
    const res = await post({
      url: "  https://www.instagram.com/reel/C1x2y3/?igsh=MWZ4dGJ0#x ",
      note: "  the cat at 0:12  ",
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      id: ID,
      url: "https://instagram.com/reel/C1x2y3/",
      platform: "instagram",
      source: "bank",
      title: null,
      note: "the cat at 0:12",
      status: "pending",
      summary: null,
      tags: [],
      analysis: null,
      trendMonth: null,
      watchedAt: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-02T11:30:00.000Z",
    });
    expect(m.create).toHaveBeenCalledWith({
      userId: "u1",
      url: "https://instagram.com/reel/C1x2y3/",
      platform: "instagram",
      source: "bank",
      title: null,
      note: "the cat at 0:12",
      trendMonth: null,
    });
  });

  it("takes source, title and trendMonth for a research entry", async () => {
    m.create.mockResolvedValue({ entry: { ...ROW, source: "research", trendMonth: "2026-11" } });
    const res = await post({
      url: "https://www.youtube.com/watch?v=abc&si=zzz&t=7",
      source: "research",
      title: "  Trending thing  ",
      trendMonth: "2026-11",
    });
    expect(res.status).toBe(201);
    expect(m.create).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://youtube.com/watch?v=abc&t=7",
        platform: "youtube",
        source: "research",
        title: "Trending thing",
        trendMonth: "2026-11",
      }),
    );
  });

  it("collapses a blank note to null", async () => {
    m.create.mockResolvedValue({ entry: ROW });
    const res = await post({ url: "https://b23.tv/AbC", note: "   " });
    expect(res.status).toBe(201);
    expect(m.create).toHaveBeenCalledWith(expect.objectContaining({ note: null, platform: "bilibili" }));
  });

  it.each([
    ["missing url", {}],
    ["not a url", { url: "not a url" }],
    ["javascript: url", { url: "javascript:alert(1)" }],
    ["data: url", { url: "data:text/html,<b>x</b>" }],
    ["file: url", { url: "file:///etc/passwd" }],
    ["ftp: url", { url: "ftp://example.com/a.mp4" }],
    ["url over 2048", { url: `https://youtube.com/watch?v=${"a".repeat(2048)}` }],
    ["trendMonth with no zero pad", { url: "https://youtu.be/a", trendMonth: "2026-1" }],
    ["trendMonth month 13", { url: "https://youtu.be/a", trendMonth: "2026-13" }],
    ["trendMonth as a date", { url: "https://youtu.be/a", trendMonth: "2026-11-01" }],
    ["unknown source", { url: "https://youtu.be/a", source: "friend" }],
    ["note over 2000", { url: "https://youtu.be/a", note: "x".repeat(2001) }],
    ["title over 300", { url: "https://youtu.be/a", title: "x".repeat(301) }],
  ])("400 on %s without touching the repo", async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^Validation failed/);
    expect(m.create).not.toHaveBeenCalled();
  });

  it("409 with the existing entry's id on a duplicate", async () => {
    m.create.mockResolvedValue({ duplicateId: OTHER_ID });
    const res = await post({ url: "https://www.instagram.com/reel/C1x2y3/?igsh=other" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.id).toBe(OTHER_ID);
    expect(typeof body.error).toBe("string");
  });
});

describe("GET /api/humor", () => {
  it("lists newest first with the default limit, no cursor on a short page", async () => {
    m.list.mockResolvedValue([ROW]);
    const res = await send("GET", "");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nextCursor).toBeNull();
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({ id: ID, platform: "instagram", createdAt: CREATED.toISOString() });
    expect(body.entries[0]).not.toHaveProperty("userId");
    expect(m.list).toHaveBeenCalledWith("u1", {
      source: undefined,
      status: undefined,
      q: undefined,
      limit: 100,
      cursor: undefined,
    });
  });

  it("passes the filters and emits a compound cursor on a full page", async () => {
    const second = { ...ROW, id: OTHER_ID, createdAt: new Date("2026-11-30T00:00:00.000Z") };
    m.list.mockResolvedValue([ROW, second]);
    const cursor = `2026-12-05T00:00:00.000Z_${ID}`;
    const res = await send(
      "GET",
      `?source=research&status=watched&q=${encodeURIComponent("  cat  ")}&limit=2&cursor=${cursor}`,
    );
    expect(res.status).toBe(200);
    expect((await res.json()).nextCursor).toBe(`2026-11-30T00:00:00.000Z_${OTHER_ID}`);
    expect(m.list).toHaveBeenCalledWith("u1", {
      source: "research",
      status: "watched",
      q: "cat",
      limit: 2,
      cursor,
    });
  });

  it("treats an empty q as no search", async () => {
    m.list.mockResolvedValue([]);
    await send("GET", "?q=%20%20");
    expect(m.list).toHaveBeenCalledWith("u1", expect.objectContaining({ q: undefined }));
  });

  it("passes a long pasted link through whole (q is not capped at a search-box length)", async () => {
    m.list.mockResolvedValue([]);
    const link = `https://bilibili.com/video/BV1xx?${"p=1&".repeat(80)}x=1`;
    expect(link.length).toBeGreaterThan(300);
    const res = await send("GET", `?q=${encodeURIComponent(link)}`);
    expect(res.status).toBe(200);
    expect(m.list).toHaveBeenCalledWith("u1", expect.objectContaining({ q: link }));
  });

  it("cuts an over-long q to 2048 chars instead of answering 400", async () => {
    m.list.mockResolvedValue([]);
    const res = await send("GET", `?q=${"a".repeat(3000)}`);
    expect(res.status).toBe(200);
    expect(m.list).toHaveBeenCalledWith("u1", expect.objectContaining({ q: "a".repeat(2048) }));
  });

  it("drops half an emoji left at the cut", async () => {
    m.list.mockResolvedValue([]);
    // 2047 'a's then an emoji (2 UTF-16 units): the cut at 2048 keeps only its high surrogate
    const res = await send("GET", `?q=${"a".repeat(2047)}${encodeURIComponent("\u{1F602}")}`);
    expect(res.status).toBe(200);
    expect(m.list).toHaveBeenCalledWith("u1", expect.objectContaining({ q: "a".repeat(2047) }));
  });

  it.each([
    ["limit 0", "?limit=0"],
    ["limit 201", "?limit=201"],
    ["a bad cursor", "?cursor=yesterday"],
    ["a bad source", "?source=friends"],
    ["a bad status", "?status=done"],
  ])("400 on %s", async (_label, qs) => {
    const res = await send("GET", qs);
    expect(res.status).toBe(400);
    expect(m.list).not.toHaveBeenCalled();
  });
});

describe("GET /api/humor/:id", () => {
  it("200 with the entry; an uppercase id is lowercased", async () => {
    m.get.mockResolvedValue({ ...ROW, watchedAt: UPDATED, status: "watched", tags: ["cat"] });
    const res = await send("GET", `/${ID.toUpperCase()}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: ID, status: "watched", watchedAt: UPDATED.toISOString(), tags: ["cat"] });
    expect(m.get).toHaveBeenCalledWith(ID, "u1");
  });

  it("404 for another user's entry (the repo is owner-scoped)", async () => {
    m.get.mockResolvedValue(null);
    const res = await send("GET", `/${ID}`, undefined, { "X-Test-User": "u2" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
    expect(m.get).toHaveBeenCalledWith(ID, "u2");
  });

  it("400 for a non-uuid id", async () => {
    const res = await send("GET", "/not-an-id");
    expect(res.status).toBe(400);
    expect(m.get).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/humor/:id", () => {
  it("200 with the watcher's write-back; tags trimmed and deduped case-insensitively", async () => {
    m.update.mockResolvedValue({ ...ROW, status: "watched", summary: "A cat falls off a desk" });
    const analysis = { beats: [{ t: 12, what: "cat falls" }], why: "timing" };
    const res = await patch(
      {
        status: "watched",
        summary: "  A cat falls off a desk  ",
        tags: [" cat ", "Fail", "CAT", "fail", "slapstick"],
        analysis,
      },
      HUMOR_PAT,
    );
    expect(res.status).toBe(200);
    expect((await res.json()).summary).toBe("A cat falls off a desk");
    expect(m.update).toHaveBeenCalledWith(ID, "u1", {
      status: "watched",
      summary: "A cat falls off a desk",
      tags: ["cat", "Fail", "slapstick"],
      analysis,
    });
  });

  it("converts watchedAt to a Date and lets null clear note, title, trendMonth, analysis", async () => {
    m.update.mockResolvedValue(ROW);
    const res = await patch({
      watchedAt: "2026-12-03T04:05:06+08:00",
      note: null,
      title: null,
      trendMonth: null,
      analysis: null,
      source: "research",
    });
    expect(res.status).toBe(200);
    const sent = m.update.mock.calls[0][2];
    expect(sent.watchedAt).toBeInstanceOf(Date);
    expect(sent.watchedAt.toISOString()).toBe("2026-12-02T20:05:06.000Z");
    expect(sent).toMatchObject({ note: null, title: null, trendMonth: null, analysis: null, source: "research" });
  });

  it("drops lone surrogates from analysis strings and keys (jsonb rejects them)", async () => {
    m.update.mockResolvedValue(ROW);
    const res = await app.request(`/api/humor/${ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...JWT },
      // Raw JSON so the \ud83d escape reaches the server as a lone surrogate.
      body: '{"analysis":{"quote":"lol \\ud83d","k\\ud83d":["ok \\ud83d\\ude02"]}}',
    });
    expect(res.status).toBe(200);
    expect(m.update.mock.calls[0][2].analysis).toEqual({ quote: "lol ", k: ["ok \u{1F602}"] });
  });

  it.each([
    ["an empty body", {}],
    ["url (not editable)", { url: "https://youtu.be/new" }],
    ["url alongside a real field", { url: "https://youtu.be/new", note: "x" }],
    ["analysis over 64 KB", { analysis: { blob: "x".repeat(64 * 1024) } }],
    ["analysis as an array", { analysis: [1, 2, 3] }],
    ["analysis as a string", { analysis: "funny" }],
    ["31 tags", { tags: Array.from({ length: 31 }, (_, i) => `t${i}`) }],
    ["a 41-char tag", { tags: ["x".repeat(41)] }],
    ["a blank tag", { tags: ["cat", "   "] }],
    ["a bad trendMonth", { trendMonth: "Nov 2026" }],
    ["an unknown status", { status: "done" }],
    ["summary over 4000", { summary: "x".repeat(4001) }],
    ["a non-ISO watchedAt", { watchedAt: "yesterday" }],
  ])("400 on %s without touching the repo", async (_label, body) => {
    const res = await patch(body);
    expect(res.status).toBe(400);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("names url in the error when a patch tries to change it", async () => {
    const res = await patch({ url: "https://youtu.be/new", note: "x" });
    const body = await res.json();
    expect(body.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "url", message: expect.stringMatching(/not editable/) })]),
    );
  });

  it("accepts analysis just under 64 KB", async () => {
    m.update.mockResolvedValue(ROW);
    // {"blob":"..."} is 11 bytes of wrapper.
    const res = await patch({ analysis: { blob: "x".repeat(64 * 1024 - 11) } });
    expect(res.status).toBe(200);
  });

  it("404 for another user's entry", async () => {
    m.update.mockResolvedValue(null);
    const res = await patch({ note: "mine now" }, { "X-Test-User": "u2" });
    expect(res.status).toBe(404);
    expect(m.update).toHaveBeenCalledWith(ID, "u2", { note: "mine now" });
  });
});

describe("DELETE /api/humor/:id", () => {
  it("204 when deleted", async () => {
    m.del.mockResolvedValue(true);
    const res = await send("DELETE", `/${ID}`);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(m.del).toHaveBeenCalledWith(ID, "u1");
  });

  it("404 for another user's entry", async () => {
    m.del.mockResolvedValue(false);
    const res = await send("DELETE", `/${ID}`, undefined, { "X-Test-User": "u2" });
    expect(res.status).toBe(404);
  });
});

describe("every route needs humor:write on a PAT", () => {
  const calls: [string, string, unknown?][] = [
    ["GET", ""],
    ["GET", `/${ID}`],
    ["POST", "", { url: "https://youtu.be/abc" }],
    ["PATCH", `/${ID}`, { note: "x" }],
    ["DELETE", `/${ID}`],
  ];

  it.each(calls)("403s %s %s for a PAT without the scope, before the repo", async (method, path, body) => {
    const res = await send(method, path, body, ENTRIES_PAT);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Token missing required scope: humor:write");
    for (const fn of Object.values(m)) expect(fn).not.toHaveBeenCalled();
  });

  it.each(calls)("403s %s %s for a scopeless PAT", async (method, path, body) => {
    const res = await send(method, path, body, { "X-Test-User": "u1", "X-Test-Scopes": "" });
    expect(res.status).toBe(403);
  });

  it.each(calls)("serves %s %s to a humor:write PAT", async (method, path, body) => {
    m.list.mockResolvedValue([]);
    m.get.mockResolvedValue(ROW);
    m.create.mockResolvedValue({ entry: ROW });
    m.update.mockResolvedValue(ROW);
    m.del.mockResolvedValue(true);
    const res = await send(method, path, body, HUMOR_PAT);
    expect(res.status).toBeLessThan(300);
  });

  it.each(calls)("serves %s %s to a browser session (JWT bypasses scopes)", async (method, path, body) => {
    m.list.mockResolvedValue([]);
    m.get.mockResolvedValue(ROW);
    m.create.mockResolvedValue({ entry: ROW });
    m.update.mockResolvedValue(ROW);
    m.del.mockResolvedValue(true);
    const res = await send(method, path, body, JWT);
    expect(res.status).toBeLessThan(300);
  });
});
