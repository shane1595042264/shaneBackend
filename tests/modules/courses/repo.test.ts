// tests/modules/courses/repo.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSelect, mockInsert, mockDelete, mockUpdate } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockDelete: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  db: { select: mockSelect, insert: mockInsert, delete: mockDelete, update: mockUpdate },
}));

vi.mock("@/db/schema", () => ({
  courses: {
    id: {}, userId: {}, slug: {}, url: {}, title: {}, description: {},
    category: {}, difficulty: {}, durationMinutes: {}, tags: {}, visibility: {},
    createdAt: {}, updatedAt: {},
  },
  courseCovers: {
    id: {}, courseId: {}, mimeType: {}, byteSize: {}, data: {},
    createdAt: {}, updatedAt: {},
  },
  courseRatings: {
    id: {}, courseId: {}, userId: {}, stars: {}, createdAt: {}, updatedAt: {},
  },
  courseComments: {
    id: {}, courseId: {}, parentCommentId: {}, authorId: {}, content: {},
    editedAt: {}, createdAt: {}, updatedAt: {},
  },
  users: { id: {}, name: {}, avatarUrl: {}, email: {} },
}));

vi.mock("@/modules/journal/access-repo", () => ({
  isOwnerEmail: (email: string) => email === "owner@example.com",
}));

vi.mock("drizzle-orm", () => {
  const tag = (strings: TemplateStringsArray, ...vals: unknown[]) => ({ strings, vals });
  return {
    eq: vi.fn((a, b) => ({ a, b, op: "eq" })),
    and: vi.fn((...args: unknown[]) => ({ args, op: "and" })),
    or: vi.fn((...args: unknown[]) => ({ args, op: "or" })),
    lt: vi.fn((a, b) => ({ a, b, op: "lt" })),
    inArray: vi.fn((a, b) => ({ a, b, op: "inArray" })),
    asc: vi.fn((c) => ({ c, dir: "asc" })),
    desc: vi.fn((c) => ({ c, dir: "desc" })),
    sql: Object.assign(tag, { raw: (s: string) => s }),
    getTableColumns: vi.fn(() => ({
      id: {}, courseId: {}, parentCommentId: {}, authorId: {}, content: {},
      editedAt: {}, createdAt: {}, updatedAt: {},
    })),
  };
});

function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {};
  const t = Promise.resolve(rows);
  for (const m of ["from", "where", "orderBy", "limit", "groupBy", "leftJoin", "innerJoin"]) {
    c[m] = vi.fn(() => c);
  }
  Object.assign(c, {
    then: (r: (v: unknown) => unknown, j: (e: unknown) => unknown) => t.then(r, j),
  });
  return c;
}

function insertChain(returningRows: unknown[]) {
  const returning = vi.fn(() => Promise.resolve(returningRows));
  const onConflictDoUpdate = vi.fn(() => Promise.resolve(undefined));
  const values = vi.fn(() => ({ returning, onConflictDoUpdate }));
  return { chain: { values }, values, returning, onConflictDoUpdate };
}

function updateChain(returningRows: unknown[]) {
  const returning = vi.fn(() => Promise.resolve(returningRows));
  const where = vi.fn(() => ({
    returning,
    then: (r: (v: unknown) => unknown) => Promise.resolve(returningRows).then(r),
  }));
  const set = vi.fn(() => ({ where }));
  return { chain: { set }, set, where, returning };
}

function deleteChain(returningRows: unknown[]) {
  const returning = vi.fn(() => Promise.resolve(returningRows));
  const where = vi.fn(() => ({
    returning,
    then: (r: (v: unknown) => unknown) => Promise.resolve(returningRows).then(r),
  }));
  return { chain: { where }, where, returning };
}

import { and, eq, inArray, lt, or } from "drizzle-orm";
import { courses } from "@/db/schema";
import {
  createCourse,
  listCourses,
  coverMeta,
  ratingSummaries,
  commentCounts,
  myRatings,
  getCourseById,
  slugTaken,
  isSiteOwner,
  courseAuthors,
  updateCourse,
  deleteCourse,
  upsertRating,
  upsertCover,
  ratingSummaryFor,
  myRatingFor,
  deleteCourseComment,
  listCourseComments,
} from "@/modules/courses/repo";

beforeEach(() => vi.clearAllMocks());

const courseRow = {
  id: "c1", userId: "u1", slug: "pi2-heist", url: "https://x/courses/pi2-heist/",
  title: "The Pi/2 Heist", description: "d", category: "math", difficulty: "advanced",
  durationMinutes: 28, tags: ["integrals"], visibility: "public", createdAt: new Date(),
  updatedAt: new Date(),
};

const owner = { userId: "shane", isSiteOwner: true };

describe("createCourse", () => {
  it("inserts the row and returns it", async () => {
    const ic = insertChain([courseRow]);
    mockInsert.mockReturnValue(ic.chain);
    const out = await createCourse({
      userId: "u1", slug: "pi2-heist", url: courseRow.url, title: courseRow.title,
      description: "d", category: "math", difficulty: "advanced", durationMinutes: 28,
      tags: ["integrals"], visibility: "public",
    });
    expect(ic.values.mock.calls[0][0]).toMatchObject({ userId: "u1", slug: "pi2-heist", category: "math" });
    expect(out).toEqual(courseRow);
  });
});

describe("listCourses / getCourseById / slugTaken", () => {
  it("lists newest first", async () => {
    mockSelect.mockReturnValue(chain([courseRow]));
    await expect(listCourses()).resolves.toEqual([courseRow]);
  });
  it("skips the limit clause when no limit is given", async () => {
    const c = chain([courseRow]);
    mockSelect.mockReturnValue(c);
    await listCourses({ viewer: owner });
    expect(c.limit).not.toHaveBeenCalled();
    expect(c.where).toHaveBeenCalledWith(undefined);
  });
  it("applies limit and a createdAt cursor", async () => {
    const c = chain([courseRow]);
    mockSelect.mockReturnValue(c);
    await listCourses({ limit: 2, cursor: "2026-08-31T00:00:00.000Z" });
    expect(c.limit).toHaveBeenCalledWith(2);
    expect(lt).toHaveBeenCalledWith(
      expect.anything(),
      new Date("2026-08-31T00:00:00.000Z"),
    );
  });
  it("ignores an unparseable cursor rather than filtering on NaN", async () => {
    const c = chain([courseRow]);
    mockSelect.mockReturnValue(c);
    await listCourses({ cursor: "not-a-date", viewer: owner });
    expect(lt).not.toHaveBeenCalled();
    expect(c.where).toHaveBeenCalledWith(undefined);
  });
});

describe("listCourses visibility (SHAN-617)", () => {
  it("shows only public courses when no viewer is given", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    await listCourses();
    expect(eq).toHaveBeenCalledWith(courses.visibility, "public");
    expect(or).not.toHaveBeenCalled();
    expect(c.where).toHaveBeenCalledWith(and(eq(courses.visibility, "public")));
  });
  it("adds the viewer's own private courses for a signed-in non-owner", async () => {
    mockSelect.mockReturnValue(chain([]));
    await listCourses({ viewer: { userId: "u1", isSiteOwner: false } });
    expect(or).toHaveBeenCalledWith(
      eq(courses.visibility, "public"),
      eq(courses.userId, "u1"),
    );
  });
  it("does not filter for the site owner", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    await listCourses({ viewer: owner });
    expect(eq).not.toHaveBeenCalled();
    expect(c.where).toHaveBeenCalledWith(undefined);
  });
});

describe("isSiteOwner", () => {
  it("is true for the owner's account", async () => {
    mockSelect.mockReturnValue(chain([{ email: "owner@example.com" }]));
    await expect(isSiteOwner("shane")).resolves.toBe(true);
  });
  it("is false for anyone else and for an unknown user", async () => {
    mockSelect.mockReturnValue(chain([{ email: "ava@example.com" }]));
    await expect(isSiteOwner("u1")).resolves.toBe(false);
    mockSelect.mockReturnValue(chain([]));
    await expect(isSiteOwner("ghost")).resolves.toBe(false);
  });
});

describe("courseAuthors", () => {
  it("names each course's author, and says which are the site owner's", async () => {
    mockSelect.mockReturnValue(chain([
      { courseId: "c1", name: "Shane", email: "owner@example.com" },
      { courseId: "c2", name: "  ", email: "ava@example.com" },
    ]));
    await expect(courseAuthors(["c1", "c2"])).resolves.toEqual([
      { courseId: "c1", name: "Shane", isSiteOwner: true },
      { courseId: "c2", name: null, isSiteOwner: false },
    ]);
  });
});

describe("page-scoped aggregates", () => {
  it("scope to the given course ids", async () => {
    for (const run of [
      () => coverMeta(["c1", "c2"]),
      () => ratingSummaries(["c1", "c2"]),
      () => commentCounts(["c1", "c2"]),
      () => myRatings("u1", ["c1", "c2"]),
    ]) {
      vi.clearAllMocks();
      mockSelect.mockReturnValue(chain([]));
      await run();
      expect(inArray).toHaveBeenCalledWith(expect.anything(), ["c1", "c2"]);
    }
  });
  it("short-circuit an empty page without querying", async () => {
    mockSelect.mockReturnValue(chain([{ courseId: "c1" }]));
    await expect(coverMeta([])).resolves.toEqual([]);
    await expect(ratingSummaries([])).resolves.toEqual([]);
    await expect(commentCounts([])).resolves.toEqual([]);
    await expect(myRatings("u1", [])).resolves.toEqual([]);
    expect(mockSelect).not.toHaveBeenCalled();
  });
  it("stay unscoped when no ids are passed", async () => {
    mockSelect.mockReturnValue(chain([]));
    await coverMeta();
    expect(inArray).not.toHaveBeenCalled();
  });
  it("returns null when missing", async () => {
    mockSelect.mockReturnValue(chain([]));
    await expect(getCourseById("nope")).resolves.toBeNull();
  });
  it("slugTaken true when a row exists", async () => {
    mockSelect.mockReturnValue(chain([{ id: "c1" }]));
    await expect(slugTaken("pi2-heist")).resolves.toBe(true);
  });
});

describe("updateCourse / deleteCourse ownership", () => {
  it("update returns null when no row matched (non-owner)", async () => {
    const uc = updateChain([]);
    mockUpdate.mockReturnValue(uc.chain);
    await expect(updateCourse("c1", "intruder", { title: "x" })).resolves.toBeNull();
  });

  // SHAN-755: a Save that changes nothing must keep the old updatedAt (the
  // course's sitemap lastmod), so the stamp is a CASE over the patched fields.
  it("stamps updatedAt only when a patched field differs from the stored one", async () => {
    const uc = updateChain([{ id: "c1" }]);
    mockUpdate.mockReturnValue(uc.chain);
    await updateCourse("c1", "u1", { title: "T", durationMinutes: null, tags: ["a", "b"] });
    const setArg = (uc.set.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(setArg).toMatchObject({ title: "T", durationMinutes: null, tags: ["a", "b"] });
    expect(setArg.updatedAt).not.toBeInstanceOf(Date);
    expect(setArg.updatedAt.strings.join("?")).toBe("case when ? then now() else ? end");
    const [changed, fallback] = setArg.updatedAt.vals;
    expect(fallback).toBe(courses.updatedAt);
    expect(changed.op).toBe("or");
    const checks = changed.args as Array<{ strings: TemplateStringsArray; vals: unknown[] }>;
    expect(checks.map((c) => c.strings.join("?"))).toEqual([
      "? is distinct from ?",
      "? is distinct from ?",
      "? is distinct from ?::jsonb",
    ]);
    expect(checks.map((c) => c.vals)).toEqual([
      [courses.title, "T"],
      [courses.durationMinutes, null],
      [courses.tags, '["a","b"]'],
    ]);
  });

  it("skips fields left undefined", async () => {
    const uc = updateChain([{ id: "c1" }]);
    mockUpdate.mockReturnValue(uc.chain);
    await updateCourse("c1", "u1", { visibility: "private", description: undefined });
    const setArg = (uc.set.mock.calls[0] as unknown[])[0] as Record<string, any>;
    const checks = setArg.updatedAt.vals[0].args as Array<{ vals: unknown[] }>;
    expect(checks.map((c) => c.vals)).toEqual([[courses.visibility, "private"]]);
  });
  it("delete returns true when a row was removed", async () => {
    const dc = deleteChain([{ id: "c1" }]);
    mockDelete.mockReturnValue(dc.chain);
    await expect(deleteCourse("c1", "u1")).resolves.toBe(true);
  });
});

describe("upsertCover (SHAN-774)", () => {
  it("stamps updatedAt only when the stored bytes differ, and returns the stored stamp", async () => {
    const stored = new Date("2026-11-01T12:00:00.000Z");
    const returning = vi.fn(() => Promise.resolve([{ updatedAt: stored }]));
    const onConflictDoUpdate = vi.fn(() => ({ returning }));
    const values = vi.fn(() => ({ onConflictDoUpdate }));
    mockInsert.mockReturnValue({ values });

    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await expect(upsertCover("c1", "image/png", data)).resolves.toEqual({ updatedAt: stored });

    const { set } = (onConflictDoUpdate.mock.calls[0] as unknown as [{ set: Record<string, unknown> }])[0];
    expect(set).toMatchObject({ mimeType: "image/png", byteSize: 4, data });
    // Not a JS Date: the CASE keeps the old stamp for an identical re-upload.
    expect(set.updatedAt).not.toBeInstanceOf(Date);
    const text = (set.updatedAt as { strings: string[] }).strings.join("?");
    expect(text).toContain("is distinct from excluded.data then now() else");
  });
});

describe("ratings", () => {
  it("upsertRating uses onConflictDoUpdate", async () => {
    const ic = insertChain([]);
    mockInsert.mockReturnValue(ic.chain);
    await upsertRating("c1", "u1", 5);
    expect(ic.values.mock.calls[0][0]).toMatchObject({ courseId: "c1", userId: "u1", stars: 5 });
    expect(ic.onConflictDoUpdate).toHaveBeenCalled();
  });
  it("ratingSummaryFor returns zeroes when unrated", async () => {
    mockSelect.mockReturnValue(chain([]));
    await expect(ratingSummaryFor("c1")).resolves.toEqual({ average: null, count: 0 });
  });
  it("myRatingFor returns stars or null", async () => {
    mockSelect.mockReturnValue(chain([{ stars: 4 }]));
    await expect(myRatingFor("c1", "u1")).resolves.toBe(4);
    mockSelect.mockReturnValue(chain([]));
    await expect(myRatingFor("c1", "u1")).resolves.toBeNull();
  });
});

describe("comments", () => {
  it("listCourseComments reshapes the author join", async () => {
    mockSelect.mockReturnValue(
      chain([
        {
          id: "k1", courseId: "c1", parentCommentId: null, authorId: "u2",
          content: "Nice", editedAt: null, createdAt: new Date(), updatedAt: new Date(),
          authorName: "Ava", authorAvatarUrl: null,
        },
      ]),
    );
    const [c] = await listCourseComments("c1");
    expect(c.author).toEqual({ id: "u2", name: "Ava", avatarUrl: null });
    expect("authorName" in c).toBe(false);
  });

  it("deleteCourseComment allows the course owner", async () => {
    mockSelect.mockReturnValue(
      chain([{ commentId: "k1", commentAuthor: "u2", courseOwner: "u1" }]),
    );
    const dc = deleteChain([]);
    mockDelete.mockReturnValue(dc.chain);
    await expect(deleteCourseComment("k1", "u1")).resolves.toBe(true);
    expect(mockDelete).toHaveBeenCalled();
  });

  it("deleteCourseComment refuses a stranger", async () => {
    mockSelect.mockReturnValue(
      chain([{ commentId: "k1", commentAuthor: "u2", courseOwner: "u1" }]),
    );
    await expect(deleteCourseComment("k1", "stranger")).resolves.toBe(false);
    expect(mockDelete).not.toHaveBeenCalled();
  });
});
