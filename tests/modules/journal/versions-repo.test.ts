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
vi.mock("@/db/schema", () => ({ journalEntries: {}, journalVersions: {}, users: {} }));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ c, v })),
  and: vi.fn((...a: unknown[]) => ({ and: a })),
  desc: vi.fn((c: unknown) => ({ c, dir: "desc" })),
  lt: vi.fn((c: unknown, v: unknown) => ({ lt: [c, v] })),
  sql: vi.fn(() => ({ __sql: true })),
  getTableColumns: vi.fn(() => ({})),
}));

function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {};
  const t = Promise.resolve(rows);
  for (const m of ["from", "where", "orderBy", "limit", "for", "leftJoin"]) c[m] = vi.fn(() => c);
  Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
  return c;
}

import { lt } from "drizzle-orm";
import {
  appendDirectVersion,
  listVersions,
  getVersion,
  revertToVersion,
  VersionConflictError,
} from "@/modules/journal/versions-repo";
import { hashContent } from "@/modules/journal/entries-repo";

beforeEach(() => vi.clearAllMocks());

describe("appendDirectVersion", () => {
  it("inserts new version with versionNum = current+1 and bumps the entry's currentVersionId + editCount", async () => {
    const tx = {
      select: vi.fn(() => chain([{ id: "v3", versionNum: 3 }])),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          returning: vi.fn(() => Promise.resolve([{ id: "v4", versionNum: 4 }])),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
      })),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    const v = await appendDirectVersion({
      entryId: "e1",
      editorId: "u1",
      content: "new content",
      ifMatchVersionNum: 3,
    });

    expect(v.versionNum).toBe(4);
    expect(v.id).toBe("v4");
    expect(tx.insert).toHaveBeenCalledTimes(1);
    expect(tx.update).toHaveBeenCalledTimes(1);
  });

  it("throws VersionConflictError when If-Match doesn't match current", async () => {
    const tx = {
      select: vi.fn(() => chain([{ id: "v5", versionNum: 5 }])),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    await expect(
      appendDirectVersion({ entryId: "e1", editorId: "u1", content: "x", ifMatchVersionNum: 3 })
    ).rejects.toMatchObject({ name: "VersionConflict", currentVersionNum: 5 });
  });

  it("throws VersionConflictError when no versions exist for the entry", async () => {
    const tx = {
      select: vi.fn(() => chain([])),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    await expect(
      appendDirectVersion({ entryId: "e1", editorId: "u1", content: "x", ifMatchVersionNum: 1 })
    ).rejects.toBeInstanceOf(VersionConflictError);
  });

  // SHAN-587: two writes carrying the same If-Match both read N, and the
  // second insert of N + 1 500'd on the version_num unique key.
  it("locks the entry row before reading the latest version", async () => {
    const lock = chain([{ id: "e1" }]);
    const latest = chain([{ id: "v5", versionNum: 5 }]);
    const tx = { select: vi.fn().mockReturnValueOnce(lock).mockReturnValueOnce(latest) };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));
    await expect(
      appendDirectVersion({ entryId: "e1", editorId: "u1", content: "x", ifMatchVersionNum: 4 })
    ).rejects.toMatchObject({ name: "VersionConflict", currentVersionNum: 5 });
    expect(lock.for as any).toHaveBeenCalledWith("update");
    expect(lock.where as any).toHaveBeenCalledWith({ c: undefined, v: "e1" });
    expect(latest.for as any).not.toHaveBeenCalled();
  });

  // SHAN-770: a revert to the version already current inserted an identical
  // N + 1 and bumped editCount and updatedAt.
  it("writes nothing and returns the current version when the body is unchanged", async () => {
    const tx = {
      select: vi.fn(() => chain([{ id: "v3", versionNum: 3, contentHash: hashContent("same") }])),
      insert: vi.fn(),
      update: vi.fn(),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    const v = await appendDirectVersion({
      entryId: "e1",
      editorId: "u1",
      content: "same",
      ifMatchVersionNum: 3,
      source: "revert",
    });

    expect(v).toMatchObject({ id: "v3", versionNum: 3 });
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("still 409s an unchanged body sent with a stale If-Match", async () => {
    const tx = {
      select: vi.fn(() => chain([{ id: "v3", versionNum: 3, contentHash: hashContent("same") }])),
      insert: vi.fn(),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    await expect(
      appendDirectVersion({ entryId: "e1", editorId: "u1", content: "same", ifMatchVersionNum: 2 })
    ).rejects.toMatchObject({ name: "VersionConflict", currentVersionNum: 3 });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it("supports source='suggestion' with suggestion_id", async () => {
    let capturedValues: any = null;
    const tx = {
      select: vi.fn(() => chain([{ id: "v1", versionNum: 1 }])),
      insert: vi.fn(() => ({
        values: vi.fn((v: unknown) => { capturedValues = v; return {
          returning: vi.fn(() => Promise.resolve([{ id: "v2", versionNum: 2 }])),
        };}),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
      })),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    await appendDirectVersion({
      entryId: "e1",
      editorId: "u2",
      content: "merged",
      ifMatchVersionNum: 1,
      source: "suggestion",
      suggestionId: "s1",
    });
    expect(capturedValues.source).toBe("suggestion");
    expect(capturedValues.suggestionId).toBe("s1");
  });
});

describe("listVersions", () => {
  it("returns versions ordered desc by versionNum, with editor attached", async () => {
    mockSelect.mockReturnValue(chain([
      { id: "v3", versionNum: 3, editorId: "u1", editorName: "Alice", editorAvatarUrl: "https://img/a.png" },
      { id: "v2", versionNum: 2, editorId: "u2", editorName: null, editorAvatarUrl: null },
      { id: "v1", versionNum: 1, editorId: "u1", editorName: "Alice", editorAvatarUrl: "https://img/a.png" },
    ]));
    const out = await listVersions("e1", { limit: 50 });
    expect(out).toHaveLength(3);
    expect(out[0].versionNum).toBe(3);
    expect(out[0].editor).toEqual({ id: "u1", name: "Alice", avatarUrl: "https://img/a.png" });
    expect(out[1].editor).toEqual({ id: "u2", name: null, avatarUrl: null });
    // Joined columns are stripped from the top level
    expect("editorName" in out[0]).toBe(false);
    expect("editorAvatarUrl" in out[0]).toBe(false);
  });

  it("never selects the content column (SHAN-461)", async () => {
    mockSelect.mockReturnValue(chain([]));
    await listVersions("e1", { limit: 50 });
    const projection = mockSelect.mock.calls[0][0] as Record<string, unknown>;
    expect("content" in projection).toBe(false);
    // The metadata the history UI renders is still there.
    for (const col of ["id", "versionNum", "contentHash", "source", "createdAt"]) {
      expect(col in projection).toBe(true);
    }
  });

  it("applies the page limit and only adds a cursor predicate when given one", async () => {
    const noCursor = chain([]);
    mockSelect.mockReturnValue(noCursor);
    await listVersions("e1", { limit: 10 });
    expect(noCursor.limit as any).toHaveBeenCalledWith(10);
    expect(lt as any).not.toHaveBeenCalled();

    const withCursor = chain([]);
    mockSelect.mockReturnValue(withCursor);
    await listVersions("e1", { limit: 10, cursor: 7 });
    expect(lt as any).toHaveBeenCalledTimes(1);
    expect((lt as any).mock.calls[0][1]).toBe(7);
  });
});

describe("getVersion", () => {
  it("returns the version when found", async () => {
    mockSelect.mockReturnValue(chain([{ id: "v2", versionNum: 2, content: "x" }]));
    const v = await getVersion("e1", 2);
    expect(v?.id).toBe("v2");
  });

  it("returns null when not found", async () => {
    mockSelect.mockReturnValue(chain([]));
    expect(await getVersion("e1", 99)).toBeNull();
  });
});

describe("revertToVersion", () => {
  it("creates a new version with copied content and source='revert'", async () => {
    let appendCallArgs: any = null;

    // Top-level select for getVersion call (returns the target to revert to)
    mockSelect.mockReturnValue(chain([{ id: "v2", versionNum: 2, content: "old content" }]));

    const tx = {
      select: vi.fn(() => chain([{ id: "v5", versionNum: 5 }])),
      insert: vi.fn(() => ({
        values: vi.fn((v: any) => {
          appendCallArgs = v;
          return {
            returning: vi.fn(() => Promise.resolve([{ id: "v6", versionNum: 6 }])),
          };
        }),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
      })),
    };
    mockTransaction.mockImplementation(async (fn: any) => fn(tx));

    const v = await revertToVersion("e1", 2, "u1", 5);
    expect(v.versionNum).toBe(6);
    expect(appendCallArgs.content).toBe("old content");
    expect(appendCallArgs.source).toBe("revert");
  });
});
