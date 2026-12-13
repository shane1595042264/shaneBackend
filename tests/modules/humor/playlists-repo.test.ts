import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSelect, mockInsert, mockUpdate, mockDelete, mockStamp } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockStamp: vi.fn(() => ({ kind: "stamp" })),
}));

vi.mock("@/db/client", () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate, delete: mockDelete },
}));
const humorPlaylistsMock = vi.hoisted(() => {
  const cols = [
    "id", "userId", "url", "platform", "title", "note", "lastSyncedAt", "lastSyncStatus",
    "lastSyncError", "itemCount", "createdAt", "updatedAt",
  ];
  return Object.fromEntries(cols.map((c) => [c, { col: c }]));
});
// Partial schema mock on purpose: the repo must not touch humorEntries (or any
// column at module scope).
vi.mock("@/db/schema", () => ({ humorPlaylists: humorPlaylistsMock }));
vi.mock("@/modules/shared/edit-stamp", () => ({ stampIfAnyChanged: mockStamp }));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ eq: [c, v] })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  desc: vi.fn((c: unknown) => ({ c, dir: "desc" })),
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

function deleteChain(rows: unknown[]) {
  const returning = vi.fn(() => Promise.resolve(rows));
  const where = vi.fn(() => ({ returning }));
  return { where, returning };
}

import {
  createHumorPlaylist,
  deleteHumorPlaylist,
  listHumorPlaylists,
  updateHumorPlaylist,
} from "@/modules/humor/playlists-repo";
import { humorPlaylists } from "@/db/schema";

beforeEach(() => vi.clearAllMocks());

const ID = "11111111-1111-4111-8111-111111111111";
const PL_URL = "https://youtube.com/playlist?list=PLabc123";
const ROW = { id: ID, userId: "u1", url: PL_URL, platform: "youtube" };

describe("listHumorPlaylists", () => {
  it("scopes to the owner, orders (createdAt, id) desc and applies the limit", async () => {
    const c = chain([ROW]);
    mockSelect.mockReturnValue(c);
    expect(await listHumorPlaylists("u1", 200)).toEqual([ROW]);
    expect(c.from).toHaveBeenCalledWith(humorPlaylists);
    expect(c.where).toHaveBeenCalledWith({ eq: [humorPlaylists.userId, "u1"] });
    expect(c.orderBy).toHaveBeenCalledWith(
      { c: humorPlaylists.createdAt, dir: "desc" },
      { c: humorPlaylists.id, dir: "desc" },
    );
    expect(c.limit).toHaveBeenCalledWith(200);
  });
});

describe("createHumorPlaylist", () => {
  const input = { userId: "u1", url: PL_URL, platform: "youtube" as const, title: "Saved", note: null };

  it("inserts with ON CONFLICT (user_id, url) DO NOTHING and returns the playlist", async () => {
    const ins = insertChain([ROW]);
    mockInsert.mockReturnValue(ins);
    expect(await createHumorPlaylist(input)).toEqual({ playlist: ROW });
    expect(mockInsert).toHaveBeenCalledWith(humorPlaylists);
    expect(ins.values).toHaveBeenCalledWith({
      userId: "u1",
      url: PL_URL,
      platform: "youtube",
      title: "Saved",
      note: null,
    });
    expect(ins.onConflictDoNothing).toHaveBeenCalledWith({
      target: [humorPlaylists.userId, humorPlaylists.url],
    });
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("returns the existing id on a duplicate, without a second insert", async () => {
    mockInsert.mockReturnValue(insertChain([]));
    const c = chain([{ id: "existing-id" }]);
    mockSelect.mockReturnValue(c);
    expect(await createHumorPlaylist(input)).toEqual({ duplicateId: "existing-id" });
    expect(c.where).toHaveBeenCalledWith({
      and: [{ eq: [humorPlaylists.userId, "u1"] }, { eq: [humorPlaylists.url, PL_URL] }],
    });
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });

  it("retries once when the conflicting row vanished before the lookup", async () => {
    mockInsert.mockReturnValueOnce(insertChain([])).mockReturnValueOnce(insertChain([ROW]));
    mockSelect.mockReturnValue(chain([]));
    expect(await createHumorPlaylist(input)).toEqual({ playlist: ROW });
    expect(mockInsert).toHaveBeenCalledTimes(2);
  });

  it("throws (a 500) rather than loop when the conflict keeps vanishing", async () => {
    mockInsert.mockReturnValue(insertChain([]));
    mockSelect.mockReturnValue(chain([]));
    await expect(createHumorPlaylist(input)).rejects.toThrow(/no longer exists/);
    expect(mockInsert).toHaveBeenCalledTimes(2);
  });
});

describe("updateHumorPlaylist", () => {
  it("sets only the patched fields and stamps updatedAt only on a real change", async () => {
    const ch = updateChain([ROW]);
    mockUpdate.mockReturnValue(ch);
    const when = new Date("2026-12-13T08:00:00.000Z");
    const out = await updateHumorPlaylist(ID, "u1", {
      lastSyncedAt: when,
      lastSyncStatus: "ok",
      lastSyncError: null,
      itemCount: 42,
    });
    expect(out).toEqual(ROW);
    expect(ch.set.mock.calls[0][0]).toEqual({
      lastSyncedAt: when,
      lastSyncStatus: "ok",
      lastSyncError: null,
      itemCount: 42,
      updatedAt: { kind: "stamp" },
    });
    // Each patched value compared through sql.param with its column as encoder.
    expect(mockStamp).toHaveBeenCalledWith(
      [
        [humorPlaylists.lastSyncedAt, { kind: "param", value: when, encoder: humorPlaylists.lastSyncedAt }],
        [humorPlaylists.lastSyncStatus, { kind: "param", value: "ok", encoder: humorPlaylists.lastSyncStatus }],
        [humorPlaylists.lastSyncError, { kind: "param", value: null, encoder: humorPlaylists.lastSyncError }],
        [humorPlaylists.itemCount, { kind: "param", value: 42, encoder: humorPlaylists.itemCount }],
      ],
      humorPlaylists.updatedAt,
    );
    expect(ch.where).toHaveBeenCalledWith({
      and: [{ eq: [humorPlaylists.id, ID] }, { eq: [humorPlaylists.userId, "u1"] }],
    });
  });

  it("writes explicit nulls and leaves absent fields out", async () => {
    const ch = updateChain([ROW]);
    mockUpdate.mockReturnValue(ch);
    await updateHumorPlaylist(ID, "u1", { title: null, itemCount: null });
    const set = ch.set.mock.calls[0][0] as Record<string, unknown>;
    expect(set).toEqual({ title: null, itemCount: null, updatedAt: { kind: "stamp" } });
    expect(set).not.toHaveProperty("note");
    expect(set).not.toHaveProperty("url");
  });

  it("an empty patch keeps the old stamp (stampIfAnyChanged gets no changes)", async () => {
    mockUpdate.mockReturnValue(updateChain([ROW]));
    await updateHumorPlaylist(ID, "u1", {});
    expect(mockStamp).toHaveBeenCalledWith([], humorPlaylists.updatedAt);
  });

  it("returns null when no row matched (missing or not the owner)", async () => {
    mockUpdate.mockReturnValue(updateChain([]));
    expect(await updateHumorPlaylist(ID, "u2", { note: "x" })).toBeNull();
  });
});

describe("deleteHumorPlaylist", () => {
  it("deletes by id AND owner, from humor_playlists only", async () => {
    const ch = deleteChain([{ id: ID }]);
    mockDelete.mockReturnValue(ch);
    expect(await deleteHumorPlaylist(ID, "u1")).toBe(true);
    expect(mockDelete).toHaveBeenCalledTimes(1);
    expect(mockDelete).toHaveBeenCalledWith(humorPlaylists);
    expect(ch.where).toHaveBeenCalledWith({
      and: [{ eq: [humorPlaylists.id, ID] }, { eq: [humorPlaylists.userId, "u1"] }],
    });
  });

  it("is false when nothing matched", async () => {
    mockDelete.mockReturnValue(deleteChain([]));
    expect(await deleteHumorPlaylist(ID, "u2")).toBe(false);
  });
});
