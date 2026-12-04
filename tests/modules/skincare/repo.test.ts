import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSelect, mockInsert, mockDelete, mockUpdate, mockTransaction, mockExecute, mockStamp } = vi.hoisted(() => ({
  mockStamp: vi.fn(() => ({ kind: "stamp" })),
  mockExecute: vi.fn(),
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockDelete: vi.fn(),
  mockUpdate: vi.fn(),
  mockTransaction: vi.fn(),
}));

vi.mock("@/modules/shared/edit-stamp", () => ({ stampIfAnyChanged: mockStamp }));

vi.mock("@/db/client", () => ({
  db: {
    select: mockSelect,
    insert: mockInsert,
    delete: mockDelete,
    update: mockUpdate,
    transaction: mockTransaction,
  },
}));
vi.mock("@/db/schema", () => ({
  skincareProducts: {
    id: {},
    userId: {},
    timeOfDay: {},
    name: {},
    brand: {},
    imageUrl: {},
    position: {},
    startedAt: {},
    createdAt: {},
    updatedAt: {},
  },
}));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ eq: [c, v] })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  asc: vi.fn((c: unknown) => ({ c, dir: "asc" })),
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({ kind: "sql", strings, values }),
    { raw: (s: string) => ({ kind: "sql-raw", s }) },
  ),
}));

function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {};
  const t = Promise.resolve(rows);
  for (const m of ["from", "where", "orderBy", "limit", "for"]) c[m] = vi.fn(() => c);
  Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
  return c;
}

import {
  createSkincareProduct,
  deleteSkincareProduct,
  listSkincareProducts,
  reorderSkincareProducts,
  SkincareReorderMismatchError,
  updateSkincareProduct,
} from "@/modules/skincare/repo";
import { skincareProducts } from "@/db/schema";

beforeEach(() => {
  vi.clearAllMocks();
  // Transactions reuse the db mocks so the writes inside them can be asserted
  // directly; execute is the advisory lock.
  mockExecute.mockResolvedValue(undefined);
  mockTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({ select: mockSelect, insert: mockInsert, update: mockUpdate, execute: mockExecute }),
  );
});

// SHAN-748: the advisory lock key a routine write took, or undefined.
function lockKey(call = 0): unknown {
  const q = mockExecute.mock.calls[call]?.[0] as { strings: TemplateStringsArray; values: unknown[] } | undefined;
  if (!q) return undefined;
  expect(q.strings.join("?")).toContain("pg_advisory_xact_lock(hashtextextended(");
  return q.values[0];
}

describe("listSkincareProducts", () => {
  it("selects the caller's rows ordered by (timeOfDay, position, id)", async () => {
    const c = chain([
      { id: "p1", userId: "u1", timeOfDay: "morning", name: "Cleanser", position: 0 },
    ]);
    mockSelect.mockReturnValue(c);
    const out = await listSkincareProducts("u1");
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("p1");
    // timeOfDay, then position, then id so tied positions read in a fixed order
    expect((c.orderBy as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([
      { c: skincareProducts.timeOfDay, dir: "asc" },
      { c: skincareProducts.position, dir: "asc" },
      { c: skincareProducts.id, dir: "asc" },
    ]);
  });
});

describe("createSkincareProduct", () => {
  it("inserts with a computed next position and nulls for missing optionals", async () => {
    const insertChain = {
      values: vi.fn(() => ({
        returning: vi.fn(() =>
          Promise.resolve([
            {
              id: "p1",
              userId: "u1",
              timeOfDay: "night",
              name: "Serum",
              brand: null,
              imageUrl: null,
              position: 0,
              startedAt: new Date(),
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ]),
        ),
      })),
    };
    mockInsert.mockReturnValue(insertChain);
    const out = await createSkincareProduct({ userId: "u1", timeOfDay: "night", name: "Serum" });
    expect(out.id).toBe("p1");
    const values = insertChain.values.mock.calls[0][0] as Record<string, unknown>;
    expect(values).toMatchObject({
      userId: "u1",
      timeOfDay: "night",
      name: "Serum",
      brand: null,
      imageUrl: null,
    });
    // position is a computed SQL expression, not a literal number
    expect((values.position as { kind?: string })?.kind).toBe("sql");
  });

  it("appends under the routine's advisory lock, taken before the insert (SHAN-748)", async () => {
    const order: string[] = [];
    mockExecute.mockImplementation(async () => void order.push("lock"));
    mockInsert.mockImplementation(() => {
      order.push("insert");
      return { values: () => ({ returning: () => Promise.resolve([{ id: "p1" }]) }) };
    });
    await createSkincareProduct({ userId: "u1", timeOfDay: "night", name: "Serum" });
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(lockKey()).toBe("skincare:u1:night");
    expect(order).toEqual(["lock", "insert"]);
  });
});

describe("updateSkincareProduct", () => {
  function updateChain(returnRows: unknown[]) {
    const where = vi.fn(() => ({ returning: vi.fn(() => Promise.resolve(returnRows)) }));
    const set = vi.fn(() => ({ where }));
    return { set, where };
  }

  it("only sets provided fields (+ updatedAt), never untouched ones", async () => {
    const ch = updateChain([{ id: "p1", userId: "u1", name: "New", timeOfDay: "morning" }]);
    mockUpdate.mockReturnValue(ch);
    await updateSkincareProduct("p1", "u1", { name: "New" });
    const setArg = ch.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).toHaveProperty("name", "New");
    expect(setArg).toHaveProperty("updatedAt");
    expect(setArg).not.toHaveProperty("brand");
    expect(setArg).not.toHaveProperty("timeOfDay");
    expect(setArg).not.toHaveProperty("position");
    // no position is assigned, so no routine lock and no transaction
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("allows clearing brand/imageUrl to null explicitly", async () => {
    const ch = updateChain([{ id: "p1", userId: "u1", brand: null, imageUrl: null }]);
    mockUpdate.mockReturnValue(ch);
    await updateSkincareProduct("p1", "u1", { brand: null, imageUrl: null });
    const setArg = ch.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).toHaveProperty("brand", null);
    expect(setArg).toHaveProperty("imageUrl", null);
  });

  it("moving to the other routine recomputes position as a SQL expression", async () => {
    const ch = updateChain([{ id: "p1", userId: "u1", timeOfDay: "night" }]);
    mockUpdate.mockReturnValue(ch);
    await updateSkincareProduct("p1", "u1", { timeOfDay: "night" });
    const setArg = ch.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).toHaveProperty("timeOfDay", "night");
    expect((setArg.position as { kind?: string })?.kind).toBe("sql");
    // SHAN-748: under the target routine's lock, so a concurrent append cannot tie
    expect(lockKey()).toBe("skincare:u1:night");
    expect(mockExecute.mock.invocationCallOrder[0]).toBeLessThan(
      mockUpdate.mock.invocationCallOrder[0],
    );
  });

  // SHAN-731: echoing the current routine back must not send the product to
  // the end, so the position is a CASE that keeps it when the routine matches.
  it("keeps the position when timeOfDay names the product's current routine", async () => {
    const ch = updateChain([{ id: "p1", userId: "u1", timeOfDay: "morning" }]);
    mockUpdate.mockReturnValue(ch);
    await updateSkincareProduct("p1", "u1", { timeOfDay: "morning", name: "Renamed" });
    const setArg = ch.set.mock.calls[0][0] as Record<string, unknown>;
    const position = setArg.position as { strings: TemplateStringsArray; values: unknown[] };
    const text = position.strings.join("?").replace(/\s+/g, " ");
    expect(text).toMatch(/^case when \? = \? then \? else \(/);
    expect(text).toMatch(/\) end$/);
    expect(position.values[0]).toBe(skincareProducts.timeOfDay);
    expect(position.values[1]).toBe("morning");
    expect(position.values[2]).toBe(skincareProducts.position);
  });

  // SHAN-763: updatedAt is decided in the UPDATE from the patched columns,
  // so saving the stored values unchanged keeps it.
  it("stamps updatedAt only when a patched column changes", async () => {
    const ch = updateChain([{ id: "p1", userId: "u1", timeOfDay: "morning" }]);
    mockUpdate.mockReturnValue(ch);
    await updateSkincareProduct("p1", "u1", { name: "Same", brand: null, timeOfDay: "morning" });
    const setArg = ch.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg.updatedAt).toEqual({ kind: "stamp" });
    expect(mockStamp).toHaveBeenCalledWith(
      [
        [skincareProducts.name, "Same"],
        [skincareProducts.brand, null],
        [skincareProducts.timeOfDay, "morning"],
      ],
      skincareProducts.updatedAt,
    );
  });

  it("returns null when no row matched (missing or not owner)", async () => {
    const ch = updateChain([]);
    mockUpdate.mockReturnValue(ch);
    expect(await updateSkincareProduct("p1", "u-other", { name: "x" })).toBeNull();
  });
});

describe("deleteSkincareProduct", () => {
  it("returns true when a row was deleted", async () => {
    mockDelete.mockReturnValue({
      where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: "p1" }])) })),
    });
    expect(await deleteSkincareProduct("p1", "u1")).toBe(true);
  });
  it("returns false when nothing matched", async () => {
    mockDelete.mockReturnValue({
      where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([])) })),
    });
    expect(await deleteSkincareProduct("p1", "u1")).toBe(false);
  });
});

describe("reorderSkincareProducts", () => {
  function updateWhere() {
    const where = vi.fn(() => Promise.resolve(undefined));
    return { set: vi.fn(() => ({ where })) };
  }

  it("sets each id's position to its index when the ids are exactly the routine", async () => {
    const routine = chain([{ id: "a" }, { id: "b" }]);
    mockSelect.mockReturnValue(routine);
    const u1 = updateWhere();
    const u2 = updateWhere();
    mockUpdate.mockReturnValueOnce(u1).mockReturnValueOnce(u2);
    const moved = await reorderSkincareProducts("u1", "morning", ["b", "a"]);
    expect(moved).toBe(2);
    expect(routine.for).toHaveBeenCalledWith("update");
    // SHAN-748: the routine lock comes before the read, so an append waits
    expect(lockKey()).toBe("skincare:u1:morning");
    expect(mockExecute.mock.invocationCallOrder[0]).toBeLessThan(
      mockSelect.mock.invocationCallOrder[0],
    );
    expect(u1.set).toHaveBeenCalledWith(expect.objectContaining({ position: 0 }));
    expect(u2.set).toHaveBeenCalledWith(expect.objectContaining({ position: 1 }));
  });

  // SHAN-763: a product already at its index is not written, so its
  // updatedAt does not move.
  it("writes only the products whose position changes", async () => {
    mockSelect.mockReturnValue(
      chain([
        { id: "a", position: 0 },
        { id: "b", position: 1 },
        { id: "c", position: 2 },
      ]),
    );
    const u1 = updateWhere();
    const u2 = updateWhere();
    mockUpdate.mockReturnValueOnce(u1).mockReturnValueOnce(u2);
    const moved = await reorderSkincareProducts("u1", "morning", ["a", "c", "b"]);
    expect(moved).toBe(3);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(u1.set).toHaveBeenCalledWith(expect.objectContaining({ position: 1 }));
    expect(u2.set).toHaveBeenCalledWith(expect.objectContaining({ position: 2 }));
  });

  it("writes nothing when the order is unchanged", async () => {
    mockSelect.mockReturnValue(chain([{ id: "a", position: 0 }, { id: "b", position: 1 }]));
    expect(await reorderSkincareProducts("u1", "morning", ["a", "b"])).toBe(2);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("throws before any write when an id is stale or foreign (SHAN-580)", async () => {
    mockSelect.mockReturnValue(chain([{ id: "a" }, { id: "b" }, { id: "c" }]));
    await expect(
      reorderSkincareProducts("u1", "morning", ["c", "a", "foreign"]),
    ).rejects.toBeInstanceOf(SkincareReorderMismatchError);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("throws on a subset of the routine instead of leaving the rest on duplicate positions", async () => {
    mockSelect.mockReturnValue(chain([{ id: "a" }, { id: "b" }, { id: "c" }]));
    await expect(
      reorderSkincareProducts("u1", "morning", ["c", "a"]),
    ).rejects.toBeInstanceOf(SkincareReorderMismatchError);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
