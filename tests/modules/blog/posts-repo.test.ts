// tests/modules/blog/posts-repo.test.ts — SHAN-478 Phase 1
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSelect, mockInsert, mockUpdate, mockTransaction } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockTransaction: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate, transaction: mockTransaction },
}));
// Column refs have to be defined objects, not undefined: the assertions below
// use expect.anything() on the column argument, which does not match undefined.
vi.mock("@/db/schema", () => {
  const table = (name: string) =>
    new Proxy({} as Record<string, unknown>, {
      get: (_t, prop) => ({ table: name, column: String(prop) }),
    });
  return {
    blogPosts: table("blog_posts"),
    blogVersions: table("blog_versions"),
    users: table("users"),
  };
});
vi.mock("@/modules/shared/keyset", () => ({
  parseKeysetCursor: vi.fn((raw?: string) => (raw ? { ts: new Date(raw), id: "p9" } : null)),
  keysetBefore: vi.fn((ts: unknown, id: unknown, cursor: unknown) => ({ keyset: [ts, id, cursor] })),
}));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ eq: [c, v] })),
  and: vi.fn((...a: unknown[]) => ({ and: a })),
  or: vi.fn((...a: unknown[]) => ({ or: a })),
  desc: vi.fn((c: unknown) => ({ c, dir: "desc" })),
  lt: vi.fn((c: unknown, v: unknown) => ({ lt: [c, v] })),
  asc: vi.fn((c: unknown) => ({ c, dir: "asc" })),
  ilike: vi.fn((c: unknown, v: unknown) => ({ ilike: [c, v] })),
  sql: Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
      __sql: strings.join("?"),
      values,
    })),
    { raw: vi.fn() }
  ),
  getTableColumns: vi.fn(() => ({})),
}));

function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {};
  const t = Promise.resolve(rows);
  for (const m of ["from", "where", "orderBy", "limit", "leftJoin"]) c[m] = vi.fn(() => c);
  Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
  return c;
}

// The mocked predicate builders, imported so the neighbour query's WHERE and
// ORDER BY can be asserted without a real database.
import type { Mock } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  hashContent,
  createPost,
  getAdjacentPosts,
  getPostBySlug,
  listPosts,
  slugTaken,
  softDeletePost,
  updatePostMeta,
} from "@/modules/blog/posts-repo";

beforeEach(() => vi.clearAllMocks());

describe("hashContent", () => {
  it("is a stable sha256 hex digest", () => {
    expect(hashContent("hello")).toBe(hashContent("hello"));
    expect(hashContent("hello")).toHaveLength(64);
    expect(hashContent("hello")).not.toBe(hashContent("hello "));
  });
});

describe("createPost", () => {
  it("inserts the post and version 1, then points currentVersionId at it", async () => {
    const tx = {
      insert: vi
        .fn()
        .mockReturnValueOnce({
          values: vi.fn(() => ({
            returning: vi.fn(() =>
              Promise.resolve([{ id: "p1", slug: "hello-world", currentVersionId: null }])
            ),
          })),
        })
        .mockReturnValueOnce({
          values: vi.fn(() => ({
            returning: vi.fn(() => Promise.resolve([{ id: "v1", versionNum: 1 }])),
          })),
        }),
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })) })),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    const result = await createPost({
      slug: "hello-world",
      title: "Hello World",
      authorId: "u1",
      content: "body",
    });

    expect(result.post.currentVersionId).toBe("v1");
    expect(result.version.versionNum).toBe(1);
    expect(tx.insert).toHaveBeenCalledTimes(2);
    expect(tx.update).toHaveBeenCalledTimes(1);
  });

  it("stores a markdown-aware word count for the initial body (SHAN-541)", async () => {
    const postValues = vi.fn(() => ({
      returning: vi.fn(() => Promise.resolve([{ id: "p1" }])),
    }));
    const tx = {
      insert: vi
        .fn()
        .mockReturnValueOnce({ values: postValues })
        .mockReturnValueOnce({
          values: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: "v1" }])) })),
        }),
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })) })),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    await createPost({
      slug: "s",
      title: "t",
      authorId: "u1",
      // A whitespace split would say 8 here; only three of those are words.
      content: ["# Heading", "", "- one", "- two", "", "```js", "const a = 1;", "```"].join("\n"),
    });

    expect(postValues).toHaveBeenCalledWith(expect.objectContaining({ wordCount: 3 }));
  });

  it("defaults timezone, tags and status when omitted", async () => {
    const postValues = vi.fn(() => ({
      returning: vi.fn(() => Promise.resolve([{ id: "p1" }])),
    }));
    const tx = {
      insert: vi
        .fn()
        .mockReturnValueOnce({ values: postValues })
        .mockReturnValueOnce({
          values: vi.fn(() => ({
            returning: vi.fn(() => Promise.resolve([{ id: "v1", versionNum: 1 }])),
          })),
        }),
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })) })),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    await createPost({ slug: "s", title: "T", authorId: "u1", content: "c" });

    expect(postValues).toHaveBeenCalledWith(
      expect.objectContaining({
        authorTimezone: "America/Chicago",
        tags: [],
        status: "published",
      })
    );
  });
});

describe("getPostBySlug", () => {
  it("returns the post with a flattened author for a published row", async () => {
    mockSelect.mockReturnValue(
      chain([
        {
          post: { id: "p1", authorId: "u1", status: "published" },
          currentVersion: { versionNum: 2, content: "body" },
          authorName: "Shane",
          authorAvatarUrl: "http://a/x.png",
        },
      ])
    );
    const row = await getPostBySlug("hello-world");
    expect(row?.author).toEqual({ id: "u1", name: "Shane", avatarUrl: "http://a/x.png" });
    expect(row?.currentVersion?.content).toBe("body");
  });

  it("returns null when the slug does not exist", async () => {
    mockSelect.mockReturnValue(chain([]));
    expect(await getPostBySlug("nope")).toBeNull();
  });

  it("hides a trashed post even from its own author", async () => {
    mockSelect.mockReturnValue(
      chain([{ post: { id: "p1", authorId: "u1", status: "trashed" }, currentVersion: null }])
    );
    expect(await getPostBySlug("gone", "u1")).toBeNull();
  });

  it("hides a draft from anonymous readers and other users", async () => {
    mockSelect.mockReturnValue(
      chain([{ post: { id: "p1", authorId: "u1", status: "draft" }, currentVersion: null }])
    );
    expect(await getPostBySlug("wip")).toBeNull();

    mockSelect.mockReturnValue(
      chain([{ post: { id: "p1", authorId: "u1", status: "draft" }, currentVersion: null }])
    );
    expect(await getPostBySlug("wip", "u2")).toBeNull();
  });

  it("shows a draft to its own author", async () => {
    mockSelect.mockReturnValue(
      chain([
        {
          post: { id: "p1", authorId: "u1", status: "draft" },
          currentVersion: { versionNum: 1, content: "wip" },
          authorName: "Shane",
          authorAvatarUrl: null,
        },
      ])
    );
    const row = await getPostBySlug("wip", "u1");
    expect(row?.post.id).toBe("p1");
  });
});

describe("listPosts", () => {
  it("flattens the author and preserves row fields", async () => {
    mockSelect.mockReturnValue(
      chain([
        {
          id: "p1",
          slug: "a",
          authorId: "u1",
          publishedAt: new Date("2026-09-01T00:00:00Z"),
          authorName: "Shane",
          authorAvatarUrl: null,
        },
      ])
    );
    const rows = await listPosts({ limit: 20 });
    expect(rows[0].author).toEqual({ id: "u1", name: "Shane", avatarUrl: null });
    expect(rows[0]).not.toHaveProperty("authorName");
  });

  it("selects the denormalized word count so a tile has a reading time (SHAN-541)", async () => {
    mockSelect.mockReturnValue(chain([]));
    await listPosts({ limit: 20 });
    // The projection, not the row: the excerpt in this same select is capped
    // at 500 chars, so the count has to come off blog_posts or the tile is
    // stuck at "1 min read" for every post.
    const projection = mockSelect.mock.calls[0][0] as Record<string, unknown>;
    expect(projection.wordCount).toEqual({ table: "blog_posts", column: "wordCount" });
  });

  it("escapes LIKE wildcards in the search term", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    const { ilike } = await import("drizzle-orm");
    await listPosts({ limit: 20, q: "100%_off" });
    expect(ilike).toHaveBeenCalledWith(expect.anything(), "%100\\%\\_off%");
  });

  it("applies a keyset cursor when given one", async () => {
    mockSelect.mockReturnValue(chain([]));
    const { keysetBefore } = await import("@/modules/shared/keyset");
    await listPosts({ limit: 20, cursor: "2026-09-01T00:00:00.000Z" });
    expect(keysetBefore).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      ts: new Date("2026-09-01T00:00:00.000Z"),
      id: "p9",
    });
  });

  it("adds no keyset condition when no cursor is given", async () => {
    mockSelect.mockReturnValue(chain([]));
    const { keysetBefore } = await import("@/modules/shared/keyset");
    (keysetBefore as unknown as { mockClear: () => void }).mockClear();
    await listPosts({ limit: 20 });
    expect(keysetBefore).not.toHaveBeenCalled();
  });

  it("restricts to published only when no viewer is supplied", async () => {
    mockSelect.mockReturnValue(chain([]));
    const { or, eq } = await import("drizzle-orm");
    await listPosts({ limit: 20 });
    expect(or).not.toHaveBeenCalled();
    expect(eq).toHaveBeenCalledWith(expect.anything(), "published");
  });

  it("widens to the viewer's own drafts when an author id is supplied", async () => {
    mockSelect.mockReturnValue(chain([]));
    const { or, eq } = await import("drizzle-orm");
    await listPosts({ limit: 20, includeDraftsForAuthorId: "u1" });
    expect(or).toHaveBeenCalled();
    expect(eq).toHaveBeenCalledWith(expect.anything(), "draft");
    expect(eq).toHaveBeenCalledWith(expect.anything(), "u1");
  });
});

describe("updatePostMeta", () => {
  function updateChain(rows: unknown[]) {
    const set = vi.fn();
    const returning = vi.fn(() => Promise.resolve(rows));
    const where = vi.fn(() => ({ returning }));
    set.mockImplementation(() => ({ where }));
    mockUpdate.mockReturnValue({ set });
    return { set };
  }

  it("writes tags when supplied", async () => {
    const { set } = updateChain([{ id: "p1" }]);
    await updatePostMeta("a", "u1", { tags: ["x", "y"] });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ tags: ["x", "y"] }));
  });

  it("only bumps published_at conditionally, never with a bare timestamp", async () => {
    const { set } = updateChain([{ id: "p1" }]);
    await updatePostMeta("a", "u1", { status: "published" });
    const arg = set.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.status).toBe("published");
    // The guard is a SQL CASE on the OLD status, not `new Date()` — otherwise
    // re-saving an already-published post would jump it to the top of the index.
    expect(arg.publishedAt).not.toBeInstanceOf(Date);
    expect(String((arg.publishedAt as any).__sql)).toContain("case when");
  });

  it("does not touch published_at when unpublishing", async () => {
    const { set } = updateChain([{ id: "p1" }]);
    await updatePostMeta("a", "u1", { status: "draft" });
    expect(set.mock.calls[0][0]).not.toHaveProperty("publishedAt");
  });

  it("returns null when no row matched (wrong author)", async () => {
    updateChain([]);
    expect(await updatePostMeta("a", "someone-else", { tags: [] })).toBeNull();
  });

  // SHAN-756: a PATCH that repeats the stored metadata must keep the old
  // updatedAt (the sitemap lastmod and feed date_modified), so the stamp is a
  // CASE over the patched fields rather than a bare timestamp.
  it("stamps updatedAt only when a patched field differs from the stored one", async () => {
    const { set } = updateChain([{ id: "p1" }]);
    await updatePostMeta("a", "u1", { tags: ["x", "y"], coverImageUrl: null, status: "published" });
    const arg = set.mock.calls[0][0] as Record<string, any>;
    expect(arg.updatedAt).not.toBeInstanceOf(Date);
    expect(arg.updatedAt.__sql).toBe("case when ? then now() else ? end");
    const [changed, fallback] = arg.updatedAt.values;
    expect(fallback).toEqual({ table: "blog_posts", column: "updatedAt" });
    const checks = changed.or as Array<{ __sql: string; values: unknown[] }>;
    expect(checks.map((c) => c.__sql)).toEqual([
      "? is distinct from ?::jsonb",
      "? is distinct from ?",
      "? is distinct from ?",
    ]);
    expect(checks.map((c) => c.values)).toEqual([
      [{ table: "blog_posts", column: "tags" }, '["x","y"]'],
      [{ table: "blog_posts", column: "coverImageUrl" }, null],
      [{ table: "blog_posts", column: "status" }, "published"],
    ]);
  });

  it("skips fields left undefined", async () => {
    const { set } = updateChain([{ id: "p1" }]);
    await updatePostMeta("a", "u1", { status: "draft", tags: undefined });
    const arg = set.mock.calls[0][0] as Record<string, any>;
    expect(arg).not.toHaveProperty("tags");
    expect(arg.updatedAt.values[0].or.map((c: { values: unknown[] }) => c.values)).toEqual([
      [{ table: "blog_posts", column: "status" }, "draft"],
    ]);
  });
});

describe("softDeletePost", () => {
  it("returns true when a row was trashed", async () => {
    mockUpdate.mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: "p1" }])) })),
      })),
    });
    expect(await softDeletePost("a", "u1")).toBe(true);
  });

  it("returns false when the slug is missing or owned by someone else", async () => {
    mockUpdate.mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([])) })),
      })),
    });
    expect(await softDeletePost("a", "u2")).toBe(false);
  });
});

describe("slugTaken", () => {
  it("is true when a row comes back", async () => {
    mockSelect.mockReturnValue(chain([{ id: "p1" }]));
    expect(await slugTaken("a")).toBe(true);
  });

  it("is false when nothing matches", async () => {
    mockSelect.mockReturnValue(chain([]));
    expect(await slugTaken("a")).toBe(false);
  });
});

// SHAN-495
describe("getAdjacentPosts", () => {
  const pivot = { postId: "p1" };

  // Every sql`` fragment the call built, as its joined text.
  const fragments = () =>
    (sql as unknown as Mock).mock.results.map(
      (r) => (r.value as { __sql: string }).__sql
    );

  it("returns the older row as prev and the newer row as next", async () => {
    mockSelect
      .mockReturnValueOnce(chain([{ slug: "older", title: "Older" }]))
      .mockReturnValueOnce(chain([{ slug: "newer", title: "Newer" }]));
    expect(await getAdjacentPosts(pivot)).toEqual({
      prev: { slug: "older", title: "Older" },
      next: { slug: "newer", title: "Newer" },
    });
  });

  it("nulls each side independently at the ends of the archive", async () => {
    mockSelect
      .mockReturnValueOnce(chain([]))
      .mockReturnValueOnce(chain([{ slug: "n", title: "N" }]));
    expect(await getAdjacentPosts(pivot)).toEqual({
      prev: null,
      next: { slug: "n", title: "N" },
    });
  });

  it("only ever considers published rows, so a draft or trashed neighbour cannot leak", async () => {
    mockSelect.mockReturnValue(chain([]));
    await getAdjacentPosts(pivot);
    expect(eq).toHaveBeenCalledWith(expect.anything(), "published");
  });

  // The regression this guards is not hypothetical: published_at is
  // timestamptz (microseconds) and node-postgres hands back a millisecond
  // Date, so a pivot passed in from the caller reads as older than its own
  // row. The newer side then matched the pivot first and every post's next
  // link pointed at itself. Reading the key back inside the query is the fix.
  it("compares against the pivot's stored key, never a value round-tripped through JS", async () => {
    mockSelect.mockReturnValue(chain([]));
    await getAdjacentPosts(pivot);
    const subquery = fragments().find((f) => f.includes("select p.published_at"));
    expect(subquery).toBe(
      "(select p.published_at, p.id from blog_posts p where p.id = ?::uuid)"
    );
    expect(
      (sql as unknown as Mock).mock.calls.some((c) => c.slice(1).includes("p1"))
    ).toBe(true);
  });

  it("orders on (published_at, id) so posts sharing a timestamp stay reachable", async () => {
    mockSelect.mockReturnValue(chain([]));
    await getAdjacentPosts(pivot);
    // The sort key is built as a row, which is what makes the id a tie-break
    // rather than a second, independent sort.
    expect(fragments()).toContain("(?, ?)");
    // One strictly-older predicate and one strictly-newer one, and no
    // non-strict comparison that would let the pivot match itself.
    expect(fragments()).toContain("? < ?");
    expect(fragments()).toContain("? > ?");
    expect(fragments().some((f) => f.includes("<=") || f.includes(">="))).toBe(false);
  });

  it("asks for exactly one row per side and orders each outward from the pivot", async () => {
    const older = chain([]);
    const newer = chain([]);
    mockSelect.mockReturnValueOnce(older).mockReturnValueOnce(newer);
    await getAdjacentPosts(pivot);
    expect(older.limit).toHaveBeenCalledWith(1);
    expect(newer.limit).toHaveBeenCalledWith(1);
    expect(older.orderBy).toHaveBeenCalledWith(
      expect.objectContaining({ dir: "desc" }),
      expect.objectContaining({ dir: "desc" })
    );
    expect(newer.orderBy).toHaveBeenCalledWith(
      expect.objectContaining({ dir: "asc" }),
      expect.objectContaining({ dir: "asc" })
    );
  });
});
