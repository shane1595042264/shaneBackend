import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const { mockSelect, mockInsert, mockUpdate, mockDelete, mockTransaction, mockFor, mockStamp } = vi.hoisted(() => ({
  mockStamp: vi.fn((_changes: unknown, _col: unknown, stamp: unknown) => ({ stamp })),
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockTransaction: vi.fn(),
  mockFor: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  db: {
    select: mockSelect,
    insert: mockInsert,
    update: mockUpdate,
    delete: mockDelete,
    // PATCH runs inside a transaction (SHAN-737); the tx exposes the same
    // select/update mocks so every existing PATCH test drives it unchanged.
    transaction: mockTransaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn({ select: mockSelect, update: mockUpdate }),
    ),
  },
}));

vi.mock("@/db/schema", () => ({
  loanEntries: {
    id: "loanEntries.id",
    userId: "loanEntries.userId",
    createdAt: "loanEntries.createdAt",
    status: "loanEntries.status",
    repaidAt: "loanEntries.repaidAt",
    updatedAt: "loanEntries.updatedAt",
    borrowerName: "loanEntries.borrowerName",
    amount: "loanEntries.amount",
  },
}));

vi.mock("@/modules/shared/edit-stamp", () => ({ stampIfAnyChanged: mockStamp }));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ eq: { c, v } })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  desc: vi.fn((c: unknown) => ({ c, dir: "desc" })),
  lt: vi.fn((c: unknown, v: unknown) => ({ lt: { c, v } })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ sql: strings.join("?"), values })),
}));

// Fake only the token resolution; keep the real requireBrowserSession so the
// PAT gate is exercised as shipped. X-Test-Scopes marks the caller as a PAT.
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

import { loansRoutes } from "@/modules/loans/routes";

beforeEach(() => {
  vi.clearAllMocks();
  delete updateCalls.set;
  delete updateCalls.where;
});

const app = new Hono().route("/api/loans", loansRoutes);

const USER_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const ENTRY_ID = "11111111-1111-1111-1111-111111111111";

function selectReturning(rows: unknown[]) {
  mockSelect.mockImplementation(() => ({
    from: () => ({
      // .where() is awaited directly on the PATCH/DELETE lookup paths, and
      // chained with .orderBy()[.limit()] on the GET list path. Support both:
      // the returned promise resolves to rows, and also carries .orderBy(),
      // whose result resolves to rows AND carries .limit() for opt-in paging.
      where: () => {
        const orderByResult = Object.assign(Promise.resolve(rows), {
          limit: () => Promise.resolve(rows),
        });
        return Object.assign(Promise.resolve(rows), {
          orderBy: () => orderByResult,
          // PATCH takes its lookup FOR UPDATE (SHAN-737).
          for: (mode: string) => {
            mockFor(mode);
            return Promise.resolve(rows);
          },
        });
      },
    }),
  }));
}

function insertReturning(rows: unknown[]) {
  mockInsert.mockImplementation(() => ({
    values: () => ({
      returning: () => Promise.resolve(rows),
    }),
  }));
}

// Records what the handler hands to .set() and .where() so tests can assert
// on the patch and the update's filter, not just the response.
const updateCalls: { set?: Record<string, unknown>; where?: unknown } = {};

function updateReturning(rows: unknown[]) {
  mockUpdate.mockImplementation(() => ({
    set: (patch: Record<string, unknown>) => {
      updateCalls.set = patch;
      return {
        where: (cond: unknown) => {
          updateCalls.where = cond;
          return { returning: () => Promise.resolve(rows) };
        },
      };
    },
  }));
}

function deleteOk() {
  mockDelete.mockImplementation(() => ({
    where: () => Promise.resolve(),
  }));
}

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ENTRY_ID,
    userId: USER_A,
    borrowerName: "Alice",
    amount: "42.50",
    currency: "USD",
    description: null,
    status: "outstanding",
    direction: "owed_to_me",
    repaidAt: null,
    createdAt: new Date("2026-05-29T00:00:00Z"),
    updatedAt: new Date("2026-05-29T00:00:00Z"),
    ...overrides,
  };
}

describe("GET /api/loans", () => {
  it("returns 401 without auth", async () => {
    const res = await app.request("/api/loans");
    expect(res.status).toBe(401);
  });

  it("returns the user's entries with numeric amount", async () => {
    selectReturning([makeRow({ amount: "100.25" })]);
    const res = await app.request("/api/loans", {
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0].amount).toBe(100.25);
    expect(body.entries[0].borrowerName).toBe("Alice");
  });

  it("bare list has nextCursor null (no pagination requested)", async () => {
    selectReturning([makeRow(), makeRow({ id: "22222222-2222-2222-2222-222222222222" })]);
    const res = await app.request("/api/loans", {
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entries).toHaveLength(2);
    expect(body.nextCursor).toBeNull();
  });

  it("returns nextCursor when a full page (length === limit) comes back", async () => {
    const last = makeRow({
      id: "22222222-2222-2222-2222-222222222222",
      createdAt: new Date("2026-05-28T00:00:00Z"),
    });
    selectReturning([makeRow(), last]);
    const res = await app.request("/api/loans?limit=2", {
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entries).toHaveLength(2);
    expect(body.nextCursor).toBe(`${last.createdAt.toISOString()}_${last.id}`);
  });

  it("returns nextCursor null when the page is not full", async () => {
    selectReturning([makeRow()]);
    const res = await app.request("/api/loans?limit=5", {
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entries).toHaveLength(1);
    expect(body.nextCursor).toBeNull();
  });

  it("rejects an out-of-range limit", async () => {
    const res = await app.request("/api/loans?limit=500", {
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(400);
  });

  it("rejects a malformed (non-ISO) cursor with 400 instead of silently returning page 1", async () => {
    const res = await app.request("/api/loans?cursor=not-a-date", {
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/loans", () => {
  it("returns 401 without auth", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ borrowerName: "Bob", amount: "5" }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects negative amounts", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "-5" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects amounts with too many decimals", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "5.999" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects an oversized integer part that would lose precision on Number() conversion", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "12345678901234567890" }),
    });
    expect(res.status).toBe(400);
  });

  it("accepts an amount at the 13-integer-digit boundary", async () => {
    insertReturning([makeRow({ amount: "9999999999999.99" })]);
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "9999999999999.99" }),
    });
    expect(res.status).toBe(201);
  });

  it("rejects empty borrowerName", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "", amount: "10" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a whitespace-only borrowerName instead of storing a blank who-owes row", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "   ", amount: "10" }),
    });
    expect(res.status).toBe(400);
  });

  it("trims incidental padding from borrowerName before persisting", async () => {
    let inserted: Record<string, unknown> | undefined;
    mockInsert.mockImplementation(() => ({
      values: (v: Record<string, unknown>) => {
        inserted = v;
        return { returning: () => Promise.resolve([makeRow({ borrowerName: v.borrowerName })]) };
      },
    }));
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "  Bob  ", amount: "10" }),
    });
    expect(res.status).toBe(201);
    expect(inserted?.borrowerName).toBe("Bob");
  });

  it("creates an entry and returns 201", async () => {
    insertReturning([makeRow({ borrowerName: "Bob", amount: "10.00" })]);
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "10" }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.entry.borrowerName).toBe("Bob");
    expect(body.entry.amount).toBe(10);
    expect(body.entry.currency).toBe("USD");
    expect(body.entry.status).toBe("outstanding");
  });

  it("accepts a numeric amount", async () => {
    insertReturning([makeRow({ amount: "7.50" })]);
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Alice", amount: 7.5 }),
    });
    expect(res.status).toBe(201);
  });

  it("defaults direction to owed_to_me and serializes it", async () => {
    insertReturning([makeRow()]);
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "10" }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.entry.direction).toBe("owed_to_me");
  });

  it("accepts direction i_owe", async () => {
    insertReturning([makeRow({ direction: "i_owe" })]);
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Khue", amount: "16", direction: "i_owe" }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.entry.direction).toBe("i_owe");
  });

  it("rejects an invalid direction", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "10", direction: "sideways" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a non-alphabetic currency code", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "10", currency: "123" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a 3-char currency containing a space", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "10", currency: "us " }),
    });
    expect(res.status).toBe(400);
  });

  it("normalizes a lowercase currency to uppercase before persisting", async () => {
    let inserted: Record<string, unknown> | undefined;
    mockInsert.mockImplementation(() => ({
      values: (v: Record<string, unknown>) => {
        inserted = v;
        return { returning: () => Promise.resolve([makeRow({ currency: v.currency })]) };
      },
    }));
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount: "10", currency: "eur" }),
    });
    expect(res.status).toBe(201);
    expect(inserted?.currency).toBe("EUR");
    const body = await res.json();
    expect(body.entry.currency).toBe("EUR");
  });
});

// SHAN-730: a zero-decimal currency's amount is shown rounded to whole units,
// so a fraction on one would be stored as typed and displayed as something else.
describe("amount vs the currency's minor unit (SHAN-730)", () => {
  async function post(amount: string | number, currency?: string) {
    insertReturning([makeRow({ amount: String(amount), currency: currency ?? "USD" })]);
    return app.request("/api/loans", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob", amount, currency }),
    });
  }

  async function patch(row: Record<string, unknown>, body: Record<string, unknown>) {
    selectReturning([makeRow(row)]);
    updateReturning([makeRow({ ...row, ...body })]);
    return app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify(body),
    });
  }

  it("rejects cents on a JPY loan, naming the field", async () => {
    const res = await post("1000.50", "JPY");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.details).toEqual([{ path: "amount", message: "JPY has no minor unit, so the amount must be a whole number" }]);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("rejects a fractional number amount on a lowercase krw loan", async () => {
    expect((await post(0.5, "krw")).status).toBe(400);
  });

  it("accepts a whole JPY amount, with or without trailing zeros", async () => {
    expect((await post("1000", "JPY")).status).toBe(201);
    expect((await post("1000.00", "JPY")).status).toBe(201);
  });

  it("still accepts cents on a two-decimal currency, the default included", async () => {
    expect((await post("10.55")).status).toBe(201);
    expect((await post("10.55", "EUR")).status).toBe(201);
  });

  it("caps a three-decimal currency at the two decimals the ledger keeps", async () => {
    expect((await post("1.25", "BHD")).status).toBe(201);
    expect((await post("1.255", "BHD")).status).toBe(400);
  });

  it("rejects moving a loan with cents to JPY without touching the amount", async () => {
    const res = await patch({ amount: "10.50", currency: "USD" }, { currency: "JPY" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("JPY has no minor unit, so the amount must be a whole number");
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("rejects putting cents on an existing JPY loan", async () => {
    const res = await patch({ amount: "1000", currency: "JPY" }, { amount: "1000.5" });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("allows a JPY move when the amount becomes whole in the same patch", async () => {
    expect((await patch({ amount: "10.50", currency: "USD" }, { amount: "1500", currency: "JPY" })).status).toBe(200);
  });

  it("does not re-check the amount when neither it nor the currency changes", async () => {
    expect((await patch({ amount: "10.50", currency: "JPY" }, { status: "repaid" })).status).toBe(200);
  });
});

describe("PATCH /api/loans/:id — ownership + status", () => {
  it("returns 401 without auth", async () => {
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "repaid" }),
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 when entry does not exist", async () => {
    selectReturning([]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ status: "repaid" }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 403 when caller does not own the entry", async () => {
    selectReturning([makeRow({ userId: USER_A })]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ status: "repaid" }),
    });
    expect(res.status).toBe(403);
  });

  it("rejects an empty patch body", async () => {
    selectReturning([makeRow()]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a whitespace-only borrowerName on patch", async () => {
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "   " }),
    });
    expect(res.status).toBe(400);
  });

  it("marks repaid and stamps repaidAt", async () => {
    selectReturning([makeRow({ status: "outstanding", repaidAt: null })]);
    const repaidDate = new Date("2026-05-29T12:00:00Z");
    updateReturning([makeRow({ status: "repaid", repaidAt: repaidDate })]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ status: "repaid" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entry.status).toBe("repaid");
    expect(body.entry.repaidAt).not.toBeNull();
    expect(mockUpdate).toHaveBeenCalled();
  });

  it("updates direction", async () => {
    selectReturning([makeRow({ direction: "owed_to_me" })]);
    updateReturning([makeRow({ direction: "i_owe" })]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ direction: "i_owe" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entry.direction).toBe("i_owe");
  });

  it("unmarks repaid and clears repaidAt", async () => {
    selectReturning([makeRow({ status: "repaid", repaidAt: new Date() })]);
    updateReturning([makeRow({ status: "outstanding", repaidAt: null })]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ status: "outstanding" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entry.status).toBe("outstanding");
    expect(body.entry.repaidAt).toBeNull();
    expect(updateCalls.set?.repaidAt).toBeNull();
  });

  // SHAN-586: the entry can be deleted between the ownership read and the
  // UPDATE (Who Owes open in two tabs). UPDATE ... RETURNING then yields no
  // row, which used to reach serialize(undefined) and 500.
  it("returns 404 when the entry is deleted between the read and the update", async () => {
    selectReturning([makeRow()]);
    updateReturning([]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob" }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  // SHAN-737: the minor-unit check pairs the patched half with the stored
  // half, so the stored half must be read under the same lock as the write,
  // or {amount: 10.50} and {currency: JPY} in two tabs both pass.
  it("reads the row FOR UPDATE inside the transaction that writes it", async () => {
    selectReturning([makeRow()]);
    updateReturning([makeRow({ amount: "10.50" })]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ amount: "10.50" }),
    });
    expect(res.status).toBe(200);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockFor).toHaveBeenCalledWith("update");
  });

  it("scopes the update to the caller as well as the id", async () => {
    selectReturning([makeRow()]);
    updateReturning([makeRow({ borrowerName: "Bob" })]);
    await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Bob" }),
    });
    expect(updateCalls.where).toEqual({
      and: [
        { eq: { c: "loanEntries.id", v: ENTRY_ID } },
        { eq: { c: "loanEntries.userId", v: USER_A } },
      ],
    });
  });

  // SHAN-586: whether to stamp repaidAt is decided in SQL against the row
  // being written. Deciding from the earlier read let two overlapping "mark
  // repaid" requests both see outstanding, and the later one moved the date.
  it("decides the repaidAt stamp in SQL, keeping an existing repaid date", async () => {
    selectReturning([makeRow({ status: "outstanding", repaidAt: null })]);
    updateReturning([makeRow({ status: "repaid", repaidAt: new Date("2026-05-29T12:00:00Z") })]);
    await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ status: "repaid" }),
    });
    const repaidAt = updateCalls.set?.repaidAt as { sql: string; values: unknown[] };
    expect(repaidAt.sql).toBe("CASE WHEN ? = 'repaid' THEN ? ELSE ?::timestamptz END");
    expect(repaidAt.values.slice(0, 2)).toEqual(["loanEntries.status", "loanEntries.repaidAt"]);
    expect(repaidAt.values[2]).toBeInstanceOf(Date);
    // updatedAt and repaidAt carry the same instant on a real transition.
    const stamp = mockStamp.mock.calls[0][2] as { sql: string; values: unknown[] };
    expect(stamp.sql).toBe("?::timestamptz");
    expect(stamp.values[0]).toBe(repaidAt.values[2]);
    expect(mockStamp.mock.calls[0][0]).toEqual([["loanEntries.status", "repaid"]]);
  });

  it("leaves repaidAt alone when status is not in the patch", async () => {
    selectReturning([makeRow({ status: "repaid", repaidAt: new Date() })]);
    updateReturning([makeRow({ status: "repaid", amount: "10" })]);
    await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ amount: "10" }),
    });
    expect(updateCalls.set).not.toHaveProperty("repaidAt");
  });

  // SHAN-769: updatedAt is decided in SQL from the patched columns, so a
  // patch that repeats the stored values keeps the old stamp.
  it("stamps updatedAt only from the patched columns, never unconditionally", async () => {
    selectReturning([makeRow()]);
    updateReturning([makeRow()]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ borrowerName: "Alice", amount: "42.50" }),
    });
    expect(res.status).toBe(200);
    expect(mockStamp).toHaveBeenCalledTimes(1);
    expect(mockStamp.mock.calls[0][0]).toEqual([
      ["loanEntries.borrowerName", "Alice"],
      ["loanEntries.amount", "42.50"],
    ]);
    expect(mockStamp.mock.calls[0][1]).toBe("loanEntries.updatedAt");
    expect(updateCalls.set?.updatedAt).toBe(mockStamp.mock.results[0].value);
    expect(updateCalls.set?.updatedAt).not.toBeInstanceOf(Date);
  });
});

describe("DELETE /api/loans/:id — ownership", () => {
  it("returns 401 without auth", async () => {
    const res = await app.request(`/api/loans/${ENTRY_ID}`, { method: "DELETE" });
    expect(res.status).toBe(401);
  });

  it("returns 404 when entry does not exist", async () => {
    selectReturning([]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "DELETE",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(404);
  });

  it("returns 403 when caller does not own the entry", async () => {
    selectReturning([makeRow({ userId: USER_A })]);
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "DELETE",
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(403);
  });

  it("deletes when caller owns the entry", async () => {
    selectReturning([makeRow({ userId: USER_A })]);
    deleteOk();
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "DELETE",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });
});

describe("PAT gate (SHAN-601)", () => {
  const pat = { "X-Test-User": USER_A, "X-Test-Scopes": "reactions:write" };

  it("403s a PAT on GET before reading the ledger", async () => {
    const res = await app.request("/api/loans", { headers: pat });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/browser session/);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("403s a PAT on POST before writing", async () => {
    const res = await app.request("/api/loans", {
      method: "POST",
      headers: { ...pat, "Content-Type": "application/json" },
      body: JSON.stringify({ borrowerName: "Bob", amount: "10" }),
    });
    expect(res.status).toBe(403);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("403s a PAT on PATCH before reading or writing", async () => {
    const res = await app.request(`/api/loans/${ENTRY_ID}`, {
      method: "PATCH",
      headers: { ...pat, "Content-Type": "application/json" },
      body: JSON.stringify({ status: "repaid" }),
    });
    expect(res.status).toBe(403);
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("403s a PAT on DELETE before reading or deleting", async () => {
    const res = await app.request(`/api/loans/${ENTRY_ID}`, { method: "DELETE", headers: pat });
    expect(res.status).toBe(403);
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("403s a PAT with no scopes at all", async () => {
    const res = await app.request("/api/loans", { headers: { "X-Test-User": USER_A, "X-Test-Scopes": "" } });
    expect(res.status).toBe(403);
  });

  it("lets a browser session through", async () => {
    selectReturning([]);
    const res = await app.request("/api/loans", { headers: { "X-Test-User": USER_A } });
    expect(res.status).toBe(200);
  });
});
