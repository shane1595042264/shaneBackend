import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSelect, mockInsert, mockUpdate, mockDelete, mockStamp, mockKeyset } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockStamp: vi.fn(() => ({ kind: "stamp" })),
  mockKeyset: vi.fn(() => ({ kind: "keyset" })),
}));

vi.mock("@/db/client", () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate, delete: mockDelete },
}));
const humorEntriesMock = vi.hoisted(() => {
  const cols = [
    "id", "userId", "url", "platform", "source", "title", "note", "status", "summary",
    "tags", "analysis", "trendMonth", "watchedAt", "createdAt", "updatedAt",
  ];
  return Object.fromEntries(cols.map((c) => [c, { col: c }]));
});
vi.mock("@/db/schema", () => ({ humorEntries: humorEntriesMock }));
vi.mock("@/modules/shared/edit-stamp", () => ({ stampIfAnyChanged: mockStamp }));
vi.mock("@/modules/shared/keyset", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/shared/keyset")>();
  return { ...actual, keysetBefore: mockKeyset };
});
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ eq: [c, v] })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  or: vi.fn((...args: unknown[]) => ({ or: args })),
  ilike: vi.fn((c: unknown, v: unknown) => ({ ilike: [c, v] })),
  lt: vi.fn((c: unknown, v: unknown) => ({ lt: [c, v] })),
  desc: vi.fn((c: unknown) => ({ c, dir: "desc" })),
  getTableName: vi.fn(() => "humor_entries"),
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({ kind: "sql", text: strings.join("?"), values }),
    {
      raw: (s: string) => ({ kind: "sql-raw", s }),
      param: (value: unknown, encoder: unknown) => ({ kind: "param", value, encoder }),
    },
  ),
}));

function chain(rows: unknown[]) {
  const c: Record<string, any> = {};
  const t = Promise.resolve(rows);
  for (const k of ["from", "where", "orderBy", "limit"]) c[k] = vi.fn(() => c);
  c.then = (r: any, j: any) => t.then(r, j);
  return c;
}

function insertChain(rows: unknown[]) {
  const returning = vi.fn(() => Promise.resolve(rows));
  const onConflictDoNothing = vi.fn(() => ({ returning }));
  const values = vi.fn(() => ({ onConflictDoNothing }));
  return { values, onConflictDoNothing, returning };
}

function updateChain(rows: unknown[]) {
  const returning = vi.fn(() => Promise.resolve(rows));
  const where = vi.fn(() => ({ returning }));
  const set = vi.fn(() => ({ where }));
  return { set, where };
}

import {
  createHumorEntry,
  deleteHumorEntry,
  getHumorEntry,
  listHumorEntries,
  updateHumorEntry,
} from "@/modules/humor/repo";
import { humorEntries } from "@/db/schema";
import { and, ilike, or } from "drizzle-orm";

beforeEach(() => vi.clearAllMocks());

const ID = "11111111-1111-4111-8111-111111111111";
const ROW = { id: ID, userId: "u1", url: "https://youtu.be/a", platform: "youtube" };

describe("listHumorEntries", () => {
  it("scopes to the owner, orders (createdAt, id) desc and applies the limit", async () => {
    const c = chain([ROW]);
    mockSelect.mockReturnValue(c);
    const out = await listHumorEntries("u1", { limit: 100 });
    expect(out).toEqual([ROW]);
    expect(c.where).toHaveBeenCalledWith({ and: [{ eq: [humorEntries.userId, "u1"] }] });
    expect(c.orderBy).toHaveBeenCalledWith(
      { c: humorEntries.createdAt, dir: "desc" },
      { c: humorEntries.id, dir: "desc" },
    );
    expect(c.limit).toHaveBeenCalledWith(100);
    expect(mockKeyset).not.toHaveBeenCalled();
  });

  it("adds source and status filters", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    await listHumorEntries("u1", { limit: 10, source: "research", status: "watched" });
    expect(c.where).toHaveBeenCalledWith({
      and: [
        { eq: [humorEntries.userId, "u1"] },
        { eq: [humorEntries.source, "research"] },
        { eq: [humorEntries.status, "watched"] },
      ],
    });
  });

  it("q matches title, note, summary, url or one tag, LIKE metacharacters escaped", async () => {
    mockSelect.mockReturnValue(chain([]));
    await listHumorEntries("u1", { limit: 10, q: "50%_off" });
    const pattern = "%50\\%\\_off%";
    for (const col of ["title", "note", "summary", "url"]) {
      expect(ilike).toHaveBeenCalledWith(humorEntries[col as keyof typeof humorEntries], pattern);
    }
    const orArgs = vi.mocked(or).mock.calls[0];
    expect(orArgs).toHaveLength(5);
    const tagClause = orArgs[4] as unknown as { text: string; values: unknown[] };
    expect(tagClause.text).toContain("exists (select 1 from unnest(");
    expect(tagClause.text).toContain("ilike");
    expect(tagClause.values).toEqual([humorEntries.tags, pattern]);
  });

  it("seeks past a compound cursor with the shared keyset predicate", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    await listHumorEntries("u1", { limit: 5, cursor: `2026-12-01T00:00:00.000Z_${ID}` });
    expect(mockKeyset).toHaveBeenCalledWith(humorEntries.createdAt, humorEntries.id, {
      ts: new Date("2026-12-01T00:00:00.000Z"),
      id: ID,
    });
    expect(vi.mocked(and).mock.calls.at(-1)).toContainEqual({ kind: "keyset" });
  });
});

describe("getHumorEntry", () => {
  it("filters by id AND owner and returns null when nothing matches", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    expect(await getHumorEntry(ID, "u2")).toBeNull();
    expect(c.where).toHaveBeenCalledWith({
      and: [{ eq: [humorEntries.id, ID] }, { eq: [humorEntries.userId, "u2"] }],
    });
  });

  it("returns the row for its owner", async () => {
    mockSelect.mockReturnValue(chain([ROW]));
    expect(await getHumorEntry(ID, "u1")).toEqual(ROW);
  });
});

describe("createHumorEntry", () => {
  const input = {
    userId: "u1",
    url: "https://youtu.be/a",
    platform: "youtube" as const,
    source: "bank" as const,
    title: null,
    note: "lol",
    trendMonth: null,
  };

  it("inserts with ON CONFLICT (user_id, url) DO NOTHING and returns the entry", async () => {
    const ins = insertChain([ROW]);
    mockInsert.mockReturnValue(ins);
    expect(await createHumorEntry(input)).toEqual({ entry: ROW });
    expect(ins.values).toHaveBeenCalledWith({
      userId: "u1",
      url: "https://youtu.be/a",
      platform: "youtube",
      source: "bank",
      title: null,
      note: "lol",
      trendMonth: null,
    });
    expect(ins.onConflictDoNothing).toHaveBeenCalledWith({
      target: [humorEntries.userId, humorEntries.url],
    });
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("returns the existing id on a duplicate", async () => {
    mockInsert.mockReturnValue(insertChain([]));
    const c = chain([{ id: "existing-id" }]);
    mockSelect.mockReturnValue(c);
    expect(await createHumorEntry(input)).toEqual({ duplicateId: "existing-id" });
    expect(c.where).toHaveBeenCalledWith({
      and: [{ eq: [humorEntries.userId, "u1"] }, { eq: [humorEntries.url, "https://youtu.be/a"] }],
    });
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });

  it("retries once when the conflicting row vanished before the lookup", async () => {
    mockInsert.mockReturnValueOnce(insertChain([])).mockReturnValueOnce(insertChain([ROW]));
    mockSelect.mockReturnValue(chain([]));
    expect(await createHumorEntry(input)).toEqual({ entry: ROW });
    expect(mockInsert).toHaveBeenCalledTimes(2);
  });
});

describe("updateHumorEntry", () => {
  it("sets only the patched fields and stamps updatedAt only on a real change", async () => {
    const ch = updateChain([ROW]);
    mockUpdate.mockReturnValue(ch);
    const out = await updateHumorEntry(ID, "u1", { note: "new", tags: ["cat", "fail"] });
    expect(out).toEqual(ROW);
    const set = ch.set.mock.calls[0][0] as Record<string, unknown>;
    expect(set).toEqual({ note: "new", tags: ["cat", "fail"], updatedAt: { kind: "stamp" } });
    // Values compared through sql.param with the column as encoder, so the
    // tags array is one text[] parameter, not an expanded tuple.
    expect(mockStamp).toHaveBeenCalledWith(
      [
        [humorEntries.note, { kind: "param", value: "new", encoder: humorEntries.note }],
        [humorEntries.tags, { kind: "param", value: ["cat", "fail"], encoder: humorEntries.tags }],
      ],
      humorEntries.updatedAt,
    );
    expect(ch.where).toHaveBeenCalledWith({
      and: [{ eq: [humorEntries.id, ID] }, { eq: [humorEntries.userId, "u1"] }],
    });
  });

  it("writes explicit nulls (clearing a field)", async () => {
    const ch = updateChain([ROW]);
    mockUpdate.mockReturnValue(ch);
    await updateHumorEntry(ID, "u1", { analysis: null, title: null, watchedAt: null });
    const set = ch.set.mock.calls[0][0] as Record<string, unknown>;
    expect(set).toMatchObject({ analysis: null, title: null, watchedAt: null });
  });

  it("status 'watched' without watchedAt always stamps now() (the contract), even on an already-watched row", async () => {
    const ch = updateChain([ROW]);
    mockUpdate.mockReturnValue(ch);
    await updateHumorEntry(ID, "u1", { status: "watched", summary: "s" });
    const set = ch.set.mock.calls[0][0] as Record<string, any>;
    expect(set.status).toBe("watched");
    expect(set.watchedAt.kind).toBe("sql");
    // a bare now(): no case on the old row's status or stamp
    expect(set.watchedAt.text).toBe("now()");
    expect(set.watchedAt.values).toEqual([]);
    // the stamp takes part in the "did anything change" check
    const changes = mockStamp.mock.calls[0][0] as [unknown, unknown][];
    expect(changes.map(([col]) => col)).toEqual([humorEntries.status, humorEntries.summary, humorEntries.watchedAt]);
  });

  it("an explicit watchedAt wins over the automatic stamp", async () => {
    const ch = updateChain([ROW]);
    mockUpdate.mockReturnValue(ch);
    const when = new Date("2026-12-01T00:00:00.000Z");
    await updateHumorEntry(ID, "u1", { status: "watched", watchedAt: when });
    expect((ch.set.mock.calls[0][0] as Record<string, unknown>).watchedAt).toBe(when);
  });

  it("does not touch watchedAt for other statuses", async () => {
    const ch = updateChain([ROW]);
    mockUpdate.mockReturnValue(ch);
    await updateHumorEntry(ID, "u1", { status: "failed" });
    expect(ch.set.mock.calls[0][0]).not.toHaveProperty("watchedAt");
  });

  it("returns null when no row matched (missing or not the owner)", async () => {
    mockUpdate.mockReturnValue(updateChain([]));
    expect(await updateHumorEntry(ID, "u2", { note: "x" })).toBeNull();
  });
});

describe("deleteHumorEntry", () => {
  function deleteChain(rows: unknown[]) {
    const returning = vi.fn(() => Promise.resolve(rows));
    const where = vi.fn(() => ({ returning }));
    return { where };
  }

  it("deletes by id AND owner", async () => {
    const ch = deleteChain([{ id: ID }]);
    mockDelete.mockReturnValue(ch);
    expect(await deleteHumorEntry(ID, "u1")).toBe(true);
    expect(mockDelete).toHaveBeenCalledWith(humorEntries);
    expect(ch.where).toHaveBeenCalledWith({
      and: [{ eq: [humorEntries.id, ID] }, { eq: [humorEntries.userId, "u1"] }],
    });
  });

  it("is false when nothing matched", async () => {
    mockDelete.mockReturnValue(deleteChain([]));
    expect(await deleteHumorEntry(ID, "u2")).toBe(false);
  });
});

