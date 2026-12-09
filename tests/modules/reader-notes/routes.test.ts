import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const { mockSelect, mockInsert, mockUpdate, mockDelete, mockQueueNote, mockIsSiteOwner } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockQueueNote: vi.fn(),
  mockIsSiteOwner: vi.fn(),
}));

vi.mock("@/db/client", () => ({ db: { select: mockSelect, insert: mockInsert, update: mockUpdate, delete: mockDelete } }));
vi.mock("@/db/schema", () => ({
  readerNotes: {
    id: "rn.id",
    userId: "rn.userId",
    surface: "rn.surface",
    resourceId: "rn.resourceId",
    parentId: "rn.parentId",
    content: "rn.content",
    createdAt: "rn.createdAt",
    editedAt: "rn.editedAt",
  },
  courses: { id: "c.id", visibility: "c.visibility", userId: "c.userId" },
  blogPosts: { id: "bp.id", status: "bp.status", authorId: "bp.authorId" },
  vocabWords: { id: "vw.id" },
}));
vi.mock("drizzle-orm", () => ({
  and: vi.fn((...a: unknown[]) => ({ and: a })),
  eq: vi.fn((c: unknown, v: unknown) => ({ eq: [c, v] })),
  asc: vi.fn((c: unknown) => ({ asc: c })),
}));
vi.mock("@/modules/knowledge/ingest", () => ({ queueNoteForKnowledge: mockQueueNote }));
vi.mock("@/modules/shared/edit-stamp", () => ({
  stampIfChanged: (content: unknown, next: unknown, stamp: unknown) => ({ stampIfChanged: [content, next, stamp] }),
}));
vi.mock("@/modules/courses/repo", () => ({ isSiteOwner: mockIsSiteOwner }));
vi.mock("@/modules/auth/middleware", () => ({
  requireAuth: async (c: any, next: any) => {
    const u = c.req.header("X-Test-User");
    if (!u) return c.json({ error: "auth" }, 401);
    c.set("userId", u);
    c.set("tokenScopes", c.req.header("X-Test-Token") ? [] : null);
    await next();
  },
  requireBrowserSession: () => async (c: any, next: any) => {
    if (c.get("tokenScopes") !== null) return c.json({ error: "browser only" }, 403);
    await next();
  },
}));

import { eq } from "drizzle-orm";
import { readerNotesRoutes } from "@/modules/reader-notes/routes";

const app = new Hono().route("/api/reader-notes", readerNotesRoutes);
const POST_ID = "22222222-2222-4222-8222-222222222222";
const NOTE_ID = "33333333-3333-4333-8333-333333333333";
const anchor = { target: "body", quote: "idempotent" };

function selectReturns(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  for (const m of ["from", "where", "orderBy"]) chain[m] = vi.fn(() => chain);
  Object.assign(chain, { then: (r: any, j: any) => Promise.resolve(rows).then(r, j) });
  mockSelect.mockReturnValueOnce(chain);
}

let inserted: Record<string, unknown> | null = null;
beforeEach(() => {
  vi.clearAllMocks();
  mockSelect.mockReset();
  mockIsSiteOwner.mockResolvedValue(false);
  inserted = null;
  mockInsert.mockReturnValue({
    values: (v: Record<string, unknown>) => {
      inserted = v;
      return { returning: () => Promise.resolve([{ id: NOTE_ID, ...v }]) };
    },
  });
});

const post = (body: unknown, headers: Record<string, string> = { "X-Test-User": "u1" }) =>
  app.request("/api/reader-notes", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("reader notes", () => {
  it("lists only the caller's notes on one resource", async () => {
    selectReturns([{ id: NOTE_ID }]);
    const res = await app.request(`/api/reader-notes?surface=blog&resource=${POST_ID}`, { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(200);
    expect(vi.mocked(eq)).toHaveBeenCalledWith("rn.userId", "u1");
  });

  it("refuses PATs and signed-out callers", async () => {
    expect((await post({ surface: "blog", resource: POST_ID, content: "x", anchor }, {})).status).toBe(401);
    expect((await post({ surface: "blog", resource: POST_ID, content: "x", anchor }, { "X-Test-User": "u1", "X-Test-Token": "t" })).status).toBe(403);
  });

  it("creates a note with its AI stamp and queues it for knowledge", async () => {
    const meta = { kind: "ai", provider: "openai", model: "gpt-5-nano" };
    selectReturns([{ status: "published", authorId: "u2" }]);
    const res = await post({ surface: "blog", resource: POST_ID.toUpperCase(), content: "Same result twice.", anchor, meta });
    expect(res.status).toBe(201);
    expect(inserted).toMatchObject({ userId: "u1", surface: "blog", resourceId: POST_ID, meta, parentId: null });
    expect(mockQueueNote).toHaveBeenCalledWith({ userId: "u1", quote: "idempotent", content: "Same result twice.", app: "blog" });
  });

  it("files a course note to knowledge only when the course is public", async () => {
    selectReturns([{ visibility: "public", userId: "u2" }]);
    expect((await post({ surface: "course", resource: POST_ID, content: "A pixel.", anchor })).status).toBe(201);
    expect(inserted).toMatchObject({ surface: "course", resourceId: POST_ID });
    expect(mockQueueNote).toHaveBeenCalledWith(expect.objectContaining({ app: "course" }));

    mockQueueNote.mockClear();
    selectReturns([{ visibility: "private", userId: "u1" }]);
    expect((await post({ surface: "course", resource: POST_ID, content: "A pixel.", anchor })).status).toBe(201);
    expect(mockQueueNote).not.toHaveBeenCalled();
  });

  it("lets the site owner note a private course they did not create, without filing it", async () => {
    mockIsSiteOwner.mockResolvedValueOnce(true);
    selectReturns([{ visibility: "private", userId: "u2" }]);
    expect((await post({ surface: "course", resource: POST_ID, content: "A pixel.", anchor })).status).toBe(201);
    expect(mockIsSiteOwner).toHaveBeenCalledWith("u1");
    expect(mockQueueNote).not.toHaveBeenCalled();
  });

  it("answers 404 for a page that is missing or the caller cannot read, and saves nothing", async () => {
    const cases: Array<[string, unknown[]]> = [
      ["knowledge", []],
      ["blog", []],
      ["blog", [{ status: "trashed", authorId: "u1" }]],
      ["blog", [{ status: "draft", authorId: "u2" }]],
      ["course", []],
      ["course", [{ visibility: "private", userId: "u2" }]],
    ];
    for (const [surface, rows] of cases) {
      selectReturns(rows);
      const res = await post({ surface, resource: POST_ID, content: "x", anchor });
      expect(res.status, `${surface} ${JSON.stringify(rows)}`).toBe(404);
      expect(await res.json()).toEqual({ error: "Not found" });
    }
    selectReturns([{ status: "draft", authorId: "u2" }]);
    expect((await post({ surface: "blog", resource: POST_ID, content: "x", parentId: NOTE_ID })).status).toBe(404);
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockQueueNote).not.toHaveBeenCalled();
  });

  it("files a blog note to knowledge only while the post is published", async () => {
    selectReturns([{ status: "draft", authorId: "u1" }]);
    expect((await post({ surface: "blog", resource: POST_ID, content: "Same result twice.", anchor })).status).toBe(201);
    expect(inserted).toMatchObject({ surface: "blog", resourceId: POST_ID });
    expect(vi.mocked(eq)).toHaveBeenCalledWith("bp.id", POST_ID);
    expect(mockQueueNote).not.toHaveBeenCalled();
  });

  it("files a note on an existing knowledge card, since cards are always public", async () => {
    selectReturns([{ id: POST_ID }]);
    expect((await post({ surface: "knowledge", resource: POST_ID, content: "x", anchor })).status).toBe(201);
    expect(vi.mocked(eq)).toHaveBeenCalledWith("vw.id", POST_ID);
    expect(mockQueueNote).toHaveBeenCalledWith(expect.objectContaining({ app: "knowledge" }));
  });

  it("needs an anchor on a note and forbids one on a reply", async () => {
    expect((await post({ surface: "knowledge", resource: POST_ID, content: "x" })).status).toBe(400);
    expect((await post({ surface: "knowledge", resource: POST_ID, content: "x", anchor, parentId: NOTE_ID })).status).toBe(400);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("only replies under your own top-level note on the same page", async () => {
    selectReturns([{ status: "published", authorId: "u2" }]);
    selectReturns([]);
    expect((await post({ surface: "blog", resource: POST_ID, content: "x", parentId: NOTE_ID })).status).toBe(400);
    selectReturns([{ status: "published", authorId: "u2" }]);
    selectReturns([{ id: NOTE_ID, parentId: null, resourceId: POST_ID, surface: "blog" }]);
    const res = await post({ surface: "blog", resource: POST_ID, content: "reply", parentId: NOTE_ID });
    expect(res.status).toBe(201);
    expect(inserted).toMatchObject({ parentId: NOTE_ID, anchor: null });
    expect(mockQueueNote).not.toHaveBeenCalled();
  });

  it("deletes only the caller's own note", async () => {
    mockDelete.mockReturnValueOnce({ where: () => ({ returning: () => Promise.resolve([]) }) });
    const res = await app.request(`/api/reader-notes/${NOTE_ID}`, { method: "DELETE", headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(404);
  });

  describe("PATCH /:id", () => {
    let set: Record<string, unknown> | null = null;
    let where: unknown = null;
    const updateReturns = (rows: unknown[]) =>
      mockUpdate.mockReturnValueOnce({
        set: (v: Record<string, unknown>) => {
          set = v;
          return { where: (w: unknown) => ((where = w), { returning: () => Promise.resolve(rows) }) };
        },
      });
    const patch = (body: unknown, headers: Record<string, string> = { "X-Test-User": "u1" }) =>
      app.request(`/api/reader-notes/${NOTE_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    it("rewrites the caller's own note and stamps editedAt only when the content changes", async () => {
      updateReturns([{ id: NOTE_ID, content: "Fixed.", editedAt: "2026-12-09T00:00:00Z" }]);
      const res = await patch({ content: "  Fixed.  " });
      expect(res.status).toBe(200);
      expect((await res.json()).note).toMatchObject({ id: NOTE_ID, content: "Fixed." });
      expect(set).toEqual({ content: "Fixed.", editedAt: { stampIfChanged: ["rn.content", "Fixed.", "rn.editedAt"] } });
      expect(where).toEqual({ and: [{ eq: ["rn.id", NOTE_ID] }, { eq: ["rn.userId", "u1"] }] });
      expect(mockQueueNote).not.toHaveBeenCalled();
    });

    it("answers 404 for someone else's note or a missing one", async () => {
      updateReturns([]);
      const res = await patch({ content: "x" });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Note not found" });
    });

    it("refuses blank content, other fields, PATs and signed-out callers", async () => {
      expect((await patch({ content: "   " })).status).toBe(400);
      expect((await patch({ content: "x", anchor })).status).toBe(400);
      expect((await patch({ content: "x" }, {})).status).toBe(401);
      expect((await patch({ content: "x" }, { "X-Test-User": "u1", "X-Test-Token": "t" })).status).toBe(403);
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });
});
