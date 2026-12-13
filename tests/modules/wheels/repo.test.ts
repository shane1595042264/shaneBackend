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
const wheelTemplatesMock = vi.hoisted(() => {
  const cols = ["id", "userId", "name", "entries", "createdAt", "updatedAt"];
  return Object.fromEntries(cols.map((c) => [c, { col: c }]));
});
vi.mock("@/db/schema", () => ({ wheelTemplates: wheelTemplatesMock }));
vi.mock("@/modules/shared/edit-stamp", () => ({ stampIfAnyChanged: mockStamp }));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ eq: [c, v] })),
  ne: vi.fn((c: unknown, v: unknown) => ({ ne: [c, v] })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  desc: vi.fn((c: unknown) => ({ c, dir: "desc" })),
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({ kind: "sql", text: strings.join("?"), values }),
    { param: (value: unknown, encoder: unknown) => ({ kind: "param", value, encoder }) },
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

function updateChain(result: unknown[] | Error) {
  const returning = vi.fn(() => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result)));
  const where = vi.fn(() => ({ returning }));
  const set = vi.fn(() => ({ where }));
  return { set, where };
}

import {
  createWheelTemplate,
  deleteWheelTemplate,
  getWheelTemplate,
  listWheelTemplates,
  updateWheelTemplate,
  WHEEL_LIST_MAX,
} from "@/modules/wheels/repo";
import { wheelTemplates } from "@/db/schema";

beforeEach(() => vi.clearAllMocks());

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ROW = { id: ID, userId: "u1", name: "Weekly dinner", entries: ["Ramen", "Tacos"] };

describe("listWheelTemplates", () => {
  it("scopes to the owner, newest-saved first with an id tiebreak, capped", async () => {
    const c = chain([ROW]);
    mockSelect.mockReturnValue(c);
    expect(await listWheelTemplates("u1")).toEqual([ROW]);
    expect(c.where).toHaveBeenCalledWith({ eq: [wheelTemplates.userId, "u1"] });
    expect(c.orderBy).toHaveBeenCalledWith(
      { c: wheelTemplates.updatedAt, dir: "desc" },
      { c: wheelTemplates.id, dir: "desc" },
    );
    expect(c.limit).toHaveBeenCalledWith(WHEEL_LIST_MAX);
  });
});

describe("getWheelTemplate", () => {
  it("filters by id AND owner and returns null when nothing matches", async () => {
    const c = chain([]);
    mockSelect.mockReturnValue(c);
    expect(await getWheelTemplate(ID, "u1")).toBeNull();
    expect(c.where).toHaveBeenCalledWith({
      and: [{ eq: [wheelTemplates.id, ID] }, { eq: [wheelTemplates.userId, "u1"] }],
    });
  });
});

describe("createWheelTemplate", () => {
  it("inserts and returns the new row", async () => {
    const ins = insertChain([ROW]);
    mockInsert.mockReturnValue(ins);
    const out = await createWheelTemplate({ userId: "u1", name: "Weekly dinner", entries: ["Ramen", "Tacos"] });
    expect(out).toEqual({ template: ROW });
    expect(ins.values).toHaveBeenCalledWith({ userId: "u1", name: "Weekly dinner", entries: ["Ramen", "Tacos"] });
    expect(ins.onConflictDoNothing).toHaveBeenCalledWith();
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("a name clash comes back as the existing id, looked up ignoring case", async () => {
    mockInsert.mockReturnValue(insertChain([]));
    const c = chain([{ id: OTHER }]);
    mockSelect.mockReturnValue(c);
    const out = await createWheelTemplate({ userId: "u1", name: "weekly DINNER", entries: ["x"] });
    expect(out).toEqual({ duplicateId: OTHER });
    const where = c.where.mock.calls[0][0] as { and: any[] };
    expect(where.and[0]).toEqual({ eq: [wheelTemplates.userId, "u1"] });
    expect(where.and[1].text).toBe("lower(?) = lower(?)");
    expect(where.and[1].values).toEqual([wheelTemplates.name, "weekly DINNER"]);
  });

  it("retries once when the clashing row vanished, then gives up loudly", async () => {
    mockInsert.mockReturnValue(insertChain([]));
    mockSelect.mockReturnValue(chain([]));
    await expect(createWheelTemplate({ userId: "u1", name: "a", entries: ["x"] })).rejects.toThrow();
    expect(mockInsert).toHaveBeenCalledTimes(2);
  });
});

describe("updateWheelTemplate", () => {
  it("writes only the patched fields and stamps updatedAt only on a real change", async () => {
    const up = updateChain([ROW]);
    mockUpdate.mockReturnValue(up);
    const out = await updateWheelTemplate(ID, "u1", { entries: ["Ramen"] });
    expect(out).toEqual({ template: ROW });
    expect(mockStamp).toHaveBeenCalledWith(
      [[wheelTemplates.entries, { kind: "param", value: ["Ramen"], encoder: wheelTemplates.entries }]],
      wheelTemplates.updatedAt,
    );
    expect(up.set).toHaveBeenCalledWith({ entries: ["Ramen"], updatedAt: { kind: "stamp" } });
    expect(up.where).toHaveBeenCalledWith({
      and: [{ eq: [wheelTemplates.id, ID] }, { eq: [wheelTemplates.userId, "u1"] }],
    });
  });

  it("returns null when no row of the caller's matched", async () => {
    mockUpdate.mockReturnValue(updateChain([]));
    expect(await updateWheelTemplate(ID, "u1", { name: "x" })).toBeNull();
  });

  it("a rename onto another template's name is that template's id", async () => {
    mockUpdate.mockReturnValue(updateChain(Object.assign(new Error("dup"), { code: "23505" })));
    const c = chain([{ id: OTHER }]);
    mockSelect.mockReturnValue(c);
    expect(await updateWheelTemplate(ID, "u1", { name: "Lunch" })).toEqual({ duplicateId: OTHER });
    const where = c.where.mock.calls[0][0] as { and: any[] };
    expect(where.and[2]).toEqual({ ne: [wheelTemplates.id, ID] });
  });

  it("rethrows a unique violation wrapped by the driver when nothing clashes", async () => {
    const err = Object.assign(new Error("dup"), { cause: { code: "23505" } });
    mockUpdate.mockReturnValue(updateChain(err));
    mockSelect.mockReturnValue(chain([]));
    await expect(updateWheelTemplate(ID, "u1", { name: "Lunch" })).rejects.toBe(err);
  });

  it("rethrows other errors without a lookup", async () => {
    const err = new Error("boom");
    mockUpdate.mockReturnValue(updateChain(err));
    await expect(updateWheelTemplate(ID, "u1", { name: "x" })).rejects.toBe(err);
    expect(mockSelect).not.toHaveBeenCalled();
  });
});

describe("deleteWheelTemplate", () => {
  it("is owner-scoped and reports whether a row went", async () => {
    const returning = vi.fn(() => Promise.resolve([{ id: ID }]));
    const where = vi.fn(() => ({ returning }));
    mockDelete.mockReturnValue({ where });
    expect(await deleteWheelTemplate(ID, "u1")).toBe(true);
    expect(where).toHaveBeenCalledWith({
      and: [{ eq: [wheelTemplates.id, ID] }, { eq: [wheelTemplates.userId, "u1"] }],
    });
    returning.mockResolvedValueOnce([]);
    expect(await deleteWheelTemplate(ID, "u1")).toBe(false);
  });
});
