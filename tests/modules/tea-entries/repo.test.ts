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
const teaEntriesMock = vi.hoisted(() => ({
  id: { col: "id" },
  authorId: { col: "authorId" },
  title: { col: "title" },
  content: { col: "content" },
  pin: { col: "pin" },
  createdAt: { col: "createdAt" },
  updatedAt: { col: "updatedAt" },
}));
vi.mock("@/db/schema", () => ({ teaEntries: teaEntriesMock }));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ c, v })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  or: vi.fn((...args: unknown[]) => ({ or: args })),
  lt: vi.fn((c: unknown, v: unknown) => ({ lt: [c, v] })),
  desc: vi.fn((c: unknown) => ({ c, dir: "desc" })),
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({ kind: "sql", strings, values }),
    { raw: (s: string) => ({ kind: "sql-raw", s }) },
  ),
}));

function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {};
  const t = Promise.resolve(rows);
  for (const m of ["from", "where", "orderBy", "limit"]) c[m] = vi.fn(() => c);
  Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
  return c;
}

import {
  createTeaEntry,
  deleteTeaEntry,
  getTeaEntryById,
  listTeaEntriesForAuthor,
  updateTeaEntry,
  verifyPin,
} from "@/modules/tea-entries/repo";

beforeEach(() => vi.clearAllMocks());

describe("verifyPin", () => {
  it("returns true on exact match", () => {
    expect(verifyPin("1234", "1234")).toBe(true);
  });
  it("returns false on mismatch", () => {
    expect(verifyPin("1234", "5678")).toBe(false);
  });
  it("returns false on length mismatch (no throw)", () => {
    expect(verifyPin("123", "1234")).toBe(false);
    expect(verifyPin("12345", "1234")).toBe(false);
  });
});

describe("createTeaEntry", () => {
  it("inserts and returns the row", async () => {
    const insertChain = {
      values: vi.fn(() => ({
        returning: vi.fn(() =>
          Promise.resolve([
            {
              id: "tea-1",
              authorId: "user-1",
              authorTimezone: "America/Chicago",
              title: null,
              content: "secret",
              pin: "1234",
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ]),
        ),
      })),
    };
    mockInsert.mockReturnValue(insertChain);
    const out = await createTeaEntry({
      authorId: "user-1",
      authorTimezone: "America/Chicago",
      title: null,
      content: "secret",
      pin: "1234",
    });
    expect(out.id).toBe("tea-1");
    expect(out.pin).toBe("1234");
    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({ authorId: "user-1", content: "secret", pin: "1234" }),
    );
  });
});

describe("getTeaEntryById", () => {
  it("returns null when missing", async () => {
    mockSelect.mockReturnValue(chain([]));
    expect(await getTeaEntryById("00000000-0000-0000-0000-000000000000")).toBeNull();
  });
  it("returns the row when found", async () => {
    mockSelect.mockReturnValue(
      chain([{ id: "tea-1", authorId: "u1", title: null, content: "hi", pin: "1234" }]),
    );
    const row = await getTeaEntryById("tea-1");
    expect(row?.id).toBe("tea-1");
    expect(row?.pin).toBe("1234");
  });
});

describe("listTeaEntriesForAuthor", () => {
  it("returns summaries with a content excerpt (no full content, no pin)", async () => {
    mockSelect.mockReturnValue(
      chain([
        {
          id: "tea-1",
          authorId: "u1",
          title: "T",
          contentExcerpt: "first 500 chars of content",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
    );
    const out = await listTeaEntriesForAuthor("u1");
    expect(out).toHaveLength(1);
    expect(out[0].contentExcerpt).toBe("first 500 chars of content");
    const projection = mockSelect.mock.calls[0][0];
    expect(projection).toHaveProperty("id");
    expect(projection).toHaveProperty("title");
    expect(projection).toHaveProperty("contentExcerpt");
    // The author is the caller so leaking the prefix is fine, but we still
    // never project the raw `content` column (DB-side substring keeps the
    // wire payload bounded) or the `pin`.
    expect(projection).not.toHaveProperty("content");
    expect(projection).not.toHaveProperty("pin");
  });

  it("no opts → no limit applied (full list, legacy behavior)", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    await listTeaEntriesForAuthor("u1");
    expect((c.limit as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("limit opt applies .limit(); cursor opt adds a keyset lt() condition", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    await listTeaEntriesForAuthor("u1", { limit: 5, cursor: "2026-07-02T00:00:00.000Z" });
    expect((c.limit as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(5);
    // and() wraps the author eq plus the cursor lt — two conditions.
    const andArg = (c.where as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(andArg.and).toHaveLength(2);
  });

  it("ignores an unparseable cursor (no lt condition added)", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    await listTeaEntriesForAuthor("u1", { limit: 5, cursor: "not-a-date" });
    const andArg = (c.where as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(andArg.and).toHaveLength(1);
  });
});

describe("updateTeaEntry", () => {
  function updateChain(returnRows: unknown[]) {
    const where = vi.fn(() => ({ returning: vi.fn(() => Promise.resolve(returnRows)) }));
    const set = vi.fn(() => ({ where }));
    return { set, where };
  }

  it("only sets fields that were provided in the patch", async () => {
    const chain = updateChain([{ id: "tea-1", authorId: "u1", title: "new", content: "old", pin: "1234" }]);
    mockUpdate.mockReturnValue(chain);
    await updateTeaEntry("tea-1", "u1", { title: "new" });
    const setArg = chain.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).toHaveProperty("title", "new");
    expect(setArg).toHaveProperty("updatedAt");
    expect(setArg).not.toHaveProperty("content");
    expect(setArg).not.toHaveProperty("pin");
  });

  it("allows setting title to null explicitly", async () => {
    const chain = updateChain([{ id: "tea-1", authorId: "u1", title: null, content: "x", pin: "1234" }]);
    mockUpdate.mockReturnValue(chain);
    await updateTeaEntry("tea-1", "u1", { title: null });
    const setArg = chain.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).toHaveProperty("title", null);
  });

  it("returns the row when update succeeds (author matched)", async () => {
    const chain = updateChain([
      { id: "tea-1", authorId: "u1", title: "T", content: "C", pin: "9999", createdAt: new Date(), updatedAt: new Date() },
    ]);
    mockUpdate.mockReturnValue(chain);
    const row = await updateTeaEntry("tea-1", "u1", { content: "C", pin: "9999" });
    expect(row?.id).toBe("tea-1");
    expect(row?.pin).toBe("9999");
  });

  it("returns null when no row matched (missing or not author)", async () => {
    const chain = updateChain([]);
    mockUpdate.mockReturnValue(chain);
    expect(await updateTeaEntry("tea-1", "u-other", { content: "x" })).toBeNull();
  });

  // SHAN-754: a Save that changes nothing must keep the old updatedAt, so the
  // stamp is a CASE over the patched fields rather than a JS Date.
  it("stamps updatedAt only when a patched field differs from the stored one", async () => {
    const chain = updateChain([{ id: "tea-1" }]);
    mockUpdate.mockReturnValue(chain);
    await updateTeaEntry("tea-1", "u1", { title: null, content: "C", pin: "1234" });
    const setArg = chain.set.mock.calls[0][0] as Record<string, any>;
    expect(setArg.updatedAt).not.toBeInstanceOf(Date);
    expect(setArg.updatedAt.strings.join("?")).toBe("case when ? then now() else ? end");
    const [changed, fallback] = setArg.updatedAt.values;
    expect(fallback).toBe(teaEntriesMock.updatedAt);
    const checks = changed.or as Array<{ strings: TemplateStringsArray; values: unknown[] }>;
    expect(checks.map((c) => c.strings.join("?"))).toEqual([
      "? is distinct from ?",
      "? is distinct from ?",
      "? is distinct from ?",
    ]);
    expect(checks.map((c) => c.values)).toEqual([
      [teaEntriesMock.title, null],
      [teaEntriesMock.content, "C"],
      [teaEntriesMock.pin, "1234"],
    ]);
  });

  it("compares only the fields in the patch", async () => {
    const chain = updateChain([{ id: "tea-1" }]);
    mockUpdate.mockReturnValue(chain);
    await updateTeaEntry("tea-1", "u1", { content: "C" });
    const setArg = chain.set.mock.calls[0][0] as Record<string, any>;
    const checks = setArg.updatedAt.values[0].or as Array<{ values: unknown[] }>;
    expect(checks.map((c) => c.values)).toEqual([[teaEntriesMock.content, "C"]]);
  });
});

describe("deleteTeaEntry", () => {
  it("returns true when a row was deleted (caller is author)", async () => {
    const deleteChain = {
      where: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([{ id: "tea-1" }])),
      })),
    };
    mockDelete.mockReturnValue(deleteChain);
    expect(await deleteTeaEntry("tea-1", "u1")).toBe(true);
  });
  it("returns false when no row matched", async () => {
    const deleteChain = {
      where: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([])),
      })),
    };
    mockDelete.mockReturnValue(deleteChain);
    expect(await deleteTeaEntry("tea-1", "u1")).toBe(false);
  });
});
